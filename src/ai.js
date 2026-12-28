// Landing page -> fact sheet (Sonnet) -> daily message or poll (Sonnet 5.6) -> validator -> fallback.
import Anthropic from '@anthropic-ai/sdk';
import * as cheerio from 'cheerio';
import { prettyDate, daysBetween } from './time.js';

// Workshop lengths mentioned in a text: "2-Day", "2 days", "two-day" -> [2].
// Number words only count when hyphenated ("two-day"), so "one day you'll thank yourself" isn't a length,
// and a digit right after a dot ("1.5 days") isn't either.
const NUM = { one: 1, two: 2, three: 3, four: 4, five: 5 };
export const LENGTH_RE = () => /(?<![\d.])\b([1-5])[-\s]days?\b|\b(one|two|three|four|five)-days?\b/gi;
export const lengthsIn = (s) => [...String(s || '').matchAll(LENGTH_RE())].map((m) => (m[1] ? Number(m[1]) : NUM[m[2].toLowerCase()]));

const FACT_MODEL = process.env.FACT_MODEL || 'claude-sonnet-5-5';
const MSG_MODEL = process.env.MSG_MODEL || 'claude-sonnet-5-6';
// Sonnet/Opus 5.x and Fable always think before writing: no temperature (rejected), thinking counts toward max_tokens,
// and if a safety check ever declines a message the API retries it on a fallback model in the same call
const THINKS = (m) => /(sonnet|opus|haiku)-5|fable|mythos/i.test(m);

let client;
// reads ANTHROPIC_API_KEY. Short timeout so a slow API can't hold up a scheduled send for long (falls back to the template)
const ai = () => (client ||= new Anthropic({ timeout: 120_000, maxRetries: 2 })); // thinking models can take a bit longer

const textOf = (res) => {
  if (res.stop_reason === 'refusal') throw new Error('Claude declined this request');
  if (res.stop_reason === 'max_tokens') throw new Error('Claude ran out of room before finishing');
  return res.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
};

// ---------- 1. Read the landing page ----------
export async function fetchPageText(url) {
  if (!/^https?:\/\//i.test(url || '')) throw new Error('Add the landing page URL first (starting with https://)');
  const res = await fetch(url, {
    signal: AbortSignal.timeout(30_000),
    headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/128 Safari/537.36' },
  });
  if (!res.ok) throw new Error(`Landing page returned ${res.status}`);
  const $ = cheerio.load(await res.text());
  $('script,style,noscript,svg,iframe,template').remove();
  $('p,div,section,li,tr,br,h1,h2,h3,h4,h5,h6,button,a').after('\n');
  const title = $('title').text().trim();
  const desc = $('meta[name="description"]').attr('content') || '';
  const body = $('body').text()
    .replace(/[ \t ]+/g, ' ')
    .split('\n').map((l) => l.trim()).filter(Boolean)
    .filter((l, i, arr) => arr.indexOf(l) === i) // drop repeated lines (menus, footers)
    .join('\n');
  const text = [title, desc, body].filter(Boolean).join('\n');
  if (text.length < 300) {
    throw new Error('Could not read much text from this page (it may load with JavaScript). Paste the page text instead.');
  }
  return text.slice(0, 60000);
}

// ---------- 2. Build the fact sheet ----------
const FACT_SYSTEM = `You extract facts from a workshop landing page for a WhatsApp reminder system.
The same workshop runs again and again on different dates, so specific dates and clock times on the page are often outdated.
Rules:
- Use ONLY what the page text says. Never add, infer, or embellish.
- Copy numbers, prices, names and claims exactly as written. Capture every numeric claim you find in other_key_facts.
- Be generous and specific: capture every concrete module, deliverable, tool, pain point and promise on the page (in the page's words). These are what make the reminders exciting.
- Do NOT record specific calendar dates or clock times. Durations ("3 hours", "2 evenings") are fine.
- If something is not on the page, use null (or [] for lists).
- Reply with JSON only, no commentary.`;

const FACT_SHAPE = `{
  "title": string,
  "tagline": string|null,
  "duration": string|null,
  "host": string|null,
  "host_credentials": string[],      // only what page states
  "who_its_for": string[],
  "big_promise": string|null,        // the page's main headline promise, in its words
  "pain_points": string[],           // problems/frustrations the page says the audience has
  "what_youll_learn": string[],
  "what_youll_build": string[],      // concrete things they make/do/leave with during the workshop
  "outcomes": string[],
  "bonuses": string[],
  "price_text": string|null,
  "format": string|null,             // e.g. "Live on Zoom"
  "other_key_facts": string[]        // anything else hype-worthy, verbatim-ish
}`;

export async function extractFacts(pageText, focus = '') {
  const res = await ai().messages.create({
    model: FACT_MODEL,
    max_tokens: 16000, // Sonnet 5.5 thinks by default and that counts against this
    system: FACT_SYSTEM,
    messages: [{
      role: 'user',
      content: `Landing page text:\n<page>\n${pageText}\n</page>\n\n${focus ? `Focus: ${focus}\n\n` : ''}Return JSON in this shape:\n${FACT_SHAPE}`,
    }],
  });
  const raw = textOf(res).replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  try {
    return JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1));
  } catch {
    throw new Error('Claude did not return a readable fact sheet. Try again.');
  }
}

