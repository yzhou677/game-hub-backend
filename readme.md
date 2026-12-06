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

## Deploy

```bash
cd functions
npm install
cd ..
firebase deploy --only functions
