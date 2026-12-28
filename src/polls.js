// Polls for the community groups, every other day before a workshop (2, 4, 6... days before Day 1).
//  1. The day before (from POLL_DRAFT_TIME, 10:00), Claude writes the poll and it is sent to YOUR WhatsApp
//     number to check, and shown on the dashboard's Polls tab.
//  2. Nothing goes to the groups until you approve it there. Not approved by its time = held, not sent.
//  3. Approved: it goes out at the workshop's poll time (16:00 by default), with the same safeguards as messages.
import { db, save, log, newId } from './db.js';
import { nowParts, phaseFor, addDays, prettyDate, prettyTime } from './time.js';
import { composePoll } from './ai.js';
import { sendPoll, sendText, isConnected } from './wa.js';
import { resolve, displayName, forPhase } from './workshop.js';
import { deliver, warnOnce, LATEST_SEND_TIME, newRecord, notYet } from './scheduler.js';

export const DRAFT_TIME = () => process.env.POLL_DRAFT_TIME || '10:00';
export const pollTimeOf = (ws) => ws.pollTime || '16:00';
export const pollsOn = (ws) => ws.polls !== false;
const OPEN = ['draft', 'approved']; // still to go out
const running = new Set();
const PREVIEW_RETRY_MS = 10 * 60_000;
const PREVIEW_TRIES = 6;

// Every other day before the workshop, on regular hype days only (not the setup call days or the last day)
export function isPollDay(ws, day) {
  if (!pollsOn(ws) || (ws.firstSendDate && day < ws.firstSendDate)) return false;
  const { phase, daysLeft } = phaseFor(ws, day);
  return phase === 'hype' && daysLeft % 2 === 0;
}

const polls = () => (db().polls ||= []);
export const pollFor = (wsId, day) => polls().find((p) => p.workshopId === wsId && p.date === day && p.status !== 'cancelled');

// Your WhatsApp number for previews: digits only, with the country code (91...)
export const previewNumber = () => String(db().settings?.pollPreviewTo || '').replace(/\D/g, '');
const previewJid = () => (previewNumber() ? `${previewNumber()}@s.whatsapp.net` : '');
const dashboardUrl = () => (process.env.PUBLIC_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : '')).replace(/\/$/, '');

function launch(key, fn, label) {
  if (running.has(key)) return;
  running.add(key);
  fn().catch((e) => log('error', `${label}: ${e.message}`)).finally(() => running.delete(key));
}

// Called by the scheduler every minute for each workshop
export function tickPolls(ws, now, date, hm) {
  const name = displayName(ws);
  const mine = polls().filter((p) => p.workshopId === ws.id);
  // Interrupted while sending (e.g. a restart) and its day is over: whatever reached the groups is in the Activity log
  for (const p of mine.filter((x) => x.status === 'sending' && x.date < date)) { p.status = 'sent'; save(); }
  // Past its day without going out, or the dates changed so it's no longer a poll day
  for (const p of mine.filter((x) => OPEN.includes(x.status))) {
    if (p.date < date) {
      const was = p.status;
      p.status = 'expired'; save();
      log('warn', `${name}: the poll for ${prettyDate(p.date)} was NOT sent${was === 'draft' ? ': it was never approved' : ''}.`, { kind: 'notsent', workshopId: ws.id });
    } else if (!ws.pendingReschedule && !isPollDay(ws, p.date)) {
      p.status = 'cancelled'; p.note = pollsOn(ws) ? 'the workshop dates changed' : 'polls were switched off'; save();
      log('info', `${name}: the poll for ${prettyDate(p.date)} was cancelled (${p.note}).`, { kind: 'change', workshopId: ws.id });
    }
  }
  if (ws.active === false) return; // paused: no new polls, nothing sent

  // 1. Write tomorrow's poll (and today's, if it was missed, e.g. a workshop added today)
  if (!ws.pendingReschedule && hm < LATEST_SEND_TIME()) {
    for (const day of [date, addDays(date, 1)]) {
      if (!isPollDay(ws, day) || pollFor(ws.id, day)) continue;
      if (day !== date && hm < DRAFT_TIME()) continue;
      launch(`${ws.id}|${day}|polldraft`, () => draftPollFor(ws, day, now), name);
    }
  }

  // 2. Send unsent previews to you (retries every 10 minutes, a few times)
  for (const p of mine.filter((x) => x.status === 'draft' && !x.previewedAt && (x.previewTries || 0) < PREVIEW_TRIES)) {
    if (p.previewTriedAt && now.getTime() - Date.parse(p.previewTriedAt) < PREVIEW_RETRY_MS) continue;
    launch(`${p.id}|preview`, () => sendPreview(ws, p, now), name);
  }

  // 3. Today's poll: send it at its time, once approved
  const p = pollFor(ws.id, date);
  const at = pollTimeOf(ws);
  if (!p || hm < at || !['approved', 'sending', 'draft'].includes(p.status)) return;
  const why = (reason, level = 'warn') => warnOnce(`${ws.id}|${date}|poll|${reason.slice(0, 20)}`, level, `${name}: today's poll (${prettyTime(at)}) was NOT sent: ${reason}`, { kind: 'notsent', workshopId: ws.id });
  if (p.status === 'draft') return why(`it hasn't been approved. Approve it on the Polls tab to send it today (any time before ${prettyTime(LATEST_SEND_TIME())}).`);
  if (ws.pendingReschedule) return why('a date change is waiting to be announced');
  if (!ws.groups?.length) return why('no WhatsApp groups are picked for it');
  if (!ws.account) return why('no sending WhatsApp number is picked for it');
  const key = `${ws.id}|${date}|poll`;
  let rec = db().sends.find((s) => s.key === key);
  if (!rec) {
    if (hm >= LATEST_SEND_TIME()) return why(`it was approved after ${prettyTime(LATEST_SEND_TIME())}, too late in the night to message the groups`);
    rec = newRecord(ws, key, date, 'poll', `🗳️ ${p.question}\n${p.options.map((o) => `• ${o}`).join('\n')}`, { source: p.source });
    rec.poll = { question: p.question, options: p.options };
    p.status = 'sending'; p.sendKey = key;
    save();
  }
  if (rec.done || notYet(rec, now)) return;
  launch(key, async () => {
    await deliver(ws, rec, now);
    if (rec.done) { p.status = 'sent'; p.sentAt = new Date().toISOString(); save(); }
  }, name);
}

