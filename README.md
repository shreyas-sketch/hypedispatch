# Hype Dispatch

Auto-sends daily messages to your workshop WhatsApp communities, written by Claude **only from each workshop's landing page**.

| When | What goes out | Links |
|---|---|---|
| 2+ days before | Hype message (new angle each day, never a countdown) | Bonus form |
| 1 day before | "Dropping tomorrow" | Bonus form + Zoom |
| Workshop day | "We're live today" (can be switched off per workshop) | Zoom only |
| Rescheduled | New date announcement, 5 minutes after you save it | Bonus form |

The **bonus form** is the short form that helps you tailor the workshop to each person; everyone who fills it gets a surprise bonus. Messages describe it that way and never guess what the bonus is.

## Setup (Windows, one time)

1. Install Node.js 20+ from nodejs.org.
2. Unzip this folder, open a terminal inside it, and run:
   ```
   npm install
   copy .env.example .env
   ```
3. Open `.env` and paste your Anthropic API key after `ANTHROPIC_API_KEY=`.
4. Start it so it stays on in the background:
   ```
   npm install -g pm2 pm2-windows-startup
   pm2 start ecosystem.config.cjs
   pm2 save
   pm2-startup install
   ```
5. Open **http://localhost:4321**. That's the public landing page; press **Log in** (top right) or go straight to **http://localhost:4321/app** for the dashboard. On your own PC without a password, no login is needed.

The PC must stay on and awake at send times (Settings → Power → Sleep: Never).

## Or: run it on Railway (no PC needed)

1. In Railway: **New Project → Deploy from GitHub repo** → pick this repo (and the branch you want).
2. **Attach a volume** to the service: right-click the service → **Attach volume**, mount path `/data`. Without it, every redeploy wipes your workshops and WhatsApp logins (the dashboard shows a red **Data not saved** badge until you add it).
3. Service → **Variables**, add:
   - `ANTHROPIC_API_KEY`: your key
   - `DASHBOARD_PASSWORD`: required. Until it's set, the dashboard stays locked, because anyone with the link could otherwise send from your numbers.
   - Optional: any other setting from `.env.example` (e.g. `RESCHEDULE_DELAY_MIN`).
