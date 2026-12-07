# Game Hub Backend

Firebase Cloud Functions backend for the Game Hub project.  
Provides a game recommendation API using Firestore candidate data + OpenAI.

## Tech Stack

- Firebase Cloud Functions (2nd gen, Node.js 22)
- Express
- Firebase Admin SDK (Firestore)
- OpenAI Node SDK

## Setup

Set secrets before deploying:

```bash
firebase functions:secrets:set OPENAI_API_KEY
firebase functions:secrets:set RAWG_API_KEY
```

The functions read those secrets at runtime.
`functions.config()` is no longer used.

## Local development

Put `OPENAI_API_KEY` and `RAWG_API_KEY` in `functions/.env.local`.

The emulator reads secrets from `functions/.secret.local` when they are not in Secret Manager yet.
Copy the same `RAWG_API_KEY` line there. Do not commit it.

Do not use `functions/.env`. Deploy uploads that file as plain environment variables, which conflicts with the secret.

`.env.local` is gitignored. `firebase.json` ignores `*.local`, so it is not uploaded.

## Candidate pool

`refreshCandidates` runs every Monday at 03:00 `America/Chicago`.
It rewrites `rawgTopGames` (200 games, RAWG `ordering=-added`), then sets `meta/candidates`.

If there is no key, RAWG fails, or fewer than 100 games come back, it logs, writes nothing, and throws.
Cloud Scheduler then marks that run Failed.

A RAWG failure log looks like `reason=rawg_failed status=401 page=1`, or `timeout` / `network` plus the page.
The log never includes the request URL, because the URL contains the key.

After deploy, open Cloud Scheduler and Force run the job `firebase-schedule-refreshCandidates-us-central1`.

`/recommend` reads `meta/candidates` once. It re-reads `rawgTopGames` only when `version` changes.

## Recommendation cache

`/recommend` stores a result per user in Firestore collection `recommendCache` for 7 days.
Each entry includes `candidatesVersion`. A different version is a cache miss.

Enable a Firestore TTL policy on collection group `recommendCache`, field `expireAt`.
The function also treats `expireAt <= now` as a miss, so a slow TTL delete is safe.

`/recommend` uses the first 50 favorite names.
Each name is trimmed and cut to 100 characters.
Empty names and case-insensitive duplicates are dropped, and request order is kept.

## Access

Any valid Firebase ID token can call `/recommend`.
Anonymous sign-ins get `403 FORBIDDEN`.

## Daily limits

A request counts only when `/recommend` is about to call OpenAI.
Cache hits and `400` responses do not count.

The day is the `America/Chicago` date (`YYYY-MM-DD`).

| Limit | Response |
| --- | --- |
| 20 per user | `429 DAILY_LIMIT_USER` |
| 500 across everyone | `429 DAILY_LIMIT_GLOBAL` |
| Usage transaction failed | `503 USAGE_UNAVAILABLE` |

`yzhou677@gmail.com` skips the per-user limit.
That account still counts toward the global limit.

A `429` body is the usual `{ error: { code, message } }` plus `resetAt`.
`resetAt` is the next `America/Chicago` midnight, as an ISO timestamp.

`503 USAGE_UNAVAILABLE` means the API did not call OpenAI.
If the request then ends in `503 AI_UNAVAILABLE`, both counters are decremented once.

Counters live in Firestore collection `usage`:

- `{date}_{uid}`
- `{date}_global`

Each document stores `count` and `expireAt` (`now` + 3 days).

Enable a Firestore TTL policy on collection `usage`, field `expireAt`.

This repo has no Firestore rules file.
Deny client reads and writes on `usage` in the Firebase console.

## Deploy

```bash
cd functions
npm install
cd ..
firebase deploy --only functions