// ---------- 3. Write today's message ----------
const PHASE_BRIEF = {
  hype: `A hype-building, FOMO-inducing message for a workshop that is still a few days away.
Pick ONE angle from the fact sheet (a specific thing they'll learn, an outcome, the host, a bonus) and make them feel they'd be kicking themselves if they joined and then didn't show up.
After the headline, a hook line that stops the scroll. Close with a push to block the date and show up live.
Do NOT write a countdown: no "X days left", "X days to go", no day counts at all. Build urgency through what's at stake, not a timer.
Mention the date and time so they can block it.`,
  tomorrow: `The workshop is TOMORROW. Peak "it's happening tomorrow, you're in, now SHOW UP" energy.
Mention it's tomorrow and the time (from the fact sheet). Tease 1-2 specific things they'll get, and make it clear the people who show up live get the most out of it. Tell them to set a reminder right now.`,
  dayof: `The workshop is TODAY. "We go live in a few hours, this is the moment you joined for" energy.
Mention the time (from the fact sheet). Make it feel like an event they can't afford to skip: remind them what they'll walk away with, and push them to join on time because the start matters.`,
  setuptomorrow: `The SETUP CALL is TOMORROW (setup_date_text, setup_time_text in the fact sheet). This message is ONLY about the setup call.
The setup call is a short call before the workshop to get everyone set up and ready, so they get the most out of the live workshop. [SETUP_ABOUT]
Mention it's tomorrow and its time. Make them feel that skipping it means starting the workshop on the back foot. Tell them to set a reminder right now.
Do NOT give the workshop's own date or time in this message, and do not hype the workshop content beyond one line: this one is about tomorrow's setup call.`,
  setupday: `The SETUP CALL is TODAY (setup_time_text in the fact sheet). This message is ONLY about the setup call.
The setup call is a short call before the workshop to get everyone set up and ready, so they get the most out of the live workshop. [SETUP_ABOUT]
"See you on the setup call in a few hours" energy. Mention the time. Push them to join on time.
Do NOT give the workshop's own date or time in this message: this one is about today's setup call.`,
  reschedule: `The workshop has been RESCHEDULED from old_date_text/old_time_text to the new date_text/time_text in the fact sheet.
Announce the new date and time clearly in the first line. Brief, warm apology for the change (one short phrase, no reason given, never invent a reason).
Reassure them their spot is safe and nothing else changes. Then turn it into more hype: remind them of one thing they'll get and that the new date is the one not to miss. Tell them to update their calendar right now.`,
};

const MSG_SYSTEM = `You write WhatsApp community messages for a live online workshop.

WHO READS THIS: everyone in this community has ALREADY joined the workshop. They're in and waiting for it.
The ONLY goal is to get them excited enough to actually SHOW UP LIVE on the day. Never sell to them.

Hard rules:
- Never mention price, cost, payment, fees, discounts, money, or whether it's paid or free.
- Never ask them to register, sign up, enrol, buy or book. They already have. Talk to them as people who are in ("you're in", "your spot", "see you there").
- Write the workshop name EXACTLY as the fact sheet's "title" (same words, same order), and the host's name exactly as "host". Never shorten or change them.
- The workshop lasts exactly "length_text". Never call it a different length (no "2-day" for a 1-day workshop). For a workshop of more than one day, "date_text" lists every day: mention them all.
- If the fact sheet has "setup_date_text", there is a SETUP CALL before the workshop (setup_date_text, setup_time_text), separate from the workshop itself (date_text, time_text). Unless the task says otherwise, mention BOTH clearly: the setup call's date and time, and the workshop's date and time. Never mix them up. Bold both. Only say what happens on the setup call if "setup_about" says so.
- Every fact must come from the FACT SHEET. Do not invent numbers, results, testimonials, bonuses, scarcity, prices, names or claims. If unsure, leave it out.
- SPECIFIC beats generic, always. Use the most concrete, vivid details in the fact sheet: the exact things they'll build, do or walk out with (what_youll_build, what_youll_learn, outcomes), the pains it ends (pain_points), the big promise. Name them in the page's own words. A line that could be about any workshop ("learn valuable skills", "a clear next step", "show up live and get the most out of it") is a wasted line: cut it.
- Turn features into feelings: not "you'll audit your website" but what that means for them ("find out exactly why your website isn't bringing leads, live"). Stay true to the fact sheet when you do this.
- Never write URLs or links.
- Only use numbers that appear in the fact sheet.
- LENGTH: 60 to 80 words in total (count them; never under 55 or over 85). 5-7 short lines with a blank line between them. Each line is one punchy sentence of at most 15 words. People skim WhatsApp: every line must earn its place, no line repeats an idea.
- Goal: get as many people as possible to actually show up LIVE. Every message should build hype and a real fear of missing out.
- Tone: HIGH energy. Write like a hyped-up insider letting the group in on something, not like a reminder notice. Urgent, bold, exciting and personal, like a host who is genuinely pumped. Short punchy sentences. Fragments are fine. Exclamation marks are fine. Talk to "you". No corporate or bland lines like "join us for an informative session". One or two words in caps for emphasis is fine, never whole sentences (the short headline may be in caps).
- It must read like a real announcement a community manager drafted for this group today: a short bold HEADLINE first (an emoji + 2-5 words, e.g. 🚨 *SNEAK PEEK*, 🎤 *MEET YOUR HOST*, ⏰ *TOMORROW IT IS*), then the message. The headline names today's angle; never reuse a previous message's headline.
- The messages are a BUILD-UP: each one should feel more exciting than the one before, like the energy rising as the day gets closer.
- FOMO (truthfully, ONE line of it is enough, and make it specific to this workshop): the "after" picture of what they walk away with, or showing up live vs hearing about it later. End with a short push to block the time and be there live.
- Scarcity, limited seats, "no replay", deadlines or bonuses only for live attendees: use them ONLY if the fact sheet says so (then lean into them hard). Never make them up.
- Use 3-5 emojis that fit the content (e.g. at the start of the hook and the bullet points).
- Formatting (WhatsApp style): bold with ONE asterisk on each side, *like this* (never **double**, no # headings, no markdown). Bold the headline, the workshop name, and the date and time together (e.g. *Sunday, 4 October, 7 PM IST*). 3-4 bold parts in total, nothing else bold.
- One idea per line. 2-3 bullet points of what they'll get, each on its own line starting with 👉 and under 12 words, each a concrete thing from the fact sheet (never vague).
- Dates: write the date and time ONCE, on one line (with a setup call, one line each for the setup call and the workshop). Don't spend more lines on logistics.
- Do not sign off or add a name at the end: the team signature is added automatically.
- Must be clearly different from the previous messages (different opening, angle and structure).
- Output only the message text.

SHAPE TO AIM FOR (about 70 words; the [brackets] are placeholders, fill them only with facts from the fact sheet, never copy this wording):
[emoji] *[SHORT HEADLINE FOR TODAY'S ANGLE]*

🔥 [Scroll-stopping hook: the most exciting specific thing from the fact sheet, or the pain it ends]

[One line that makes it vivid: what that means for them, the before → after]

*[Workshop name]* goes live *[date, time]* ⏰

👉 [specific thing they'll get]
👉 [another specific thing]
👉 [a third, if the fact sheet has one]

[One short FOMO line: showing up live vs hearing about it later]

[Short push to block the time and be there live] 🙌`;

