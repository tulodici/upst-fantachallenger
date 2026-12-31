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

import { validateDraws, validateResults } from '../src/validate.js';
import { syncManualData } from '../src/syncData.js';

const mk = (n, seed) => Array.from({ length: n }, (_, i) => ({ name: `Gioc ${i}`, country: 'ITA', seed: i < seed ? i + 1 : null }));

test('controlli: tabellone valido, teste di serie mancanti o duplicate, nomi ripetuti', () => {
  assert.deepEqual(validateDraws({ tournaments: [{ id: 'a', name: 'A', draw: mk(32, 8) }] }).errors, []);
  assert.match(validateDraws({ tournaments: [{ id: 'a', name: 'A', draw: mk(32, 0) }] }).errors[0], /nessuna testa di serie/);
  const dup = mk(32, 8); dup[9].seed = 3;
  assert.match(validateDraws({ tournaments: [{ id: 'a', name: 'A', draw: dup }] }).errors.join(), /duplicate/);
  const same = mk(32, 8); same[20].name = same[2].name;
  assert.match(validateDraws({ tournaments: [{ id: 'a', name: 'A', draw: same }] }).errors.join(), /ripetuti/);
  assert.match(validateDraws({ tournaments: [{ id: 'a', name: 'A', draw: mk(31, 8) }] }).errors.join(), /posti/);
});

test('controlli: risultati con nomi fuori dal tabellone o ripetuti', () => {
  const draws = new Map([['a', new Set(['ana', 'bo', 'cy', 'di'])]]);
  const ok = { tournaments: [{ id: 'a', winner: 'Ana', finalist: 'Bo', semifinalists: ['Cy', 'Di'] }] };
  assert.deepEqual(validateResults(ok, draws).errors, []);
  assert.match(validateResults({ tournaments: [{ id: 'a', winner: 'Ana', finalist: 'Bo', semifinalists: ['Cy', 'Zed'] }] }, draws).errors.join(), /non è nel tabellone/);
  assert.match(validateResults({ tournaments: [{ id: 'a', winner: 'Ana', finalist: 'Ana', semifinalists: ['Cy', 'Di'] }] }, draws).errors.join(), /diversi/);
});

test('sync: dati non validi (ranking corto, tabellone da 8 posti) vengono bloccati e segnalati', async () => {
  const dir = await dataDir();
  const t = await makeCore({ provider: createManualProvider({ dir }), startAt: romeToUtc('2026-12-28', 9, 0) });
  const bot = { notifyAdmins: async (x) => t.sent.push({ admin: true, text: x }) };
  const r = (await syncManualData({ core: t.core, db: t.db, bot, dir })).join('\n');
  assert.match(r, /Ranking NON importato/);
  assert.match(r, /Tabelloni 2026-12-28 NON importati/);
  assert.equal((await t.db.get('SELECT COUNT(*) AS n FROM tournaments')).n, 0);
  assert.ok(t.sent.some((m) => m.admin && /Dati aggiornati/.test(m.text)));
});

test('sync: dati validi importati una sola volta, con riepilogo agli admin', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fc-ok-'));
  await mkdir(path.join(dir, 'draws'));
  const names = Array.from({ length: 900 }, (_, i) => `Gioc Num${i}`);
  await writeFile(path.join(dir, 'ranking.json'), JSON.stringify({ asOf: '2026-12-28', players: names.map((name, i) => ({ name, country: 'ITA', rank: i + 1 })) }));
  const draw = names.slice(300, 332).map((name, i) => ({ name, country: 'ITA', seed: i < 8 ? i + 1 : i === 31 ? 'Q' : null }));
  await writeFile(path.join(dir, 'draws', '2026-12-28.json'), JSON.stringify({ tournaments: [{ id: 'canberra', name: 'Canberra', draw }] }));
  const t = await makeCore({ provider: createManualProvider({ dir }), startAt: romeToUtc('2026-12-28', 9, 0) });
  const bot = { notifyAdmins: async (x) => t.sent.push({ admin: true, text: x }) };
  const r1 = (await syncManualData({ core: t.core, db: t.db, bot, dir })).join('\n');
  assert.match(r1, /Ranking importato: 900/);
  assert.match(r1, /Canberra: 32 giocatori, 8 teste di serie, 1 qualificati/);
  assert.equal((await t.db.get('SELECT COUNT(*) AS n FROM tournaments')).n, 1);
  assert.equal((await syncManualData({ core: t.core, db: t.db, bot, dir })).length, 0);
});

