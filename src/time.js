// All scheduling happens in one timezone (IST by default), regardless of the PC clock.
export const TZ = process.env.TIMEZONE || 'Asia/Kolkata';

export function nowParts(d = new Date()) {
  const f = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  });
  const p = Object.fromEntries(f.formatToParts(d).map((x) => [x.type, x.value]));
  const hour = p.hour === '24' ? '00' : p.hour;
  return { date: `${p.year}-${p.month}-${p.day}`, hm: `${hour}:${p.minute}` };
}

// Whole calendar days from a -> b (both 'YYYY-MM-DD')
export function daysBetween(a, b) {
  return Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000);
}

// Which message a workshop needs on a given day
//   2+ days out  -> hype
//   1 day out    -> tomorrow  (form + zoom links)
//   same day     -> dayof     (zoom link), if enabled
// With a setup call before the workshop (ws.setupDate), the day before the setup call and the setup day
// itself only get setup reminders (setuptomorrow / setupday). These win over everything else that day.
export function phaseFor(ws, today) {
  const d = daysBetween(today, ws.date);
  if (ws.setupDate && ws.setupDate < ws.date) {
    const s = daysBetween(today, ws.setupDate);
    if (s === 1) return { phase: 'setuptomorrow', daysLeft: d };
    if (s === 0) return { phase: 'setupday', daysLeft: d };
  }
  if (d >= 2) return { phase: 'hype', daysLeft: d };
  if (d === 1) return { phase: 'tomorrow', daysLeft: 1 };
  if (d === 0 && ws.dayOf !== false) return { phase: 'dayof', daysLeft: 0 };
  return { phase: null, daysLeft: d };
}

// Every message due that day. Usually one; when the setup call is the day before the workshop, that day gets
// the setup-day message first and then, once the setup call is over, the "it's tomorrow" workshop reminder.
export function phasesFor(ws, today) {
  const { phase } = phaseFor(ws, today);
  if (phase === 'setupday' && daysBetween(today, ws.date) === 1) return ['setupday', 'tomorrow'];
  return phase ? [phase] : [];
}
const plus = (hm, min) => { const [h, m] = hm.split(':').map(Number); const t = Math.min(23 * 60 + 59, h * 60 + m + min); return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`; };

// "19:00" minus some minutes, never before midnight
const minus = (hm, min) => { const [h, m] = hm.split(':').map(Number); const t = Math.max(0, h * 60 + m - min); return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`; };

export function addDays(iso, n) {
  const d = new Date(iso + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// `today` matters only on a setup day that is also the day before the workshop
export function sendTimeFor(ws, phase, today) {
  if (phase === 'tomorrow' && ws.setupTime && ws.setupDate === today) {
    // after the setup call: when it ends (or an hour after it starts), and not before the usual time
    const after = ws.setupEndTime && ws.setupEndTime > ws.setupTime ? ws.setupEndTime : plus(ws.setupTime, 60);
    const usual = ws.sendTime || '11:00';
    return after > usual ? after : usual;
  }
  if (phase === 'setupday') {
    // like the workshop-day message, but always before the setup call starts (an hour before an early one)
    const t = ws.dayOfTime || '10:00';
    return ws.setupTime && ws.setupTime <= t ? minus(ws.setupTime, 60) : t;
  }
  return phase === 'dayof' ? (ws.dayOfTime || ws.sendTime || '10:00') : (ws.sendTime || '11:00');
}
// When a same-day message is too late to be useful: the workshop / setup call has started
export const startOf = (ws, phase) => (phase === 'dayof' ? ws.startTime : phase === 'setupday' ? ws.setupTime : '');

export function prettyDate(iso) {
  return new Date(iso + 'T00:00:00Z').toLocaleDateString('en-IN', {
    weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC',
  });
}

export function prettyTime(hm) {
  if (!hm) return '';
  let [h, m] = hm.split(':').map(Number);
  const ap = h >= 12 ? 'PM' : 'AM';
  h = h % 12 || 12;
  return m ? `${h}:${String(m).padStart(2, '0')} ${ap}` : `${h} ${ap}`;
}
