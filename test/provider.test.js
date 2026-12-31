import test from 'node:test';
import assert from 'node:assert/strict';
import { makeCore } from './helpers.js';
import { createMockProvider } from '../src/providers/mock.js';
import { createManualProvider } from '../src/providers/manual.js';
import { romeToUtc } from '../src/time.js';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

test('passaggio da dati finti a dati reali: elimina i dati demo, mai il contrario', async () => {
  const h = await makeCore({ provider: createMockProvider() });
  h.at('2026-11-16', 12, 30);
  await h.core.runJob('ranking', '2026-11-16');
  await h.core.register({ telegramId: '1', teamName: 'Prova', captainId: 'p300' });
  assert.deepEqual(await h.core.reconcileProvider(), { purged: false }); // mock su mock: ok, scrive il marcatore
  // ora il provider diventa reale
  const real = { name: 'manual', fetchRankingPage: async () => ({ players: [], hasMore: false }), fetchWeekDraws: async () => [], fetchWeekResults: async () => [] };
  const { createCore } = await import('../src/core.js');
  const core2 = createCore({ db: h.db, provider: real, bot: { sendMessage: async () => true, notifyAdmins: async () => {} }, clock: () => romeToUtc('2026-11-18', 15), config: {} });
  assert.deepEqual(await core2.reconcileProvider(), { purged: true });
  assert.equal((await h.db.get('SELECT COUNT(*) AS n FROM players')).n, 0);
  assert.equal((await h.db.get('SELECT COUNT(*) AS n FROM users')).n, 0);
  // ritorno a mock con dati reali in archivio: non cancella nulla
  await h.db.run(`INSERT INTO players (id, name) VALUES ('777', 'Reale')`);
  const core3 = createCore({ db: h.db, provider: createMockProvider(), bot: { sendMessage: async () => true, notifyAdmins: async () => {} }, clock: () => romeToUtc('2026-11-18', 15), config: {} });
  const w = console.warn; console.warn = () => {};
  const r = await core3.reconcileProvider(); console.warn = w;
  assert.equal(r.warning, true);
  assert.equal((await h.db.get('SELECT COUNT(*) AS n FROM players')).n, 1);
});

test('pulizia dati finti anche se il marcatore dice "reale" (vecchio container che rigenera dati demo)', async () => {
  const h = await makeCore({ provider: createMockProvider() });
  h.at('2026-11-16', 12, 30);
  await h.core.runJob('ranking', '2026-11-16');
  await h.db.run(`INSERT INTO meta (k, v) VALUES ('data_provider', 'manual')`); // marcatore gia' passato a "reale"
  const real = { name: 'manual', fetchRankingPage: async () => ({ players: [], hasMore: false }), fetchWeekDraws: async () => [], fetchWeekResults: async () => [] };
  const { createCore } = await import('../src/core.js');
  const core2 = createCore({ db: h.db, provider: real, bot: { sendMessage: async () => true, notifyAdmins: async () => {} }, clock: () => romeToUtc('2026-11-18', 15), config: {} });
  assert.deepEqual(await core2.reconcileProvider(), { purged: true });
  assert.equal((await h.db.get('SELECT COUNT(*) AS n FROM players')).n, 0);
  assert.deepEqual(await core2.reconcileProvider(), { purged: false }); // seconda volta: niente da pulire
});

test('partecipanti: teste di serie in ordine, poi gli altri, poi WC, poi Q/LL', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fc-ord-'));
  await mkdir(path.join(dir, 'draws'));
  const P = (name, seed) => ({ name, seed });
  await writeFile(path.join(dir, 'draws', '2026-11-23.json'), JSON.stringify({ tournaments: [{ id: 't9', name: 'Test', draw: [
    P('P1', 2), P('P101'), P('P2', 1), P('P102'), P('P3', 'Q'), P('P103'), P('P4', 'WC'), P('P104'), P('P5', 'LL'), P('P105'), P('P6'), P('P106'),
  ] }] }));
  const { core, at } = await makeCore({ provider: createManualProvider({ dir }) });
  at('2026-11-23', 10);
  await core.importDraws('2026-11-23');
  const t = (await core.inProgressTournaments()).tournaments.find((x) => x.id === 't9');
  const names = t.participants.map((p) => p.name);
  const firstOf = (n) => names.indexOf(n);
  assert.deepEqual(names.slice(0, 2), ['P2', 'P1']);                         // teste di serie 1, 2
  assert.ok(firstOf('P6') < firstOf('P4'));                                  // senza codice prima delle WC
  assert.ok(firstOf('P4') < firstOf('P3') && firstOf('P4') < firstOf('P5')); // WC prima di Q/LL
  assert.ok(firstOf('P106') < firstOf('P4'));
});