test('resetSeason: elimina squadre e tornei ma conserva giocatori e ranking', async () => {
  const t = await makeCore({ provider: createManualProvider({ dir: await dataDir() }), startAt: romeToUtc('2026-12-28', 9, 0) });
  await t.core.importRanking({ asWeek: '2026-12-28' });
  await t.core.importDraws('2026-12-28');
  await t.db.run("INSERT INTO meta (k, v) VALUES ('manual:draws:2026-12-28', 'x')");
  const r = await t.core.resetSeason('admin');
  assert.equal(r.tournaments, 1);
  for (const table of ['tournaments', 'draw_entries', 'tournament_brackets', 'users']) assert.equal((await t.db.get(`SELECT COUNT(*) AS n FROM ${table}`)).n, 0, table);
  assert.equal((await t.db.get('SELECT COUNT(*) AS n FROM players')).n, 8);
  assert.equal((await t.db.get('SELECT COUNT(*) AS n FROM rankings')).n, 8);
  assert.equal((await t.db.get("SELECT COUNT(*) AS n FROM meta WHERE k LIKE 'manual:%'")).n, 0);
});

test('calendario senza tabelloni: i tornei compaiono "in programma" e il tabellone vero li sostituisce', async () => {
  const dir = await dataDir();
  await writeFile(path.join(dir, 'draws', '2027-01-04.json'), JSON.stringify({ tournaments: [{ id: 'canberra', name: 'Canberra', location: 'Australia', draw: [] }] }));
  assert.deepEqual(validateDraws({ tournaments: [{ id: 'canberra', name: 'Canberra', draw: [] }] }).errors, []);
  const t = await makeCore({ provider: createManualProvider({ dir }), startAt: romeToUtc('2026-12-31', 22, 0) });
  await t.core.importRanking({ asWeek: '2026-12-28' });
  await t.core.importDraws('2027-01-04');
  const next = await t.core.nextWeekTournaments();
  assert.equal(next.weekStart, '2027-01-04');
  assert.equal(next.tournaments[0].status, 'scheduled');
  assert.equal(next.tournaments[0].participants.length, 0);
});

test('ritiro: chi aveva scelto un giocatore uscito dal tabellone viene avvisato', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fc-wd-'));
  await mkdir(path.join(dir, 'draws'));
  const names = Array.from({ length: 900 }, (_, i) => `Gioc Num${i}`);
  await writeFile(path.join(dir, 'ranking.json'), JSON.stringify({ asOf: 'x', players: names.map((name, i) => ({ name, country: 'ITA', rank: i + 1 })) }));
  const mk = (from, skip) => names.slice(from, from + 33).filter((n) => n !== skip).slice(0, 32).map((name, i) => ({ name, country: 'ITA', seed: i < 8 ? i + 1 : null }));
  const put = (draw) => writeFile(path.join(dir, 'draws', '2027-01-04.json'), JSON.stringify({ tournaments: [{ id: 't1', name: 'Canberra', draw }] }));
  await put(mk(100));
  const t = await makeCore({ provider: createManualProvider({ dir }), startAt: romeToUtc('2027-01-04', 10, 0) });
  const msgs = [];
  const bot = { notifyAdmins: async (x) => t.sent.push({ admin: true, text: x }), sendMessage: async (id, text) => { msgs.push({ id, text }); return true; } };
  await syncManualData({ core: t.core, db: t.db, bot, dir });
  await t.core.importRanking({ asWeek: '2026-12-28' }); // riferimento della settimana precedente (RT-06)
  const id = async (n) => (await t.db.get('SELECT id FROM players WHERE name = ?', [n])).id;
  await t.core.register({ telegramId: '55', teamName: 'Team', captainId: await id('Gioc Num300') });
  const user = await t.core.findUser('55');
  await t.core.saveRoster(user, [await id('Gioc Num120')]);
  await put(mk(100, 'Gioc Num120'));
  const rep = (await syncManualData({ core: t.core, db: t.db, bot, dir })).join('\n');
  assert.match(rep, /1 scelte da correggere/);
  assert.equal(msgs.length, 1);
  assert.match(msgs[0].text, /Gioc Num120 non è più nel tabellone di Canberra/);
});

