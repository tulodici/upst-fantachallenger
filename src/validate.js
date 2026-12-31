// Controlli sui file dati del provider manuale. `errors` blocca l'import, `warnings` va solo segnalato.
import { nameKey as slug, suggest } from './names.js';

const isBye = (p) => String(p?.name ?? '').toUpperCase() === 'BYE';

export function validateRanking(data) {
  const errors = []; const warnings = [];
  const players = data?.players ?? [];
  if (players.length < 900) errors.push(`ranking: solo ${players.length} giocatori (attesi ~1000)`);
  const ranks = players.map((p) => p.rank);
  if (new Set(ranks).size !== ranks.length) warnings.push('ranking: posizioni ripetute');
  const names = players.map((p) => slug(p.name));
  if (new Set(names).size !== names.length) errors.push('ranking: nomi duplicati');
  if (!players.every((p) => p.name && Number.isInteger(p.rank) && p.rank >= 1)) errors.push('ranking: righe senza nome o posizione');
  return { errors, warnings };
}

/**
 * `ranking`: [{ name, rank }] per riconoscere i nomi sconosciuti. Un nome fuori ranking ma molto simile a uno in ranking
 * BLOCCA l'import (probabile variante di grafia) finche' non si aggiunge l'alias in data/aliases.json; `confirmed` = nomi gia' confermati diversi.
 */
export function validateDraws(data, ranking = [], confirmed = new Set()) {
  const rankedNames = new Set(ranking.map((p) => slug(p.name)));
  const errors = []; const warnings = [];
  const ts = data?.tournaments ?? [];
  if (!ts.length) errors.push('tabelloni: nessun torneo');
  const ids = new Set();
  for (const t of ts) {
    const tag = t.name ?? t.id ?? '?';
    if (!t.name) errors.push(`${tag}: manca il nome`);
    if (ids.has(t.id)) errors.push(`${tag}: id duplicato`);
    ids.add(t.id);
    const draw = t.draw ?? [];
    if (draw.length === 0) { warnings.push(`${tag}: solo calendario, tabellone non ancora disponibile`); continue; }
    const real = draw.filter((p) => p.name && !isBye(p));
    if (draw.length % 2 !== 0 || draw.length < 16 || draw.length > 64) errors.push(`${tag}: tabellone di ${draw.length} posti (attesi pari, 16-64)`);
    const dupes = real.map((p) => slug(p.name)).filter((s, i, a) => a.indexOf(s) !== i);
    if (dupes.length) errors.push(`${tag}: giocatori ripetuti (${[...new Set(dupes)].join(', ')})`);
    const seeds = real.map((p) => p.seed).filter((s) => /^\d+$/.test(String(s ?? '')));
    const seedNums = seeds.map(Number);
    if (new Set(seedNums).size !== seedNums.length) errors.push(`${tag}: teste di serie duplicate`);
    if (seedNums.length === 0) errors.push(`${tag}: nessuna testa di serie (il bonus Underdog sarebbe disattivato)`);
    else {
      const max = Math.max(...seedNums);
      if (max !== seedNums.length) warnings.push(`${tag}: teste di serie ${seedNums.length} ma la più alta è ${max} (controlla i numeri)`);
      if (seedNums.length > 16) errors.push(`${tag}: troppe teste di serie (${seedNums.length})`);
    }
    const unknown = rankedNames.size ? real.filter((p) => !rankedNames.has(slug(p.name))).map((p) => p.name) : [];
    const plain = [];
    for (const n of unknown) {
      const s = confirmed.has(slug(n)) ? null : suggest(n, ranking);
      if (s) errors.push(`${tag}: "${n}" non è nel ranking ma somiglia a "${s.name}" (${s.rank ?? '?'}°, ${s.why}). Stessa persona: aggiungi "${n}": "${s.name}" in data/aliases.json. Persona diversa: aggiungi "${n}": "${n}".`);
      else plain.push(n);
    }
    if (plain.length) warnings.push(`${tag}: ${plain.length} fuori dai primi 1000 (esordienti o senza punti ATP?): ${plain.slice(0, 25).join(', ')}${plain.length > 25 ? '…' : ''}`);
    if (!real.every((p) => p.country)) warnings.push(`${tag}: alcuni giocatori senza nazione`);
  }
  return { errors, warnings };
}

/** `drawsByTournament`: Map id -> Set di slug dei partecipanti (se noti) per verificare che l'esito sia coerente. */
export function validateResults(data, drawsByTournament = new Map(), drawNames = new Map()) {
  const errors = []; const warnings = [];
  for (const t of data?.tournaments ?? []) {
    const tag = t.name ?? t.id ?? '?';
    if (t.status === 'cancelled') continue;
    const four = [t.winner, t.finalist, ...(t.semifinalists ?? [])];
    if (four.length !== 4 || four.some((n) => !n)) { errors.push(`${tag}: servono vincitore, finalista e 2 semifinalisti`); continue; }
    if (new Set(four.map(slug)).size !== 4) errors.push(`${tag}: i quattro nomi non sono tutti diversi`);
    const draw = drawsByTournament.get(String(t.id));
    if (draw) {
      for (const n of four) if (!draw.has(slug(n))) {
        const s = suggest(n, (drawNames.get(String(t.id)) ?? []).map((name) => ({ name })));
        errors.push(`${tag}: ${n} non è nel tabellone${s ? ` (forse "${s.name}": ${s.why}; se è lui correggi il nome o aggiungi l'alias in data/aliases.json)` : ''}`);
      }
    } else warnings.push(`${tag}: tabellone non noto, esito non verificabile`);
  }
  return { errors, warnings };
}