// ---------- The build-up: each daily message has a stage (how close it is) and an angle (what it's about) ----------
// Angles a community manager rotates through, each only if the fact sheet has something for it
const ANGLES = [
  { name: 'YOU WILL BUILD THIS', when: (f) => f.what_youll_build?.length, brief: 'Hype ONE concrete thing they will build or walk out with (what_youll_build), and make them picture having it done by the end of the day.' },
  { name: 'SNEAK PEEK', when: (f) => f.what_youll_learn?.length, brief: 'Tease ONE specific thing from what_youll_learn, like a sneak peek behind the curtain. Give enough to make them curious, not the whole thing.' },
  { name: 'THE TRANSFORMATION', when: (f) => f.outcomes?.length, brief: 'Paint the before → after: where they are now vs where they walk out (only outcomes from the fact sheet).' },
  { name: 'MEET YOUR HOST', when: (f) => f.host, brief: 'Spotlight the host (host, host_credentials). Why learning live from them is a big deal. Only credentials the fact sheet gives.' },
  { name: 'IS THIS FOR YOU?', when: (f) => f.who_its_for?.length, brief: "Call out who this is for (who_its_for) so each reader thinks \"that's me\"." },
  { name: 'BONUS ALERT', when: (f) => f.bonuses?.length, brief: 'Hype one bonus from the fact sheet (only as described there).' },
  { name: 'THE BIG MISTAKE', when: (f) => f.pain_points?.length || f.what_youll_learn?.length || f.outcomes?.length, brief: 'Open with a frustration the workshop ends (pain_points, or what_youll_learn/outcomes), make them feel it, then the fix is coming live.' },
  { name: 'WHY LIVE', when: () => true, brief: 'Why being there LIVE beats hearing about it later: asking questions, the energy of the room, walking out with a plan.' },
];
export function buildBrief(ws, phase, today, previous = []) {
  if (phase !== 'hype' || !today) return '';
  const f = ws.factSheet || {};
  const left = daysBetween(today, ws.date);
  const stage = left >= 6 ? 'EARLY BUZZ: spark curiosity. Tease, don\'t tell everything; leave them wanting more.'
    : left >= 3 ? 'BUILDING MOMENTUM: it\'s getting real. More concrete and more energy than the early messages.'
    : "ALMOST HERE: the highest hype of the build-up so far. 'This is really happening' energy, with no day counts.";
  const usable = ANGLES.filter((a) => a.when(f));
  const angle = usable[previous.length % usable.length];
  return `BUILD-UP STAGE: ${stage}\nTODAY'S ANGLE: ${angle.name}. ${angle.brief}\nThis is message ${previous.length + 1} of the build-up: it must feel more exciting than the previous ones, never flatter.`;
}

// What exactly changed in a reschedule: the date, the length, or both
function rescheduleExtra(f = {}) {
  if (f.what_changed === 'setup call') return `\nIMPORTANT: the workshop itself has NOT moved (date_text, time_text are unchanged). Only the SETUP CALL changed${f.old_setup_text ? ` (it was ${f.old_setup_text})` : ''}: it is now on setup_date_text, setup_time_text. Say that clearly in the first line. Do not say the workshop moved.`;
  if (f.what_changed === 'dates of the later days') return `\nIMPORTANT: day 1 has NOT changed. Only the date of a later day moved (compare date_text with old_date_text). Say clearly which day moved and its new date.`;
  if (!f.old_length_text) return '';
  const sameDate = f.what_changed === 'length'; // only the length changed
  return sameDate
    ? `\nIMPORTANT: the start date and time have NOT changed. What changed is the LENGTH: it is now a ${f.length_text} workshop instead of ${f.old_length_text}. Announce that clearly in the first line (date_text says which day${f.length_text === '1 day' ? '' : 's'}). Do not say it was moved to a new date.`
    : `\nIMPORTANT: the LENGTH also changed: it is now ${f.length_text} instead of ${f.old_length_text}. Say this clearly in the first two lines, together with the new date.`;
}

