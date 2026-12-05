# Game Hub Backend

Firebase Cloud Functions backend for the Game Hub project.  
Provides a game recommendation API using Firestore candidate data + OpenAI.

## Tech Stack

- Firebase Cloud Functions (2nd gen, Node.js 22)
- Express
- Firebase Admin SDK (Firestore)
- OpenAI Node SDK

## Setup

Set the OpenAI API key before deploying:

```bash
firebase functions:secrets:set OPENAI_API_KEY
```

The function reads that secret at runtime.
`functions.config()` is no longer used.

## Local development

Put `OPENAI_API_KEY` in `functions/.env.local`.

Do not use `functions/.env`. Deploy uploads that file as plain environment variables, which conflicts with the secret.

`.env.local` is gitignored. `firebase.json` ignores `*.local`, so it is not uploaded.

## Recommendation cache

`/recommend` stores a result per user in Firestore collection `recommendCache` for 7 days.

Enable a Firestore TTL policy on collection group `recommendCache`, field `expireAt`.
The function also treats `expireAt <= now` as a miss, so a slow TTL delete is safe.

## Deploy

```bash
cd functions
npm install
cd ..
firebase deploy --only functions
