// Message quality safeguards: Claude's drafts are used whenever they're factually safe.
// Run: node test/quality.test.js  (fake Claude)
import assert from 'assert';
import http from 'http';

let reply = '', rejectOptions = false;
const seen = [];
const fake = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const j = JSON.parse(body);
    seen.push(j);
    res.setHeader('content-type', 'application/json');
    if (rejectOptions && (j.fallbacks || j.output_config)) {
      res.statusCode = 400;
      return res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'fallbacks: Extra inputs are not permitted' } }));
    }
    res.end(JSON.stringify({ id: 'm', type: 'message', role: 'assistant', model: j.model, content: [{ type: 'text', text: reply }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
  });
}).listen(0);
process.env.ANTHROPIC_API_KEY = 'test';
process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${fake.address().port}`;
const { composeMessage, onlyStyle, fallback, validate } = await import('../src/ai.js');

const ws = { factSheet: { title: 'Business AI Fast-track', date_text: 'Saturday, 16 January', time_text: '11 AM IST', length_text: '1 day',
  what_youll_learn: ['Lead engine: audit your website, publish an initial business website and generate your own lead-capture QR code'],
  what_youll_build: ['Your own lead-capture QR code', 'An initial business website'], pain_points: ['Your website gets visitors but no leads'] } };
const good = '🚀 *YOU WILL BUILD THIS*\n\n🔥 Your website gets visitors but no leads? That ends this Saturday.\n\nYou walk out with a lead machine you built yourself, live.\n\n*Business AI Fast-track* goes live *Saturday, 16 January, 11 AM IST* ⏰\n\n👉 Your own lead-capture QR code\n👉 An initial business website, published\n\nOthers will hear about it later. You will have it done.\n\nBlock the time and be there live 🙌';
assert.deepEqual(validate(good, ws, 'hype'), []);

// 1. A clean draft is used as is
reply = good;
let out = await composeMessage(ws, 'hype', [], '2027-01-12');
assert.equal(out.source, 'ai'); assert.equal(out.attempts, 1);

// 2. The API rejects the newer request options: retried without them, still written by Claude
rejectOptions = true; seen.length = 0;
out = await composeMessage(ws, 'hype', [], '2027-01-12');
assert.equal(out.source, 'ai', out.error);
assert.ok(seen.some((j) => !j.fallbacks && !j.output_config), 'plain retry');
rejectOptions = false;

// 3. Only style is off (a bit long): Claude's draft is kept, not swapped for the template
reply = good.replace('Block the time and be there live 🙌', 'Block the time right now, put it in your calendar, tell your team you are busy, and be there live from the very first minute 🙌');
assert.ok(onlyStyle(validate(reply, ws, 'hype')), validate(reply, ws, 'hype').join());
out = await composeMessage(ws, 'hype', [], '2027-01-12');
assert.equal(out.source, 'ai'); assert.equal(out.text, reply); assert.ok(out.note.includes('too long'));

// 4. A made-up fact is never kept: the template instead
reply = good.replace('Your own lead-capture QR code', '500 leads in your first week');
out = await composeMessage(ws, 'hype', [], '2027-01-12');
assert.equal(out.source, 'fallback');
assert.ok(out.error.includes('"500"'), out.error);

// 5. The template itself uses the page's specifics and changes every day
const days = [0, 1, 2].map((n) => fallback(ws, 'hype', n));
assert.equal(new Set(days.map((t) => t.split('\n')[0])).size, 3, 'different headline each day');
assert.ok(days[0].includes('Your own lead-capture QR code'));
for (const t of days) assert.ok(!validate(t, ws, 'hype').some((x) => !onlyStyle([x])), validate(t, ws, 'hype').join());
assert.ok(fallback({ factSheet: { title: 'X', date_text: 'Monday, 1 March' } }, 'hype').includes('*X*'), 'works with an almost empty fact sheet');

fake.close();
console.log('Message quality tests passed ✓');
process.exit(0);
