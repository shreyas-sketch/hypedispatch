import 'dotenv/config';
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import crypto from 'crypto';
import { db, save, newId, log } from './db.js';
import { startAccount, accountStatus, listGroups, logoutAccount, sendText, resyncAccount } from './wa.js';
import { fetchPageText, extractFacts, composeMessage, withLinks, composePoll, cleanPoll } from './ai.js';
import { pollTimeOf, sendPreview, previewNumber } from './polls.js';
import { startScheduler, RESCHEDULE_DELAY_MIN, lineup } from './scheduler.js';
import { nowParts, phaseFor, prettyTime, prettyDate } from './time.js';
import { resolve, timeLabelOf, displayName, syncWorkshopGroups, lengthOf, lengthText, lengthInfo, datesOf, snapshotOf, rescheduledTo, forPhase, hasSetup, setupText, SETUP_PHASES } from './workshop.js';
import { onRailway, storageIsTemporary, dataDir } from './paths.js';

const app = express();
// Railway: the real client IP and https come from its proxy. Elsewhere that header could be faked, so ignore it.
app.set('trust proxy', onRailway() || process.env.TRUST_PROXY === '1' ? 1 : false);
app.use(express.json({ limit: '2mb' }));

// ----- login session: a signed cookie, valid for SESSION_DAYS. Changing the password logs everyone out. -----
const SESSION_DAYS = 30;
const sign = (exp) => crypto.createHmac('sha256', `hype-dispatch|${process.env.DASHBOARD_PASSWORD}`).update(String(exp)).digest('base64url');
const makeToken = () => { const exp = Date.now() + SESSION_DAYS * 86400_000; return `${exp}.${sign(exp)}`; };
function safeEqual(a, b) {
  const x = crypto.createHash('sha256').update(a).digest(), y = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(x, y);
}
function loggedIn(req) {
  const m = /(?:^|;\s*)hd_session=([^;]+)/.exec(req.headers.cookie || '');
  if (!m) return false;
  const [exp, sig] = decodeURIComponent(m[1]).split('.');
  return Number(exp) > Date.now() && !!sig && safeEqual(sig, sign(exp));
}
const sessionCookie = (req, value, maxAge) => `hd_session=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${req.secure ? '; Secure' : ''}`;

// Health check for Railway (before the password, and reveals nothing)
app.get('/healthz', (req, res) => res.send('ok'));

// Only this PC by default. On Railway (or with HOST=0.0.0.0) it's reachable by others, so a password is required.
const HOST = process.env.HOST || (onRailway() ? '0.0.0.0' : '127.0.0.1');
const isPublic = !['127.0.0.1', 'localhost', '::1'].includes(HOST);
const PASS = process.env.DASHBOARD_PASSWORD;
const LOCKED = isPublic && !PASS; // never expose the controls for your WhatsApp numbers without a password
const PUB = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const page = (file) => (req, res) => res.sendFile(path.join(PUB, file));

// Public pages: the landing page, login and privacy, plus their images
app.use('/assets', express.static(path.join(PUB, 'assets'), { maxAge: '1h' }));
app.get('/', page('landing.html'));
app.get('/privacy', page('privacy.html'));
app.get('/login', (req, res) => (!LOCKED && (!PASS || loggedIn(req)) ? res.redirect('/app') : page('login.html')(req, res)));
app.get('/api/auth', (req, res) => res.json({ locked: LOCKED, needsPassword: !!PASS, loggedIn: !LOCKED && (!PASS || loggedIn(req)) }));