4. Service → **Settings → Networking → Generate Domain**. Open that link: it shows the landing page. Press **Log in** (top right) and enter your password. You stay logged in on that device for 30 days; changing the password logs everyone out.
5. Connect your WhatsApp numbers again by scanning the QR (logins from your PC don't carry over).

Keep the service at **1 replica**: two copies would each send every message. `railway.json` sets the start command and health check (`/healthz`). All times stay in IST whatever region Railway uses. WhatsApp is more likely to flag numbers linked from cloud servers than from a home PC, so start with a number you can afford to lose.

## Finding your way

Five tabs across the top (each has its own link, so Back works):

- **Workshops** (home): a one-line setup reminder until setup is done, a **needs attention** box listing anything that would stop messages (no groups, no fact sheet, WhatsApp disconnected, groups failing), **Today** (what's still to go out today and what already went), and the list of workshops: **Upcoming / Needs attention / Past**, with **+ Add workshop** always at the top. Each workshop's **⋯** menu has Edit, Reschedule, **Duplicate for the next run**, Pause/Resume and Delete. Past workshops have a **Run again** button.
- **Schedule**: everything lined up for the next few days, and a day-by-day grid.
- **Programmes**: landing pages and fact sheets (badge: how many are ready).
- **WhatsApp numbers**: connect, resync (badge: how many are connected).
- **Activity log**: everything sent, not sent (and why), and every change.

### Adding next week's workshops quickly
- **Duplicate / Run again** copies the number, links and times and moves the date a week on. Check the bonus form and Zoom links, then pick the groups.
- **+ Add workshop**: when you pick the programme, the number, times and links from its last run are filled in for you.
- **Communities:** WhatsApp lists a community twice with the same name: the community itself, and its **📢 Community announcements** group. Messages can only go to the announcements group, so the picker labels both and won't let you pick the community itself.
- Groups whose name matches the workshop date (e.g. "11th Oct …", "11/10") are shown first, marked **Suggested**.

## First time: add your programmes

**Programmes** starts empty. Press **+ Add programme** for each landing page (name, landing page link, official workshop name, host and signature), then **Build → Read landing page**, and look over the fact sheet and fix anything wrong. You do this once per programme and it's reused every week. Rebuild it only if the landing page changes.

(The old built-in programmes, and the workshops that used them, were cleared once with the December 2026 update. Your WhatsApp numbers, sent messages and activity log were kept.)

If a page won't load (some pages fill in content with JavaScript), open it in your browser, copy all the text, and use **Paste its text** instead.

Dates and times are never taken from the landing page, because those are often old. They always come from the workshop run you set up.

## Every week: add each workshop run

1. **Connect a number** once → scan the QR from WhatsApp → Linked devices.
2. **+ New workshop** → pick the programme, date (first day), **length** (1 or 2 days), start and end time (IST), the **setup call** if there is one, bonus form link and Zoom link.
3. **Pick the sending number and the community** (e.g. search "4th Oct").
4. **Save.** That's it. Messages go out automatically every day at the hype time until the workshop.

If you save after today's hype time, today's message goes out within a minute. To start tomorrow instead, change **Start sending from**.

## Workshop length (1-day or 2-day)

Each run has a **Length**. Pick **2 days** and the form asks for the **Day 1 date** and the **Day 2 date** (they don't have to be back to back, e.g. two Saturdays). Day 2 starts as the next day; change it if needed. Moving Day 1 moves Day 2 with it.

- Messages always match the run: a 1-day run of a "2-Day ..." programme is called **"1-Day ..."**, and a 2-day run names both dates (e.g. "Saturday, 21 November and Saturday, 28 November").
- Facts from the landing page that state another length are left out, and any draft that mentions the wrong length is rejected and rewritten.
- The daily hype, "tomorrow" and workshop-day messages count down to **Day 1**.
- **Runs saved before lengths existed** get a best guess (from the programme's official name, the landing page, then what that run's earlier messages said) and show **"Length not confirmed"** under *Needs attention* until you open them and save once.

## Setup call (optional)

Some runs have a short **setup call** before the live event. In the form choose **Setup call before the workshop? → Yes** and enter its date, start and end time, and optionally its own link (blank = the Zoom link) and a line on what happens on it.

- **Before the setup call**, the daily messages give both: the setup call's date and time, and the workshop's date and time (e.g. *7 PM to 10 PM IST* when an end time is set).
- **The day before the setup call** and **the setup day itself**, only the setup call reminder goes out (with the setup call link). Nothing about the workshop that day.
- **After the setup call**, only the workshop reminders: hype, "it's tomorrow" and workshop day.
- If the setup call is the day before the workshop, that day gets both: the setup message in the morning, then the "it's tomorrow" workshop reminder (with the Zoom link) once the setup call is over (at its end time, or an hour after it starts).
- The setup-day message goes at the workshop-day message time, or an hour before the setup call if it starts earlier.
- **Reschedule** moves the setup call with Day 1 (same gap), or give it a new date or time. Moving only the setup call sends an update saying the workshop itself hasn't moved.

## Reschedules

Press **📅 Reschedule** on the workshop in **This week** (or open it and scroll to Reschedule) → enter the new date, the new **length**, or both (and the new time if it changed).

- **Only the length changed** (e.g. 2 days → 1 day, same date): leave the date blank and pick the new length. The groups get an update saying it's now 1 day instead of 2.
- **2-day runs:** enter the new Day 1 date and, if Day 2 moves differently, the new Day 2 date. Leave Day 2 blank to keep the same gap after Day 1. To move only Day 2, leave Day 1 blank and enter the new Day 2 date.
- Changing the length in the normal form instead changes the messages from then on, without telling the groups.

- The "date changed" message goes out **5 minutes after you save**, so you can still cancel a mistake.
- **Announce now** skips the wait.
- While a reschedule is waiting, that workshop's regular messages pause.
- After the announcement, the workshop moves to the new date and the daily hype continues toward it.

To change the wait, set `RESCHEDULE_DELAY_MIN=5` in `.env` (or Railway Variables).

Daily messages never go out late at night: if one couldn't go out by **10 PM** (e.g. the server was down, or the workshop was added in the evening), it is skipped for that day and the Activity log says why. Change it with `LATEST_SEND_TIME=22:00`.

## Polls (you approve each one)

Every other day before a workshop (2, 4, 6... days before Day 1), a WhatsApp poll goes to its groups, e.g. *"What are you most excited to learn? 🔥"* with 3-4 options to tap. Polls are only on regular hype days, never on the setup call days or the last day before the workshop.

1. **Set your number once:** Polls tab → *Your WhatsApp number for poll previews*, with the country code (e.g. `919876543210`).
2. **The day before** (from 10 AM), Claude writes the poll from the fact sheet. It's sent to **your** WhatsApp from the workshop's sending number (a short note, then the poll exactly as the groups will see it) and shown on the **Polls** tab.
3. **Check it on the Polls tab:** **✓ Approve**, edit the question or options (then *Save & approve*), **✨ Write a new one**, or **Skip this poll**.
4. **Approved** polls go out at the poll time (**4 PM** by default) with the same safeguards as messages (one per group per day, retries, waits while the number reconnects).
5. **Not approved = not sent.** At its time an unapproved poll is held (you can still approve it that day, until 10 PM). The next day it's marked *Not sent* in the Activity log.

Turn polls off, or change their time, per workshop under **More settings**. If the workshop is rescheduled, polls follow the new dates (one already written for a day that's no longer a poll day is cancelled). To get the dashboard link in the WhatsApp note, set `PUBLIC_URL` (Railway sets its own domain automatically). Change when polls are written with `POLL_DRAFT_TIME=10:00`.

## Pages

- `/`: public landing page explaining what Hype Dispatch does, with screenshots of the dashboard
- `/login`: team password login (after 8 wrong tries it pauses for 15 minutes)
- `/app`: the dashboard (needs the login when `DASHBOARD_PASSWORD` is set)
- `/privacy`: what data is stored and sent

## How the messages build up

Messages and polls are written by **Claude Sonnet 5.6** (set `MSG_MODEL` to use another model).


The daily messages are written as a **build-up**, like announcements a community manager drafts by hand:
- Each one opens with a short bold **headline** for that day's angle (e.g. 🚨 *SNEAK PEEK*, 🎤 *MEET YOUR HOST*).
- The **angle changes every day**: a sneak peek of what they'll learn, the before → after, the host, who it's for, a bonus, a common mistake it fixes, why to be there live. Only angles the fact sheet has facts for are used.
- The **energy rises** as the day gets closer: early buzz (a week or more out), building momentum (3-5 days out), then "almost here".
- Every line uses the landing page's own specifics: what they'll **build**, learn and walk out with, the **pains** it ends, the big promise. Generic filler lines are not allowed.
- **Rebuild each fact sheet once** (Programmes → Build) after updating: it now also captures the page's big promise, pain points and what you build in the workshop, which gives the messages much more to work with.
- If a Claude draft only breaks a style rule (a bit long, one emoji too many), it's still used. Only a draft with a fact problem (a number or day not on the page, price, a link) is replaced by the safe template, and the Activity log says why.

## How it avoids made-up content

- Claude only sees the programme's fact sheet plus this run's date and time, never the open web.
- Before sending, every number, day name and month name in the message is checked against that fact sheet. After a reschedule, the old date is no longer allowed in messages.
- Links, countdown wording ("3 days left"), and messages that are too short or too long are rejected.
- A rejected draft is rewritten up to twice with the reason. If it still fails, a fixed template built from the fact sheet goes out instead (marked "safe template" in the dashboard).
- Form and Zoom links are inserted by code, never written by AI.
- Each programme has its own **signature** (e.g. `*Team Akshat Dani*` + `akshatdani.com`), added by code as the last lines of every message. Edit it under **Programmes → View**.
- Everyone in these communities has **already joined** (paid). Messages never mention price or payment and never ask people to register or buy; their only job is to get people to **show up live**. Price facts are removed from what Claude sees, and a draft that mentions money or "register / sign up / buy" is rejected.
- Messages are written to build hype and FOMO so people show up live: a hook opening, what they'd miss, and a push to block the time. Scarcity ("limited seats", "no replay", deadlines) is only used if the landing page says it.
- Messages are 60–80 words in 5–7 short lines (a hook, the workshop name and date/time in *bold*, 2–3 👉 points, one push to show up live). That count is the message itself; the links and signature go underneath. Drafts under 55 or over 85 words, or with lines over ~20 words, are sent back to be rewritten. The links go underneath with bold labels that explain them (🎁 *1-min form: help us tailor it for you + unlock your surprise bonus*, 🎥 *Zoom link*), then the signature.

## Good to know

- One message per workshop per day. The same text goes to every group picked for it, 4–7 seconds apart.
- If the PC was off at send time, the message goes out as soon as it's back on the same day. A day-of message is skipped if the workshop has already started.
- If the WhatsApp number is disconnected at send time (e.g. during a Railway redeploy), the message waits and goes out as soon as it reconnects. **Lined up next** shows "WhatsApp number not connected" while it waits.
- Groups that fail are retried every 5 minutes for about an hour. If one still fails after that, the Activity log says so in red, so you know to send it manually.
- All data lives in the `data` folder, including WhatsApp logins. Don't share it.
- The dashboard only opens on this PC by default. To use it from your phone or another computer on the same network, set `HOST=0.0.0.0` **and** `DASHBOARD_PASSWORD` in `.env`.
- Tests: `npm test` (logic, a full-week scheduler run, safety checks, and delivery retries). The scheduler test runs a full week with a reschedule, using a fake Claude and no real WhatsApp.
- Unofficial WhatsApp automation can get a number restricted, so use numbers you're prepared for that on.
