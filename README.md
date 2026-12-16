# Lookout

Wildfire prep, one text at a time. Text START, send your ZIP, answer four quick questions about your home, and Scout (Lookout's Australian Shepherd) texts you when a Red Flag Warning hits your area, and walks you through defensible-space and home-hardening tasks, riskiest first.

## How it works

- **Fire alerts**: National Weather Service active alerts (Red Flag Warning, Fire Weather Watch) for the user's ZIP, checked on demand and by a cron sweep every 10 minutes.
- **Home profile**: free-text answers ("metal roof, deck but the fence isn't attached") are turned into structured JSON by an open model on **Nebius Token Factory** (`src/lib/profile.ts`).
- **Tailored tasks**: ten prep tasks ranked for that home (`src/lib/tasks.ts`); Nebius rewrites each one for the specific house. Reply DONE or LATER.
- **Runtime proof**: every Nebius call returns model, latency and tokens/sec (`src/lib/nebius.ts`), shown live on the companion page.
- **Privacy**: people are stored only as an HMAC hash; phone numbers, emails and street addresses are redacted before anything reaches `/api/turns`. Texting DELETE, then YES, erases everything stored about that person.

## Stack

Cloudflare Workers + D1 (cron trigger for the alert sweep), static companion page in `public/`, Nebius Token Factory (`https://api.tokenfactory.nebius.com/v1`, model from `NEBIUS_MODEL_ID`). Illustrations generated with Replicate (`scripts/gen-image.mjs`).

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
npm run dev            # http://localhost:8787
npm test
```

Fire guidance follows common CAL FIRE and NFPA Firewise zone advice. Lookout gives general preparation guidance; in an emergency, follow local officials and call 911.