const tries = new Map(); // ip -> { n, until }: slows down password guessing
app.post('/api/login', (req, res) => {
  if (LOCKED) return res.status(503).json({ error: 'Login is switched off until DASHBOARD_PASSWORD is set on the server.' });
  if (!PASS) return res.json({ ok: true });
  const ip = req.ip || 'x';
  if (tries.size > 5000) for (const [k, v] of tries) if (Date.now() > v.until) tries.delete(k); // forget old attempts
  const t = tries.get(ip);
  if (t && t.n >= 8 && Date.now() < t.until) return res.status(429).json({ error: 'Too many attempts. Wait 15 minutes and try again.' });
  if (!safeEqual(String(req.body?.password || ''), PASS)) {
    const n = t && Date.now() < t.until ? t.n + 1 : 1;
    tries.set(ip, { n, until: Date.now() + 15 * 60_000 });
    return res.status(401).json({ error: 'That password is not right.' });
  }
  tries.delete(ip);
  res.setHeader('Set-Cookie', sessionCookie(req, makeToken(), SESSION_DAYS * 86400));
  res.json({ ok: true });
});
app.post('/api/logout', (req, res) => { res.setHeader('Set-Cookie', sessionCookie(req, '', 0)); res.json({ ok: true }); });

// Everything below needs a login
app.use((req, res, next) => {
  if (LOCKED) {
    if (req.path.startsWith('/api')) return res.status(503).json({ error: 'Set DASHBOARD_PASSWORD on the server first' });
    return res.redirect('/login');
  }
  if (!PASS || loggedIn(req)) return next();
  if (req.path.startsWith('/api')) return res.status(401).json({ error: 'Please log in again', login: true });
  res.redirect('/login');
});
app.get(['/app', '/app/'], page('app.html'));

// Promise.resolve().then() so synchronous throws also come back as { error } instead of an HTML stack trace
const wrap = (fn) => (req, res) => Promise.resolve().then(() => fn(req, res)).catch((e) => res.status(400).json({ error: e.message }));
const findWs = (id) => { const w = db().workshops.find((x) => x.id === id); if (!w) throw new Error('Workshop not found'); return w; };
// Only ids we created are allowed near the file system (auth folders are deleted by id)
const findAcc = (id) => { const a = db().accounts.find((x) => x.id === id); if (!a) throw new Error('WhatsApp number not found'); return a; };
const findProg = (id) => { const p = db().programmes.find((x) => x.id === id); if (!p) throw new Error('Programme not found'); return p; };
// A real calendar date (rejects "tomorrow", "2026-02-30", "")
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '') && new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s;
const isTime = (s) => /^([01]\d|2[0-3]):[0-5]\d$/.test(s || '');
// Workshop length in days: 1-5, or blank to follow the programme's name ("2-Day ...")
// Dates of day 2, 3, ...: real dates, each after the one before (they don't have to be back to back)
function parseMoreDates(list, day1, days) {
  if (days <= 1) return [];
  if (list == null || list === '') return undefined; // not given: the following days
  if (!Array.isArray(list)) throw new Error('Later day dates must be a list');
  const out = list.slice(0, days - 1).map((x) => String(x || '').trim());
  if (out.length < days - 1) throw new Error(`Pick the date of each day (${days} days)`);
  let prev = day1;
  out.forEach((d, i) => {
    if (!isDate(d)) throw new Error(`Pick the Day ${i + 2} date`);
    if (d <= prev) throw new Error(`Day ${i + 2} must be after Day ${i + 1}`);
    prev = d;
  });
  return out;
}
function parseDays(v) {
  if (v === '' || v == null) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 5) throw new Error('Workshop length must be 1 to 5 days');
  return n;
}

const safe = (fn, fallback) => { try { return fn(); } catch (e) { console.error('state:', e.message); return fallback; } };

// ----- state -----
app.get('/api/state', (req, res) => {
  const d = db();
  const { date, hm } = nowParts();
  res.json({
    now: { date, hm },
    aiReady: !!process.env.ANTHROPIC_API_KEY,
    storageWarning: storageIsTemporary(),
    nowMs: Date.now(),
    tz: process.env.TIMEZONE || 'Asia/Kolkata',
    rescheduleDelay: RESCHEDULE_DELAY_MIN(),
    lineup: safe(() => lineup(), []),
    programmes: d.programmes.map((p) => ({ ...p, pageText: undefined })),
    accounts: d.accounts.map((a) => ({ ...a, ...accountStatus(a.id) })),
    workshops: d.workshops.map((w) => ({ ...w, displayName: safe(() => displayName(w), 'Workshop'), timeLabelShown: safe(() => timeLabelOf(w), ''), daysShown: safe(() => lengthOf(w), 1), daysSource: safe(() => lengthInfo(w).source, 'default'), datesShown: safe(() => datesOf(w), [w.date]), setupShown: safe(() => setupText(w), ''), today: safe(() => phaseFor(w, date), {}) })),
    sends: d.sends.slice(0, 60),
    polls: (d.polls || []).slice(0, 80),
    settings: { pollPreviewTo: previewNumber() },
    log: (d.log || []).slice(0, 200),
  });
});

