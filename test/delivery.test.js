// Delivery robustness: waiting while WhatsApp is disconnected, and retrying failed groups.
// Run: node test/delivery.test.js  (fake Claude, dry-run WhatsApp)
import assert from 'assert';
import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';

const fake = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const j = JSON.parse(body);
    const text = '🔥 *Big Workshop* is almost here!\n\nYou are in. Now let us make it count.\n\nIt goes live *Sunday, 4 October, 7 PM IST* ⏰\n\n💡 Real, practical stuff you can use the very next day.\n\nBring your questions and your curiosity.\n\nThe people who show up live get the most out of it.\n\nBlock the time and be there ✨';
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ id: 'm', type: 'message', role: 'assistant', model: j.model, content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
  });
}).listen(0);

process.env.ANTHROPIC_API_KEY = 'test';
process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${fake.address().port}`;
process.env.HYPE_DRY_RUN = '1';
process.env.GROUP_GAP_MIN_MS = '1';
process.env.GROUP_GAP_MAX_MS = '2';
process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), 'hype-delivery-')));

const { db, save } = await import('../src/db.js');
const sched = await import('../src/scheduler.js');
// These tests are about the daily messages: polls are off unless a test turns them on (polls are tested in polls.test.js)
const { db: dbForPolls } = await import('../src/db.js');
const polls0 = () => { for (const w of dbForPolls().workshops) if (w.polls === undefined) w.polls = false; };
const tick = (...a) => { polls0(); return sched.tick(...a); };
const lineup = (...a) => { polls0(); return sched.lineup(...a).filter((m) => m.phase !== 'poll'); };
const { dryRunSent, dryRunOffline, dryRunFailing, dryRunErrors, reportRejected } = await import('../src/wa.js');
const wait = () => new Promise((r) => setTimeout(r, 300));
const at = async (t) => { await tick(new Date(`2026-09-30T${t}:00+05:30`)); await wait(); };

const { addSamples } = await import('./fixtures.js');
const d = addSamples(db());
const prog = d.programmes.find((p) => p.name === 'Akshat Consulting');
prog.factSheet = { title: 'Big Workshop' };
d.workshops.push({ id: 'w1', programmeId: prog.id, date: '2026-10-04', startTime: '19:00', sendTime: '11:00', active: true, account: 'a1',
  groups: [{ jid: 'g1@g.us', name: 'Group 1' }, { jid: 'g2@g.us', name: 'Group 2' }], firstSendDate: '2026-09-30' });
save();
const rec = () => d.sends.find((s) => s.key === 'w1|2026-09-30|hype');

// 1. WhatsApp disconnected at 11:00 (e.g. a redeploy): nothing sent, no attempts used up, shown on the dashboard
dryRunOffline.add('a1');
for (const t of ['11:00', '11:01', '11:02', '11:03', '11:04', '11:05']) await at(t);
assert.equal(dryRunSent.length, 0);
assert.equal(rec().rounds || 0, 0, 'waiting does not use up attempts');
assert.ok(!rec().done);
const l = lineup(new Date('2026-09-30T11:05:30+05:30'));
assert.equal(l[0].blocked, 'WhatsApp number not connected');
assert.ok(l[0].retry.includes('reconnects'), l[0].retry);
assert.equal(d.log.filter((x) => x.msg.includes("isn't connected")).length, 1, 'logged once, not every minute');

// 2. Reconnects at 11:20: goes out straight away. Group 2 fails this time.
dryRunOffline.delete('a1');
dryRunFailing.add('g2@g.us');
await at('11:20');
assert.deepEqual(dryRunSent.map((m) => m.jid), ['g1@g.us']);
assert.equal(rec().rounds, 1);
assert.ok(lineup(new Date('2026-09-30T11:21:00+05:30'))[0].retry.includes('retrying at 11:25'));

// 3. Retried every 5 minutes, only the failed group, until it works
await at('11:21'); assert.equal(dryRunSent.length, 1, 'not before 5 minutes');
dryRunFailing.delete('g2@g.us');
await at('11:25');
assert.deepEqual(dryRunSent.map((m) => m.jid), ['g1@g.us', 'g2@g.us'], 'only the failed group is retried');
assert.ok(rec().done);
await at('11:30'); assert.equal(dryRunSent.length, 2, 'no duplicates after success');

// 4. A group that keeps failing is given up on after about an hour, with a clear error
d.workshops[0].groups.push({ jid: 'g3@g.us', name: 'Group 3' });
d.sends = d.sends.filter((s) => s.key !== 'w1|2026-09-30|hype');
dryRunFailing.add('g3@g.us');
for (let m = 0; m <= 70; m += 5) await tick(new Date(Date.parse('2026-09-30T12:00:00+05:30') + m * 60000)).then(wait);
assert.ok(rec().done);
assert.equal(rec().rounds, 12);
assert.ok(d.log.some((x) => x.level === 'error' && x.msg.includes('gave up on Group 3')));

// 5. Removing a failing group from the workshop stops its retries
dryRunFailing.clear(); dryRunSent.length = 0;
d.workshops.push({ id: 'w5', programmeId: prog.id, date: '2026-10-09', startTime: '19:00', sendTime: '11:00', active: true, account: 'a1',
  groups: [{ jid: 'ok@g.us', name: 'OK' }, { jid: 'bad@g.us', name: 'BAD' }], firstSendDate: '2026-09-01' });
dryRunFailing.add('bad@g.us');
await tick(new Date('2026-10-01T11:00:00+05:30')); await wait();
d.workshops.find((w) => w.id === 'w5').groups = [{ jid: 'ok@g.us', name: 'OK' }];
await tick(new Date('2026-10-01T11:05:00+05:30')); await wait();
assert.ok(d.sends.find((s) => s.key === 'w5|2026-10-01|hype').done, 'removed group no longer retried');

// 6. A workshop-day message held up by a disconnect is never sent after the workshop has started
d.workshops.push({ id: 'w6', programmeId: prog.id, date: '2026-10-02', startTime: '19:00', sendTime: '11:00', dayOf: true, dayOfTime: '10:00', active: true, account: 'a6',
  groups: [{ jid: 'w6@g.us', name: 'W6' }], firstSendDate: '2026-09-01' });
dryRunOffline.add('a6');
await tick(new Date('2026-10-02T10:00:00+05:30')); await wait();
dryRunOffline.delete('a6');
await tick(new Date('2026-10-02T20:30:00+05:30')); await wait();
assert.ok(!dryRunSent.some((m) => m.jid === 'w6@g.us'), 'no late "we are live today" message');
assert.ok(d.log.some((l) => l.workshopId === 'w6' && l.msg.includes('already started')));

// 7. Rescheduled to TOMORROW: the date-change goes out, and the day-before reminder (with Zoom link) still goes out today
d.workshops.push({ id: 'w7', programmeId: prog.id, date: '2026-10-08', startTime: '19:00', sendTime: '11:00', active: true, account: 'a1', zoomLink: 'https://zoom.us/j/7',
  groups: [{ jid: 'w7@g.us', name: 'W7' }], firstSendDate: '2026-09-01',
  pendingReschedule: { date: '2026-10-04', sendNow: true, enteredDate: '2026-10-03' } });
await tick(new Date('2026-10-03T15:00:00+05:30')); await wait();
await tick(new Date('2026-10-03T15:01:00+05:30')); await wait();
const w7 = dryRunSent.filter((m) => m.jid === 'w7@g.us');
assert.equal(w7.length, 2, 'announcement + day-before reminder');
assert.ok(!w7[0].text.includes('zoom.us') && w7[1].text.includes('https://zoom.us/j/7'), 'announcement first, then the reminder with the Zoom link');

// 8. WhatsApp refuses a message AFTER it was sent (late error ack)
dryRunSent.length = 0;
d.workshops.push({ id: 'w8', programmeId: prog.id, date: '2026-10-20', startTime: '19:00', sendTime: '11:00', active: true, account: 'a1',
  groups: [{ jid: 'p8@g.us', name: 'Perm8' }, { jid: 't8@g.us', name: 'Temp8' }], firstSendDate: '2026-09-01' });
await tick(new Date('2026-10-12T11:00:00+05:30')); await wait();
const r8 = () => d.sends.find((s) => s.key === 'w8|2026-10-12|hype');
assert.ok(r8().done && r8().results['p8@g.us'].msgId, 'sent and message id recorded');
reportRejected('a1', r8().results['p8@g.us'].msgId, 'p8@g.us', '403');   // not allowed to post: permanent
reportRejected('a1', r8().results['t8@g.us'].msgId, 't8@g.us', '479');   // temporary
assert.equal(r8().results['p8@g.us'].ok, false);
assert.ok(r8().results['p8@g.us'].error.includes("isn't allowed to post"));
assert.ok(d.log.some((l) => l.msg.includes('did NOT reach Perm8')), 'refusal shows in the activity log');
assert.ok(r8().results['t8@g.us'].ok, 'a non-refusal error notice does NOT mark it failed (it usually still arrived)');
// THE duplicate bug: error notices must never cause a resend. Simulate a whole day of them.
const sentBefore = dryRunSent.length;
for (let h = 11; h <= 22; h++) {
  reportRejected('a1', r8().results['t8@g.us'].msgId, 't8@g.us', '479');
  await tick(new Date(`2026-10-12T${String(h).padStart(2, '0')}:05:00+05:30`)); await wait();
}
assert.equal(dryRunSent.length, sentBefore, 'nothing is ever resent after WhatsApp accepted it');
assert.equal(d.log.filter((l) => l.msg.includes('delivery problem (error 479)')).length, 1, 'the warning is logged once');

// 9. A refusal at send time (e.g. "forbidden") is not retried for an hour
d.workshops.push({ id: 'w9', programmeId: prog.id, date: '2026-10-20', startTime: '19:00', sendTime: '11:00', active: true, account: 'a1',
  groups: [{ jid: 'f9@g.us', name: 'Forbidden9' }], firstSendDate: '2026-09-01' });
dryRunErrors.set('f9@g.us', 'forbidden');
await tick(new Date('2026-10-13T11:00:00+05:30')); await wait();
const r9 = d.sends.find((s) => s.key === 'w9|2026-10-13|hype');
assert.ok(r9.done && r9.rounds === 1, 'given up straight away');
assert.ok(d.log.some((l) => l.msg.includes('NOT sent to Forbidden9') && l.msg.includes('not an admin')));

// 10. Two workshops pointing at the same group on the same day: the group gets ONE message of each type
dryRunErrors.clear(); dryRunSent.length = 0;
for (const id of ['w10a', 'w10b']) d.workshops.push({ id, programmeId: prog.id, date: '2026-10-25', startTime: '19:00', sendTime: '11:00', active: true, account: 'a1',
  groups: [{ jid: 'same@g.us', name: 'Same group' }], firstSendDate: '2026-09-01' });
await tick(new Date('2026-10-14T11:00:00+05:30')); await wait(); await wait();
assert.equal(dryRunSent.filter((m) => m.jid === 'same@g.us').length, 1, 'one hype per group per day, even with two workshops');
assert.ok(d.log.some((l) => l.msg.includes('skipped Same group')));

// 11. A send that timed out might have gone out: it's flagged, never resent
d.workshops.push({ id: 'w11', programmeId: prog.id, date: '2026-10-25', startTime: '19:00', sendTime: '11:00', active: true, account: 'a1',
  groups: [{ jid: 'slow@g.us', name: 'Slow' }], firstSendDate: '2026-09-01' });
dryRunErrors.set('slow@g.us', 'Sending timed out after 60s');
await tick(new Date('2026-10-15T11:00:00+05:30')); await wait();
dryRunErrors.clear();
for (const t of ['11:10', '12:00', '15:00']) { await tick(new Date(`2026-10-15T${t}:00+05:30`)); await wait(); }
const r11 = d.sends.find((s) => s.key === 'w11|2026-10-15|hype');
assert.ok(r11.done && r11.results['slow@g.us'].uncertain, 'timed-out send is flagged and finished');
assert.equal(dryRunSent.filter((m) => m.jid === 'slow@g.us').length, 0, 'never resent after a timeout');

// 12. Only one copy of the app can send from the same data
{
  const { holdSchedulerLock } = await import('../src/scheduler.js');
  assert.ok(holdSchedulerLock(), 'first copy gets the lock');
  const fsMod = await import('fs'); const pathMod = await import('path');
  const lf = pathMod.join(process.cwd(), 'data', 'scheduler.lock');
  fsMod.writeFileSync(lf, JSON.stringify({ id: 'other-copy', beat: Date.now() }));
  assert.ok(!holdSchedulerLock(), 'a second copy is blocked while the first is alive');
  fsMod.writeFileSync(lf, JSON.stringify({ id: 'other-copy', beat: Date.now() - 120_000 }));
  assert.ok(holdSchedulerLock(), 'takes over once the other copy has stopped');
}

// 13. Another device on the same number sending our messages is flagged
{
  const { reportForeign } = await import('../src/wa.js');
  reportForeign('a1', 'x@g.us'); reportForeign('a1', 'y@g.us');
  assert.equal(d.log.filter((l) => l.msg.includes('probably also running somewhere else')).length, 1, 'flagged once a day');
}

// 14. Two workshops sending to the same group AT THE SAME TIME (slow WhatsApp): still only one message
{
  const { dryRunOpts } = await import('../src/wa.js');
  dryRunOpts.delayMs = 400; dryRunSent.length = 0;
  for (const id of ['w14a', 'w14b']) d.workshops.push({ id, programmeId: prog.id, date: '2026-10-25', startTime: '19:00', sendTime: '11:00', active: true, account: 'a1',
    groups: [{ jid: 'race@g.us', name: 'Race group' }], firstSendDate: '2026-10-16' });
  await tick(new Date('2026-10-16T11:00:00+05:30'));
  await new Promise((r) => setTimeout(r, 1500));
  dryRunOpts.delayMs = 0;
  assert.equal(dryRunSent.filter((m) => m.jid === 'race@g.us').length, 1, 'no duplicate when both send at the same moment');
}

// 15. Late at night (server was down all day, or the workshop was added in the evening): nothing goes out
dryRunSent.length = 0;
d.workshops.push({ id: 'w15', programmeId: prog.id, date: '2026-10-25', startTime: '19:00', sendTime: '11:00', active: true, account: 'a1',
  groups: [{ jid: 'late@g.us', name: 'Late' }], firstSendDate: '2026-09-01' });
await tick(new Date('2026-10-17T22:30:00+05:30')); await wait();
assert.equal(dryRunSent.filter((m) => m.jid === 'late@g.us').length, 0, 'no message at 10:30 PM');
assert.ok(d.log.some((l) => l.msg.includes('too late in the night')));
assert.ok(!lineup(new Date('2026-10-17T22:30:00+05:30')).some((m) => m.workshopId === 'w15' && m.date === '2026-10-17'), 'not shown as lined up tonight');
await tick(new Date('2026-10-18T11:00:00+05:30')); await wait();
assert.equal(dryRunSent.filter((m) => m.jid === 'late@g.us').length, 1, 'next morning it goes out as usual');

// 16. Paused while the message is going out: the remaining groups are not sent to
{
  const { dryRunOpts } = await import('../src/wa.js');
  dryRunOpts.delayMs = 300; dryRunSent.length = 0;
  const w16 = { id: 'w16', programmeId: prog.id, date: '2026-10-25', startTime: '19:00', sendTime: '11:00', active: true, account: 'a1',
    groups: [{ jid: 'p1@g.us', name: 'P1' }, { jid: 'p2@g.us', name: 'P2' }, { jid: 'p3@g.us', name: 'P3' }], firstSendDate: '2026-09-01' };
  d.workshops.push(w16);
  await tick(new Date('2026-10-19T11:00:00+05:30'));
  await new Promise((r) => setTimeout(r, 450));
  w16.active = false;
  await new Promise((r) => setTimeout(r, 1200));
  dryRunOpts.delayMs = 0;
  assert.ok(dryRunSent.filter((m) => /^p[123]@/.test(m.jid)).length < 3, 'stopped after pausing');
  assert.ok(d.sends.find((s) => s.key === 'w16|2026-10-19|hype').note.includes('paused'));
}

// 17. Workshop length: a 2-day programme run as 1 day, then changed back to 2 days by a reschedule
{
  const { resolve, lengthOf } = await import('../src/workshop.js');
  const { validate } = await import('../src/ai.js');
  const bo = d.programmes.find((p) => p.name === 'BO Chirag');
  bo.factSheet = { title: 'Business Owners', duration: '2 days, 3 hours each', other_key_facts: ['Over 2 days you build your systems', '500+ owners trained'] };
  const base = { id: 'w17', programmeId: bo.id, date: '2026-11-20', startTime: '19:00', sendTime: '11:00', active: true, account: 'a1', groups: [{ jid: 'len@g.us', name: 'Len' }], firstSendDate: '2026-11-01' };
  assert.equal(lengthOf(base), 2, 'a "2-Day ..." programme defaults to 2 days');
  const two = resolve(base).factSheet;
  assert.equal(two.title, '2-Day Business Owners Workshop');
  assert.equal(two.date_text, 'Friday, 20 November and Saturday, 21 November', 'both days are in the messages');
  const one = resolve({ ...base, days: 1 }).factSheet;
  assert.equal(one.title, '1-Day Business Owners Workshop', 'the name follows the length');
  assert.equal(one.date_text, 'Friday, 20 November');
  assert.equal(one.duration, undefined, 'facts that state another length are left out');
  assert.deepEqual(one.other_key_facts, ['500+ owners trained']);
  assert.ok(validate('Our 2-day sprint starts soon', { factSheet: one }, 'hype').some((i) => i.includes('this workshop is 1 day')), 'wrong length caught');
  assert.ok(!validate('Our 1-day sprint starts soon', { factSheet: one }, 'hype').some((i) => i.includes('this workshop is')));

  // Length-only reschedule (same date): the groups are told, and the workshop switches to 1 day
  const w17 = { ...base, pendingReschedule: { date: '2026-11-20', days: 1, sendNow: true, enteredDate: '2026-11-10' } };
  d.workshops.push(w17); dryRunSent.length = 0;
  await tick(new Date('2026-11-10T15:00:00+05:30')); await wait();
  const ann = dryRunSent.find((m) => m.jid === 'len@g.us');
  assert.ok(ann, 'the change was announced');
  assert.ok(/1 day/.test(ann.text) && /2 days/.test(ann.text), 'the announcement says it is now 1 day instead of 2');
  assert.equal(w17.days, 1); assert.equal(w17.date, '2026-11-20'); assert.ok(!w17.pendingReschedule);
  assert.ok(d.log.some((l) => l.msg.includes('now 1 day instead of 2 days')));
  assert.equal(resolve(w17).factSheet.title, '1-Day Business Owners Workshop', 'later messages use the new length');

  // Day 2 on its own date (not back to back), and moving with day 1 in a reschedule
  const { datesOf, rescheduledTo, lengthInfo } = await import('../src/workshop.js');
  const split = { ...base, days: 2, moreDates: ['2026-11-28'] };
  assert.equal(resolve(split).factSheet.date_text, 'Friday, 20 November and Saturday, 28 November');
  assert.deepEqual(rescheduledTo(split, { date: '2026-11-27' }).moreDates, ['2026-12-05'], 'day 2 keeps its gap when day 1 moves');
  assert.deepEqual(rescheduledTo(split, { date: '2026-11-27', moreDates: ['2026-11-29'] }).moreDates, ['2026-11-29']);
  assert.deepEqual(rescheduledTo(split, { date: '2026-11-27', days: 1 }).moreDates, [], '1 day: no later days');
  assert.deepEqual(datesOf({ ...base, days: 2 }), ['2026-11-20', '2026-11-21'], 'no day 2 given: the next day');
  const moved = resolve(rescheduledTo(split, { date: '2026-11-20', moreDates: ['2026-11-29'] }), { programmeId: bo.id, date: '2026-11-20', days: 2, moreDates: ['2026-11-28'], timeLabel: '7 PM IST' }).factSheet;
  assert.equal(moved.what_changed, 'dates of the later days', 'only day 2 moved');

  // Runs saved before lengths existed: guessed from the name, the landing page or earlier messages, and flagged
  const orphan = d.programmes.find((p) => p.name === 'Siddharth Ecom');
  orphan.title = ''; orphan.factSheet = { title: 'Launch Method' };
  const old = { id: 'w17old', programmeId: orphan.id, date: '2026-11-20' };
  assert.deepEqual(lengthInfo(old), { n: 1, source: 'default' });
  d.history.w17old = ['🔥 The *2-Day Launch Method Workshop* is almost here', 'Your 2-day sprint starts Friday'];
  assert.deepEqual(lengthInfo(old), { n: 2, source: 'messages' }, 'earlier messages said 2-day');
  orphan.factSheet.duration = '2 days';
  assert.deepEqual(lengthInfo(old), { n: 2, source: 'facts' });
  assert.equal(lengthInfo({ ...old, days: 1 }).source, 'set', 'once saved, the length is fixed');
  delete d.history.w17old;

  // Names and phrases that aren't lengths, or are written differently
  const { titleForLength } = await import('../src/workshop.js');
  assert.equal(titleForLength('2-Days Business Bootcamp', 1), '1-Day Business Bootcamp', 'plural "2-Days" is handled');
  assert.equal(titleForLength('Two-day Bootcamp', 1), '1-day Bootcamp');
  assert.deepEqual(validate('One day you will thank yourself for showing up', { factSheet: two }, 'hype').filter((i) => i.includes('this workshop is')), [], '"one day" as a phrase is not a length');
  assert.deepEqual(validate('Over 1.5 days of content', { factSheet: one }, 'hype').filter((i) => i.includes('this workshop is')), [], '"1.5 days" is not read as 5 days');
  assert.ok(validate('Our two-day sprint', { factSheet: one }, 'hype').some((i) => i.includes('this workshop is 1 day')), '"two-day" still counts');
}

// 18. Setup call before the workshop: the day before it and the day itself only get setup reminders,
//     earlier messages mention both, later ones only the workshop
{
  const { resolve, forPhase, rescheduledTo, setupText } = await import('../src/workshop.js');
  const { phaseFor, sendTimeFor, prettyDate } = await import('../src/time.js');
  const { validate, linksFor } = await import('../src/ai.js');
  const sp = d.programmes.find((p) => p.name === 'Aarzoo Communication');
  sp.factSheet = { title: 'Communication Mastery Workshop', what_youll_learn: ['Speak with confidence'] };
  const w18 = { id: 'w18', programmeId: sp.id, date: '2027-03-21', startTime: '19:00', endTime: '22:00', sendTime: '11:00', dayOfTime: '10:00', active: true, account: 'a1',
    setupDate: '2027-03-18', setupTime: '18:00', setupEndTime: '19:00', setupLink: 'https://zoom.us/j/setup', zoomLink: 'https://zoom.us/j/live', formLink: 'https://forms.gle/f',
    groups: [{ jid: 'setup@g.us', name: 'Setup group' }], firstSendDate: '2027-03-15' };
  const plan = ['15', '16', '17', '18', '19', '20', '21'].map((x) => phaseFor(w18, `2027-03-${x}`).phase);
  assert.deepEqual(plan, ['hype', 'hype', 'setuptomorrow', 'setupday', 'hype', 'tomorrow', 'dayof']);
  assert.equal(phaseFor({ ...w18, setupDate: '2027-03-20' }, '2027-03-20').phase, 'setupday', 'setup the day before the workshop: only the setup reminder');
  assert.equal(sendTimeFor(w18, 'setupday'), '10:00');
  assert.equal(sendTimeFor({ ...w18, setupTime: '09:30' }, 'setupday'), '08:30', 'early setup call: an hour before it');

  const fsB = resolve(w18).factSheet;
  assert.equal(fsB.time_text, '7 PM to 10 PM IST', 'the workshop from-to time');
  assert.equal(fsB.setup_date_text, prettyDate('2027-03-18')); assert.equal(fsB.setup_time_text, '6 PM to 7 PM IST');
  assert.equal(forPhase(resolve(w18), 'hype', '2027-03-16').factSheet.setup_date_text, fsB.setup_date_text, 'before the setup call: both');
  assert.equal(forPhase(resolve(w18), 'hype', '2027-03-19').factSheet.setup_date_text, undefined, 'after it: only the workshop');
  assert.ok(validate('x', { factSheet: fsB }, 'setupday').some((i) => i.includes('setup call')), 'a setup message must be about the setup call');
  assert.ok(validate('x', { factSheet: fsB }, 'hype').some((i) => i.includes('mention the setup call')));
  assert.deepEqual(linksFor(w18, 'setupday').map((l) => l.url), ['https://forms.gle/f', 'https://zoom.us/j/setup']);
  assert.deepEqual(linksFor({ ...w18, setupLink: '' }, 'setuptomorrow').map((l) => l.url), ['https://forms.gle/f', 'https://zoom.us/j/live'], 'no setup link: the Zoom link');

  // A whole week through the scheduler
  d.workshops.push(w18);
  const got = {};
  for (const day of ['15', '16', '17', '18', '19', '20', '21']) {
    dryRunSent.length = 0;
    for (const hm of ['10:00', '11:00']) { await tick(new Date(`2027-03-${day}T${hm}:00+05:30`)); await wait(); }
    const mine = dryRunSent.filter((m) => m.jid === 'setup@g.us');
    assert.equal(mine.length, 1, `one message on the ${day}th`);
    got[day] = mine[0].text;
  }
  assert.ok(got['15'].includes('Setup call') && got['15'].includes('6 PM to 7 PM IST') && got['15'].includes('7 PM to 10 PM IST'), 'before: setup call and workshop, with times');
  assert.ok(/Setup call tomorrow/.test(got['17']) && got['17'].includes('https://zoom.us/j/setup') && !got['17'].includes('zoom.us/j/live'), 'day before setup: setup only');
  assert.ok(/Setup call TODAY/.test(got['18']) && got['18'].includes('https://zoom.us/j/setup'));
  assert.ok(!/setup/i.test(got['19']) && !/setup/i.test(got['20']) && !/setup/i.test(got['21']), 'after the setup call: workshop only');
  assert.ok(got['20'].includes('https://zoom.us/j/live'));
  assert.ok(d.sends.some((x) => x.key === 'w18|2027-03-18|setupday' && x.done));

  // Setup call the day before the workshop: that day gets both, the setup message first, the workshop one after the call
  {
    const { phasesFor } = await import('../src/time.js');
    const w18b = { ...w18, id: 'w18b', date: '2027-04-11', setupDate: '2027-04-10', firstSendDate: '2027-04-09', groups: [{ jid: 'both@g.us', name: 'Both' }] };
    assert.deepEqual(phasesFor(w18b, '2027-04-10'), ['setupday', 'tomorrow']);
    assert.equal(sendTimeFor(w18b, 'tomorrow', '2027-04-10'), '19:00', 'after the setup call ends');
    assert.equal(sendTimeFor({ ...w18b, setupEndTime: '' }, 'tomorrow', '2027-04-10'), '19:00', 'no end time: an hour after it starts');
    assert.equal(sendTimeFor({ ...w18b, setupTime: '08:00', setupEndTime: '09:00' }, 'tomorrow', '2027-04-10'), '11:00', 'early setup call: the usual time');
    assert.equal(sendTimeFor(w18b, 'tomorrow', '2027-04-03'), '11:00');
    d.workshops.push(w18b);
    const lu = lineup(new Date('2027-04-09T12:00:00+05:30')).filter((m) => m.workshopId === 'w18b').map((m) => `${m.date} ${m.time} ${m.phase}`);
    assert.deepEqual(lu, ['2027-04-09 11:00 setuptomorrow', '2027-04-10 10:00 setupday', '2027-04-10 19:00 tomorrow', '2027-04-11 10:00 dayof']);
    const sentAt = {};
    for (const hm of ['10:00', '11:00', '18:30', '19:00', '19:01']) {
      dryRunSent.length = 0;
      await tick(new Date(`2027-04-10T${hm}:00+05:30`)); await wait();
      sentAt[hm] = dryRunSent.filter((m) => m.jid === 'both@g.us').map((m) => m.text);
    }
    assert.equal(sentAt['10:00'].length, 1); assert.ok(/Setup call TODAY/.test(sentAt['10:00'][0]));
    assert.deepEqual([sentAt['11:00'], sentAt['18:30'], sentAt['19:01']], [[], [], []], 'nothing else until the setup call is over');
    assert.equal(sentAt['19:00'].length, 1, 'then the workshop reminder');
    assert.ok(/Tomorrow is the day/.test(sentAt['19:00'][0]) && sentAt['19:00'][0].includes('https://zoom.us/j/live') && !/setup/i.test(sentAt['19:00'][0]), 'workshop only, with the Zoom link');
    d.workshops = d.workshops.filter((w) => w !== w18b);
  }

  // QA: previews of the day-before and workshop-day messages never mention the setup call (they go out after it)
  assert.equal(forPhase(resolve(w18), 'tomorrow', '2027-03-15').factSheet.setup_date_text, undefined);
  assert.equal(forPhase(resolve(w18), 'dayof', '2027-03-15').factSheet.setup_date_text, undefined);
  // after the setup call, a draft that still talks about it is rejected; a setup reminder giving the workshop date too
  const later = forPhase(resolve(w18), 'hype', '2027-03-19');
  assert.ok(validate('Remember the setup call? Now the real thing.', later, 'hype').some((i) => i.includes('setup call is over')));
  assert.ok(!validate('Remember the setup call? Now the real thing.', forPhase(resolve(w18), 'hype', '2027-03-16'), 'hype').some((i) => i.includes('setup call is over')));
  const wd = prettyDate('2027-03-21').split(', ')[1].toLowerCase(); // "21 march"
  assert.ok(validate(`Setup call tomorrow, then the workshop on ${wd}`, { ...resolve(w18) }, 'setuptomorrow').some((i) => i.includes("workshop's own date")));
  assert.ok(!validate('Setup call tomorrow at 6 PM', { ...resolve(w18) }, 'setuptomorrow').some((i) => i.includes("workshop's own date")));
  // a custom "time as written" survives a reschedule that keeps the same times (the form always sends them)
  assert.equal(rescheduledTo({ ...w18, timeLabel: '7 PM sharp' }, { date: '2027-03-28', startTime: '19:00', endTime: '22:00' }).timeLabel, '7 PM sharp');
  assert.equal(rescheduledTo({ ...w18, timeLabel: '7 PM sharp' }, { date: '2027-03-28', startTime: '20:00' }).timeLabel, '', 'new time: derived again');

  // Reschedule: the setup call moves with day 1, or to its own new date; announcing only a setup change
  const mv = rescheduledTo(w18, { date: '2027-03-28' });
  assert.equal(mv.setupDate, '2027-03-25', 'keeps its gap'); assert.equal(mv.endTime, '22:00');
  assert.equal(rescheduledTo(w18, { date: '2027-03-21', setupDate: '2027-03-19', setupTime: '17:00' }).setupTime, '17:00');
  assert.equal(rescheduledTo(w18, { date: '2027-03-21', startTime: '20:00', endTime: '' }).endTime, '22:00', 'end time kept');
  assert.equal(rescheduledTo(w18, { date: '2027-03-21', startTime: '22:30' }).endTime, '', 'end before the new start: dropped');
  const only = resolve(rescheduledTo(w18, { date: '2027-03-21', setupDate: '2027-03-19' }), { ...w18, timeLabel: '7 PM to 10 PM IST' }).factSheet;
  assert.equal(only.what_changed, 'setup call'); assert.equal(only.old_setup_text, setupText(w18));
  d.workshops = d.workshops.filter((w) => w !== w18);
}

console.log('Delivery tests passed ✓');
fake.close();
process.exit(0);
