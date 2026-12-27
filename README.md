# TopTipster Sports

**Fantasy sports for friends and family — built around real games, real rivalry, and a bit of banter.**

[TopTipster Sports](https://www.toptipster.ie) is a multi-sport fantasy platform designed for private leagues: workmates, families, pub crews, and mate-groups who want something more personal than a giant public fantasy game. One account. One hub. Pick your sport and play.

Today the platform ships two live games:

- **Racing** — tip horses across a meeting and climb the points leaderboard
- **Football (Last Man Standing)** — pick a Premier League winner each gameweek and try not to get knocked out

More sports can grow into the same home over time. The idea stays the same: easy to join, fun to follow, competitive without being complicated.

---

## What it is

Most fantasy apps are built for strangers and season-long grind. **TopTipster Sports** is built for people you already know.

- Create or join a private competition with a simple access code
- Play on phone or web (including add-to-home-screen)
- Follow live scores, results, and standings together
- Let one organiser run the league — invites, approvals, and admin tools included

Live site: **[www.toptipster.ie](https://www.toptipster.ie)**

---

## Racing

The racing game is a classic tipster competition for race meetings (think festival cards and big racedays).

### How it works

1. **Join a competition** with an access code from your organiser. It can cover one race meeting or several.
2. **Make one pick per race** before the deadline (a horse, or FAV where allowed).
3. **Deadline** is typically **1 hour before the first race** of the day.
4. **Lock in** when you’re happy — locking can reveal others’ selections once the rules allow.
5. After the races, **points** land from finishing position and starting price (SP):
   - **Win** and **Place** base points
   - **Bonus points** that scale with longer odds (bigger price, bigger upside)

### What you’ll see in the app

- Home / next-race overview for your competitions
- **My selections** to tip and lock
- **Leaderboard** so the group can see who’s flying
- **Results** with race-by-race outcomes
- Rules and points explained in-app

It’s social tipping: enough skill and luck to argue about, light enough that everyone can play.

---

## Football — Last Man Standing (LMS)

LMS is the Premier League survival game. No weekly points grind — stay alive, or go home.

### How it works

1. **Join a league** with a competition code (an admin approves you).
2. Each **gameweek**, pick **one Premier League team to win**.
3. **You can only use each club once** in that competition.
4. **Deadline** is **20 minutes before the first kick-off** of the gameweek.
5. Miss the deadline? The app can **auto-assign** the next unused team from a fixed alphabetical list (if one is playing). Still no pick? You’re out.
6. **Lose or draw** and you’re eliminated — unless your league gave **extra lives** (then a life is consumed first).
7. **Last player standing wins.** If the whole field falls in the same week, the league can **roll over** with a rejoin code.

### What makes it fun in a group

- Progressive results through the weekend — you’re not waiting until Monday to find out who’s gone
- Live fixtures, standings, and pick distribution once picks are revealed
- Organisers can manage joins, lives, entry notes, share invites, and (where enabled) push reminders

Survival, bragging rights, and “I told you not to pick them” energy — that’s the LMS vibe.

---

## The hub

Everything starts from a single **competition hub**:

- Jump into **Football** or **Racing**
- Manage your **account** (including sign-out across devices)
- Staff tools for organisers when you need them

One login covers the whole platform as more games arrive.

---

## Who it’s for

- Families who want a shared season ritual
- Friend groups who already tip races or run office LMS sheets
- Organisers who want codes, approvals, and standings without spreadsheets

If you’ve ever run a WhatsApp league with a messy poll — this is that, properly.

---

## Status & naming

Product name: **TopTipster Sports**  
Live app: [www.toptipster.ie](https://www.toptipster.ie)

This repository still uses an older racing-era name in places (folder / GitHub slug). We’ll align those to **TopTipster Sports** over time; the product identity above is the source of truth.

---

## For developers

Stack: **Expo (React Native + web)**, **Expo Router**, **Supabase** (Auth + Postgres + Realtime + Edge Functions).

```bash
npm install
cp .env.example .env   # set EXPO_PUBLIC_SUPABASE_URL and EXPO_PUBLIC_SUPABASE_ANON_KEY
npm start              # then `w` for web, or Expo Go on device
```

- SQL migrations live in `supabase/migrations/`
- Racing / LMS sync & reminder jobs are GitHub Actions under `.github/workflows/` (often triggered via cron-job.org)
- Deeper notes: `docs/` (e.g. realtime, web push, cron setup)

Built to stay lean on free-tier quotas: shared home RPCs, session caches, and careful sync jobs.