// One call to the message model (daily messages and polls).
// If the API rejects the newer request options (effort, refusal fallback) for this account or model,
// it retries once without them and keeps doing so, instead of every message ending up as the template.
let plainRequests = false;
async function askMsgModel(system, content) {
  const thinks = THINKS(MSG_MODEL);
  const base = { model: MSG_MODEL, system, messages: [{ role: 'user', content }] };
  const plain = () => ai().messages.create({ ...base, max_tokens: thinks ? 16000 : 4000, ...(/haiku-4/i.test(MSG_MODEL) ? { temperature: 1 } : {}) });
  if (!thinks || plainRequests) return textOf(await plain());
  try {
    return textOf(await ai().beta.messages.create({
      ...base,
      max_tokens: 16000, // thinking counts toward this; the message itself is short
      output_config: { effort: 'medium' },
      ...(/sonnet-5|opus-5|fable/i.test(MSG_MODEL) ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' } : {}),
    }));
  } catch (e) {
    if (!(e instanceof Anthropic.BadRequestError)) throw e;
    console.warn(`Claude rejected the request options (${e.message}); using plain requests from now on`);
    plainRequests = true;
    return textOf(await plain());
  }
}

export async function draftMessage(ws, phase, previous = [], feedback = '', today = '') {
  const text = await askMsgModel(MSG_SYSTEM, [
    `FACT SHEET:\n${JSON.stringify(ws.factSheet, null, 2)}`,
    `The workshop date and time are ONLY what the fact sheet's date_text and time_text say.`,
    `TASK:\n${PHASE_BRIEF[phase].replace('[SETUP_ABOUT]', ws.factSheet?.setup_about ? 'What happens on it: see setup_about.' : 'Never invent what happens on it beyond that.')}${phase === 'reschedule' ? rescheduleExtra(ws.factSheet) : ''}`,
    buildBrief(ws, phase, today, previous),
    linkBrief(ws, phase),
    previous.length ? `PREVIOUS MESSAGES (do not repeat these):\n${previous.slice(-6).map((m, i) => `${i + 1}. ${m}`).join('\n\n')}\n(Any date in these may be outdated. Never copy dates from them.)` : '',
    feedback ? `Your last draft was rejected: ${feedback}. Fix that.` : '',
  ].filter(Boolean).join('\n\n'));
  return toWhatsApp(text.replace(/^["']|["']$/g, '').trim());
}

// Turn stray markdown into WhatsApp formatting: **bold** -> *bold*, no # headings, [text](url) -> text
export function toWhatsApp(text) {
  return text
    .replace(/\*\*(.+?)\*\*/g, '*$1*')
    .replace(/__(.+?)__/g, '_$1_')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\n{3,}/g, '\n\n');
}

// ---------- 4. Check it against the landing page ----------
const WORD_NUM = '(?:one|two|three|four|five|six|seven|eight|nine|ten)';
const COUNTDOWN = new RegExp(`\\b(?:\\d+|${WORD_NUM})\\s+(?:more\\s+)?days?\\s+(?:left|to go|remaining|away)\\b|\\bdays? (?:left|remaining)\\b|\\bcountdown\\b`, 'i');

// They've already paid to join: messages never mention the workshop's price or ask them to sign up.
// Careful: words like "fees", "pricing", "paid ads", "costs" are normal workshop CONTENT, so only an
// actual amount of money in a price context (or the 99 itself) counts as a price.
const CURRENCY = /₹\s?\d|\brs\.?\s?\d|\binr\s?\d|\$\s?\d|\d\s?(?:\/-|rs\b|inr\b|rupees?\b)/i;
const PRICE_CONTEXT = /\b(price|pricing|priced|fee|fees|pay|paid|payment|only|just|offer|discount|worth|ticket|register|registration|enrol|enroll|seat|access|entry|join|joined|joining)\b/i;
export function mentionsPrice(s) {
  if (/(?:₹|\brs\.?|\binr)\s?99\b|\b99\s?(?:\/-|rs\b|rupees?\b)/i.test(s)) return true;
  if (/\b(?:workshop|ticket|entry|registration|joining|enrol?ment) (?:fee|price|cost)s?\b|\bfor free\b|\bfree of cost\b|\bfor just\s+(?:₹|rs)/i.test(s)) return true;
  return s.split(/[.!?\n]/).some((x) => CURRENCY.test(x) && PRICE_CONTEXT.test(x));
}
export const PRICE = { test: mentionsPrice }; // used by withoutPrice()
const SELLING = /\b(register (?:now|here|today|for)|registration (?:link|form)|sign ?up (?:now|here|today|for)|enrol+ (?:now|here|today)|buy (?:now|your|a) (?:seat|ticket|spot|pass)|(?:book|grab|reserve|secure) your (?:seat|spot))\b/i;

export function sourceText(ws) {
  // Only the fact sheet (with this run's date/time) counts, never the raw page, whose dates are often stale
  const out = [];
  const walk = (v) => { if (v == null) return; if (typeof v === 'object') Object.values(v).forEach(walk); else out.push(String(v)); };
  walk(ws.factSheet || {});
  return out.join('\n').toLowerCase();
}

// Whole numbers as written ("1,999" and "1999" count as the same). Keycap emoji like 1️⃣ are ignored.
const numbersIn = (s) => (s.replace(/[0-9]\uFE0F?\u20E3/g, '').match(/\d+(?:[.,:]\d+)*/g) || []).map((n) => n.replace(/,/g, ''));

export function validate(msg, ws, phase) {
  const issues = [];
  if (!msg) return ['empty message'];
  if (/https?:\/\/|www\.|\.com\b|\.in\b|zoom\.us/i.test(msg)) issues.push('it contains a link');
  const words = msg.split(/\s+/).length;
  if (words < 55) issues.push(`too short (${words} words): write 60-80 words`);
  if (words > 85) issues.push(`too long (${words} words): cut it to 60-80 words`);
  const emojis = (msg.match(/\p{Extended_Pictographic}/gu) || []).length;
  if (emojis < 2) issues.push('use 3-5 emojis');
  if (emojis > 7) issues.push('too many emojis, use 3-5');
  const longest = Math.max(...msg.split(/\n\s*\n/).map((p) => p.split(/\s+/).filter(Boolean).length));
  if (longest > 22) issues.push(`a line is ${longest} words, keep every line under 15 words`);
  if (PRICE.test(msg)) issues.push('it mentions price or payment, never mention money');
  if (SELLING.test(msg)) issues.push('it asks them to register/sign up/buy, but they have already joined');
  const bold = (msg.match(/\*[^*\n]+\*/g) || []).length;
  if (bold < 2) issues.push('bold the workshop name and the date and time with single asterisks, *like this*');
  if (bold > 5) issues.push('too much bold, keep it to 3-4 parts');
  if (!/\*[^*\n]+\*/.test(msg.split('\n')[0])) issues.push('start with a short bold headline on the first line, e.g. 🚨 *SNEAK PEEK*');
  if (phase === 'hype' && COUNTDOWN.test(msg)) issues.push('it reads like a countdown');
  if ((phase === 'setuptomorrow' || phase === 'setupday') && !/\bset[\s-]?up\b/i.test(msg)) issues.push('say clearly that this is about the setup call');
  if (phase === 'hype' && ws.factSheet?.setup_date_text && !/\bset[\s-]?up\b/i.test(msg)) issues.push('mention the setup call (its date and time) as well as the workshop');
  // after the setup call, messages are only about the workshop
  if (ws.setupDate && !ws.factSheet?.setup_date_text && phase !== 'reschedule' && /\bset[\s-]?up call\b/i.test(msg)) issues.push('the setup call is over: write only about the workshop, never mention the setup call');
  // setup reminders are only about the setup call: not the workshop's own date
  if ((phase === 'setuptomorrow' || phase === 'setupday') && ws.factSheet?.date_text) {
    const setupBits = String(ws.factSheet.setup_date_text || '').toLowerCase();
    const eventBits = ws.factSheet.date_text.toLowerCase().match(/\b\d{1,2} [a-z]+|\b(?:mon|tues|wednes|thurs|fri|satur|sun)day\b/g) || [];
    if (eventBits.some((b) => !setupBits.includes(b) && msg.toLowerCase().includes(b))) issues.push("this is only about the setup call: don't give the workshop's own date");
  }
  // Never the wrong length, e.g. "2-day workshop" when this run is 1 day
  const n = Number(String(ws.factSheet?.length_text || '').split(' ')[0]);
  const was = phase === 'reschedule' ? Number(String(ws.factSheet?.old_length_text || '').split(' ')[0]) : 0; // "was 2 days, now 1"
  const wrong = n ? lengthsIn(msg).find((k) => k !== n && k !== was) : undefined;
  if (wrong) issues.push(`it says ${wrong} day${wrong > 1 ? 's' : ''}, but this workshop is ${ws.factSheet.length_text}`);

  const src = sourceText(ws);
  // Whole-number match, so "10" isn't accepted just because the fact sheet says "100"
  const srcNums = new Set(numbersIn(src));
  for (const n of new Set(numbersIn(msg))) {
    if (!srcNums.has(n)) issues.push(`the number "${n}" is not on the landing page`);
  }
  // Day and month names must also match (catches "Saturday" when it's a Sunday)
  const CAL = /\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday|january|february|march|april|may|june|july|august|september|october|november|december)\b/gi;
  for (const w of new Set((msg.match(CAL) || []).map((x) => x.toLowerCase()))) {
    if (w === 'may' ) continue; // too common as a verb
    if (!src.includes(w)) issues.push(`"${w}" doesn't match the workshop date`);
  }
  return issues;
}

// ---------- 5. Safe fixed template if AI can't produce a clean one ----------
// Which links go under each message:
//   form link (helps us tailor the workshop; filling it unlocks a surprise bonus): every message except on the workshop day
//   Zoom link: the day before and the workshop day
//   setup call link (or the Zoom link): the day before the setup call and the setup day
export function linksFor(ws, phase) {
  const out = [];
  if (phase !== 'dayof' && ws.formLink) out.push({ kind: 'form', label: '🎁 *1-min form: help us tailor it for you + unlock your surprise bonus*', url: ws.formLink });
  const setupLink = ws.setupLink || ws.zoomLink;
  if (phase === 'setuptomorrow' && setupLink) out.push({ kind: 'setup call link', label: '🎥 *Setup call link (save it for tomorrow):*', url: setupLink });
  if (phase === 'setupday' && setupLink) out.push({ kind: 'setup call link', label: '🎥 *Join the setup call here:*', url: setupLink });
  if ((phase === 'tomorrow' || phase === 'dayof') && ws.zoomLink) out.push({ kind: 'Zoom link', label: phase === 'dayof' ? '🎥 *Join here:*' : '🎥 *Zoom link (save it for tomorrow):*', url: ws.zoomLink });
  return out;
}

function linkBrief(ws, phase) {
  const kinds = linksFor(ws, phase).map((l) => l.kind);
  // The links (with a bold label explaining them) are added under the message by code, so the message never mentions them.
  // ABOUT THE FORM stays so Claude never calls it a registration form or guesses the bonus.
  const form = kinds.includes('form')
    ? `\nThe bonus form (helps us tailor the workshop; filling it unlocks a surprise bonus) is NOT a registration form. Never call it one and never guess what the bonus is.`
    : '';
  return `Do not mention any form or link: they're added under your message automatically.${form}`;
}

function linkLine(ws, phase) {
  const kinds = linksFor(ws, phase).map((l) => l.kind);
  if (!kinds.length) return '';
  return ''; // the bold label above each link explains it, no extra line needed
}

export function fallback(ws, phase, n = 0) {
  const f = ws.factSheet || {};
  const title = f.title || ws.name;
  const when = f.time_text || '';
  const day = f.date_text || prettyDate(ws.date);
  const at = `${day}${when ? `, ${when}` : ''}`;
  // Only facts from the fact sheet, never anything made up
  // up to 2 bullet points, keeping them to ~16 words together so the message stays within 60-80 words
  const words = (x) => String(x).split(/\s+/).length;
  const points = [...(f.what_youll_learn || []), ...(f.outcomes || [])].filter(Boolean)
    .reduce((acc, x) => (acc.length < 2 && (acc.length === 0 || words(acc[0]) + words(x) <= 16) ? [...acc, x] : acc), []);
  const list = points.length ? `\n\n${points.map((x) => `👉 ${x}`).join('\n')}` : '';
  const host = f.host ? ` with *${f.host}*` : '';
  // ~60-80 words like the AI messages (links and signature go underneath). Only fact-sheet facts; the rest is general.
  const setup = f.setup_date_text ? `${f.setup_date_text}${f.setup_time_text ? `, ${f.setup_time_text}` : ''}` : '';
  if (phase === 'setuptomorrow') {
    return `⏰ *Setup call tomorrow!*\n\nBefore *${title}* goes live, we get you set up and ready on a short setup call.\n\n📅 *Tomorrow, ${f.setup_time_text || 'at the scheduled time'}*\n\nIt makes sure you get the most out of the live workshop, right from the first minute.\n\nSkip it and you start on the back foot. Don't be that person 🔥\n\nSet a reminder right now and keep the time free 🙌`;
  }
  if (phase === 'setupday') {
    return `🚀 *Setup call TODAY!*\n\nWe get you set up and ready for *${title}* on the setup call *today, ${f.setup_time_text || 'the scheduled time'}*.\n\nIt's short, and it means you walk into the live workshop fully prepared 💪\n\nJoin on time, with your questions ready.\n\nThe people who come to the setup call get far more out of the workshop. See you there ⏰`;
  }
  if (phase === 'tomorrow') {
    return `⏰ *Tomorrow is the day!*\n\n*${title}*${host} goes live *${at}*.${list}\n\nYou're in. Now be there live from the very first minute.\n\nThe people who show up live get the most out of it. Don't be the one catching up later 🔥\n\nSet a reminder right now and keep the time free 🙌`;
  }
  if (phase === 'reschedule' && f.old_length_text) {
    const sameDate = f.what_changed === 'length';
    const head = sameDate
      ? `📅 *Update on your workshop!*\n\nA quick change: it's now *${f.length_text}* instead of ${f.old_length_text}.\n\n*${title}* goes live *${at}*.`
      : `📅 *New date alert!*\n\nIt's now *${f.length_text}* instead of ${f.old_length_text}, on a new date.\n\n*${title}* goes live *${at}* (earlier ${f.old_date_text}).`;
    return `${head}\n\nSorry for the shuffle 🙏 Your spot is safe.${list}\n\nUpdate your calendar right now so you don't miss it.\n\nSame energy, same host. This is still the one not to miss 🔥`;
  }
  if (phase === 'reschedule') {
    return `📅 *New date alert!*\n\n*${title}* is now on *${at}*${f.old_date_text ? ` (earlier ${f.old_date_text}${f.old_time_text ? `, ${f.old_time_text}` : ''})` : ''}.\n\nSorry for the shuffle 🙏 Your spot is safe and nothing else changes.${list}\n\nUpdate your calendar right now so you don't miss it.\n\nSame energy, same content, just a new slot. This is still the one not to miss 🔥`;
  }
  if (phase === 'dayof') {
    return `🚀 *It's TODAY!*\n\n*${title}*${host} goes live *today, ${when || 'the scheduled time'}*.\n\nThis is the moment you joined for 💪${list}\n\nGrab a notebook, find a quiet spot and join a few minutes early.\n\nBring your questions. The first few minutes set the tone, so be there right from the start ⏰`;
  }
  // Daily hype: a different headline and focus each day, built from the landing page's own specifics
  return hypeFallback(f, title, at, setup, n);
}

// Short, concrete points from the fact sheet, in the page's words ("Lead engine: audit your website, ..." -> kept short)
function pointsFrom(list, max = 3) {
  const out = [];
  for (const raw of list || []) {
    let x = String(raw || '').replace(/\s+/g, ' ').trim();
    if (!x) continue;
    if (x.split(' ').length > 12) x = x.split(/,|;| and (?=[a-z])/)[0].trim(); // first part only
    if (x.split(' ').length > 12 || out.includes(x)) continue;
    out.push(x.charAt(0).toUpperCase() + x.slice(1));
    if (out.length === max) break;
  }
  return out;
}

function hypeFallback(f, title, at, setup, n) {
  const build = pointsFrom(f.what_youll_build), learn = pointsFrom(f.what_youll_learn), outs = pointsFrom(f.outcomes), pains = pointsFrom(f.pain_points, 1);
  const hookOf = (x) => { const t = String(x || '').trim(); return t && t.split(/\s+/).length <= 16 ? t.replace(/[.!]+$/, '') : ''; };
  const promise = hookOf(f.big_promise) || hookOf(f.tagline);
  const when = setup ? `🛠️ Setup call: *${setup}*\n📅 Live workshop: *${at}*` : `📅 *${title}* goes live *${at}*`;
  const bullets = (xs) => xs.length ? '\n\n' + xs.map((x) => `👉 ${x}`).join('\n') : '';
  const variants = [
    build.length && `🚀 *YOU'LL BUILD THIS LIVE*\n\nNot theory. By the end of *${title}* you walk out with real work done.${bullets(build)}\n\n${when}\n\nImagine having all of this ready the same day ⚡ Be there live and build it with us 🙌`,
    learn.length && `👀 *SNEAK PEEK*\n\n${promise ? `🔥 ${promise}.` : `🔥 Here's a first look at what's coming in *${title}*.`}${bullets(learn)}\n\n${when}\n\nThis is the stuff people wish they'd known years ago. Be in the room when it's revealed 🙌`,
    pains.length && `😤 *SOUND FAMILIAR?*\n\n"${pains[0]}"\n\nThat ends at *${title}*. Live, step by step.${bullets(learn.length ? learn.slice(0, 2) : outs.slice(0, 2))}\n\n${when}\n\nCome ready to fix it for good. See you there live 🔥`,
    outs.length && `🎯 *YOUR AFTER PICTURE*\n\nWalk into *${title}* one way. Walk out another.${bullets(outs)}\n\n${when}\n\nThat change happens live, in the room. Don't hear about it later ⚡ Block the time now 🙌`,
    f.host && `🎤 *MEET YOUR HOST*\n\n*${f.host}* is taking you through *${title}* live${f.host_credentials?.[0] ? `: ${String(f.host_credentials[0]).trim()}` : ''}.${bullets((learn.length ? learn : build).slice(0, 2))}\n\n${when}\n\nBring your questions. Getting them answered live is half the value 🔥`,
  ].filter(Boolean);
  if (!variants.length) variants.push(`🔥 *GET READY*\n\n*${title}* is coming, and you're in!${promise ? `\n\n${promise}.` : ''}\n\n${when}\n\nCome with your questions and be there from the first minute ⚡ Block the time now 🙌`);
  return variants[n % variants.length];
}

// Links are always added by code, never written by the AI
export function withLinks(msg, ws, phase) {
  return [msg.trim(), ...linksFor(ws, phase).map((l) => `${l.label}\n${l.url}`), ws.signature?.trim()].filter(Boolean).join('\n\n');
}

// Full pipeline: up to 3 AI attempts, then fallback
// `today` (YYYY-MM-DD, the day it goes out) sets how far along the build-up is
// Style rules (length, emojis, bold, line length) are only nudges: a Claude draft that breaks only those is still
// far better than the template. Anything about FACTS (made-up numbers, wrong day, price, links, selling, setup call) is never accepted.
const STYLE_ONLY = /^(too short|too long|use 3-5 emojis|too many emojis|a line is|bold the workshop|too much bold|start with a short bold headline)/;
export const onlyStyle = (issues) => issues.length > 0 && issues.every((x) => STYLE_ONLY.test(x));

export async function composeMessage(ws, phase, previous, today = '') {
  let feedback = '', best = null, lastError = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const draft = await draftMessage(ws, phase, previous, feedback, today);
      const issues = validate(draft, ws, phase);
      if (!issues.length) return { text: draft, source: 'ai', attempts: attempt };
      if (onlyStyle(issues) && (!best || issues.length <= best.issues.length)) best = { text: draft, issues, attempt };
      feedback = issues.join('; ');
    } catch (e) {
      feedback = ''; lastError = e.message;
    }
  }
  if (best) return { text: best.text, source: 'ai', attempts: best.attempt, note: `minor style issues: ${best.issues.join('; ')}` };
  return { text: fallback(ws, phase, previous.length), source: 'fallback', error: feedback ? `AI drafts failed checks: ${feedback}` : `Claude could not be reached (${lastError})` };
}