// ----- WhatsApp numbers -----
app.post('/api/accounts', wrap(async (req, res) => {
  const name = (req.body.name || '').trim() || `Number ${db().accounts.length + 1}`;
  const acc = { id: newId(), name };
  db().accounts.push(acc); save();
  await startAccount(acc.id);
  res.json(acc);
}));
app.post('/api/accounts/:id/connect', wrap(async (req, res) => { await startAccount(findAcc(req.params.id).id); res.json({ ok: true }); }));
app.delete('/api/accounts/:id', wrap(async (req, res) => {
  await logoutAccount(findAcc(req.params.id).id);
  db().accounts = db().accounts.filter((a) => a.id !== req.params.id); save();
  res.json({ ok: true });
}));
app.post('/api/accounts/:id/resync', wrap(async (req, res) => {
  const acc = findAcc(req.params.id);
  const status = await resyncAccount(acc.id);
  if (status === 'scan-qr') return res.json({ status, message: `${acc.name} needs to be linked again: scan the new QR` });
  if (status !== 'connected') throw new Error(`${acc.name} couldn't reconnect (${status}). Check that the phone is online and this server has internet, then try again.`);
  const groups = await listGroups(acc.id);
  const { renamed, missing, wrongKind } = syncWorkshopGroups(acc.id, groups);
  save();
  const message = `${acc.name} resynced: ${groups.length} groups${renamed ? `, ${renamed} renamed` : ''}`
    + (missing.length ? `. No longer in: ${missing.map((m) => `${m.group} (${m.workshop})`).join(', ')}` : '')
    + (wrongKind.length ? `. These workshops have a community itself picked, which can't receive messages; pick its announcements group instead: ${wrongKind.map((m) => `${m.group} (${m.workshop})`).join(', ')}` : '');
  log(missing.length || wrongKind.length ? 'warn' : 'info', message, { kind: 'system' });
  res.json({ status, groups: groups.length, renamed, missing, wrongKind, message });
}));
app.get('/api/accounts/:id/groups', wrap(async (req, res) => res.json(await listGroups(findAcc(req.params.id).id))));

// ----- programmes (one per landing page) -----
app.post('/api/programmes', wrap((req, res) => {
  const p = { id: newId(), name: req.body.name || 'New programme', landingUrl: req.body.landingUrl || '', focus: req.body.focus || '', title: req.body.title || '', host: req.body.host || '', signature: req.body.signature || '', factSheet: null };
  db().programmes.push(p); save(); res.json(p);
}));
app.put('/api/programmes/:id', wrap((req, res) => {
  const p = findProg(req.params.id);
  if ('factSheet' in req.body && req.body.factSheet !== null && (typeof req.body.factSheet !== 'object' || Array.isArray(req.body.factSheet))) throw new Error('The fact sheet must be JSON like { "title": "…" }');
  for (const k of ['name', 'title', 'host', 'landingUrl', 'focus', 'signature']) if (k in req.body && typeof req.body[k] !== 'string') throw new Error(`${k} must be text`);
  for (const k of ['name', 'title', 'host', 'landingUrl', 'focus', 'signature', 'factSheet']) if (k in req.body) p[k] = req.body[k];
  save(); res.json({ ...p, pageText: undefined });
}));
app.delete('/api/programmes/:id', wrap((req, res) => {
  if (db().workshops.some((w) => w.programmeId === req.params.id)) throw new Error('Some workshops still use this programme');
  db().programmes = db().programmes.filter((p) => p.id !== req.params.id); save(); res.json({ ok: true });
}));
// Read landing page (or pasted text) -> fact sheet
app.post('/api/programmes/:id/facts', wrap(async (req, res) => {
  const p = findProg(req.params.id);
  const pageText = req.body.pastedText?.trim() || await fetchPageText(p.landingUrl);
  delete p.pageText;
  p.pageChars = pageText.length;
  p.factSheet = await extractFacts(pageText, p.focus);
  p.factsAt = new Date().toISOString();
  save();
  log('info', `${p.name}: fact sheet built from landing page`, { kind: 'change' });
  res.json(p.factSheet);
}));

