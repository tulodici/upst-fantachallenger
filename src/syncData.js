// Sincronizza i file di data/ con il DB all'avvio: importa solo cio' che e' cambiato (hash del file), controlla i dati
// e manda agli admin un riepilogo. Se i controlli bloccanti falliscono, non importa nulla di quel file.
import { readFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { nameKey as slug, loadAliases, applyAliases } from './names.js';
import { validateRanking, validateDraws, validateResults } from './validate.js';

const hashOf = (text) => createHash('sha256').update(text).digest('hex');

export async function syncManualData({ core, db, bot, dir = process.env.DATA_DIR || path.resolve('data') }) {
  const report = [];
  const changed = async (key, text) => {
    const h = hashOf(text);
    const row = await db.get('SELECT v FROM meta WHERE k = ?', [key]);
    return row?.v === h ? null : h;
  };
  const remember = (key, h) => db.run('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v', [key, h]);
  const read = async (file) => { try { return await readFile(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };
  const list = async (sub) => { try { return (await readdir(path.join(dir, sub))).filter((f) => f.endsWith('.json')).sort(); } catch { return []; } };
  const parse = (text, label) => { try { return JSON.parse(text); } catch (e) { report.push(`❌ ${label}: JSON non valido (${String(e.message).slice(0, 80)}). File ignorato.`); return null; } };
  const flag = (r) => [...r.errors.map((e) => `❌ ${e}`), ...r.warnings.map((w) => `⚠️ ${w}`)];

  let aliases;
  try { aliases = await loadAliases(dir); } catch (e) { report.push(`❌ ${e.message}. Alias ignorati.`); aliases = { canon: (n) => n, confirmed: new Set() }; }

  // ranking
  const rText = await read(path.join(dir, 'ranking.json'));
  let ranking = [];
  if (rText) {
    const data = parse(rText, 'ranking.json');
    if (data) ranking = (data.players ?? []).map((p) => ({ name: p.name, rank: p.rank }));
    const h = data ? await changed('manual:ranking', rText) : null;
    if (h) {
      const v = validateRanking(data);
      if (v.errors.length) report.push(`Ranking NON importato:`, ...flag(v));
      else { const r = await core.importRanking({ asWeek: core.defaultKey('ranking') }); await remember('manual:ranking', h); report.push(`✅ Ranking importato: ${r.players} giocatori (${data.asOf ?? 'senza data'})`, ...flag(v)); }
    }
  }

  // tabelloni
  const drawIds = new Map(); const drawNames = new Map();
  for (const f of await list('draws')) {
    const week = f.replace('.json', '');
    const text = await read(path.join(dir, 'draws', f));
    const data = parse(text, `draws/${f}`);
    if (!data) continue;
    applyAliases(data, aliases.canon);
    for (const t of data.tournaments ?? []) { drawIds.set(String(t.id), new Set((t.draw ?? []).filter((p) => p.name).map((p) => slug(p.name)))); drawNames.set(String(t.id), (t.draw ?? []).filter((p) => p.name).map((p) => p.name)); }
    const h = await changed(`manual:draws:${week}`, text);
    if (!h) continue;
    const v = validateDraws(data, ranking, aliases.confirmed);
    if (v.errors.length) { report.push(`Tabelloni ${week} NON importati:`, ...flag(v)); continue; }
    const r = await core.importDraws(week);
    await remember(`manual:draws:${week}`, h);
    const lines = data.tournaments.map((t) => {
      const real = t.draw.filter((p) => p.name && String(p.name).toUpperCase() !== 'BYE');
      const seeds = real.filter((p) => /^\d+$/.test(String(p.seed ?? ''))).length;
      const q = real.filter((p) => String(p.seed ?? '').toUpperCase() === 'Q').length;
      return `• ${t.name}: ${real.length} giocatori, ${seeds} teste di serie, ${q} qualificati`;
    });
    report.push(`✅ Tabelloni settimana ${week}: ${r.tournaments} tornei`, ...lines, ...flag(v));
    if (r.removedPlayers) report.push(`⚠️ ${r.removedPlayers} giocatori non più nei tabelloni (ritiri o cambi): ${r.withdrawn.length} scelte da correggere`);
    for (const w of r.withdrawn ?? []) {
      if (String(w.telegramId).startsWith('demo-')) continue;
      await bot.sendMessage?.(w.telegramId, `⚠️ ${w.player} non è più nel tabellone di ${w.tournament} (ritiro o cambio). Apri l'app e cambia la scelta entro martedì alle 15:00.`, { openApp: true });
    }
  }

  // risultati
  for (const f of await list('results')) {
    const week = f.replace('.json', '');
    const text = await read(path.join(dir, 'results', f));
    const h = await changed(`manual:results:${week}`, text);
    if (!h) continue;
    const data = parse(text, `results/${f}`);
    if (!data) continue;
    applyAliases(data, aliases.canon);
    const v = validateResults(data, drawIds, drawNames);
    if (v.errors.length) { report.push(`Risultati ${week} NON importati:`, ...flag(v)); continue; }
    const r = await core.importResults(week);
    await remember(`manual:results:${week}`, h);
    report.push(`✅ Risultati settimana ${week}: ${r.concluded}/${r.tournaments} tornei conclusi, punti ricalcolati`, ...flag(v));
  }

  if (report.length) await bot.notifyAdmins(`📥 Dati aggiornati\n${report.join('\n')}`);
  return report;
}