test('datacheck: avvisa solo se mancano tabelloni o risultati', async () => {
  const t = await makeCore({ provider: createManualProvider({ dir: await dataDir() }), startAt: romeToUtc('2026-12-28', 9, 0) });
  await t.core.importRanking({ asWeek: '2026-12-28' });
  await t.db.run("INSERT INTO tournaments (id, name, week_start, status, updated_at) VALUES ('v','Vuoto','2027-01-04','scheduled','x')");
  assert.equal((await t.core.runJob('datacheck', 'draws:2027-01-04', { force: true })).out.missing, 1);
  assert.ok(t.sent.some((m) => /senza tabellone/.test(m.text) && /Vuoto/.test(m.text)));
  t.sent.length = 0;
  await t.core.importDraws('2026-12-28');
  assert.equal((await t.core.runJob('datacheck', 'draws:2026-12-28', { force: true })).out.missing, 0);
  assert.equal(t.sent.length, 0);
  assert.equal((await t.core.runJob('datacheck', 'results:2026-12-28', { force: true })).out.missing, 1); // torneo non concluso
});

test('nomi: "Soon-Woo Kwon" e "Soonwoo Kwon" sono lo stesso giocatore', async () => {
  const dir = await dataDir();
  await writeFile(path.join(dir, 'ranking.json'), JSON.stringify({ players: [{ name: 'Soonwoo Kwon', country: 'KOR', rank: 140 }] }));
  await writeFile(path.join(dir, 'draws', '2026-12-28.json'), JSON.stringify({ tournaments: [{ id: 'a', name: 'A', draw: [{ name: 'Soon-Woo Kwon', seed: 1 }, { name: 'Zed' }] }] }));
  const t = await makeCore({ provider: createManualProvider({ dir }), startAt: romeToUtc('2026-12-28', 9, 0) });
  await t.core.importRanking({ asWeek: '2026-12-28' });
  await t.core.importDraws('2026-12-28');
  assert.equal((await t.db.get("SELECT COUNT(*) AS n FROM players WHERE name LIKE '%Kwon%'")).n, 1);
});

test('server: nessun accesso a file fuori da public/ e shared/; senza chiave API non si usa il provider finto', async () => {
  const { createApp, loadConfig } = await import('../src/server.js');
  assert.equal(loadConfig({ BOT_TOKEN: '1:T' }).mockApi, false);
  const app = await createApp({ ...loadConfig({ BOT_TOKEN: '1:T', PORT: '0' }), port: 0 }, { noScheduler: true, noSync: true });
  const port = await app.start();
  try {
    for (const u of ['/shared/..%2fpackage.json', '/shared/..%2fsrc%2fdb.js', '/..%2fpackage.json', '/%2e%2e/package.json']) {
      const r = await fetch(`http://127.0.0.1:${port}${u}`);
      assert.notEqual(r.status, 200, u);
    }
    assert.equal((await fetch(`http://127.0.0.1:${port}/shared/rules.js`)).status, 200);
    assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 200);
  } finally { await app.stop(); }
});