// ----- workshops (a dated run of a programme, sent to its communities) -----
const FIELDS = ['name', 'programmeId', 'date', 'startTime', 'timeLabel', 'sendTime', 'dayOf', 'dayOfTime',
  'account', 'groups', 'zoomLink', 'formLink', 'active', 'firstSendDate', 'days', 'moreDates',
  'endTime', 'setupDate', 'setupTime', 'setupEndTime', 'setupLink', 'setupNote', 'polls', 'pollTime'];
// The setup call (optional): a date before day 1 and a start time; end time, link and a note are optional
function checkSetup(next) {
  if (!next.setupDate) { for (const k of ['setupTime', 'setupEndTime', 'setupLink', 'setupNote']) next[k] = ''; return; }
  if (!isDate(next.setupDate)) throw new Error('Pick the setup call date');
  if (next.setupDate >= next.date) throw new Error('The setup call must be before the workshop (Day 1)');
  if (!next.setupTime) throw new Error('Pick the setup call start time');
  if (next.setupEndTime && next.setupEndTime <= next.setupTime) throw new Error('The setup call must end after it starts');
}
// Check everything on a copy first, so a bad request can never leave a half-changed workshop behind
function applyFields(ws, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Bad request');
  const next = { ...ws };
  for (const k of FIELDS) if (k in body) next[k] = body[k];
  const str = (k) => { if (next[k] == null) next[k] = ''; if (typeof next[k] !== 'string') throw new Error(`${k} must be text`); next[k] = next[k].trim(); };
  ['name', 'programmeId', 'date', 'startTime', 'timeLabel', 'sendTime', 'dayOfTime', 'account', 'zoomLink', 'formLink', 'firstSendDate',
    'endTime', 'setupDate', 'setupTime', 'setupEndTime', 'setupLink', 'setupNote', 'pollTime'].forEach(str);
  if (!isDate(next.date)) throw new Error('Pick the workshop date');
  if (!next.programmeId) throw new Error('Pick which programme (landing page) this is');
  if (next.programmeId !== ws.programmeId && !db().programmes.some((p) => p.id === next.programmeId)) throw new Error('That programme no longer exists');
  // only check the number when it's being changed, so a workshop whose number was removed can still be paused/edited
  if (next.account && next.account !== ws.account && !db().accounts.some((a) => a.id === next.account)) throw new Error('That WhatsApp number no longer exists');
  const TIME_NAMES = { startTime: 'Start time', endTime: 'End time', setupTime: 'Setup call start time', setupEndTime: 'Setup call end time' };
  for (const k of ['startTime', 'endTime', 'setupTime', 'setupEndTime', 'sendTime', 'dayOfTime', 'pollTime']) if (next[k] && !isTime(next[k])) throw new Error(`${TIME_NAMES[k] || 'Message time'} must look like 19:00`);
  if (next.endTime && next.startTime && next.endTime <= next.startTime) throw new Error('The workshop must end after it starts');
  if (next.setupNote.length > 300) throw new Error('Keep the setup call note under 300 characters');
  checkSetup(next);
  if (next.firstSendDate && !isDate(next.firstSendDate)) throw new Error('"Start sending from" must be a date');
  for (const k of ['zoomLink', 'formLink', 'setupLink']) if (next[k] && !/^https?:\/\/\S+$/i.test(next[k])) throw new Error(`The ${{ zoomLink: 'Zoom', formLink: 'bonus form', setupLink: 'setup call' }[k]} link must start with https://`);
  for (const k of ['active', 'dayOf', 'polls']) if (k in body) next[k] = body[k] !== false && body[k] !== 'false';
  if ('days' in body) next.days = parseDays(body.days);
  if ('days' in body || 'moreDates' in body || 'date' in body) {
    const more = parseMoreDates(next.moreDates, next.date, lengthOf(next));
    next.moreDates = more?.length ? more : undefined; // undefined (not delete): Object.assign below must clear it
  }
  if (!Array.isArray(next.groups)) throw new Error('groups must be a list');
  next.groups = next.groups.filter((g) => g && typeof g.jid === 'string' && g.jid).map((g) => ({ jid: g.jid, name: String(g.name || g.jid) }));
  Object.assign(ws, next);
  return ws;
}
app.post('/api/workshops', wrap((req, res) => {
  const ws = applyFields({
    id: newId(), sendTime: '11:00', dayOf: true, dayOfTime: '10:00', groups: [], active: true, polls: true, pollTime: '16:00',
    firstSendDate: nowParts().date,
  }, req.body);
  db().workshops.push(ws); save();
  log('info', `${displayName(ws)}: created${ws.groups.length ? `, ${ws.groups.length} groups, auto-send on` : ''}`, { kind: 'change', workshopId: ws.id });
  res.json(ws);
}));
const LABELS = { polls: 'polls', pollTime: 'poll time', date: 'workshop date', startTime: 'start time', sendTime: 'daily message time', dayOf: 'workshop-day message', dayOfTime: 'workshop-day message time',
  endTime: 'end time', setupDate: 'setup call date', setupTime: 'setup call start', setupEndTime: 'setup call end', setupLink: 'setup call link', setupNote: 'setup call note',
  active: 'sending', firstSendDate: 'start sending from', days: 'length', moreDates: 'Day 2+ dates', formLink: 'bonus form link', zoomLink: 'Zoom link', account: 'sending number', programmeId: 'programme', name: 'name', timeLabel: 'time wording' };
