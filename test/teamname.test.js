import test from 'node:test';
import assert from 'node:assert/strict';
import { makeCore } from './helpers.js';

test('nome squadra: default Telegram, modifica una sola volta, poi non viene più sovrascritto', async () => {
  const h = await makeCore();
  const { core } = h;
  h.at('2026-11-16', 12, 30);
  assert.equal((await core.runJob('ranking', '2026-11-16')).ok, true);
  h.at('2026-11-22', 9, 0);
  assert.equal((await core.runJob('draws', '2026-11-23')).ok, true);
  h.at('2026-11-23', 10, 0);
  const u = await core.register({ telegramId: '1', teamName: 'alice_tg', captainId: 'p300' });
  assert.equal((await core.getState(u)).user.teamNameEdited, false);

  await core.touchTeamName(u, 'alice_nuovo_username'); // il default segue Telegram finché non si personalizza
  assert.equal(u.team_name, 'alice_nuovo_username');

  await assert.rejects(core.renameTeam(u, 'x'), /2 e 30/);
  await assert.rejects(core.renameTeam(u, 'a'.repeat(31)), /2 e 30/);
  await assert.rejects(core.renameTeam(u, 'alice_nuovo_username'), /diverso/);

  await core.renameTeam(u, '  I   Bueno <b>  ');
  assert.equal(u.team_name, 'I Bueno b');
  const st = await core.getState(await core.findUser('1'));
  assert.equal(st.user.teamName, 'I Bueno b');
  assert.equal(st.user.teamNameEdited, true);

  await assert.rejects(core.renameTeam(u, 'Altro nome'), /già modificato/);
  await core.touchTeamName(u, 'cambio_telegram'); // non sovrascrive più il nome scelto
  assert.equal((await core.findUser('1')).team_name, 'I Bueno b');
});