test('sync: un JSON malformato non blocca gli altri file', async () => {
  const fs = await import('node:fs/promises'); const os = await import('node:os'); const path = await import('node:path');
  const { syncManualData } = await import('../src/syncData.js');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fc-'));
  await fs.mkdir(path.join(dir, 'draws'));
  await fs.writeFile(path.join(dir, 'ranking.json'), '{ rotto');
  await fs.writeFile(path.join(dir, 'draws', '2027-01-04.json'), '{"tournaments": []}');
  const msgs = [];
  const r = await syncManualData({ core: { importDraws: async () => ({ tournaments: 0 }), importRanking: async () => ({}), defaultKey: () => 'x' }, db: { get: async () => null, run: async () => ({}) }, bot: { notifyAdmins: async (m) => msgs.push(m) }, dir });
  assert.ok(r.some((l) => /ranking\.json: JSON non valido/.test(l)));
  assert.ok(r.some((l) => /Tabelloni 2027-01-04/.test(l)));
});

test('nomi: suggerimenti per ordine invertito, nome abbreviato e refusi; nessun falso allarme sugli esordienti', async () => {
  const { suggest } = await import('../src/names.js');
  const rk = [{ name: 'Yi Zhou', rank: 300 }, { name: 'Mackenzie McDonald', rank: 272 }, { name: 'Dmitry Popko', rank: 250 }, { name: 'Luca Nardi', rank: 120 }];
  assert.equal(suggest('Zhou Yi', rk).name, 'Yi Zhou');
  assert.equal(suggest('Mac McDonald', rk).name, 'Mackenzie McDonald');
  assert.equal(suggest('Dmitri Popko', rk).name, 'Dmitry Popko');
  assert.equal(suggest('Luca Napolitano', rk), null);
  assert.equal(suggest('Marco Rossi', rk), null);
});

test('nomi: variante non risolta blocca il tabellone; alias e conferma la sbloccano', async () => {
  const { validateDraws } = await import('../src/validate.js');
  const { applyAliases, loadAliases } = await import('../src/names.js');
  const ranking = [{ name: 'Mackenzie McDonald', rank: 272 }, { name: 'Ana Uno', rank: 100 }];
  const draw = () => ({ tournaments: [{ id: 'a', name: 'A', draw: [...Array.from({ length: 30 }, (_, i) => ({ name: `Gioc ${i}`, country: 'ITA', seed: i < 8 ? i + 1 : null })), { name: 'Mac McDonald', country: 'USA' }, { name: 'Ana Uno', country: 'ITA' }] }] });
  const blocked = validateDraws(draw(), ranking);
  assert.match(blocked.errors.join(), /Mac McDonald.*somiglia a "Mackenzie McDonald".*272/);
  const dir = await mkdtemp(path.join(tmpdir(), 'fc-al-'));
  await writeFile(path.join(dir, 'aliases.json'), JSON.stringify({ 'Mac McDonald': 'Mackenzie McDonald' }));
  const al = await loadAliases(dir);
  assert.deepEqual(validateDraws(applyAliases(draw(), al.canon), ranking, al.confirmed).errors.filter((e) => /McDonald/.test(e)), []);
  await writeFile(path.join(dir, 'aliases.json'), JSON.stringify({ 'Mac McDonald': 'Mac McDonald' }));
  const al2 = await loadAliases(dir);
  assert.deepEqual(validateDraws(draw(), ranking, al2.confirmed).errors.filter((e) => /McDonald/.test(e)), []);
});

test('nomi: risultato con nome scritto male segnala il giocatore del tabellone', async () => {
  const { validateResults } = await import('../src/validate.js');
  const draws = new Map([['a', new Set(['yizhou', 'bo', 'cy', 'di'])]]);
  const names = new Map([['a', ['Yi Zhou', 'Bo', 'Cy', 'Di']]]);
  const r = validateResults({ tournaments: [{ id: 'a', winner: 'Zhou Yi', finalist: 'Bo', semifinalists: ['Cy', 'Di'] }] }, draws, names);
  assert.match(r.errors.join(), /Zhou Yi non è nel tabellone \(forse "Yi Zhou"/);
});
