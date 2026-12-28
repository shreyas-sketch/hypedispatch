// Polls: written the day before, sent to you to check, held until approved, then sent to the groups.
// Run: node test/polls.test.js  (fake Claude, dry-run WhatsApp)
import assert from 'assert';
import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';

const seenPrompts = [];
let pollReply = () => ({ question: 'What are you most excited to learn? 🔥', options: ['🚀 Finding clients', '💰 Pricing my work', '🎯 Closing calls'] });
const fake = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const j = JSON.parse(body);
    seenPrompts.push(j.messages[0].content);
    const text = /WhatsApp polls/.test(j.system)
      ? JSON.stringify(pollReply())
      : '🔥 *Big Workshop* is almost here!\n\nYou are in. Now let us make it count.\n\nIt goes live *Sunday, 10 January, 7 PM IST* ⏰\n\n💡 Real, practical stuff you can use the very next day.\n\nBring your questions and your curiosity.\n\nThe people who show up live get the most out of it.\n\nBlock the time and be there ✨';
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ id: 'm', type: 'message', role: 'assistant', model: j.model, content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
  });
}).listen(0);

process.env.ANTHROPIC_API_KEY = 'test';
process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${fake.address().port}`;
process.env.HYPE_DRY_RUN = '1';
process.env.GROUP_GAP_MIN_MS = '1';
process.env.GROUP_GAP_MAX_MS = '2';
process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), 'hype-polls-')));

const { db, save } = await import('../src/db.js');
const { tick, lineup } = await import('../src/scheduler.js');
const { isPollDay } = await import('../src/polls.js');
const { validatePoll, composePoll, fallbackPoll } = await import('../src/ai.js');
const { dryRunSent } = await import('../src/wa.js');
const wait = () => new Promise((r) => setTimeout(r, 300));
const at = async (day, t) => { await tick(new Date(`2027-01-${day}T${t}:00+05:30`)); await wait(); };

const d = db();
d.programmes.push({ id: 'p1', name: 'Big', title: 'Big Workshop', factSheet: { title: 'Big Workshop', what_youll_learn: ['Finding clients', 'Pricing', 'Closing'] } });
const ws = { id: 'w1', programmeId: 'p1', date: '2027-01-10', startTime: '19:00', sendTime: '11:00', active: true, account: 'a1', polls: true, pollTime: '16:00',
  groups: [{ jid: 'g1@g.us', name: 'Group 1' }, { jid: 'g2@g.us', name: 'Group 2' }], firstSendDate: '2027-01-01' };
d.workshops.push(ws);
d.settings = { pollPreviewTo: '919999999999' };
save();
const ME = '919999999999@s.whatsapp.net';
const pollOf = (day) => (d.polls || []).find((p) => p.date === `2027-01-${day}` && p.status !== 'cancelled');
const pollsTo = (jid) => dryRunSent.filter((m) => m.jid === jid && m.poll);
const hypes = () => dryRunSent.filter((m) => m.jid === 'g1@g.us' && m.text).length; // daily messages to group 1

// Poll days: every other day before the workshop (8, 6, 4, 2 days before)
assert.deepEqual(['01', '02', '03', '04', '05', '06', '07', '08', '09', '10'].filter((x) => isPollDay(ws, `2027-01-${x}`)), ['02', '04', '06', '08']);
assert.ok(!isPollDay({ ...ws, polls: false }, '2027-01-02'), 'switched off');
assert.ok(!isPollDay({ ...ws, setupDate: '2027-01-04', setupTime: '18:00' }, '2027-01-04'), 'no poll on the day of the setup call');

// 1. The day before, before 10:00: nothing yet. From 10:00: written and sent to you (a note, then the poll itself)
await at('01', '09:00');
assert.equal(pollOf('02'), undefined);
await at('01', '10:00');
assert.equal(pollOf('02').status, 'draft');
assert.equal(pollOf('02').source, 'ai');
assert.ok(pollOf('02').previewedAt, 'preview sent');
const toMe = dryRunSent.filter((m) => m.jid === ME);
assert.equal(toMe.length, 2);
assert.ok(toMe[0].text.includes('Poll to check') && toMe[0].text.includes('NOT be sent until you approve'), toMe[0].text);
assert.deepEqual(toMe[1].poll, { name: 'What are you most excited to learn? 🔥', values: ['🚀 Finding clients', '💰 Pricing my work', '🎯 Closing calls'], selectableCount: 1 });
await at('01', '10:30');
assert.equal(dryRunSent.filter((m) => m.jid === ME).length, 2, 'preview sent once');
assert.equal(d.polls.length, 1, 'written once');

// Lined up: shown as waiting for your approval
const lu = lineup(new Date('2027-01-01T12:00:00+05:30')).find((x) => x.phase === 'poll' && x.date === '2027-01-02');
assert.ok(lu.hold.startsWith('Waiting for your approval'), lu.hold);
assert.equal(lu.time, '16:00');
assert.ok(lineup(new Date('2027-01-01T12:00:00+05:30')).some((x) => x.phase === 'poll' && x.date === '2027-01-04' && x.hold.includes('day before')), 'later polls listed too');

// On a poll day the poll replaces the daily message: at 11:00 nothing goes while the poll waits for approval
await at('02', '11:00');
assert.equal(hypes(), 0, 'no daily message on a poll day');
assert.ok(!lineup(new Date('2027-01-02T11:30:00+05:30')).some((x) => x.phase === 'hype' && x.date === '2027-01-02'), 'not lined up either');

// 2. Its time comes and it is not approved: held, nothing goes to the groups, logged once.
// The daily message goes instead, so the group still hears from you that day.
await at('02', '16:00');
assert.equal(hypes(), 1, 'daily message goes instead of the unapproved poll');
await at('02', '16:01');
assert.equal(pollsTo('g1@g.us').length, 0, 'held');
assert.equal(d.log.filter((l) => l.msg.includes("poll (4 PM) was NOT sent: it hasn't been approved")).length, 1);

// 3. You approve it (later that day): it goes out to every group, once
pollOf('02').status = 'approved'; save();
await at('02', '17:30');
assert.equal(pollsTo('g1@g.us').length, 1);
assert.equal(pollsTo('g2@g.us').length, 1);
assert.equal(pollOf('02').status, 'sent');
await at('02', '17:31');
assert.equal(pollsTo('g1@g.us').length, 1, 'no duplicate');
assert.ok(d.log.some((l) => l.msg.includes('poll sent to 2/2 groups')));
assert.equal(d.sends.find((s) => s.key === 'w1|2027-01-02|poll').phase, 'poll');

// 4. Never approved: expires the next day, never sent
await at('03', '10:00');
assert.equal(pollOf('03'), undefined, 'no poll on odd days');
assert.equal(pollOf('04').status, 'draft', 'the next one is written the day before');
await at('05', '09:00');
assert.equal(pollOf('04').status, 'expired');
assert.equal(pollsTo('g1@g.us').length, 1);

// 5. Skipped: not sent, and that day's daily message goes out as usual (at 11:00)
await at('05', '10:00');
pollOf('06').status = 'skipped'; save();
const before6 = hypes();
await at('06', '11:00');
assert.equal(hypes(), before6 + 1, 'skipped poll: the daily message goes at its usual time');
await at('06', '16:00');
assert.equal(pollsTo('g1@g.us').length, 1);
assert.equal(pollOf('06').status, 'skipped');

// 6. The workshop moves: the poll for a day that is no longer a poll day is cancelled, a new one follows the new dates
await at('07', '10:00');
assert.equal(pollOf('08').status, 'draft');
ws.date = '2027-01-11'; save();
await at('07', '10:01');
assert.equal(pollOf('08'), undefined);
assert.equal(d.polls.find((p) => p.date === '2027-01-08').status, 'cancelled');
await at('08', '10:00');
assert.equal(pollOf('09').status, 'draft', 'new poll day (2 days before the new date)');
// Approved ahead of time: that day only the poll goes out, no daily message
pollOf('09').status = 'approved'; save();
const before9 = hypes();
await at('09', '11:00');
await at('09', '16:00');
await at('09', '16:01');
assert.equal(hypes(), before9, 'approved poll: no daily message that day');
assert.equal(pollOf('09').status, 'sent');
assert.ok(d.log.some((l) => l.msg.includes('a poll goes out instead today')), 'the log says why');
// it does not repeat the earlier polls: they are shown to Claude
assert.ok(d.polls.length >= 4);

// 7. No preview number: still written, waits on the dashboard, and the log says why you didn't get it
d.settings.pollPreviewTo = ''; ws.date = '2027-01-13'; save(); // poll day 2027-01-09 → 4 days before; next poll day 01-11
await at('08', '10:02');
await at('10', '10:00');
assert.equal(pollOf('11').status, 'draft');
assert.ok(!pollOf('11').previewedAt);
assert.ok(d.log.some((l) => l.msg.includes('no WhatsApp number for poll previews is set')));

// 8. Paused workshop: nothing written or sent
ws.active = false; ws.date = '2027-01-20'; save();
await at('11', '10:00');
assert.equal(pollOf('12'), undefined);
ws.active = true; save();

// Checks on what Claude writes
const sheet = { factSheet: { title: 'Big Workshop', length_text: '1 day' } };
const ok = { question: 'Where are you starting from? 👀', options: ['New to this', 'Tried a bit', 'Doing it already'] };
assert.deepEqual(validatePoll(ok, sheet), []);
assert.ok(validatePoll({ ...ok, question: 'See you Sunday at 7 PM?' }, sheet).some((x) => x.includes('dates')));
assert.ok(validatePoll({ ...ok, options: ['Yes', 'Yes'] }, sheet).some((x) => x.includes('different')));
assert.ok(validatePoll({ ...ok, options: ['Only'] }, sheet).length);
assert.ok(validatePoll({ ...ok, question: 'Was ₹99 worth paying?' }, sheet).some((x) => x.includes('money')));
assert.ok(validatePoll({ ...ok, options: [...ok.options, 'Check https://x.com'] }, sheet).some((x) => x.includes('links')));
assert.ok(validatePoll({ ...ok, question: 'Ready for 2 days of this?' }, sheet).some((x) => x.includes('1 day')));
assert.ok(validatePoll(null, sheet).length);
// Claude keeps failing the checks: a safe poll from the fact sheet instead
pollReply = () => ({ question: 'Register now for Sunday?', options: ['Yes'] });
const fb = await composePoll({ factSheet: { title: 'Big Workshop', what_youll_learn: ['Finding clients', 'Pricing', 'Closing'] } }, []);
assert.equal(fb.source, 'fallback');
assert.deepEqual(fb.options.map((o) => o.replace(/^\S+ /, '')), ['Finding clients', 'Pricing', 'Closing']);
assert.ok(fb.options.every((o) => /^\p{Extended_Pictographic}/u.test(o)), 'every option starts with an emoji');
assert.ok(fallbackPoll({ factSheet: {} }).options.length >= 3, 'works with an empty fact sheet');
assert.notDeepEqual(fallbackPoll({ factSheet: {} }, 0), fallbackPoll({ factSheet: {} }, 1), 'rotates');
// asterisks are removed (polls show plain text)
pollReply = () => ({ question: 'What are you *most* excited for?', options: ['**One**', 'Two', 'Three'] });
const cl = await composePoll(sheet, []);
assert.ok(cl.question.startsWith('What are you most excited for? '), cl.question);
assert.ok(/^\p{Extended_Pictographic}\S* One$/u.test(cl.options[0]), cl.options[0]);
// Emojis: on the question and at the start of every option, added if Claude left them out
assert.ok(/\p{Extended_Pictographic}/u.test(cl.question));
assert.ok(cl.options.every((o) => /^\p{Extended_Pictographic}/u.test(o)), cl.options.join());
assert.equal(new Set(cl.options.map((o) => o.split(' ')[0])).size, 3, 'different emojis');
// The workshop is still days away: never "today" / "tomorrow"
assert.ok(validatePoll({ question: 'What do you want to walk away with today?', options: ['A', 'B', 'C'] }, sheet).some((x) => x.includes('days away')));
// Claude is told when the poll goes out and how far away the workshop is
pollReply = () => ({ question: 'What do you want to walk away with?', options: ['🚀 A system', '🧠 Clarity', '📈 Sales'] });
seenPrompts.length = 0;
const timed = await composePoll({ date: '2027-01-16', factSheet: { title: 'Big Workshop', date_text: 'Saturday, 16 January' } }, [], '2026-12-29');
assert.ok(seenPrompts.at(-1).includes('18 days before the workshop'), seenPrompts.at(-1));
assert.deepEqual(timed.options, ['🚀 A system', '🧠 Clarity', '📈 Sales'], "Claude's own emojis are kept");

fake.close();
console.log('Poll tests passed ✓');
process.exit(0);