const shown = (k, v) => k === 'days' ? (v ? lengthText(v) : 'from the programme') : k === 'active' ? (v === false ? 'paused' : 'on') : k === 'dayOf' || k === 'polls' ? (v === false ? 'off' : 'on') : (v || '(blank)');
app.put('/api/workshops/:id', wrap((req, res) => {
  const ws = findWs(req.params.id);
  const before = structuredClone(ws);
  applyFields(ws, req.body);
  save();
  const changes = Object.keys(LABELS).filter((k) => k in req.body && JSON.stringify(before[k] ?? '') !== JSON.stringify(ws[k] ?? ''))
    .map((k) => ['formLink', 'zoomLink', 'account', 'programmeId', 'name', 'timeLabel', 'setupLink', 'setupNote'].includes(k) ? `${LABELS[k]} changed` : k === 'moreDates' ? `${LABELS[k]} → ${(ws.moreDates || []).join(', ') || 'the following days'}` : `${LABELS[k]} ${shown(k, before[k])} → ${shown(k, ws[k])}`);
  const g = (x) => (x.groups || []).map((y) => y.jid).sort().join();
  if (g(before) !== g(ws)) changes.push(`groups: ${ws.groups.length} picked (${ws.groups.map((y) => y.name).join(', ') || 'none'})`);
  if (changes.length) log('info', `${displayName(ws)}: ${changes.join('; ')}`, { kind: 'change', workshopId: ws.id });
  res.json(ws);
}));
app.delete('/api/workshops/:id', wrap((req, res) => {
  const ws = findWs(req.params.id);
  db().workshops = db().workshops.filter((w) => w.id !== req.params.id);
  for (const p of db().polls || []) if (p.workshopId === ws.id && ['draft', 'approved'].includes(p.status)) { p.status = 'cancelled'; p.note = 'the workshop was deleted'; }
  save();
  log('info', `${displayName(ws)}: deleted`, { kind: 'change', workshopId: ws.id });
  res.json({ ok: true });
}));

