// Confronto tra nomi di giocatori: suggerimenti per varianti di grafia e alias confermati (data/aliases.json).
import { readFile } from 'node:fs/promises';
import path from 'node:path';

export const nameKey = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
const tokens = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

export function distance(a, b) {
  if (a === b) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}

/**
 * Il giocatore piu' simile a `name` tra `candidates` ([{ name, rank? }]), oppure null.
 * Riconosce: ordine invertito ("Zhou Yi" / "Yi Zhou"), nome abbreviato ("Mac" / "Mackenzie McDonald"), refusi di 1-2 lettere.
 */
export function suggest(name, candidates) {
  const key = nameKey(name);
  const tk = tokens(name);
  const sorted = [...tk].sort().join('');
  const last = tk[tk.length - 1];
  const first = tk.slice(0, -1).join('');
  let best = null;
  for (const c of candidates) {
    const ck = nameKey(c.name);
    if (ck === key) continue;
    const ct = tokens(c.name);
    let score = null; let why = null;
    if ([...ct].sort().join('') === sorted) { score = 0; why = 'nome e cognome in ordine diverso'; }
    else if (distance(key, ck) <= (key.length >= 12 ? 2 : 1)) { score = 1 + distance(key, ck); why = 'grafia molto simile'; }
    else if (ct[ct.length - 1] === last && last) {
      const cf = ct.slice(0, -1).join('');
      if (first && cf && (cf.startsWith(first) || first.startsWith(cf))) { score = 2; why = 'nome abbreviato o esteso'; }
      else if (first && cf && distance(first, cf) <= 1) { score = 3; why = 'nome scritto in modo diverso'; }
    }
    if (score != null && (!best || score < best.score)) best = { name: c.name, rank: c.rank ?? null, why, score };
  }
  return best;
}

/** data/aliases.json: { "Variante": "Nome nel ranking" }. Un alias uguale a se stesso conferma che sono due giocatori diversi. */
export async function loadAliases(dir) {
  let raw = {};
  try { raw = JSON.parse(await readFile(path.join(dir, 'aliases.json'), 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw new Error(`aliases.json non valido: ${e.message}`); }
  const map = new Map(); const confirmed = new Set();
  for (const [alias, target] of Object.entries(raw)) {
    if (alias.startsWith('_')) continue; // chiavi di commento
    if (nameKey(alias) === nameKey(target)) confirmed.add(nameKey(alias)); else map.set(nameKey(alias), String(target));
  }
  return { canon: (n) => map.get(nameKey(n)) ?? n, confirmed, size: map.size };
}

/** Applica gli alias ai nomi di tabelloni e risultati (modifica `data`). */
export function applyAliases(data, canon) {
  for (const t of data?.tournaments ?? []) {
    for (const p of t.draw ?? []) if (p.name) p.name = canon(p.name);
    for (const k of ['winner', 'finalist']) if (t[k]) t[k] = canon(t[k]);
    if (t.semifinalists) t.semifinalists = t.semifinalists.map(canon);
  }
  return data;
}