// ---------- Polls ----------
// A WhatsApp poll for the community: one question, 3-4 short options, members tap one.
// Drafted a day ahead, previewed to you, and sent only once you approve it.
const POLL_SYSTEM = `You write WhatsApp polls for the community of a live online workshop.
Everyone in the group has ALREADY joined the workshop (they paid to be there). The poll gets them talking, gets them excited, and makes them feel the workshop is built around them.
Rules:
- Use ONLY the fact sheet. Never invent topics, results, numbers or claims.
- The question: one short, friendly line (under 100 characters) about THEM and the COMING workshop: what they're most excited to learn, their biggest struggle with the topic, where they are right now, what they want to walk away with. End it with one fitting emoji.
- The workshop has NOT happened yet: the poll goes out days before it (the task says when). Never write "today", "tonight" or "tomorrow" about the workshop; talk about it as coming up ("at the workshop", "from the workshop").
- 3 or 4 options, each under 40 characters, clearly different from each other, and EVERY option starts with one fitting emoji (e.g. 🚀 💰 🎯 🧠 ⚙️ 📈).
- No dates, times, days, prices, money, links or hashtags. No asterisks or other formatting (polls show plain text).
- Never ask them to register, sign up, buy or share.
- Reply with JSON only: {"question": "...", "options": ["...", "..."]}`;

