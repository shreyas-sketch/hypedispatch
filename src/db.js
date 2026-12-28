// Tiny JSON-file store. Everything lives in data/db.json so it survives restarts.
import fs from 'fs';
import path from 'path';
import { dataDir } from './paths.js';

let DIR, FILE;
const EMPTY = { programmes: [], accounts: [], workshops: [], sends: [], history: {} };

let cache = null;

export function db() {
  if (cache) return cache;
  DIR = dataDir();
  FILE = path.join(DIR, 'db.json');
  fs.mkdirSync(DIR, { recursive: true });
  cache = fs.existsSync(FILE)
    ? { ...structuredClone(EMPTY), ...JSON.parse(fs.readFileSync(FILE, 'utf8')) }
    : structuredClone(EMPTY);
  // One-time clean slate (Dec 2026): the old built-in programmes and every workshop that used them are removed,
  // so you can add your own programmes. Sent-message history and the activity log are kept.
  if (!cache.clearedV1) {
    const had = cache.programmes.length || cache.workshops.length;
    cache.programmes = []; cache.workshops = []; cache.history = {};
    delete cache.seeded;
    cache.clearedV1 = new Date().toISOString();
    if (had) cache.log = [{ at: cache.clearedV1, level: 'info', msg: 'All programmes and workshops were cleared for a fresh start. Add your programmes on the Programmes tab.', kind: 'change' }, ...(cache.log || [])];
    fs.writeFileSync(FILE + '.tmp', JSON.stringify(cache, null, 2));
    fs.renameSync(FILE + '.tmp', FILE);
  }
  // One-time (Dec 2026): polls written before they knew the workshop was days away (said "today") or had no emojis.
  // Unapproved ones you haven't edited are cancelled, so a fresh one is written and sent to you to check again.
  if (!cache.pollsV2) {
    for (const p of cache.polls || []) {
      const bad = /\b(today|tonight|tomorrow)\b/i.test([p.question, ...(p.options || [])].join(' ')) || !(p.options || []).every((o) => /\p{Extended_Pictographic}/u.test(o));
      if (p.status === 'draft' && !p.edited && bad) { p.status = 'cancelled'; p.note = 'rewritten after an update (emojis, timing)'; }
    }
    cache.pollsV2 = true;
  }
  for (const p of cache.programmes) delete p.pageText; // older versions stored the whole landing page here
  // Repair workshops a bad request may have damaged in older versions (wrong types would break pages and sends)
  for (const w of cache.workshops) {
    if (!Array.isArray(w.groups)) w.groups = [];
    w.groups = w.groups.filter((g) => g && typeof g.jid === 'string');
    for (const k of ['active', 'dayOf']) if (typeof w[k] === 'string') w[k] = w[k] !== 'false';
  }
  return cache;
}

export function save() {
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cache, null, 2));
  fs.renameSync(tmp, FILE); // atomic swap so a crash never leaves half a file
}

export const newId = () => Math.random().toString(36).slice(2, 10);

// Rolling activity log shown in the dashboard.
// extra: { kind: 'sent' | 'notsent' | 'change' | 'system' | 'info', workshopId, key (send record) }
export function log(level, msg, extra = {}) {
  const d = db();
  d.log = d.log || [];
  d.log.unshift({ at: new Date().toISOString(), level, msg, kind: level === 'error' ? 'notsent' : 'info', ...extra });
  d.log = d.log.slice(0, 3000);
  save();
  console.log(`[${level}] ${msg}`);
}