// Reschedule: saved now, announced a few minutes later (so it can still be cancelled) or immediately with sendNow
app.post('/api/workshops/:id/reschedule', wrap((req, res) => {
  const ws = findWs(req.params.id);
  const { startTime, endTime, timeLabel, sendNow, setupTime, setupEndTime } = req.body;
  const setupDate = req.body.setupDate || '', noSetup = !!req.body.noSetup;
  for (const [t, label] of [[endTime, 'end time'], [setupTime, 'setup call start time'], [setupEndTime, 'setup call end time']]) if (t && !isTime(t)) throw new Error(`The new ${label} must look like 19:00`);
  if (setupDate && !isDate(setupDate)) throw new Error('Pick the new setup call date');
  const date = req.body.date || ws.date; // blank = same date (e.g. only the length changes)
  const days = parseDays(req.body.days);
  if (!isDate(date)) throw new Error('Pick the new date');
  if (startTime && !isTime(startTime)) throw new Error('The new start time must look like 19:00');
  if (date < nowParts().date) throw new Error('The new date is in the past');
  const lengthChanges = days && days !== lengthOf(ws);
  const newDays = days || lengthOf(ws);
  const more = parseMoreDates(req.body.moreDates, date, newDays);
  const after = rescheduledTo(ws, { date, days: newDays, moreDates: more, startTime, endTime, setupDate, setupTime, setupEndTime, noSetup });
  if (hasSetup(after) || setupDate) {
    if (after.setupDate >= after.date) throw new Error('The setup call must be before the workshop (Day 1)');
    if (setupDate && setupDate < nowParts().date) throw new Error('The new setup call date is in the past');
    if (!setupDate && hasSetup(ws) && ws.setupDate >= nowParts().date && after.setupDate < nowParts().date) throw new Error(`Moving Day 1 would move the setup call to ${after.setupDate}, which has passed. Pick the new setup call date too.`);
    if (!after.setupTime) throw new Error('Pick the setup call start time');
  }
  const same = after.date === ws.date && after.days === lengthOf(ws) && after.moreDates.join() === datesOf(ws).slice(1).join() && timeLabelOf(after) === timeLabelOf(ws) && setupText(after) === setupText(ws);
  if (same) throw new Error('Nothing changed: that is the same dates, times, length and setup call');
  const sendAt = new Date(Date.now() + (sendNow ? 0 : RESCHEDULE_DELAY_MIN() * 60_000)).toISOString();
  ws.pendingReschedule = { date, ...(lengthChanges ? { days } : {}), ...(newDays > 1 ? { moreDates: after.moreDates } : {}), startTime: startTime || '', endTime: endTime || '', timeLabel: timeLabel || '',
    ...(setupDate ? { setupDate } : {}), ...(setupTime ? { setupTime } : {}), ...(setupEndTime ? { setupEndTime } : {}), ...(noSetup ? { noSetup } : {}), sendNow: !!sendNow, enteredDate: nowParts().date, enteredAt: new Date().toISOString(), sendAt };
  save();
  log('info', `${displayName(ws)}: reschedule to ${[date, ...after.moreDates].join(' + ')}${lengthChanges ? ` (${lengthText(days)})` : ''} saved, ${sendNow ? 'announcing now' : `announcing in ${RESCHEDULE_DELAY_MIN()} min`}`, { kind: 'change', workshopId: ws.id });
  res.json(ws.pendingReschedule);
}));
app.delete('/api/workshops/:id/reschedule', wrap((req, res) => {
  const ws = findWs(req.params.id); delete ws.pendingReschedule; save();
  log('info', `${displayName(ws)}: pending reschedule cancelled`, { kind: 'change', workshopId: ws.id });
  res.json({ ok: true });
}));

// Full activity history (fetched when the Activity tab is open)
app.get('/api/activity', (req, res) => {
  const d = db();
  res.json({ log: d.log || [], sends: d.sends });
});

