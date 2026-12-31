import {
  POOL_SIZE, CAPTAIN_MAX_POS, CAPTAIN_WEEKS, isCaptainEligible, validatePicks, pointsFor, withPositions,
} from '../shared/rules.js';
import { nameKey } from './providers/manual.js';
import { addDays, dayOfWeekOf, mondayOf, romeParts, romeToUtc, windowOf, windowState } from './time.js';
import { QuotaExhaustedError } from './apiClient.js';
import { buildXlsx, colName, STYLE } from './xlsx.js';

export class AppError extends Error {
  constructor(code, message, status = 400, extra = {}) {
    super(message);
    this.code = code;
    this.status = status;
    this.extra = extra;
  }
}

const MAX_JOB_ATTEMPTS = 3;

export function createCore({ db, provider, api, bot, clock, config = {} }) {
  const allowCaptainInRoster = Boolean(config.allowCaptainInRoster);
  const iso = () => clock().toISOString();

  const audit = (actor, action, details) =>
    db.run('INSERT INTO audit_log (created_at, actor, action, details) VALUES (?, ?, ?, ?)', [
      iso(), String(actor), action, details === undefined ? null : JSON.stringify(details),
    ]);

  // ---------------------------------------------------------------- contesto temporale / ranking

  async function context(now = clock()) {
    const w = { ...windowState(now) };
    // Solo per collaudo (TEST_WINDOW_OPEN=1): finestra sempre aperta sulla settimana corrente. Da togliere prima del lancio.
    if (config.testWindowOpen) { w.open = true; w.closes = new Date(now.getTime() + 3600e3); }
    const ref = await db.get('SELECT MAX(week_start) AS w FROM rankings WHERE week_start < ?', [w.weekStart]);
    const refWeek = ref?.w ?? null;
    const nextOpens = now < w.opens ? w.opens : w.open ? null : windowOf(addDays(w.weekStart, 7)).opens;
    return { now, weekStart: w.weekStart, open: w.open, opens: w.opens, closes: w.closes, refWeek, nextOpens };
  }

  const windowPayload = (ctx) => ({
    open: ctx.open,
    opens: ctx.opens.toISOString(),
    closes: ctx.closes.toISOString(),
    nextOpens: ctx.nextOpens?.toISOString() ?? null,
  });

  /** RL-12: posizione di riferimento = ranking della settimana precedente. */
  async function refPositions(ctx, ids) {
    const map = new Map();
    if (!ctx.refWeek || ids.length === 0) return map;
    const rows = await db.all(
      `SELECT player_id, pos FROM rankings WHERE week_start = ? AND player_id IN (${ids.map(() => '?').join(',')})`,
      [ctx.refWeek, ...ids],
    );
    for (const r of rows) map.set(r.player_id, r.pos);
    return map;
  }

  // ---------------------------------------------------------------- lista giocatori (My Team)

  /** Lista del solo capitano (201-1000). La rosa settimanale si sceglie dai partecipanti ai tornei: vedi pickOptions. */
  async function listPlayers(ctx) {
    if (!ctx.refWeek) return [];
    return db.all(
      `SELECT p.id, p.name, p.country, r.pos
         FROM rankings r JOIN players p ON p.id = r.player_id
        WHERE r.week_start = ? AND r.pos BETWEEN ? AND ?
        ORDER BY r.pos`,
      [ctx.refWeek, 201, CAPTAIN_MAX_POS],
    );
  }

  /** Tornei della settimana di gioco con i partecipanti selezionabili (1 scelta per torneo). */
  async function pickOptions(ctx) {
    const ts = await tournamentsWithPeople(`week_start = ? AND status <> 'cancelled'`, [ctx.weekStart]);
    await attachParticipants(ts);
    return ts.map((t) => ({ id: t.id, name: t.name, location: t.location, seedsKnown: t.seedsKnown, participants: t.participants }));
  }

  // ---------------------------------------------------------------- utenti

  async function findUser(telegramId) {
    return db.get('SELECT * FROM users WHERE telegram_id = ?', [String(telegramId)]);
  }

  async function touchTeamName(user, teamName) {
    if (user && user.team_name !== teamName) {
      await db.run('UPDATE users SET team_name = ? WHERE id = ?', [teamName, user.id]);
      user.team_name = teamName;
    }
  }


  // ---------------------------------------------------------------- mandati del Capitano (12 settimane)

  const termEnd = (start) => addDays(start, CAPTAIN_WEEKS * 7); // primo lunedi' DOPO l'ultima settimana valida

  /** Ogni utente ha almeno un mandato (iscrizione); utenti creati in altro modo (demo, vecchi dati) vengono allineati. */
  async function ensureTerms() {
    await db.run(`INSERT INTO captain_terms (user_id, player_id, start_week)
                  SELECT id, captain_id, reg_week FROM users WHERE id NOT IN (SELECT user_id FROM captain_terms)`);
  }
  async function loadTerms() {
    await ensureTerms();
    const map = new Map();
    for (const r of await db.all('SELECT user_id, player_id, start_week FROM captain_terms ORDER BY start_week')) {
      if (!map.has(r.user_id)) map.set(r.user_id, []);
      map.get(r.user_id).push(r);
    }
    return map;
  }
  /** Capitano in carica nella settimana `week` (null se nessun mandato la copre). */
  const captainAt = (terms, week) => (terms ?? []).find((t) => t.start_week <= week && week < termEnd(t.start_week))?.player_id ?? null;

  async function register({ telegramId, teamName, captainId }) {
    if (await findUser(telegramId)) throw new AppError('ALREADY_REGISTERED', 'Sei già iscritto', 409);
    const ctx = await context();
    const pos = (await refPositions(ctx, [captainId])).get(captainId);
    if (!isCaptainEligible(pos)) {
      throw new AppError('CAPTAIN_NOT_ELIGIBLE', 'Il capitano deve essere tra la 201ª e la 1000ª posizione del ranking', 422);
    }
    const now = clock();
    try {
      await db.run(
        'INSERT INTO users (telegram_id, team_name, captain_id, reg_week, registered_at) VALUES (?, ?, ?, ?, ?)',
        [String(telegramId), teamName, captainId, mondayOf(now), now.toISOString()],
      );
    } catch (e) {
      if (await findUser(telegramId)) throw new AppError('ALREADY_REGISTERED', 'Sei già iscritto', 409);
      throw e;
    }
    await ensureTerms();
    return findUser(telegramId);
  }

  /** Alla scadenza delle 12 settimane l'utente sceglie il nuovo Capitano (anche lo stesso). Vale dalla settimana in corso se la finestra e' aperta, altrimenti dalla prossima. */
  async function changeCaptain(user, captainId) {
    const terms = (await loadTerms()).get(user.id) ?? [];
    const ctx = await context();
    const last = terms[terms.length - 1];
    if (last && termEnd(last.start_week) > ctx.weekStart) throw new AppError('CAPTAIN_ACTIVE', 'Il tuo Capitano è ancora in carica', 409);
    const pos = (await refPositions(ctx, [captainId])).get(captainId);
    if (!isCaptainEligible(pos)) throw new AppError('CAPTAIN_NOT_ELIGIBLE', 'Il capitano deve essere tra la 201ª e la 1000ª posizione del ranking', 422);
    const start = ctx.open ? ctx.weekStart : addDays(ctx.weekStart, 7);
    if (start === ctx.weekStart && (await currentRoster(user, ctx)).ids.includes(captainId)) {
      throw new AppError('CAPTAIN_IN_ROSTER', 'Questo giocatore è già nella tua rosa: toglilo prima dalla rosa', 422);
    }
    await db.tx(async (t) => {
      await t.run('INSERT INTO captain_terms (user_id, player_id, start_week) VALUES (?, ?, ?)', [user.id, captainId, start]);
      await t.run('UPDATE users SET captain_id = ? WHERE id = ?', [captainId, user.id]);
    });
    await audit(String(user.telegram_id), 'captain:change', { captainId, start });
    await recomputePoints();
    return findUser(user.telegram_id);
  }

  // ---------------------------------------------------------------- rosa

  async function currentRoster(user, ctx) {
    const row = await db.get('SELECT * FROM rosters WHERE user_id = ? AND week_start = ?', [user.id, ctx.weekStart]);
    const ids = row ? JSON.parse(row.player_ids) : [];
    if (ids.length === 0) return { ids, players: [], status: row?.status ?? null };
    const options = await pickOptions(ctx);
    const where = new Map(); // playerId -> { tournament, participant }
    for (const t of options) for (const p of t.participants) if (!where.has(p.playerId)) where.set(p.playerId, { t, p });
    const pos = await refPositions(ctx, ids);
    const known = await db.all(`SELECT id, name, country FROM players WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
    const byId = new Map(known.map((x) => [x.id, x]));
    const players = ids.map((id) => {
      const w = where.get(id);
      const base = byId.get(id) ?? { id, name: w?.p.name ?? `Giocatore ${id}`, country: w?.p.country ?? null };
      return { ...base, pos: pos.get(id) ?? null, tournamentId: w?.t.id ?? null, tournament: w?.t.name ?? null, seed: w?.p.seed ?? null, entry: w?.p.entry ?? null, underdog: Boolean(w?.t.seedsKnown && w.p.seed == null) };
    });
    return { ids, players, status: row.status };
  }

  async function saveRoster(user, playerIds) {
    await ensureSnapshots(); // chiude eventuali finestre scadute prima di ogni scrittura
    const ctx = await context();
    if (!Array.isArray(playerIds) || playerIds.some((x) => typeof x !== 'string')) {
      throw new AppError('BAD_REQUEST', 'Elenco giocatori non valido');
    }
    if (!ctx.open) throw new AppError('WINDOW_CLOSED', 'La finestra di selezione è chiusa', 423, { window: windowPayload(ctx) });
    // Un solo giocatore per torneo, scelto tra i partecipanti (nessun vincolo di classifica sui giocatori della rosa).
    const options = await pickOptions(ctx);
    const v = validatePicks(playerIds, {
      tournaments: options.map((t) => ({ id: t.id, playerIds: t.participants.map((p) => p.playerId) })),
      captainId: user.captain_id, allowCaptainInRoster,
    });
    if (!v.ok) throw new AppError('INVALID_ROSTER', v.errors[0].message, 422, { errors: v.errors });
    // RT-16: controllo del timestamp lato server immediatamente prima della scrittura.
    if (clock() >= ctx.closes) throw new AppError('WINDOW_CLOSED', 'La finestra di selezione è chiusa', 423);
    await db.run(
      `INSERT INTO rosters (user_id, week_start, player_ids, status, updated_at) VALUES (?, ?, ?, 'draft', ?)
       ON CONFLICT (user_id, week_start) DO UPDATE SET player_ids = excluded.player_ids, updated_at = excluded.updated_at
       WHERE rosters.status = 'draft'`,
      [user.id, ctx.weekStart, JSON.stringify(playerIds), iso()],
    );
    return currentRoster(user, ctx);
  }

  /** RT-14: snapshot immutabile alla chiusura. Idempotente. */
  async function snapshotWeek(weekStart, { force = false } = {}) {
    const { closes } = windowOf(weekStart);
    if (!force && clock() < closes) return { created: false, reason: 'finestra ancora aperta' };
    const exists = await db.get('SELECT week_start FROM snapshot_weeks WHERE week_start = ?', [weekStart]);
    // Una settimana gia' chiusa puo' avere rose ancora in bozza (salvate dopo la chiusura, es. con la finestra di collaudo):
    // vanno comunque congelate, altrimenti i loro punti non arrivano mai in classifica.
    const pending = await db.get(`SELECT COUNT(*) AS n FROM rosters WHERE week_start = ? AND status = 'draft'`, [weekStart]);
    if (exists && !pending.n) return { created: false, reason: 'già presente' };
    const refRow = await db.get('SELECT MAX(week_start) AS w FROM rankings WHERE week_start < ?', [weekStart]);
    let count = 0;
    await db.tx(async (t) => {
      const rosters = await t.all(`SELECT * FROM rosters WHERE week_start = ? AND status = 'draft'`, [weekStart]);
      for (const r of rosters) {
        const ids = JSON.parse(r.player_ids);
        const pos = new Map();
        if (refRow?.w && ids.length) {
          const rows = await t.all(
            `SELECT player_id, pos FROM rankings WHERE week_start = ? AND player_id IN (${ids.map(() => '?').join(',')})`,
            [refRow.w, ...ids],
          );
          rows.forEach((x) => pos.set(x.player_id, x.pos));
        }
        for (const id of ids) {
          await t.run('INSERT INTO roster_snapshots (user_id, week_start, player_id, ref_pos) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING',
            [r.user_id, weekStart, id, pos.get(id) ?? null]);
          count++;
        }
        await t.run(`UPDATE rosters SET status = 'locked' WHERE user_id = ? AND week_start = ?`, [r.user_id, weekStart]);
      }
      await t.run('INSERT INTO snapshot_weeks (week_start, created_at) VALUES (?, ?) ON CONFLICT DO NOTHING', [weekStart, iso()]);
    });
    return { created: true, entries: count };
  }

  /** Chiude (con snapshot) la settimana corrente e quelle passate rimaste aperte, se la finestra e' scaduta. */
  async function ensureSnapshots() {
    const now = clock();
    const w = windowState(now);
    const weeks = new Set((await db.all(`SELECT DISTINCT week_start FROM rosters WHERE status = 'draft' AND week_start < ?`, [w.weekStart])).map((r) => r.week_start));
    if (now >= w.closes) weeks.add(w.weekStart);
    for (const wk of weeks) {
      const r = await snapshotWeek(wk);
      if (r.created) await recomputePoints();
    }
  }

  // ---------------------------------------------------------------- punti (RT-13: ricalcolo completo, idempotente)

  /**
   * Teste di serie dai tabelloni salvati: `isUnderdog(torneo, giocatore)` e' vero se il giocatore e' in tabellone senza
   * numero di testa di serie (anche qualificato, wild card, lucky loser). Senza tabellone salvato non c'e' bonus.
   */
  async function seedInfo() {
    const rows = await db.all('SELECT tournament_id, data FROM tournament_brackets');
    const underdog = new Set();
    for (const r of rows) {
      const seeded = new Set();
      const all = new Set();
      for (const round of JSON.parse(r.data)) for (const m of round.matches) for (const p of [m.p1, m.p2]) {
        if (!p.id) continue;
        all.add(p.id);
        if (p.seed != null) seeded.add(p.id);
      }
      for (const id of all) if (!seeded.has(id)) underdog.add(`${r.tournament_id}|${id}`);
    }
    return { isUnderdog: (tournamentId, playerId) => underdog.has(`${tournamentId}|${playerId}`) };
  }

  async function recomputePoints() {
    const results = await db.all(
      `SELECT tr.tournament_id, tr.player_id, tr.reached, t.week_start
         FROM tournament_results tr JOIN tournaments t ON t.id = tr.tournament_id
        WHERE t.status = 'concluded'`,
    );
    const users = await db.all('SELECT id FROM users');
    const terms = await loadTerms();
    const snaps = await db.all('SELECT user_id, week_start, player_id FROM roster_snapshots');
    const userById = new Map(users.map((u) => [u.id, u]));
    const snapUsers = new Map();
    for (const s of snaps) {
      const k = `${s.week_start}|${s.player_id}`;
      if (!snapUsers.has(k)) snapUsers.set(k, []);
      snapUsers.get(k).push(s.user_id);
    }
    // utenti per cui il giocatore e' il Capitano in carica in una data settimana
    const captainOf = new Map();
    for (const [uid, list] of terms) for (const t of list) {
      if (!captainOf.has(t.player_id)) captainOf.set(t.player_id, []);
      captainOf.get(t.player_id).push({ uid, start: t.start_week });
    }
    const seeds = await seedInfo();
    const rows = [];
    for (const r of results) {
      const captainSet = new Set();
      // RL-07/RL-20: il capitano segna sempre (anche con rosa vuota), x3, per le 12 settimane del suo mandato (dalla settimana d'iscrizione, RL-08).
      for (const c of captainOf.get(r.player_id) ?? []) {
        if (c.start <= r.week_start && r.week_start < termEnd(c.start) && userById.has(c.uid) && !captainSet.has(c.uid)) {
          captainSet.add(c.uid);
          rows.push([c.uid, r.week_start, r.tournament_id, r.player_id, pointsFor(r.reached, true), 1]);
        }
      }
      for (const uid of snapUsers.get(`${r.week_start}|${r.player_id}`) ?? []) {
        if (captainSet.has(uid) || !userById.has(uid)) continue;
        rows.push([uid, r.week_start, r.tournament_id, r.player_id, pointsFor(r.reached, false, seeds.isUnderdog(r.tournament_id, r.player_id)), 0]);
      }
    }
    await db.tx(async (t) => {
      await t.run('DELETE FROM points');
      for (const row of rows) {
        if (row[4] > 0) {
          await t.run('INSERT INTO points (user_id, week_start, tournament_id, player_id, points, is_captain) VALUES (?, ?, ?, ?, ?, ?)', row);
        }
      }
    });
    return { rows: rows.length };
  }

  // ---------------------------------------------------------------- classifica e viste

  async function standings() {
    const rows = await db.all(
      `SELECT u.id, u.team_name AS "teamName", c.name AS "captainName", COALESCE(SUM(p.points), 0) AS points
         FROM users u LEFT JOIN points p ON p.user_id = u.id LEFT JOIN players c ON c.id = u.captain_id
        GROUP BY u.id, u.team_name, c.name
        ORDER BY points DESC, u.team_name ASC, u.id ASC`,
    );
    return withPositions(rows);
  }

  /**
   * Report admin (comando /scelte): cartella XLSX con la stessa struttura del foglio di gioco UPST.
   *  MAIN            una colonna per torneo (raggruppati per settimana), sotto l'esito (SF, SF, F, W) e una riga per squadra
   *                  con totale, capitano e giocatore scelto in ogni torneo.
   *  RANKING         classifica con pari merito.
   *  Detailed_Scores punti di ogni squadra in ogni torneo (scelta con bonus underdog x2 + capitano x3), totale e posizione.
   */
  async function adminPicksReport() {
    const seeds = await seedInfo();
    const terms = await loadTerms();
    const users = await db.all('SELECT id, telegram_id, team_name, captain_id, reg_week FROM users');
    users.sort((x, y) => x.team_name.localeCompare(y.team_name, 'it', { sensitivity: 'base' }) || x.id - y.id);
    const rosters = await db.all('SELECT user_id, week_start, player_ids FROM rosters');
    const tournaments = (await db.all(`SELECT id, name, week_start, status FROM tournaments WHERE status <> 'cancelled'`))
      .sort((x, y) => x.week_start.localeCompare(y.week_start) || x.name.localeCompare(y.name));
    const draws = await db.all('SELECT tournament_id, player_id FROM draw_entries');
    const results = await db.all('SELECT tournament_id, player_id, reached FROM tournament_results');
    const players = new Map((await db.all('SELECT id, name FROM players')).map((q) => [q.id, q.name]));
    const nameOf = (id) => players.get(id) ?? `Giocatore ${id}`;
    const inDraw = new Set(draws.map((d) => `${d.tournament_id}|${d.player_id}`));
    const resultOf = new Map(results.map((r) => [`${r.tournament_id}|${r.player_id}`, r.reached]));
    const byTournament = (id, reached) => results.filter((r) => r.tournament_id === id && r.reached === reached).map((r) => nameOf(r.player_id));

    // Numero di settimana come nel foglio di gioco: la settimana 1 parte dal primo lunedi' dell'anno (16/11/2026 = 46).
    const weekNumber = (d) => {
      const t = Date.parse(`${d}T00:00:00Z`);
      const jan1 = new Date(Date.UTC(Number(d.slice(0, 4)), 0, 1));
      const firstMonday = Date.UTC(jan1.getUTCFullYear(), 0, 1 + ((8 - jan1.getUTCDay()) % 7));
      return Math.floor((t - firstMonday) / (7 * 86400000)) + 1;
    };
    const short = (n) => n.replace(/\s*\bchallenger\b\s*/i, ' ').replace(/\s+/g, ' ').trim() || n;
    // torneo della settimana in cui il giocatore ha un risultato o partecipa
    const locate = (week, playerId) => {
      const ts = tournaments.filter((t) => t.week_start === week);
      return ts.find((t) => resultOf.has(`${t.id}|${playerId}`)) ?? ts.find((t) => inDraw.has(`${t.id}|${playerId}`)) ?? null;
    };

    const FIRST = 3; // colonne A, B, C; i tornei partono da D
    const colOf = new Map(tournaments.map((t, i) => [t.id, FIRST + i]));
    const lastCol = FIRST + Math.max(tournaments.length, 1) - 1;
    const lastLetter = colName(lastCol);
    const START = 8; // prima riga squadre (1-based), come nel foglio di riferimento

    // Punti e scelte per squadra
    const table = users.map((u) => {
      const picks = new Map(); // tournamentId -> playerId
      const pts = new Map(); // tournamentId -> punti
      const medal = new Map(); // tournamentId -> risultato raggiunto dal giocatore scelto (per i colori)
      for (const r of rosters.filter((x) => x.user_id === u.id)) {
        for (const id of JSON.parse(r.player_ids)) {
          const t = locate(r.week_start, id);
          if (!t) continue;
          picks.set(t.id, id);
          const reached = resultOf.get(`${t.id}|${id}`);
          if (reached) medal.set(t.id, reached);
          pts.set(t.id, (pts.get(t.id) ?? 0) + (reached ? pointsFor(reached, false, seeds.isUnderdog(t.id, id)) : 0));
        }
      }
      for (const t of tournaments) { // capitano: dal suo settimana d'iscrizione, anche senza rosa
        const capId = captainAt(terms.get(u.id), t.week_start);
        const reached = capId ? resultOf.get(`${t.id}|${capId}`) : null;
        if (reached) pts.set(t.id, (pts.get(t.id) ?? 0) + pointsFor(reached, true));
      }
      const total = [...pts.values()].reduce((n, x) => n + x, 0);
      return { u, picks, pts, medal, total };
    });
    const ranked = [...table].sort((x, y) => y.total - x.total);
    const posOf = new Map();
    ranked.forEach((x, i) => posOf.set(x.u.id, i > 0 && ranked[i - 1].total === x.total ? posOf.get(ranked[i - 1].u.id) : i + 1));

    const head = (ref) => [
      ['UPST', null, null, ...tournaments.map((t) => ({ v: `WEEK ${weekNumber(t.week_start)}`, s: STYLE.header }))],
      ['FantaChallenger', null, ref, ...tournaments.map((t) => ({ v: short(t.name), s: STYLE.tournament }))],
    ];
    const rowOfUser = (i) => START + i;
    // oro = vincitore, argento = finalista, bronzo = semifinalista; chi non ha punti resta bianco
    const MEDAL = { winner: ['gold', 'goldC'], finalist: ['silver', 'silverC'], semifinalist: ['bronze', 'bronzeC'] };
    const medalStyle = (reached, centered) => STYLE[MEDAL[reached]?.[centered ? 1 : 0] ?? (centered ? 'whiteC' : 'pick')];

    // MAIN
    const main = head({ v: 'Capitano', s: STYLE.header });
    main[0][0] = { v: 'UPST', s: STYLE.bold };
    main[1][0] = { v: 'FantaChallenger', s: STYLE.bold };
    const legend = [['SF', 2, '- Un giocatore per torneo (scelta settimanale)'], ['SF', 2, '- Capitano (verde): 12 settimane, punti x3'], ['F', 5, '- Capitano: fuori dalla top-200 ATP'], ['W', 10, '- [x2] = Underdog (non testa di serie): punti x2']];
    const reachedRows = [['semifinalist', 0], ['semifinalist', 1], ['finalist', 0], ['winner', 0]];
    legend.forEach(([code, points, note], i) => {
      main.push([{ v: code, s: STYLE.center }, { v: points, s: STYLE.center }, note,
        ...tournaments.map((t) => { const who = byTournament(t.id, reachedRows[i][0])[reachedRows[i][1]]; return { v: who ?? '', s: medalStyle(reachedRows[i][0], false) }; })]);
    });
    main.push([]);
    table.forEach(({ u, picks, medal }, i) => {
      const r = rowOfUser(i);
      main.push([
        { v: u.team_name, s: STYLE.bold },
        { v: table[i].total, f: `Detailed_Scores!B${r}`, s: STYLE.center },
        { v: nameOf(u.captain_id), s: STYLE.captain },
        ...tournaments.map((t) => ({ v: picks.has(t.id) ? `${nameOf(picks.get(t.id))}${seeds.isUnderdog(t.id, picks.get(t.id)) ? ' [x2]' : ''}` : '', s: medalStyle(medal.get(t.id), false) })),
      ]);
    });

    // Detailed_Scores
    const detailed = head({ v: 'Rank', s: STYLE.header });
    detailed.forEach((row, ri) => row.forEach((c, ci) => { if (ci >= FIRST) row[ci] = { v: c.v, f: `MAIN!${colName(ci)}${ri + 1}`, s: c.s }; }));
    for (let i = 0; i < 6; i++) detailed.push([]);
    detailed.length = START - 1; // righe 3-7 vuote
    table.forEach(({ u, pts, medal, total }, i) => {
      const r = rowOfUser(i);
      detailed.push([
        { v: u.team_name, f: `MAIN!A${r}`, s: STYLE.bold },
        { v: total, f: `SUM(D${r}:${lastLetter}${r})`, s: STYLE.center },
        { v: posOf.get(u.id), f: `RANK(B${r},$B$${START}:$B$${START + users.length - 1},FALSE)`, s: STYLE.center },
        ...tournaments.map((t) => ({ v: pts.has(t.id) ? pts.get(t.id) : '', s: medalStyle(medal.get(t.id), true) })),
      ]);
    });

    // RANKING
    const ranking = [[{ v: 'RANKING', s: STYLE.bold }], [{ v: 'Pos.', s: STYLE.header }, { v: 'Squadra', s: STYLE.header }, { v: 'Capitano', s: STYLE.header }, { v: 'Punti', s: STYLE.header }]];
    for (const x of ranked) ranking.push([{ v: posOf.get(x.u.id), s: STYLE.center }, { v: x.u.team_name, s: STYLE.bold }, { v: nameOf(x.u.captain_id), s: STYLE.captain }, { v: x.total, s: STYLE.center }]);

    const widths = { 0: 24, 1: 8, 2: 42 };
    for (let i = FIRST; i <= lastCol; i++) widths[i] = 18;
    const xlsx = buildXlsx([
      { name: 'MAIN', rows: main, widths, freeze: { col: FIRST, row: START - 1 } },
      { name: 'RANKING', rows: ranking, widths: { 0: 7, 1: 26, 2: 28, 3: 9 }, freeze: { col: 0, row: 2 } },
      { name: 'Detailed_Scores', rows: detailed, widths: { ...widths, 2: 8 }, freeze: { col: FIRST, row: START - 1 } },
    ]);
    return { rows: users.length, tournaments: tournaments.length, xlsx };
  }

  /** Elimina la squadra di un utente (con scelte, snapshot e punti): per ripetere l'iscrizione da zero durante i collaudi. */
  async function deleteTeam(telegramId) {
    const u = await db.get('SELECT id FROM users WHERE telegram_id = ?', [String(telegramId)]);
    if (!u) return { removed: 0 };
    await db.tx(async (t) => {
      for (const table of ['points', 'roster_snapshots', 'rosters', 'captain_terms']) await t.run(`DELETE FROM ${table} WHERE user_id = ?`, [u.id]);
      await t.run('DELETE FROM users WHERE id = ?', [u.id]);
    });
    await recomputePoints();
    return { removed: 1 };
  }

  /** Lancio: elimina TUTTE le squadre (iscritti, rose, snapshot, punti). Tornei, giocatori, risultati e quota API restano. */
  async function deleteAllTeams(actor) {
    const n = (await db.get('SELECT COUNT(*) AS n FROM users')).n;
    await db.tx(async (t) => {
      for (const table of ['points', 'roster_snapshots', 'rosters', 'captain_terms', 'users']) await t.run(`DELETE FROM ${table}`);
    });
    await audit(actor, 'admin:delete-all-teams', { removed: n });
    return { removed: n };
  }

  /**
   * Lancio: elimina squadre E tutta la stagione di prova (tornei, tabelloni, risultati, snapshot, job).
   * Restano giocatori e ranking. I marcatori dei file dati vengono azzerati: il prossimo avvio reimporta i file validi.
   */
  async function resetSeason(actor) {
    const teams = await deleteAllTeams(actor);
    const before = (await db.get('SELECT COUNT(*) AS n FROM tournaments')).n;
    await db.tx(async (t) => {
      for (const table of ['points', 'roster_snapshots', 'snapshot_weeks', 'rosters', 'captain_terms', 'users', 'tournament_results', 'draw_entries', 'tournament_brackets', 'tournaments', 'job_runs']) await t.run(`DELETE FROM ${table}`);
      await t.run(`DELETE FROM meta WHERE k LIKE 'manual:draws:%' OR k LIKE 'manual:results:%'`);
    });
    await audit(actor, 'admin:reset-season', { teams: teams.removed, tournaments: before });
    return { teams: teams.removed, tournaments: before };
  }

  // ---------------------------------------------------------------- squadre fittizie per il collaudo (/demo)

  const DEMO_PREFIX = 'demo-';
  const DEMO_NAMES = ['Aces Anonimi', 'Rovescio Mancino', 'Net Cord Club', 'Tie-Break Boys', 'Smash Brothers', 'Slice & Dice', 'Serve & Volley', 'Drop Shot Team',
    'Lob Squad', 'Deuce Ladies', 'Terra Rossa FC', 'Match Point', 'Set Up Team', 'Break Point', 'Doppio Fallo', 'Ace Hunters', 'Baseline Heroes', 'Quarti di Nobiltà', 'Challenger Fans', 'Cemento Armato'];

  /** Cancella le squadre fittizie con scelte, snapshot e punti. */
  async function removeDemoTeams() {
    const users = await db.all(`SELECT id FROM users WHERE telegram_id LIKE ?`, [`${DEMO_PREFIX}%`]);
    await db.tx(async (t) => {
      for (const u of users) {
        for (const table of ['points', 'roster_snapshots', 'rosters', 'captain_terms']) await t.run(`DELETE FROM ${table} WHERE user_id = ?`, [u.id]);
        await t.run('DELETE FROM users WHERE id = ?', [u.id]);
      }
    });
    if (users.length) await recomputePoints();
    return { removed: users.length };
  }

  /**
   * 20 squadre fittizie: settimana scorsa (rosa bloccata, con molti giocatori davvero arrivati a podio) e scelte casuali
   * per la settimana corrente. Ripetibile: riparte sempre da zero. Se mancano i partecipanti della settimana scorsa li importa (costa quota).
   */
  async function seedDemoTeams({ count = 20 } = {}) {
    const ctx = await context();
    const prev = addDays(ctx.weekStart, -7);
    await removeDemoTeams();
    let imported = false;
    let lastWeek = await pickOptions({ weekStart: prev });
    if (lastWeek.length && lastWeek.every((t) => t.participants.length === 0)) { await importDraws(prev); imported = true; lastWeek = await pickOptions({ weekStart: prev }); }
    const thisWeek = await pickOptions(ctx);
    const prevResults = await db.all(
      `SELECT tr.tournament_id, tr.player_id, tr.reached FROM tournament_results tr JOIN tournaments t ON t.id = tr.tournament_id WHERE t.week_start = ?`, [prev]);
    const pos = await refPositions(ctx, [...new Set(prevResults.map((r) => r.player_id))]);
    const captainPool = await db.all('SELECT player_id FROM rankings WHERE week_start = ? AND pos BETWEEN 201 AND ? ORDER BY pos', [ctx.refWeek, CAPTAIN_MAX_POS]);
    if (!captainPool.length) throw new AppError('NO_RANKING', 'Ranking non disponibile', 503);
    // generatore pseudo-casuale con seme fisso: risultati ripetibili
    let seed = 20261118;
    const rnd = () => { seed = (seed + 0x6d2b79f5) | 0; let x = Math.imul(seed ^ (seed >>> 15), 1 | seed); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) / 4294967296; };
    const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
    const goodCaptains = prevResults.filter((r) => { const q = pos.get(r.player_id); return q >= 201 && q <= POOL_SIZE; }).map((r) => r.player_id);

    const regAt = romeToUtc(prev, 10).toISOString();
    let nextWeekPicks = 0;
    let lastWeekPicks = 0;
    await db.tx(async (t) => {
      for (let i = 0; i < count; i++) {
        const captain = i < 6 && goodCaptains.length ? pick(goodCaptains) : pick(captainPool).player_id;
        await t.run('INSERT INTO users (telegram_id, team_name, captain_id, reg_week, registered_at) VALUES (?, ?, ?, ?, ?)',
          [`${DEMO_PREFIX}${String(i + 1).padStart(2, '0')}`, DEMO_NAMES[i % DEMO_NAMES.length], captain, prev, regAt]);
        const u = await t.get('SELECT id FROM users WHERE telegram_id = ?', [`${DEMO_PREFIX}${String(i + 1).padStart(2, '0')}`]);
        const choose = (tournaments, podiumShare) => {
          const ids = [];
          for (const tr of tournaments) {
            if (rnd() < 0.15) continue; // salta il torneo
            const podium = prevResults.filter((r) => r.tournament_id === tr.id && r.player_id !== captain).map((r) => r.player_id);
            const pool = tr.participants.map((x) => x.playerId).filter((x) => x !== captain && !ids.includes(x));
            const id = podium.length && rnd() < podiumShare ? pick(podium) : pool.length ? pick(pool) : null;
            if (id && !ids.includes(id)) ids.push(id);
          }
          return ids;
        };
        const before = choose(lastWeek, 0.45); // "alcuni dei giocatori corretti"
        const now = choose(thisWeek, 0);
        lastWeekPicks += before.length;
        nextWeekPicks += now.length;
        const stamp = regAt;
        await t.run(`INSERT INTO rosters (user_id, week_start, player_ids, status, updated_at) VALUES (?, ?, ?, 'locked', ?)`, [u.id, prev, JSON.stringify(before), stamp]);
        for (const id of before) {
          await t.run('INSERT INTO roster_snapshots (user_id, week_start, player_id, ref_pos) VALUES (?, ?, ?, NULL) ON CONFLICT DO NOTHING', [u.id, prev, id]);
        }
        await t.run(`INSERT INTO rosters (user_id, week_start, player_ids, status, updated_at) VALUES (?, ?, ?, 'draft', ?)`, [u.id, ctx.weekStart, JSON.stringify(now), iso()]);
      }
      await t.run('INSERT INTO snapshot_weeks (week_start, created_at) VALUES (?, ?) ON CONFLICT DO NOTHING', [prev, iso()]);
    });
    await recomputePoints();
    return { teams: count, lastWeek: prev, lastWeekPicks, thisWeek: ctx.weekStart, thisWeekPicks: nextWeekPicks, importedDraws: imported };
  }

  async function myPoints(user) {
    const total = await db.get('SELECT COALESCE(SUM(points), 0) AS n FROM points WHERE user_id = ?', [user.id]);
    const history = await db.all(
      `SELECT week_start AS "weekStart", SUM(points) AS points FROM points WHERE user_id = ? GROUP BY week_start ORDER BY week_start DESC LIMIT 12`,
      [user.id],
    );
    return { total: total.n, history };
  }

  async function getState(user) {
    await ensureSnapshots();
    const ctx = await context();
    const base = { now: ctx.now.toISOString(), weekStart: ctx.weekStart, window: windowPayload(ctx), hasRanking: Boolean(ctx.refWeek) };
    if (!user) return { ...base, user: null };
    const terms = (await loadTerms()).get(user.id) ?? [];
    const activeTerm = terms.find((t) => t.start_week <= ctx.weekStart && ctx.weekStart < termEnd(t.start_week));
    const upcomingTerm = terms.find((t) => t.start_week > ctx.weekStart);
    const shown = activeTerm ?? upcomingTerm ?? terms[terms.length - 1];
    const cap0 = (await listPlayersByIds(ctx, [shown?.player_id ?? user.captain_id]))[0] ?? null;
    const weeksBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 604800000);
    const cap = cap0 && activeTerm ? { ...cap0, weeksLeft: weeksBetween(ctx.weekStart, termEnd(activeTerm.start_week)), startWeek: activeTerm.start_week } : null;
    const captainUpcoming = !activeTerm && upcomingTerm && cap0 ? { ...cap0, startWeek: upcomingTerm.start_week } : null;
    const captainExpired = !activeTerm && !upcomingTerm;
    const roster = await currentRoster(user, ctx);
    const registeredAfterClose = new Date(user.registered_at) >= ctx.closes;
    return {
      ...base,
      user: { teamName: user.team_name, registeredAt: user.registered_at },
      captain: cap,
      captainUpcoming,
      captainExpired,
      captainWeeks: CAPTAIN_WEEKS,
      roster: { playerIds: roster.ids, players: roster.players, editable: ctx.open },
      tournaments: (await db.all(`SELECT id, name, location FROM tournaments WHERE week_start = ? AND status <> 'cancelled' ORDER BY name`, [ctx.weekStart])),
      points: await myPoints(user),
      captainOnlyNotice: !ctx.open && registeredAfterClose, // RG-11
    };
  }

  async function listPlayersByIds(ctx, ids) {
    // Il capitano puo' non essere piu' nel ranking di riferimento: lo mostriamo comunque.
    const rows = await db.all(`SELECT id, name, country FROM players WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
    const pos = await refPositions(ctx, ids);
    return rows.map((r) => ({ ...r, pos: pos.get(r.id) ?? null }));
  }

  async function tournamentsWithPeople(where, params) {
    const ts = await db.all(`SELECT * FROM tournaments WHERE ${where} ORDER BY week_start DESC, name`, params);
    if (!ts.length) return [];
    const ids = ts.map((t) => t.id);
    const ph = ids.map(() => '?').join(',');
    const results = await db.all(
      `SELECT tr.tournament_id, tr.player_id, tr.reached, p.name, p.country
         FROM tournament_results tr JOIN players p ON p.id = tr.player_id WHERE tr.tournament_id IN (${ph})`, ids);
    const draws = await db.all(
      `SELECT d.tournament_id, d.player_id, d.kind, p.name, p.country
         FROM draw_entries d JOIN players p ON p.id = d.player_id WHERE d.tournament_id IN (${ph})`, ids);
    return ts.map((t) => ({
      id: t.id, name: t.name, location: t.location, weekStart: t.week_start, status: t.status, updatedAt: t.updated_at,
      results: results.filter((r) => r.tournament_id === t.id).map((r) => ({ playerId: r.player_id, name: r.name, country: r.country, reached: r.reached })),
      draw: draws.filter((d) => d.tournament_id === t.id).map((d) => ({ playerId: d.player_id, name: d.name, country: d.country, kind: d.kind })),
    }));
  }

  /** RG-13: tornei conclusi per settimana, con ⭐ sui giocatori dello snapshot dell'utente (e sul capitano). */
  async function completedTournaments(user) {
    const ts = await tournamentsWithPeople(`status = 'concluded'`, []);
    let starred = new Set();
    const snapByWeek = new Map();
    const seeds = await seedInfo();
    const names = new Map();
    const userTerms = user ? (await loadTerms()).get(user.id) ?? [] : [];
    if (user) {
      const snaps = await db.all('SELECT week_start, player_id FROM roster_snapshots WHERE user_id = ?', [user.id]);
      starred = new Set(snaps.map((s) => `${s.week_start}|${s.player_id}`));
      for (const sn of snaps) { if (!snapByWeek.has(sn.week_start)) snapByWeek.set(sn.week_start, []); snapByWeek.get(sn.week_start).push(sn.player_id); }
      const ids = [...new Set([...snaps.map((x) => x.player_id), ...userTerms.map((x) => x.player_id), user.captain_id])];
      for (const r of await db.all(`SELECT id, name, country FROM players WHERE id IN (${ids.map(() => '?').join(',')})`, ids)) names.set(r.id, r);
    }
    const weeks = new Map();
    for (const t of ts) {
      const mark = (p) => ({ ...p, starred: starred.has(`${t.weekStart}|${p.playerId}`) || (user && p.playerId === captainAt(userTerms, t.weekStart)) });
      if (!weeks.has(t.weekStart)) weeks.set(t.weekStart, []);
      const card = { id: t.id, name: t.name, location: t.location, results: t.results.map(mark) };
      if (user) {
        const reachedOf = new Map(t.results.map((r) => [r.playerId, r.reached]));
        const entryOf = (id) => t.draw.find((d) => d.playerId === id) ?? t.results.find((r) => r.playerId === id);
        // La scelta dell'utente in questo torneo: giocatore dello snapshot di quella settimana che partecipava al torneo.
        const pickId = [...(snapByWeek.get(t.weekStart) ?? [])].find((id) => entryOf(id));
        const line = (id, isCaptain) => {
          const e = entryOf(id) ?? names.get(id) ?? { name: `Giocatore ${id}`, country: null };
          const reached = reachedOf.get(id) ?? null;
          const underdog = !isCaptain && seeds.isUnderdog(t.id, id);
          return { playerId: id, name: e.name, country: e.country ?? null, reached, underdog, points: reached ? pointsFor(reached, isCaptain, underdog) : 0 };
        };
        const capId = captainAt(userTerms, t.weekStart);
        const capPlays = capId && entryOf(capId);
        card.mine = {
          pick: pickId ? line(pickId, false) : null,
          captain: capPlays ? line(capId, true) : null,
        };
      }
      weeks.get(t.weekStart).push(card);
    }
    return [...weeks.entries()].map(([weekStart, tournaments]) => ({ weekStart, tournaments }));
  }

  /**
   * Partecipanti di ogni torneo (senza risultati): teste di serie in ordine, poi gli altri per ranking, poi WC, poi Q/LL.
   * Teste di serie e tipo di ingresso vengono dal tabellone salvato; senza tabellone si ripiega sull'elenco dei draw.
   */
  async function attachParticipants(list) {
    if (!list.length) return;
    const ph = list.map(() => '?').join(',');
    const rows = await db.all(`SELECT tournament_id, data FROM tournament_brackets WHERE tournament_id IN (${ph})`, list.map((t) => t.id));
    const brackets = new Map(rows.map((r) => [r.tournament_id, JSON.parse(r.data)]));
    const posRows = await db.all('SELECT player_id, pos FROM rankings WHERE week_start = (SELECT MAX(week_start) FROM rankings)');
    const pos = new Map(posRows.map((r) => [r.player_id, r.pos]));
    for (const t of list) {
      const map = new Map();
      const bracket = brackets.get(t.id);
      if (bracket) {
        for (const round of bracket) for (const m of round.matches) for (const p of [m.p1, m.p2]) {
          if (!p.id || !p.name) continue;
          const prev = map.get(p.id) ?? { playerId: p.id, name: p.name, country: p.country ?? null, seed: null, entry: null };
          map.set(p.id, { ...prev, seed: prev.seed ?? p.seed ?? null, entry: prev.entry ?? p.entry ?? null });
        }
      }
      if (!map.size) {
        for (const d of t.draw) map.set(d.playerId, { playerId: d.playerId, name: d.name, country: d.country, seed: null, entry: d.kind === 'qualifier' ? 'Q' : null });
      }
      const group = (p) => (p.seed != null ? 0 : !p.entry ? 1 : p.entry === 'WC' ? 2 : 3);
      const ranked = (p) => pos.get(p.playerId) ?? 99999;
      t.participants = [...map.values()].map((p) => ({ ...p, pos: pos.get(p.playerId) ?? null })).sort((a, b) =>
        group(a) - group(b) || (group(a) === 0 ? a.seed - b.seed : 0) || ranked(a) - ranked(b) || a.name.localeCompare(b.name));
      t.seedsKnown = Boolean(bracket) && [...map.values()].some((p) => p.seed != null); // senza teste di serie note non si puo' parlare di underdog
      delete t.draw; delete t.results;
    }
  }

  async function inProgressTournaments() {
    const wk = mondayOf(clock());
    const ts = await tournamentsWithPeople(`week_start = ? AND status <> 'concluded'`, [wk]);
    const done = await tournamentsWithPeople(`week_start = ? AND status = 'concluded'`, [wk]);
    const all = [...ts, ...done];
    await attachParticipants(all);
    const last = all.map((t) => t.updatedAt).sort().at(-1) ?? null;
    return { weekStart: wk, updatedAt: last, tournaments: all };
  }

  async function nextWeekTournaments() {
    const now = clock();
    const p = romeParts(now);
    // Domenica: la "prossima settimana" e' quella che inizia domani (i draw sono appena stati importati).
    const wk = addDays(mondayOf(now), 7);
    const ts = await tournamentsWithPeople(`week_start = ?`, [wk]);
    await attachParticipants(ts);
    return { weekStart: wk, tournaments: ts, isSunday: p.dow === 7 };
  }

  // ---------------------------------------------------------------- import

  async function importRanking({ asWeek } = {}) {
    const week = asWeek ?? mondayOf(clock());
    const all = [];
    for (let page = 1; page <= 30; page++) {
      const r = await provider.fetchRankingPage(page, api);
      all.push(...r.players);
      if (!r.hasMore || all.filter((p) => p.rank <= POOL_SIZE).length >= POOL_SIZE) break;
    }
    const top = all.filter((p) => p.rank >= 1 && p.rank <= POOL_SIZE).sort((a, b) => a.rank - b.rank);
    if (provider.name === 'manual') { const canon = await nameIndex(); for (const p of top) p.id = canon(p.name, p.id); }
    if (top.length === 0) throw new Error('Ranking vuoto: import annullato');
    await db.tx(async (t) => {
      for (const p of top) await upsertPlayer(t, p);
      await t.run('DELETE FROM rankings WHERE week_start = ?', [week]);
      for (const p of top) await t.run('INSERT INTO rankings (week_start, player_id, pos) VALUES (?, ?, ?) ON CONFLICT DO NOTHING', [week, p.id, p.rank]);
    });
    return { week, players: top.length };
  }

  // RT-18: i giocatori sconosciuti vengono creati dai dati API con l'ID stabile del provider.
  async function upsertPlayer(t, p) {
    await t.run(
      `INSERT INTO players (id, name, country) VALUES (?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET name = excluded.name, country = COALESCE(excluded.country, players.country)`,
      [p.id, p.name, p.country ?? null],
    );
  }

  /** Struttura del tabellone (turni e partite) come da provider; non sovrascrive con un tabellone vuoto. */
  async function saveBracket(t, tournamentId, bracket) {
    if (!Array.isArray(bracket) || bracket.every((r) => !r.matches?.length)) return;
    await t.run(
      `INSERT INTO tournament_brackets (tournament_id, data, updated_at) VALUES (?, ?, ?)
       ON CONFLICT (tournament_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
      [tournamentId, JSON.stringify(bracket), iso()],
    );
  }

  /**
   * Provider manuale: gli id sono slug del nome. Se in DB esiste gia' un giocatore con lo stesso nome (es. dal vecchio
   * import SportsAPI365) si riusa il suo id, cosi' ranking, capitani e punti restano coerenti.
   */
  async function nameIndex() {
    const rows = await db.all('SELECT id, name FROM players');
    const m = new Map();
    for (const r of rows) if (!m.has(nameKey(r.name))) m.set(nameKey(r.name), r.id);
    return (name, fallback) => (name ? m.get(nameKey(name)) ?? fallback : fallback);
  }

  async function importDraws(weekStart) {
    const tournaments = await provider.fetchWeekDraws(weekStart, api);
    if (provider.name === 'manual') {
      const canon = await nameIndex();
      for (const tr of tournaments) {
        for (const p of tr.draw) p.id = canon(p.name, p.id);
        for (const round of tr.bracket ?? []) for (const m of round.matches) for (const x of [m.p1, m.p2]) if (x.id) x.id = canon(x.name, x.id);
      }
    }
    // Giocatori che c'erano nel tabellone e ora non ci sono piu' (ritiri): servono per avvisare chi li aveva scelti.
    const ids = tournaments.map((tr) => tr.id);
    const prior = ids.length ? await db.all(`SELECT d.tournament_id, d.player_id, p.name, t.name AS tournament FROM draw_entries d JOIN players p ON p.id = d.player_id JOIN tournaments t ON t.id = d.tournament_id WHERE d.tournament_id IN (${ids.map(() => '?').join(',')})`, ids) : [];
    await db.tx(async (t) => {
      for (const tr of tournaments) {
        await t.run(
          `INSERT INTO tournaments (id, name, week_start, status, location, updated_at) VALUES (?, ?, ?, 'scheduled', ?, ?)
           ON CONFLICT (id) DO UPDATE SET name = excluded.name, location = excluded.location, updated_at = excluded.updated_at`,
          [tr.id, tr.name, weekStart, tr.location ?? null, iso()],
        );
        await saveBracket(t, tr.id, tr.bracket);
        await t.run('DELETE FROM draw_entries WHERE tournament_id = ?', [tr.id]);
        for (const p of tr.draw) {
          await upsertPlayer(t, p);
          await t.run('INSERT INTO draw_entries (tournament_id, player_id, kind) VALUES (?, ?, ?) ON CONFLICT DO NOTHING', [tr.id, p.id, p.kind]);
        }
      }
    });
    const stillIn = new Set(tournaments.flatMap((tr) => tr.draw.map((p) => `${tr.id}|${p.id}`)));
    const gone = prior.filter((r) => !stillIn.has(`${r.tournament_id}|${r.player_id}`));
    const withdrawn = [];
    if (gone.length) {
      const rows = await db.all('SELECT u.telegram_id, r.player_ids FROM rosters r JOIN users u ON u.id = r.user_id WHERE r.week_start = ?', [weekStart]);
      for (const u of rows) {
        const picked = new Set(JSON.parse(u.player_ids));
        for (const g of gone) if (picked.has(g.player_id)) withdrawn.push({ telegramId: u.telegram_id, player: g.name, tournament: g.tournament });
      }
    }
    return { week: weekStart, tournaments: tournaments.length, removedPlayers: gone.length, withdrawn };
  }

  /** RL-26/RL-27: `onlyIncomplete` per il ricalcolo del martedi' (solo tornei non ancora conclusi). */
  async function importResults(weekStart, { onlyIncomplete = false } = {}) {
    const rows = await db.all('SELECT id, name, status FROM tournaments WHERE week_start = ?', [weekStart]);
    const status = new Map(rows.map((r) => [r.id, r.status]));
    const done = (id) => ['concluded', 'cancelled'].includes(status.get(id));
    // Martedi' (RL-26): se tutti i tornei noti sono gia' chiusi non serve spendere quota.
    if (onlyIncomplete && rows.length > 0 && rows.every((r) => done(r.id))) return { week: weekStart, tournaments: 0, concluded: 0, skipped: 'tutti chiusi' };
    let fetched = await provider.fetchWeekResults(weekStart, rows.filter((r) => !onlyIncomplete || !done(r.id)), api);
    if (onlyIncomplete) fetched = fetched.filter((r) => !done(r.tournamentId));
    if (provider.name === 'manual') {
      const canon = await nameIndex();
      for (const r of fetched) for (const x of r.results) x.playerId = canon(x.name, x.playerId);
    }
    const nameOf = new Map(rows.map((r) => [r.id, r.name]));
    const anomalies = [];
    await db.tx(async (t) => {
      for (const r of fetched) {
        // Mai declassare un torneo gia' chiuso (anche da correzione admin) con un risultato incerto.
        if (r.status !== 'concluded' && r.status !== 'cancelled' && done(r.tournamentId)) continue;
        if (r.anomaly) anomalies.push(`${r.name ?? nameOf.get(r.tournamentId) ?? r.tournamentId}: ${r.anomaly}`);
        await t.run(
          `INSERT INTO tournaments (id, name, week_start, status, location, updated_at) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at`,
          [r.tournamentId, r.name ?? nameOf.get(r.tournamentId) ?? `Torneo ${r.tournamentId}`, weekStart, r.status, r.location ?? null, iso()],
        );
        await saveBracket(t, r.tournamentId, r.bracket);
        if (r.status === 'concluded') {
          await t.run('DELETE FROM tournament_results WHERE tournament_id = ?', [r.tournamentId]);
          for (const x of r.results) {
            const known = await t.get('SELECT id FROM players WHERE id = ?', [x.playerId]);
            if (!known) await upsertPlayer(t, { id: x.playerId, name: x.name ?? `Giocatore ${x.playerId}`, country: null });
            await t.run('INSERT INTO tournament_results (tournament_id, player_id, reached) VALUES (?, ?, ?) ON CONFLICT DO NOTHING', [r.tournamentId, x.playerId, x.reached]);
          }
        } else if (r.status === 'cancelled') {
          await t.run('DELETE FROM tournament_results WHERE tournament_id = ?', [r.tournamentId]);
        }
      }
    });
    await recomputePoints();
    if (anomalies.length) {
      await bot.notifyAdmins(`⚠️ Risultati da verificare (settimana ${weekStart}):\n${anomalies.join('\n')}\nCorreggi con /api/admin/results o attendi la settimana successiva.`);
    }
    return { week: weekStart, tournaments: fetched.length, concluded: fetched.filter((x) => x.status === 'concluded').length, anomalies: anomalies.length };
  }

  // ---------------------------------------------------------------- passaggio dai dati demo ai dati reali

  /**
   * Se il DB contiene dati del provider fittizio e ora si usa quello reale, elimina i dati di gioco finti
   * (giocatori, ranking, tornei, utenti con capitani finti). La quota API e il log di audit restano.
   * Il passaggio inverso (reale -> mock) non cancella mai nulla.
   */
  async function reconcileProvider() {
    const meta = await db.get(`SELECT v FROM meta WHERE k = 'data_provider'`);
    const mockish = (await db.get(`SELECT COUNT(*) AS n FROM players WHERE id >= 'p0' AND id < 'p:'`)).n > 0; // id fittizi: p1, p2...
    const stored = meta?.v ?? (mockish ? 'mock' : null);
    const current = provider.name;
    let purged = false;
    // Controlla i dati e non solo il marcatore: un vecchio container (provider mock) ancora attivo durante un deploy
    // puo' rigenerare dati finti dopo una pulizia.
    if (current !== 'mock' && (stored === 'mock' || mockish)) {
      await db.tx(async (t) => {
        for (const table of ['points', 'roster_snapshots', 'snapshot_weeks', 'rosters', 'captain_terms', 'tournament_results', 'draw_entries', 'tournaments', 'rankings', 'players', 'users', 'job_runs']) {
          await t.run(`DELETE FROM ${table}`);
        }
      });
      await audit('system', 'purge-mock-data', { from: 'mock', to: current });
      await bot.notifyAdmins('🧹 Passaggio ai dati reali: eliminati giocatori, tornei e iscritti di prova. Import del ranking in corso.');
      console.log('[reconcile] dati fittizi eliminati, provider:', current);
      purged = true;
    } else if (stored && stored !== 'mock' && current === 'mock') {
      console.warn('ATTENZIONE: il DB contiene dati reali ma il provider attivo e\' MOCK (MOCK_API=1). Nessun dato modificato.');
      return { purged: false, warning: true };
    }
    await db.run(`INSERT INTO meta (k, v) VALUES ('data_provider', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v`, [current]);
    return { purged };
  }

  // ---------------------------------------------------------------- reminder (RG-18)

  async function sendReminders() {
    const ctx = await context();
    if (!ctx.open) return { sent: 0 };
    const total = (await db.get(`SELECT COUNT(*) AS n FROM tournaments WHERE week_start = ? AND status <> 'cancelled'`, [ctx.weekStart])).n;
    if (!total) return { sent: 0 };
    const users = await db.all(
      `SELECT u.id, u.telegram_id, r.player_ids FROM users u
         LEFT JOIN rosters r ON r.user_id = u.id AND r.week_start = ?
        WHERE u.telegram_id NOT LIKE 'demo-%'`,
      [ctx.weekStart],
    );
    const filledOf = (u) => (u.player_ids ? JSON.parse(u.player_ids).length : 0);
    const todo = users.filter((u) => filledOf(u) < total);
    let sent = 0;
    for (const u of todo) {
      const ok = await bot.sendMessage(
        u.telegram_id,
        `🎾 Hai scelto ${filledOf(u)} giocatori su ${total} tornei. La finestra chiude martedì alle 15:00: apri l'app e completa la rosa!`,
        { openApp: true },
      );
      if (ok) sent++;
      await new Promise((r) => setTimeout(r, 40)); // < 30 msg/s
    }
    return { sent, total: todo.length };
  }

  // ---------------------------------------------------------------- scheduler (RT-05, calendario 5.3)

  const JOBS = {
    draws: async (key) => importDraws(key),
    results: async (key) => importResults(key),
    ranking: async (key) => {
      const out = await importRanking({ asWeek: key });
      // Primo avvio: nessun ranking "della settimana precedente" -> usa lo stesso come riferimento (0 chiamate API).
      const earlier = await db.get('SELECT MAX(week_start) AS w FROM rankings WHERE week_start < ?', [key]);
      if (!earlier?.w) {
        const prev = addDays(key, -7);
        await db.run('INSERT INTO rankings (week_start, player_id, pos) SELECT ?, player_id, pos FROM rankings WHERE week_start = ?', [prev, key]);
        out.bootstrappedReference = prev;
      }
      return out;
    },
    recheck: async (key) => importResults(key, { onlyIncomplete: true }),
    // Controllo dati (provider manuale): avvisa gli admin se mancano tabelloni (draws:<lunedi>) o risultati (results:<lunedi>).
    datacheck: async (key) => {
      const [kind, week] = key.split(':');
      const rows = await db.all(
        `SELECT t.name, t.status, (SELECT COUNT(*) FROM draw_entries d WHERE d.tournament_id = t.id) AS entries
           FROM tournaments t WHERE t.week_start = ? AND t.status <> 'cancelled' ORDER BY t.name`, [week]);
      const missing = kind === 'draws' ? rows.filter((r) => r.entries === 0) : rows.filter((r) => r.status !== 'concluded');
      if (missing.length) {
        const what = kind === 'draws' ? 'senza tabellone (nessun partecipante)' : 'senza risultato definitivo';
        await bot.notifyAdmins(`⚠️ Settimana ${week}: ${missing.length} tornei ${what}: ${missing.map((r) => r.name).join(', ')}.\nCarica i dati in data/ e fai il deploy.`);
      }
      return { week, kind, tournaments: rows.length, missing: missing.length };
    },
    reminder: async () => sendReminders(),
    close: async (key) => {
      const s = await snapshotWeek(key);
      await recomputePoints();
      return s;
    },
    recompute: async () => recomputePoints(),
  };

  /** Job dovuti in questo istante (Europe/Rome). Il catch-up dopo un riavvio e' coperto da job_runs. */
  function dueJobs(now = clock()) {
    const W = mondayOf(now);
    const prev = addDays(W, -7);
    const dow = romeParts(now).dow;
    const at = (day, hh, mm = 0) => now >= romeToUtc(addDays(W, day), hh, mm);
    const due = [];
    if (dow === 7 && at(6, 8)) due.push(['draws', addDays(W, 7)]); // domenica: draw della settimana dopo
    if (at(0, 0, 1)) due.push(['draws', W]); // catch-up se la domenica e' fallita
    if (at(0, 12)) {
      due.push(['results', prev]);
      due.push(['ranking', W]); // vale dalla settimana successiva (RT-06)
    }
    if (now >= romeToUtc(addDays(W, 0), 18) && now < windowOf(W).closes) due.push(['reminder', W]);
    if (at(1, 8)) due.push(['recheck', prev]);
    if (provider.name === 'manual') {
      if (dow === 7 && at(6, 20)) due.push(['datacheck', `draws:${addDays(W, 7)}`]);
      if (at(0, 8)) due.push(['datacheck', `draws:${W}`]);
      if (at(1, 8)) due.push(['datacheck', `results:${prev}`]);
    }
    if (at(1, 15)) due.push(['close', W]);
    return due;
  }

  async function runJob(job, key, { force = false, actor = 'scheduler' } = {}) {
    const fn = JOBS[job];
    if (!fn) throw new AppError('UNKNOWN_JOB', `Job sconosciuto: ${job}`, 404);
    const row = await db.get('SELECT * FROM job_runs WHERE job = ? AND run_key = ?', [job, key]);
    if (!force && row) {
      if (row.status === 'done') return { skipped: 'done' };
      if (row.attempts >= MAX_JOB_ATTEMPTS) return { skipped: 'max-attempts' };
      const waitMs = 15 * 60 * 1000 * row.attempts; // backoff (RT-27)
      if (row.last_attempt_at && clock() - new Date(row.last_attempt_at) < waitMs) return { skipped: 'backoff' };
    }
    const attempts = force ? 1 : (row?.attempts ?? 0) + 1;
    try {
      const out = await fn(key);
      await upsertJob(job, key, 'done', attempts, JSON.stringify(out ?? null));
      console.log(`[job] ${job} ${key} ok`, JSON.stringify(out ?? null).slice(0, 300));
      await audit(actor, `job:${job}`, { key, out, force });
      return { ok: true, out };
    } catch (e) {
      const blocked = e instanceof QuotaExhaustedError;
      await upsertJob(job, key, blocked ? 'blocked' : 'failed', blocked ? MAX_JOB_ATTEMPTS : attempts, e.message);
      console.error(`[job] ${job} ${key} FALLITO (tentativo ${attempts}): ${e.message}`);
      await audit(actor, `job-failed:${job}`, { key, error: e.message });
      if (blocked || attempts >= MAX_JOB_ATTEMPTS) {
        await bot.notifyAdmins(`❌ Job "${job}" (${key}) fallito: ${e.message}${blocked ? ' — usa il fallback manuale.' : ''}`);
      }
      return { ok: false, error: e.message };
    }
  }

  async function upsertJob(job, key, status, attempts, message) {
    await db.run(
      `INSERT INTO job_runs (job, run_key, status, attempts, last_attempt_at, message) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (job, run_key) DO UPDATE SET status = excluded.status, attempts = excluded.attempts,
         last_attempt_at = excluded.last_attempt_at, message = excluded.message`,
      [job, key, status, attempts, iso(), String(message ?? '').slice(0, 500)],
    );
  }

  function defaultKey(job, now = clock()) {
    const W = mondayOf(now);
    if (job === 'draws') return romeParts(now).dow === 7 ? addDays(W, 7) : W;
    if (job === 'results' || job === 'recheck') return addDays(W, -7);
    return W;
  }

  async function tick() {
    for (const [job, key] of dueJobs()) {
      const row = await db.get('SELECT status, attempts FROM job_runs WHERE job = ? AND run_key = ?', [job, key]);
      if (row?.status === 'done') continue;
      await runJob(job, key);
    }
  }

  // ---------------------------------------------------------------- amministrazione (RT-24..RT-26)

  async function adminSetResults(actor, { tournamentId, status = 'concluded', results = [] }) {
    const t = await db.get('SELECT id FROM tournaments WHERE id = ?', [tournamentId]);
    if (!t) throw new AppError('NOT_FOUND', 'Torneo inesistente', 404);
    if (!['scheduled', 'in_progress', 'concluded', 'cancelled'].includes(status)) throw new AppError('BAD_REQUEST', 'Stato non valido');
    const valid = results.every((r) => ['winner', 'finalist', 'semifinalist'].includes(r.reached) && typeof r.playerId === 'string');
    if (!valid) throw new AppError('BAD_REQUEST', 'Risultati non validi');
    await db.tx(async (tx) => {
      await tx.run('DELETE FROM tournament_results WHERE tournament_id = ?', [tournamentId]);
      if (status === 'concluded') {
        for (const r of results) {
          const known = await tx.get('SELECT id FROM players WHERE id = ?', [r.playerId]);
          if (!known) throw new AppError('BAD_REQUEST', `Giocatore sconosciuto: ${r.playerId}`);
          await tx.run('INSERT INTO tournament_results (tournament_id, player_id, reached) VALUES (?, ?, ?)', [tournamentId, r.playerId, r.reached]);
        }
      }
      await tx.run('UPDATE tournaments SET status = ?, updated_at = ? WHERE id = ?', [status, iso(), tournamentId]);
    });
    await audit(actor, 'admin:set-results', { tournamentId, status, results });
    await recomputePoints(); // RT-25
    return { ok: true };
  }

  async function adminStatus() {
    return {
      quota: await api.status(),
      jobs: await db.all('SELECT * FROM job_runs ORDER BY last_attempt_at DESC LIMIT 20'),
      users: (await db.get('SELECT COUNT(*) AS n FROM users')).n,
      lastRankingWeek: (await db.get('SELECT MAX(week_start) AS w FROM rankings')).w,
      provider: provider.name,
      players: (await db.get('SELECT COUNT(*) AS n FROM players')).n,
      tournaments: (await db.get('SELECT COUNT(*) AS n FROM tournaments')).n,
    };
  }

  return {
    context, listPlayers, pickOptions, register, findUser, touchTeamName, saveRoster, getState, snapshotWeek, ensureSnapshots,
    recomputePoints, standings, completedTournaments, inProgressTournaments, nextWeekTournaments,
    resetQuota: async (actor) => { const r = await api.reset(); await audit(actor, 'admin:quota-reset', r); return r; },
    importRanking, importDraws, importResults, sendReminders, dueJobs, runJob, defaultKey, tick,
    adminSetResults, adminStatus, adminPicksReport, seedDemoTeams, removeDemoTeams, deleteTeam, deleteAllTeams, resetSeason, changeCaptain, audit, windowPayload, dayOfWeekOf, reconcileProvider,
  };
}