export async function draftPollFor(ws, day, now = new Date()) {
  const name = displayName(ws);
  const r = forPhase(resolve(ws), 'hype', day);
  if (!r) return null; // no fact sheet yet: the daily message already logs that, and "Lined up" shows it for the poll too
  const previous = polls().filter((p) => p.workshopId === ws.id && p.status !== 'cancelled').slice(0, 6).reverse();
  const out = await composePoll(r, previous, day);
  if (pollFor(ws.id, day) || !db().workshops.includes(ws)) return null; // written meanwhile, or the workshop was deleted
  const p = { id: newId(), workshopId: ws.id, workshop: name, date: day, question: out.question, options: out.options,
    source: out.source, note: out.error || null, status: 'draft', createdAt: new Date().toISOString() };
  polls().unshift(p);
  db().polls = polls().slice(0, 300);
  save();
  log(out.source === 'ai' ? 'info' : 'warn', `${name}: poll for ${prettyDate(day)} ${out.source === 'ai' ? 'written by Claude' : `written from a safe template, because ${out.error}`}. Waiting for your approval.`, { kind: 'info', workshopId: ws.id });
  await sendPreview(ws, p, now);
  return p;
}

// The poll as it will look, sent to your own WhatsApp, with a note on when it goes out
export async function sendPreview(ws, p, now = new Date()) {
  const name = displayName(ws);
  const to = previewJid();
  if (!to) {
    warnOnce('pollpreview|nonumber', 'warn', `${name}: a poll is waiting for your approval, but no WhatsApp number for poll previews is set (Polls tab), so it was not sent to you. Check and approve it on the Polls tab.`, { kind: 'notsent', workshopId: ws.id });
    return false;
  }
  const from = [ws.account, ...db().accounts.map((a) => a.id)].find((id) => id && isConnected(id));
  p.previewTriedAt = now.toISOString(); p.previewTries = (p.previewTries || 0) + 1;
  try {
    if (!from) throw new Error('no WhatsApp number is connected to send it from');
    const groups = ws.groups?.length || 0;
    const url = dashboardUrl();
    await sendText(from, to, [
      `🗳️ *Poll to check* for *${name}*`,
      `Goes to ${groups} group${groups === 1 ? '' : 's'} on *${prettyDate(p.date)} at ${prettyTime(pollTimeOf(ws))}*.`,
      `It will NOT be sent until you approve it. Approve, edit or skip it on the Polls tab${url ? `:\n${url}/app#polls` : ' of Hype Dispatch.'}`,
    ].join('\n\n'));
    await sendPoll(from, to, p);
    p.previewedAt = new Date().toISOString(); delete p.previewError;
    save();
    log('info', `${name}: poll for ${prettyDate(p.date)} sent to you (+${previewNumber()}) to check`, { kind: 'sent', workshopId: ws.id });
    return true;
  } catch (e) {
    p.previewError = e.message; save();
    if (p.previewTries >= PREVIEW_TRIES) log('error', `${name}: the poll for ${prettyDate(p.date)} could not be sent to you (${e.message}). Check it on the Polls tab.`, { kind: 'notsent', workshopId: ws.id });
    return false;
  }
}

// Coming polls for the "Lined up next" list
export function pollLineup(ws, day, hm, today) {
  if (!isPollDay(ws, day)) return null;
  const p = pollFor(ws.id, day);
  if (p && !['draft', 'approved', 'sending'].includes(p.status)) return null; // sent / skipped
  const rec = p?.sendKey && db().sends.find((s) => s.key === p.sendKey);
  if (rec?.done) return null;
  const time = pollTimeOf(ws);
  if (day === today && !rec && hm >= LATEST_SEND_TIME()) return null;
  return { phase: 'poll', date: day, time, pollId: p?.id || null,
    hold: !p ? `written and sent to you to check the day before${day === today ? '' : ` (from ${prettyTime(DRAFT_TIME())})`}` : p.status === 'draft' ? `Waiting for your approval (replaces today's daily message; not approved by ${prettyTime(time)} = the daily message goes instead)` : 'Replaces the daily message that day',
    due: day === today && hm >= time };
}