// Preview a message for any phase (nothing is sent, nothing is saved)
app.post('/api/workshops/:id/preview', wrap(async (req, res) => {
  const ws = findWs(req.params.id);
  const phase = req.body.phase || 'hype';
  if (!['hype', 'tomorrow', 'dayof', 'reschedule', ...SETUP_PHASES].includes(phase)) throw new Error('Unknown message type');
  if (SETUP_PHASES.includes(phase) && !hasSetup(ws)) throw new Error('This workshop has no setup call');
  let r;
  if (phase === 'reschedule') {
    const pr = ws.pendingReschedule || { ...req.body, date: req.body.date || ws.date };
    if (!isDate(pr.date)) throw new Error('Enter the new date first');
    const days = parseDays(pr.days) || lengthOf(ws);
    r = resolve(rescheduledTo(ws, { ...pr, days, moreDates: parseMoreDates(pr.moreDates, pr.date, days) }), snapshotOf(ws));
  } else r = resolve(ws);
  r = forPhase(r, phase, nowParts().date);
  if (!r) throw new Error("This programme's fact sheet isn't built yet");
  const out = await composeMessage(r, phase, db().history[ws.id] || [], nowParts().date);
  res.json({ ...out, text: withLinks(out.text, r, phase) });
}));

// Send a preview to one chat (e.g. your own test group) to see it in WhatsApp
app.post('/api/workshops/:id/test', wrap(async (req, res) => {
  const ws = findWs(req.params.id);
  if (!req.body.jid || !req.body.text) throw new Error('Pick a group and write a preview first');
  await sendText(ws.account, req.body.jid, req.body.text);
  const group = (Array.isArray(ws.groups) ? ws.groups : []).find((g) => g.jid === req.body.jid)?.name || req.body.jid;
  log('info', `${displayName(ws)}: preview sent by hand to ${group}`, { kind: 'sent', workshopId: ws.id, manualText: req.body.text });
  res.json({ ok: true });
}));

