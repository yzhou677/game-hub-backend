const cors = require("cors");
const express = require("express");
const admin = require("firebase-admin");
const { onRequest } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const OpenAI = require("openai");
require("dotenv").config({ path: ".env.local" });

// Bound on the function below. .value() is only valid during a request.
const OPENAI_API_KEY = defineSecret("OPENAI_API_KEY");

// gpt-6-luna defaults to medium reasoning. "none" is faster and cheaper.
// Do not send temperature: it is rejected unless effort is "none", and this call does not use it.
const AI_MODEL = "gpt-6-luna";
const CACHE_MAX_CHANGE = 0.2;
const CACHE_TTL_DAYS = 7;
const RECOMMEND_CACHE_COLLECTION = "recommendCache";

// -------- Firebase Admin init --------

admin.initializeApp();

const db = admin.firestore();

// -------- auth middleware --------

async function authGuard(req, res, next) {
    try {
        const authHeader = req.headers.authorization || "";
        const match = authHeader.match(/^Bearer (.+)$/);

        if (!match) {
            return res.status(401).json({ error: "Missing Authorization header" });
        }

        const idToken = match[1];
        const decoded = await admin.auth().verifyIdToken(idToken);

        if (decoded.email !== "yzhou677@gmail.com") {
            return res.status(403).json({ error: "Not allowed" });
        }

        req.user = decoded;
        next();
    } catch (err) {
        console.error("Auth error", err);
        return res.status(401).json({ error: "Invalid or expired token" });
    }
}

// -------- Candidate games cache --------

let cachedGames = null;
let cachedAt = 0;
const CACHE_TTL_MS = 10 * 60 * 1000;

async function loadCandidateGames(force = false) {
    const now = Date.now();

    if (!force && cachedGames && now - cachedAt < CACHE_TTL_MS) {
        return cachedGames;
    }

    const snapshot = await db.collection("rawgTopGames").get();
    cachedGames = snapshot.docs.map((doc) => doc.data());

    cachedAt = now;
    console.log(`Loaded ${cachedGames.length} candidate games (force = ${force})`);
    return cachedGames;
}

// -------- genre filter --------
function filterByGenre(candidates, favorites) {
    const favLower = favorites.map((f) => f.toLowerCase());

    const favGames = candidates.filter((g) =>
        favLower.includes((g.name || "").toLowerCase())
    );

    // collect genre *names* from favorite games
    const favGenres = new Set(
        favGames.flatMap((g) =>
            (g.genres || []).map((gen) => gen.name)
        )
    );

    if (!favGenres.size) return candidates;

    const filtered = candidates.filter((g) =>
        (g.genres || []).some((gen) => favGenres.has(gen.name))
    );

    return filtered.length ? filtered : candidates;
}

// -------- Express app + OpenAI client --------
const app = express();
app.use(cors());
app.use(express.json());

app.get("/status", (req, res) => {
    res.json({ status: "ok" });
});

app.post("/admin/reload-candidates", async (req, res) => {
    try {
        await loadCandidateGames(true);
        res.json({ ok: true });
    } catch (err) {
        console.error("Failed to reload candidates:", err);
        res.status(500).json({ error: "Failed to reload candidates" });
    }
});

// ----- OpenAI client -----
// Created on the first request. Secret values are not available at module load.
let openaiClient = null;

function getOpenAIClient() {
    if (openaiClient) {
        return openaiClient;
    }

    const apiKey = OPENAI_API_KEY.value();
    if (!apiKey) {
        console.error("No OpenAI API key found (OPENAI_API_KEY secret)");
        return null;
    }

    openaiClient = new OpenAI({ apiKey });
    console.log("OpenAI client initialized");
    return openaiClient;
}

// -------- recommendation cache --------

function normalizeFavorites(favorites) {
    const unique = new Set();

    for (const favorite of favorites) {
        const name = String(favorite ?? "").trim().toLowerCase();
        if (name) unique.add(name);
    }

    return [...unique].sort();
}

function favoriteChangeRatio(oldFavorites, newFavorites) {
    const oldSet = new Set(oldFavorites);
    const newSet = new Set(newFavorites);
    let added = 0;
    let removed = 0;

    for (const name of newSet) {
        if (!oldSet.has(name)) added += 1;
    }
    for (const name of oldSet) {
        if (!newSet.has(name)) removed += 1;
    }

    const denominator = Math.max(oldFavorites.length, newFavorites.length);
    if (denominator === 0) return 1;
    return (added + removed) / denominator;
}

function timestampMillis(value) {
    if (!value) return 0;
    if (typeof value.toMillis === "function") return value.toMillis();
    if (value instanceof Date) return value.getTime();
    if (typeof value === "number") return value;
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? 0 : parsed;
}

function withoutCurrentFavorites(recommendations, favorites) {
    const favoriteNames = new Set(favorites);

    return (recommendations || []).filter((game) => {
        const name = String(game && game.name ? game.name : "").trim().toLowerCase();
        if (!name) return true;
        return !favoriteNames.has(name);
    });
}

async function readRecommendCache(uid) {
    try {
        const snap = await db.collection(RECOMMEND_CACHE_COLLECTION).doc(uid).get();
        if (!snap.exists) return null;

        const data = snap.data() || {};
        if (timestampMillis(data.expireAt) <= Date.now()) return null;
        if (!Array.isArray(data.favorites) || !data.result) return null;

        return data;
    } catch (err) {
        console.error("recommend cache read failed", err);
        return null;
    }
}

