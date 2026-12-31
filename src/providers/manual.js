// Provider "manuale": nessuna API esterna. I dati settimanali sono file JSON nella cartella `data/`
// (preparati cercando online e committati nel repo), letti dai job `ranking`, `draws` e `results`.
//
//   data/ranking.json              { "asOf": "2027-01-04", "players": [ { "name", "country", "rank" } ] }
//   data/draws/<lunedi>.json       { "tournaments": [ { "id", "name", "location",
//                                      "draw": [ { "name", "country", "seed": 3 | "Q" | "WC" | "LL" | null } ] } ] }
//   data/results/<lunedi>.json     { "tournaments": [ { "id", "status": "concluded" | "cancelled",
//                                      "winner", "finalist", "semifinalists": [ "nome", "nome" ] } ] }
//
// `draw` e' nell'ordine del tabellone: due giocatori consecutivi formano una partita del primo turno
// (usa { "name": "BYE" } per i bye). L'id di un giocatore e' lo slug del nome, salvo `id` esplicito.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { nameKey as nameKeyOf, loadAliases, applyAliases } from '../names.js';

export const slug = (name) => String(name).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
/** Chiave di confronto dei nomi: ignora accenti, maiuscole, spazi e trattini ("Soon-Woo Kwon" = "Soonwoo Kwon"). */
export const nameKey = nameKeyOf;
const norm = nameKey;

const playerId = (p) => (p.id != null ? String(p.id) : slug(p.name));

async function readJson(file) {
  try { return JSON.parse(await readFile(file, 'utf8')); } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw new Error(`File dati non valido (${file}): ${e.message}`);
  }
}

/** Ingresso: seed numerico = testa di serie; stringa (Q, WC, LL, SE, PR) = tipo di ingresso. */
function entryOf(p) {
  const raw = p.seed == null ? '' : String(p.seed).trim();
  if (!raw) return { seed: null, entry: null };
  return /^\d+$/.test(raw) ? { seed: Number(raw), entry: null } : { seed: null, entry: raw.toUpperCase() };
}

export function buildManualBracket(draw) {
  const slot = (p) => {
    if (!p || !p.name) return { id: null, name: null };
    if (String(p.name).toUpperCase() === 'BYE') return { id: null, name: 'BYE' };
    return { id: playerId(p), name: String(p.name), country: p.country ?? null, ...entryOf(p) };
  };
  const matches = [];
  for (let i = 0; i < draw.length; i += 2) matches.push({ p1: slot(draw[i]), p2: slot(draw[i + 1]), winnerId: null, score: null });
  return [{ roundId: 0, label: 'Primo turno', matches }];
}

export function createManualProvider({ dir = process.env.DATA_DIR || path.resolve('data') } = {}) {
  return {
    name: 'manual',

    async fetchRankingPage(page) {
      if (page > 1) return { players: [], hasMore: false };
      const data = await readJson(path.join(dir, 'ranking.json'));
      if (!data?.players?.length) throw new Error('data/ranking.json mancante o vuoto');
      const players = data.players.map((p) => ({ id: playerId(p), name: String(p.name), country: p.country ?? null, rank: Number(p.rank) }));
      return { players, hasMore: false };
    },

    async fetchWeekDraws(weekStart) {
      const data = await readJson(path.join(dir, 'draws', `${weekStart}.json`));
      if (!data) return [];
      applyAliases(data, (await loadAliases(dir)).canon); // nessun file: settimana senza tornei noti (il controllo `datacheck` avvisa se servono)
      return data.tournaments.map((t) => {
        const list = t.draw.filter((p) => p.name && String(p.name).toUpperCase() !== 'BYE');
        return {
          id: String(t.id ?? `${weekStart}-${slug(t.name)}`), name: t.name, location: t.location ?? null, weekStart, status: 'scheduled',
          draw: list.map((p) => ({ id: playerId(p), name: String(p.name), country: p.country ?? null, kind: entryOf(p).entry === 'Q' ? 'qualifier' : 'main' })),
          bracket: buildManualBracket(t.draw),
        };
      });
    },

    async fetchWeekResults(weekStart, tournaments) {
      const data = await readJson(path.join(dir, 'results', `${weekStart}.json`));
      if (!data) return tournaments.map((t) => ({ tournamentId: String(t.id), name: t.name, status: 'in_progress', results: [] }));
      applyAliases(data, (await loadAliases(dir)).canon);
      const byKey = new Map(data.tournaments.map((t) => [String(t.id ?? ''), t]));
      const byName = new Map(data.tournaments.map((t) => [norm(t.name ?? ''), t]));
      return tournaments.map((known) => {
        const r = byKey.get(String(known.id)) ?? byName.get(norm(known.name));
        const base = { tournamentId: String(known.id), name: known.name };
        if (!r) return { ...base, status: 'in_progress', results: [] };
        if (r.status === 'cancelled') return { ...base, status: 'cancelled', results: [] };
        const semis = r.semifinalists ?? [];
        if (!r.winner || !r.finalist || semis.length !== 2) return { ...base, status: 'in_progress', results: [], anomaly: 'risultato incompleto (servono vincitore, finalista e 2 semifinalisti)' };
        const item = (name, reached) => ({ playerId: slug(name), name, reached });
        return { ...base, status: 'concluded', results: [item(r.winner, 'winner'), item(r.finalist, 'finalist'), ...semis.map((n) => item(n, 'semifinalist'))] };
      });
    },
  };
}
