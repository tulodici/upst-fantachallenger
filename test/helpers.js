import { openDb } from '../src/db.js';
import { createCore } from '../src/core.js';
import { createMockProvider } from '../src/providers/mock.js';
import { romeToUtc } from '../src/time.js';

/** Core con DB SQLite in memoria, provider mock e orologio controllabile. */
export async function makeCore({ startAt = romeToUtc('2026-11-23', 10, 0), provider = createMockProvider() } = {}) {
  let current = startAt;
  const clock = () => current;
  const db = await openDb();
  const sent = [];
  const bot = {
    sendMessage: async (id, text) => { sent.push({ id, text }); return true; },
    notifyAdmins: async (text) => { sent.push({ admin: true, text }); },
  };
  const core = createCore({ db, provider, bot, clock, config: {} });
  return {
    core, db, sent, provider,
    setNow: (d) => { current = d; },
    at: (date, hh, mm = 0) => { current = romeToUtc(date, hh, mm); },
  };
}
