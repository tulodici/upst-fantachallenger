// npm run check: valida i file di data/ senza toccare il DB (da lanciare prima del commit).
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { nameKey as slug } from '../src/providers/manual.js';
import { validateRanking, validateDraws, validateResults } from '../src/validate.js';

const dir = process.env.DATA_DIR || path.resolve('data');
let bad = 0;
const show = (title, r) => { console.log(`\n${title}`); for (const e of r.errors) { console.log(`  ERRORE  ${e}`); bad++; } for (const w of r.warnings) console.log(`  avviso  ${w}`); if (!r.errors.length && !r.warnings.length) console.log('  ok'); };
const json = async (f) => JSON.parse(await readFile(f, 'utf8'));
const ranking = await json(path.join(dir, 'ranking.json'));
show('ranking.json', validateRanking(ranking));
const ranked = new Set(ranking.players.map((p) => slug(p.name)));
const drawIds = new Map();
for (const f of (await readdir(path.join(dir, 'draws')).catch(() => [])).filter((x) => x.endsWith('.json')).sort()) {
  const d = await json(path.join(dir, 'draws', f));
  for (const t of d.tournaments ?? []) drawIds.set(String(t.id), new Set((t.draw ?? []).filter((p) => p.name).map((p) => slug(p.name))));
  show(`draws/${f}`, validateDraws(d, ranked));
}
for (const f of (await readdir(path.join(dir, 'results')).catch(() => [])).filter((x) => x.endsWith('.json')).sort()) show(`results/${f}`, validateResults(await json(path.join(dir, 'results', f)), drawIds));
process.exit(bad ? 1 : 0);
