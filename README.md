# Lookout

Wildfire prep, one text at a time. Text START, send your ZIP, answer four quick questions about your home, and Scout (Lookout's Australian Shepherd) texts you when a Red Flag Warning hits your area, and walks you through defensible-space and home-hardening tasks, riskiest first.

## How it works

- **Fire alerts**: National Weather Service active alerts (Red Flag Warning, Fire Weather Watch) for the user's ZIP, checked on demand and by a cron sweep every 10 minutes.
- **Home profile, with confidence**: free-text answers ("cedar shake roof and a wood deck, but the fence isn't attached") are read by **GLM-5.3-Flash on Nebius Token Factory** as Jev-style decisions, following the Nebius cookbook: each field is a fixed-choice question (always including "not mentioned"), the model answers with one letter, and its token probabilities become a confidence. Answers are accepted at 70%+; a plausible but unsure reading gets a "just to check" reply instead of a guess. Options are rotated to cancel position bias (`decide()` in `src/lib/nebius.ts`, fields in `src/lib/profile.ts`). On 12 tricky test answers, including negations and a prompt-injection attempt, it scored 12/12 at about 0.6 s each.
- **Tailored tasks and questions**: ten prep tasks ranked for that home (`src/lib/tasks.ts`); GLM-5.3-Flash rewrites each one for the specific house and answers free-form fire-prep questions, via raw completions with the think block closed so replies come back in about a second (`complete()` in `src/lib/nebius.ts`).
- **Runtime proof**: every Nebius call returns model, latency and tokens/sec (`src/lib/nebius.ts`).
- **Privacy**: people are stored only as an HMAC hash; phone numbers, emails and street addresses are redacted before anything reaches `/api/turns`. Texting DELETE, then YES, erases everything stored about that person.

## Stack

Cloudflare Workers + D1 (cron trigger for the alert sweep), static companion page in `public/`, Nebius Token Factory (`https://api.tokenfactory.nebius.com/v1`, `zai-org/GLM-5.3-Flash` set via `NEBIUS_MODEL_ID`). If the model is unreachable, a keyword fallback keeps the conversation going. Illustrations generated with Replicate (`scripts/gen-image.mjs`).

## Endpoints

| Route             | What                                                                 |
| ----------------- | -------------------------------------------------------------------- |
| `GET /`           | Companion page with a browser chat tester                            |
| `GET /api/health` | Health check                                                         |
| `POST /api/brain` | `{ "session": "...", "text": "START" }` → replies + Nebius telemetry |
| `GET /api/turns`  | Last 5 turns, redacted                                               |

## Run it

```sh
npm install
cp .env.example .env   # add NEBIUS_API_KEY, NEBIUS_MODEL_ID, HASH_SECRET
npm run models         # list live Nebius model IDs
npm run calls -- "some text"   # what the model did for messages containing that text (add --thread, or --failed)
npm run db:migrate:local   # create or update the local database tables
npm run dev            # http://localhost:8787
npm test
```

The database schema lives in `migrations/`. To change it, add a new numbered `.sql` file and never edit one that has been applied. `npm run deploy` applies pending migrations to production, then deploys.

Fire guidance follows common CAL FIRE and NFPA Firewise zone advice. Lookout gives general preparation guidance; in an emergency, follow local officials and call 911.
