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

## Deploy

```bash
cd functions
npm install
cd ..
firebase deploy --only functions