// ----- polls -----
// Your WhatsApp number for poll previews (digits with country code, e.g. 919876543210)
app.put('/api/settings', wrap((req, res) => {
  const d = db();
  d.settings ||= {};
  if ('pollPreviewTo' in req.body) {
    const n = String(req.body.pollPreviewTo || '').replace(/[\s()+-]/g, '');
    if (n && !/^\d{10,15}$/.test(n)) throw new Error('Enter your WhatsApp number with the country code, digits only, e.g. 919876543210');
    if (/^\d{10}$/.test(n)) throw new Error('Add the country code in front, e.g. 91 for India: 91' + n);
    d.settings.pollPreviewTo = n;
    log('info', n ? `Poll previews will be sent to +${n}` : 'Poll previews switched off (no number)', { kind: 'change' });
  }
  save();
  res.json({ pollPreviewTo: previewNumber() });
}));
const findPoll = (id) => { const p = (db().polls || []).find((x) => x.id === id); if (!p) throw new Error('Poll not found'); return p; };
const pollWs = (p) => db().workshops.find((w) => w.id === p.workshopId);
const editable = (p) => { if (!['draft', 'approved', 'skipped'].includes(p.status)) throw new Error(p.status === 'sending' || p.status === 'sent' ? 'This poll has already gone out' : 'This poll is no longer coming up'); if (p.date < nowParts().date) throw new Error('This poll\'s day has passed'); };
const pollWhen = (p) => { const w = pollWs(p); return `${prettyDate(p.date)}${w ? ` at ${prettyTime(pollTimeOf(w))}` : ''}`; };
// Edit the question / options. Saving changes needs approving again, unless approve: true (Save & approve)
app.put('/api/polls/:id', wrap((req, res) => {
  const p = findPoll(req.params.id); editable(p);
  const options = Array.isArray(req.body.options) ? req.body.options.map((o) => String(o ?? '').trim()).filter(Boolean) : p.options;
  const next = cleanPoll({ question: String(req.body.question ?? p.question).trim(), options });
  if (!next.question) throw new Error('Write the poll question');
  if (next.options.length < 2) throw new Error('A poll needs at least 2 options');
  if (next.options.length > 12) throw new Error('WhatsApp polls can have up to 12 options');
  if (new Set(next.options.map((o) => o.toLowerCase())).size !== next.options.length) throw new Error('Two options are the same');
  const changed = next.question !== p.question || next.options.join('\n') !== p.options.join('\n');
  Object.assign(p, next);
  if (changed) { p.edited = true; p.source = 'you'; }
  p.status = req.body.approve ? 'approved' : changed ? 'draft' : p.status === 'skipped' ? 'draft' : p.status;
  if (p.status === 'approved') p.approvedAt = new Date().toISOString();
  save();
  log('info', `${p.workshop}: poll for ${pollWhen(p)} ${changed ? 'edited' : 'saved'}${p.status === 'approved' ? ' and approved' : ''}`, { kind: 'change', workshopId: p.workshopId });
  res.json(p);
}));
app.post('/api/polls/:id/:action', wrap(async (req, res) => {
  const p = findPoll(req.params.id);
  const action = req.params.action;
  if (!['approve', 'unapprove', 'skip', 'restore', 'preview', 'redraft'].includes(action)) throw new Error('Unknown action');
  editable(p);
  const ws = pollWs(p);
  if (!ws) throw new Error('Its workshop was deleted');
  if (action === 'approve') {
    Object.assign(p, { status: 'approved', approvedAt: new Date().toISOString() });
    const late = p.date === nowParts().date && nowParts().hm >= pollTimeOf(ws);
    log('info', `${p.workshop}: poll for ${pollWhen(p)} approved${late ? ', sending now' : ''}`, { kind: 'change', workshopId: ws.id });
  } else if (action === 'unapprove') { p.status = 'draft'; delete p.approvedAt; log('info', `${p.workshop}: poll for ${pollWhen(p)} un-approved (on hold)`, { kind: 'change', workshopId: ws.id }); }
  else if (action === 'skip') { p.status = 'skipped'; log('info', `${p.workshop}: poll for ${pollWhen(p)} skipped, it will not be sent`, { kind: 'change', workshopId: ws.id }); }
  else if (action === 'restore') { p.status = 'draft'; log('info', `${p.workshop}: skipped poll for ${pollWhen(p)} brought back (needs approving)`, { kind: 'change', workshopId: ws.id }); }
  else if (action === 'preview') {
    if (!previewNumber()) throw new Error('Set your WhatsApp number for poll previews first');
    if (!(await sendPreview(ws, p))) throw new Error(`Could not send it to you: ${p.previewError}`);
  } else if (action === 'redraft') {
    const r = forPhase(resolve(ws), 'hype', p.date);
    if (!r) throw new Error("This programme's fact sheet isn't built yet");
    const previous = (db().polls || []).filter((x) => x.workshopId === ws.id && x.status !== 'cancelled').slice(0, 6).reverse();
    const out = await composePoll(r, previous, p.date);
    Object.assign(p, { question: out.question, options: out.options, source: out.source, note: out.error || null, status: 'draft', edited: false });
    delete p.approvedAt; delete p.previewedAt; p.previewTries = 0;
    log('info', `${p.workshop}: poll for ${pollWhen(p)} rewritten${out.source === 'ai' ? ' by Claude' : ' from a safe template'} (needs approving)`, { kind: 'change', workshopId: ws.id });
    if (previewNumber()) await sendPreview(ws, p);
  }
  save();
  res.json(p);
}));

app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

// Bad JSON bodies etc.: short JSON error, never a stack trace
app.use((err, req, res, next) => res.status(err.status || 500).json({ error: err.expose ? err.message : 'Something went wrong' }));

const PORT = Number(process.env.PORT || 4321);
app.listen(PORT, HOST, async () => {
  console.log(`Hype Dispatch running → http://localhost:${PORT}`);
  console.log(`Data folder: ${dataDir()}`);
  if (LOCKED) console.warn('Dashboard is reachable by others but DASHBOARD_PASSWORD is not set, so it is locked. Set it to unlock.');
  if (storageIsTemporary()) console.warn('No Railway volume attached: workshops and WhatsApp logins will be lost on every redeploy. Attach a volume to this service.');
  if (!process.env.ANTHROPIC_API_KEY) console.warn('ANTHROPIC_API_KEY is missing in .env, AI drafting will fail.');
  log('info', 'Hype Dispatch started', { kind: 'system' });
  for (const a of db().accounts) await startAccount(a.id).catch((e) => log('error', `Start ${a.name}: ${e.message}`, { kind: 'system' }));
  startScheduler();
});