async function writeRecommendCache(uid, favorites, result) {
    try {
        const createdAt = admin.firestore.Timestamp.now();
        const expireAt = admin.firestore.Timestamp.fromMillis(
            createdAt.toMillis() + CACHE_TTL_DAYS * 24 * 60 * 60 * 1000
        );

        await db.collection(RECOMMEND_CACHE_COLLECTION).doc(uid).set({
            favorites,
            result,
            createdAt,
            expireAt,
        });
    } catch (err) {
        console.error("recommend cache write failed", err);
    }
}

function logRecommend({ uid, cache, changeRatio, openaiMs }) {
    console.log("recommend", JSON.stringify({
        uid,
        cache,
        changeRatio,
        openaiMs,
    }));
}

// -------- /recommend --------

app.post("/recommend", authGuard, async (req, res) => {
    let logged = false;
    let uid = null;
    let changeRatio = null;
    let openaiMs = 0;

    try {
        const { favorites } = req.body;

        if (!Array.isArray(favorites) || favorites.length === 0) {
            return res.status(400).json({
                error: "favorites must be a non-empty array",
            });
        }

        uid = req.user && req.user.uid;
        const normalizedFavorites = normalizeFavorites(favorites);

        if (uid) {
            const cached = await readRecommendCache(uid);
            if (cached) {
                changeRatio = favoriteChangeRatio(cached.favorites, normalizedFavorites);
                if (changeRatio <= CACHE_MAX_CHANGE) {
                    const kept = withoutCurrentFavorites(
                        cached.result.recommendations,
                        normalizedFavorites
                    );
                    if (kept.length === 8) {
                        logRecommend({ uid, cache: "hit", changeRatio, openaiMs: 0 });
                        logged = true;
                        return res.json({
                            summary: cached.result.summary,
                            recommendations: kept,
                            cached: true,
                        });
                    }
                }
            }
        }

        const client = getOpenAIClient();
        if (!client) {
            logRecommend({ uid, cache: "miss", changeRatio, openaiMs: 0 });
            logged = true;
            return res.status(500).json({
                error: "OpenAI is not configured on the server",
            });
        }

        const candidates = await loadCandidateGames();

        // Genre filtering based on favorites
        const genreFiltered = filterByGenre(candidates, favorites);

        // Exclude favorites, but only if we still have at least 8 games left
        const favoritesLower = favorites.map((f) => f.toLowerCase());
        let pool = genreFiltered.filter(
            (g) =>
                !favoritesLower.includes(
                    (g.name || "").toLowerCase()
                )
        );

        // If excluding favorites leaves fewer than 8, fall back to genreFiltered
        if (pool.length < 8) {
            pool = genreFiltered;
        }

        // Safety: if still somehow fewer than 8, you could optionally fall back to all candidates
        if (pool.length < 8) {
            pool = candidates;
        }

        // Build simplified list for the LLM
        const simplified = pool.map((g, idx) => ({
            index: idx,
            name: g.name,
            genres: g.genres,
            rating: g.rating,
        }));

        const validIndexes = simplified.map((g) => g.index);

        const prompt = `
User favorites: ${favorites.join(", ")}.

You are a game recommendation engine.
You MUST ONLY recommend from the following candidate games array.
Each game has a numeric "index". Use this "index" to reference games.
DO NOT invent new games or indices that are not in the list.

Candidate games (JSON array):
${JSON.stringify(simplified, null, 2)}

From ONLY these candidate games:

1. Select **8 games** the user is most likely to enjoy.
2. Provide a **summary** explaining WHY (overall reasoning).

Return ONLY JSON like:
{
  "summary": string,
  "recommendations": [
    { "index": number, "reason": string }
  ]
}
`;

        const openaiStarted = Date.now();
        let response;
        try {
            response = await client.responses.create({
                model: AI_MODEL,
                reasoning: { effort: "none" },
                input: prompt,
                text: {
                    format: {
                        type: "json_schema",
                        name: "game_recommendations",
                        strict: true,
                        schema: {
                            type: "object",
                            properties: {
                                summary: {
                                    type: "string"
                                },
                                recommendations: {
                                    type: "array",
                                    minItems: 8,
                                    maxItems: 8,
                                    items: {
                                        type: "object",
                                        properties: {
                                            index: {
                                                type: "integer",
                                                enum: validIndexes
                                            },
                                            reason: { type: "string" }
                                        },
                                        required: ["index", "reason"],
                                        additionalProperties: false
                                    }
                                }
                            },
                            required: ["summary", "recommendations"],
                            additionalProperties: false
                        }
                    }
                }
            });
        } catch (err) {
            openaiMs = Date.now() - openaiStarted;
            throw err;
        }

        openaiMs = Date.now() - openaiStarted;

        const llmResult = JSON.parse(response.output_text);

        const finalResult = llmResult.recommendations.map((r) => {
            const game = pool[r.index];
            if (!game) {
                return { id: null, name: null, reason: r.reason };
            }
            return {
                ...game,
                reason: r.reason
            };
        });

        const result = {
            summary: llmResult.summary,
            recommendations: finalResult,
        };

        if (uid) {
            await writeRecommendCache(uid, normalizedFavorites, result);
        }

        logRecommend({ uid, cache: "miss", changeRatio, openaiMs });
        logged = true;

        res.json({
            ...result,
            cached: false,
        });

    } catch (err) {
        if (!logged) {
            logRecommend({ uid, cache: "miss", changeRatio, openaiMs });
        }
        console.error("FULL ERROR:", err);
        return res.status(500).json({
            error: err.message || err.toString()
        });
    }
});

// -------- Export HTTPS function --------

exports.api = onRequest(
    {
        cors: true,
        secrets: [OPENAI_API_KEY],
    },
    app
);