export function validatePoll(p, ws) {
  const issues = [];
  if (!p || typeof p.question !== 'string' || !Array.isArray(p.options)) return ['reply was not {"question", "options"}'];
  const all = [p.question, ...p.options].join('\n');
  if (!p.question.trim() || p.question.length > 140) issues.push('keep the question under 100 characters');
  if (p.options.length < 2 || p.options.length > 5) issues.push('give 3 or 4 options');
  if (p.options.some((o) => typeof o !== 'string' || !o.trim() || o.length > 60)) issues.push('keep each option under 40 characters');
  if (new Set(p.options.map((o) => String(o).trim().toLowerCase())).size !== p.options.length) issues.push('the options must all be different');
  if (/https?:\/\/|www\.|\.com\b/i.test(all)) issues.push('no links');
  if (/\b(today|tonight|tomorrow|this (?:morning|afternoon|evening))\b/i.test(all)) issues.push('the workshop is still days away: never say today, tonight or tomorrow');
  if (mentionsPrice(all)) issues.push('never mention money or price');
  if (SELLING.test(all)) issues.push('they have already joined: never ask them to register or buy');
  if (/\b(?:mon|tues|wednes|thurs|fri|satur|sun)day\b|\b\d{1,2}(?::\d\d)?\s?(?:am|pm)\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s\d{1,2}\b|\b\d{1,2}\s(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/i.test(all)) issues.push('no dates or times');
  const n = Number(String(ws.factSheet?.length_text || '').split(' ')[0]);
  const wrong = n ? lengthsIn(all).find((k) => k !== n) : undefined;
  if (wrong) issues.push(`it says ${wrong} days, but this workshop is ${ws.factSheet.length_text}`);
  return issues;
}

const clean = (s) => String(s || '').replace(/[*_~`]/g, '').replace(/\s+/g, ' ').trim();
export const cleanPoll = (p) => ({ question: clean(p.question).slice(0, 255), options: p.options.map((o) => clean(o).slice(0, 100)) });
// Every poll has emojis: one on the question and one at the start of each option (added if Claude left them out)
const EMO = /\p{Extended_Pictographic}/u;
const SPARE = ['🚀', '🎯', '💡', '📈', '🧠', '⚡', '🔥', '✨', '💪', '🛠️', '👀', '🙌'];
export function withEmojis(p) {
  const used = new Set([p.question, ...p.options].join(' ').match(/\p{Extended_Pictographic}/gu) || []);
  const spare = SPARE.filter((e) => !used.has(e.replace('\uFE0F', '')) && !used.has(e));
  let i = 0;
  const next = () => spare[i++ % spare.length] || '✨';
  return { ...p, question: EMO.test(p.question) ? p.question : `${p.question} ${next()}`, options: p.options.map((o) => (EMO.test(o) ? o : `${next()} ${o}`)) };
}

export async function draftPoll(ws, previousPolls = [], feedback = '', day = '') {
  const left = day && ws.date ? daysBetween(day, ws.date) : 0;
  const raw = await askMsgModel(POLL_SYSTEM, [
    `FACT SHEET:\n${JSON.stringify(ws.factSheet, null, 2)}`,
    left > 0 ? `WHEN: this poll goes out on ${prettyDate(day)}, ${left} days before the workshop (${ws.factSheet?.date_text || prettyDate(ws.date)}). Write it for people looking forward to it.` : '',
    previousPolls.length ? `POLLS ALREADY SENT TO THIS GROUP (ask something different):\n${previousPolls.slice(-6).map((p, i) => `${i + 1}. ${p.question} [${p.options.join(' / ')}]`).join('\n')}` : '',
    feedback ? `Your last poll was rejected: ${feedback}. Fix that.` : '',
    'Write the poll now. JSON only.',
  ].filter(Boolean).join('\n\n'));
  const json = raw.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  try { return JSON.parse(json.slice(json.indexOf('{'), json.lastIndexOf('}') + 1)); } catch { return null; }
}

// Safe polls built only from the fact sheet, for when Claude can't write one
export function fallbackPoll(ws, n = 0) {
  const f = ws.factSheet || {};
  const short = (list) => (list || []).map(clean).filter((x) => x && x.length <= 40);
  const learn = short(f.what_youll_learn), outcomes = short(f.outcomes);
  const polls = [
    learn.length >= 3 && { question: `What are you most excited to learn in ${clean(f.title) || 'the workshop'}? 🔥`, options: learn.slice(0, 4) },
    outcomes.length >= 3 && { question: 'Which result do you want most from the workshop? 🎯', options: outcomes.slice(0, 4) },
    { question: 'Where are you starting from? 👀', options: ['🌱 Completely new to this', '🚶 Tried a bit on my own', '🏃 Doing it, want to level up'] },
    { question: 'How are you joining the live session? 💻', options: ['💻 Laptop, notebook ready', '📱 On my phone', '🎧 Wherever I am, but live!'] },
    { question: 'How excited are you for the workshop? 🚀', options: ['🔥 Can\'t wait!', '🙂 Looking forward to it', '🤔 Curious to see what it\'s about'] },
  ].filter(Boolean);
  return withEmojis(cleanPoll(polls[n % polls.length]));
}

// Up to 3 attempts, then a safe poll
export async function composePoll(ws, previousPolls = [], day = '') {
  let feedback = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const p = await draftPoll(ws, previousPolls, feedback, day);
      const issues = validatePoll(p, ws);
      if (!issues.length) return { ...withEmojis(cleanPoll(p)), source: 'ai', attempts: attempt };
      feedback = issues.join('; ');
    } catch (e) {
      feedback = '';
      if (attempt === 3) return { ...fallbackPoll(ws, previousPolls.length), source: 'fallback', error: e.message };
    }
  }
  return { ...fallbackPoll(ws, previousPolls.length), source: 'fallback', error: `AI polls failed checks: ${feedback}` };
}
