import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createManualProvider, slug } from '../src/providers/manual.js';
import { makeCore } from './helpers.js';
import { romeToUtc } from '../src/time.js';

async function dataDir() {
  const dir = await mkdtemp(path.join(tmpdir(), 'fc-data-'));
  await mkdir(path.join(dir, 'draws')); await mkdir(path.join(dir, 'results'));
  const names = ['Ana Uno', 'Bo Due', 'Cy Tre', 'Di Quattro', 'Ed Cinque', 'Fa Sei', 'Gi Sette', 'Hu Otto'];
  await writeFile(path.join(dir, 'ranking.json'), JSON.stringify({ players: names.map((name, i) => ({ name, country: 'ITA', rank: 100 + i * 50 })) }));
  await writeFile(path.join(dir, 'draws', '2026-12-28.json'), JSON.stringify({ tournaments: [{
    id: 'nonthaburi-1', name: 'Nonthaburi 1', location: 'Thailandia',
    draw: [{ name: 'Ana Uno', seed: 1 }, { name: 'Bo Due' }, { name: 'Cy Tre', seed: 2 }, { name: 'BYE' }, { name: 'Di Quattro', seed: 'Q' }, { name: 'Ed Cinque', seed: 3 }, { name: 'Fa Sei' }, { name: 'Gi Sette', seed: 4 }],
  }] }));
  await writeFile(path.join(dir, 'results', '2026-12-28.json'), JSON.stringify({ tournaments: [
    { id: 'nonthaburi-1', winner: 'Bo Due', finalist: 'Ana Uno', semifinalists: ['Cy Tre', 'Fa Sei'] }] }));
  return dir;
}

test('slug: accenti e spazi', () => assert.equal(slug('Raúl Brancaccio'), 'raul-brancaccio'));

test('provider manuale: ranking, tabellone con teste di serie, risultati e punti underdog', async () => {
  const provider = createManualProvider({ dir: await dataDir() });
  const t = await makeCore({ provider, startAt: romeToUtc('2026-12-28', 9, 0) });
  const r = await t.core.importRanking({ asWeek: '2026-12-28' });
  assert.equal(r.players, 8);
  await t.core.importDraws('2026-12-28');
  const opts = await t.core.pickOptions({ weekStart: '2026-12-28' });
  const tr = opts[0];
  assert.equal(tr.seedsKnown, true);
  assert.equal(tr.participants.length, 7); // BYE escluso
  assert.deepEqual(tr.participants.slice(0, 4).map((p) => p.seed), [1, 2, 3, 4]);
  await t.core.importResults('2026-12-28');
  const res = await t.db.all('SELECT player_id, reached FROM tournament_results ORDER BY reached');
  assert.deepEqual(Object.fromEntries(res.map((x) => [x.player_id, x.reached])), { 'bo-due': 'winner', 'ana-uno': 'finalist', 'cy-tre': 'semifinalist', 'fa-sei': 'semifinalist' });
});

test('provider manuale: risultati mancanti o incompleti non chiudono il torneo', async () => {
  const dir = await dataDir();
  await writeFile(path.join(dir, 'results', '2026-12-28.json'), JSON.stringify({ tournaments: [{ id: 'nonthaburi-1', winner: 'Bo Due', finalist: 'Ana Uno', semifinalists: ['Cy Tre'] }] }));
  const t = await makeCore({ provider: createManualProvider({ dir }), startAt: romeToUtc('2026-12-28', 9, 0) });
  await t.core.importRanking({ asWeek: '2026-12-28' });
  await t.core.importDraws('2026-12-28');
  await t.core.importResults('2026-12-28');
  assert.equal((await t.db.get('SELECT status FROM tournaments')).status, 'in_progress');
});

test('provider manuale: riusa gli id dei giocatori gia\' presenti (stesso nome)', async () => {
  const t = await makeCore({ provider: createManualProvider({ dir: await dataDir() }), startAt: romeToUtc('2026-12-28', 9, 0) });
  await t.db.run('INSERT INTO players (id, name, country) VALUES (?, ?, ?)', ['12345', 'Ana Uno', 'ITA']);
  await t.core.importRanking({ asWeek: '2026-12-28' });
  await t.core.importDraws('2026-12-28');
  await t.core.importResults('2026-12-28');
  assert.equal((await t.db.get("SELECT COUNT(*) AS n FROM players WHERE name = 'Ana Uno'")).n, 1);
  assert.equal((await t.db.get("SELECT reached FROM tournament_results WHERE player_id = '12345'")).reached, 'finalist');
  assert.equal((await t.db.get("SELECT pos FROM rankings WHERE player_id = '12345'")).pos, 100);
});
