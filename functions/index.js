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
const AI_TIMEOUT_MS = 6000;
const AI_MAX_RETRIES = 1;
const AI_RETRY_DELAY_MS = 300;
const AI_TOTAL_BUDGET_MS = 10000;

const QUOTA_CODES = new Set([
    "insufficient_quota",
    "credit_balance_exhausted",
    "project_spend_limit_exceeded",
]);

const AI_UNAVAILABLE_MESSAGE = "Recommendations are temporarily unavailable.";
const CANDIDATES_UNAVAILABLE_MESSAGE = "Game candidates are temporarily unavailable.";

// -------- Firebase Admin init --------

admin.initializeApp();

const db = admin.firestore();

// -------- errors --------

function sendError(res, status, code, message, extra) {
    const error = { code, message };
    if (extra && extra.reason) {
        error.reason = extra.reason;
    }
    return res.status(status).json({ error });
}

function logRequestError({ uid, code, reason, openaiStatus, openaiCode, attempts, totalMs, err }) {
    console.error("request error", JSON.stringify({
        uid: uid || null,
        code,
        reason: reason || null,
        openaiStatus: openaiStatus ?? null,
        openaiCode: openaiCode || null,
        attempts: attempts ?? 0,
        totalMs: totalMs ?? null,
    }));
    if (err) {
        console.error(err);
    }
}

// -------- auth middleware --------

async function authGuard(req, res, next) {
    try {
        const authHeader = req.headers.authorization || "";
        const match = authHeader.match(/^Bearer (.+)$/);

        if (!match) {
            logRequestError({ code: "UNAUTHENTICATED" });
            return sendError(res, 401, "UNAUTHENTICATED", "Authentication is required.");
        }

        const idToken = match[1];
        const decoded = await admin.auth().verifyIdToken(idToken);

        if (decoded.email !== "yzhou677@gmail.com") {
            logRequestError({ uid: decoded.uid, code: "FORBIDDEN" });
            return sendError(res, 403, "FORBIDDEN", "You do not have access.");
        }

        req.user = decoded;
        next();
    } catch (err) {
        logRequestError({ code: "UNAUTHENTICATED", err });
        return sendError(res, 401, "UNAUTHENTICATED", "Authentication is required.");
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
        logRequestError({ code: "CANDIDATES_UNAVAILABLE", err });
        sendError(res, 503, "CANDIDATES_UNAVAILABLE", CANDIDATES_UNAVAILABLE_MESSAGE);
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

    openaiClient = new OpenAI({
        apiKey,
        maxRetries: 0,
        timeout: AI_TIMEOUT_MS,
    });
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

// -------- OpenAI calls --------

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function openaiErrorFields(err) {
    const nested = err && err.error && typeof err.error === "object" ? err.error : null;
    const status = err && Number.isInteger(err.status) ? err.status : null;
    const code = (err && typeof err.code === "string" && err.code)
        || (nested && typeof nested.code === "string" && nested.code)
        || null;
    const type = (err && typeof err.type === "string" && err.type)
        || (nested && typeof nested.type === "string" && nested.type)
        || null;
    return { status, code, type };
}

function isQuotaError(fields) {
    return QUOTA_CODES.has(fields.code) || QUOTA_CODES.has(fields.type);
}

function isTimeoutError(err) {
    return err instanceof OpenAI.APIConnectionTimeoutError
        || (err && err.name === "APIConnectionTimeoutError");
}

function isConnectionError(err) {
    return !isTimeoutError(err) && (
        err instanceof OpenAI.APIConnectionError
        || (err && err.name === "APIConnectionError")
    );
}

function classifyAIError(err) {
    const fields = openaiErrorFields(err);
    if (isQuotaError(fields)) {
        return { reason: "quota", retry: false };
    }
    if (isTimeoutError(err)) {
        return { reason: "timeout", retry: true };
    }
    if (isConnectionError(err)) {
        return { reason: "upstream", retry: true };
    }
    if (fields.status === 401 || fields.status === 403) {
        return { reason: "auth", retry: false };
    }
    if (fields.status === 400) {
        return { reason: "upstream", retry: false };
    }
    if (fields.status === 429) {
        return { reason: "rate_limit", retry: true };
    }
    if (fields.status !== null && fields.status >= 500) {
        return { reason: "upstream", retry: true };
    }
    return { reason: "upstream", retry: false };
}

function responseIsUnusable(response) {
    if (!response || typeof response !== "object") return true;
    if (response.error) return true;
    if (response.status && response.status !== "completed") return true;
    if (typeof response.output_text !== "string" || !response.output_text.trim()) return true;

    const output = Array.isArray(response.output) ? response.output : [];
    for (const item of output) {
        if (!item || typeof item !== "object") continue;
        if (item.type === "refusal") return true;
        if (!Array.isArray(item.content)) continue;
        for (const part of item.content) {
            if (part && part.type === "refusal") return true;
        }
    }
    return false;
}

function mapRecommendations(recommendations, pool) {
    const seen = new Set();
    const games = [];

    for (const item of recommendations || []) {
        const game = pool[item && item.index];
        if (!game || typeof game !== "object") continue;

        const hasId = game.id !== null && game.id !== undefined && game.id !== "";
        const name = String(game.name || "").trim();
        if (!hasId && !name) continue;

        const key = hasId ? `id:${game.id}` : `name:${name.toLowerCase()}`;
        if (seen.has(key)) continue;
        seen.add(key);
        games.push({ ...game, reason: item.reason });
    }

    return games;
}

async function createModelResponse(client, body) {
    const started = Date.now();
    let attempts = 0;
    let lastError = null;

    while (true) {
        const elapsed = Date.now() - started;
        if (attempts > 0 && AI_TOTAL_BUDGET_MS - elapsed <= AI_RETRY_DELAY_MS) {
            break;
        }
        if (attempts > 0) {
            await sleep(AI_RETRY_DELAY_MS);
        }

        const budgetLeft = AI_TOTAL_BUDGET_MS - (Date.now() - started);
        if (budgetLeft <= 0) break;

        attempts += 1;
        try {
            const response = await client.responses.create(body, {
                timeout: Math.min(AI_TIMEOUT_MS, budgetLeft),
                maxRetries: 0,
            });
            return {
                response,
                attempts,
                totalMs: Date.now() - started,
            };
        } catch (err) {
            lastError = err;
            const decision = classifyAIError(err);
            const retriesLeft = AI_MAX_RETRIES - (attempts - 1);
            if (!decision.retry || retriesLeft <= 0) {
                err.aiAttempts = attempts;
                err.aiTotalMs = Date.now() - started;
                throw err;
            }
        }
    }

    const err = lastError || new OpenAI.APIConnectionTimeoutError();
    err.aiAttempts = attempts;
    err.aiTotalMs = Date.now() - started;
    throw err;
}

// -------- /recommend --------

app.post("/recommend", authGuard, async (req, res) => {
    const requestStarted = Date.now();
    let uid = null;
    let changeRatio = null;

    try {
        const { favorites } = req.body;

        if (!Array.isArray(favorites)) {
            return sendError(res, 400, "INVALID_INPUT", "favorites must be a non-empty array of game names.");
        }

        uid = req.user && req.user.uid;
        const normalizedFavorites = normalizeFavorites(favorites);
        if (normalizedFavorites.length === 0) {
            return sendError(res, 400, "INVALID_INPUT", "favorites must be a non-empty array of game names.");
        }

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
            logRequestError({
                uid,
                code: "AI_UNAVAILABLE",
                reason: "not_configured",
                attempts: 0,
                totalMs: Date.now() - requestStarted,
            });
            return sendError(res, 503, "AI_UNAVAILABLE", AI_UNAVAILABLE_MESSAGE, {
                reason: "not_configured",
            });
        }

        let candidates;
        try {
            candidates = await loadCandidateGames();
        } catch (err) {
            logRequestError({
                uid,
                code: "CANDIDATES_UNAVAILABLE",
                attempts: 0,
                totalMs: Date.now() - requestStarted,
                err,
            });
            return sendError(res, 503, "CANDIDATES_UNAVAILABLE", CANDIDATES_UNAVAILABLE_MESSAGE);
        }
        if (!Array.isArray(candidates) || candidates.length === 0) {
            logRequestError({
                uid,
                code: "CANDIDATES_UNAVAILABLE",
                attempts: 0,
                totalMs: Date.now() - requestStarted,
            });
            return sendError(res, 503, "CANDIDATES_UNAVAILABLE", CANDIDATES_UNAVAILABLE_MESSAGE);
        }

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

        let response;
        let attempts = 0;
        let openaiMs = 0;
        try {
            const created = await createModelResponse(client, {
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
            response = created.response;
            attempts = created.attempts;
            openaiMs = created.totalMs;
        } catch (err) {
            const decision = classifyAIError(err);
            const fields = openaiErrorFields(err);
            logRequestError({
                uid,
                code: "AI_UNAVAILABLE",
                reason: decision.reason,
                openaiStatus: fields.status,
                openaiCode: fields.code,
                attempts: err.aiAttempts ?? attempts,
                totalMs: err.aiTotalMs ?? (Date.now() - requestStarted),
                err,
            });
            return sendError(res, 503, "AI_UNAVAILABLE", AI_UNAVAILABLE_MESSAGE, {
                reason: decision.reason,
            });
        }

        if (responseIsUnusable(response)) {
            logRequestError({
                uid,
                code: "AI_UNAVAILABLE",
                reason: "bad_output",
                attempts,
                totalMs: openaiMs,
            });
            return sendError(res, 503, "AI_UNAVAILABLE", AI_UNAVAILABLE_MESSAGE, {
                reason: "bad_output",
            });
        }

        let llmResult;
        try {
            llmResult = JSON.parse(response.output_text);
        } catch (err) {
            logRequestError({
                uid,
                code: "AI_UNAVAILABLE",
                reason: "bad_output",
                attempts,
                totalMs: openaiMs,
                err,
            });
            return sendError(res, 503, "AI_UNAVAILABLE", AI_UNAVAILABLE_MESSAGE, {
                reason: "bad_output",
            });
        }

        const finalResult = mapRecommendations(llmResult && llmResult.recommendations, pool);
        if (finalResult.length < 8) {
            logRequestError({
                uid,
                code: "AI_UNAVAILABLE",
                reason: "bad_output",
                attempts,
                totalMs: openaiMs,
            });
            return sendError(res, 503, "AI_UNAVAILABLE", AI_UNAVAILABLE_MESSAGE, {
                reason: "bad_output",
            });
        }

        const result = {
            summary: llmResult.summary,
            recommendations: finalResult,
        };

        if (uid) {
            await writeRecommendCache(uid, normalizedFavorites, result);
        }

        logRecommend({ uid, cache: "miss", changeRatio, openaiMs });

        res.json({
            ...result,
            cached: false,
        });

    } catch (err) {
        logRequestError({
            uid,
            code: "INTERNAL",
            attempts: 0,
            totalMs: Date.now() - requestStarted,
            err,
        });
        return sendError(res, 500, "INTERNAL", "Something went wrong.");
    }
});

app.use((req, res) => {
    logRequestError({
        uid: req.user && req.user.uid,
        code: "NOT_FOUND",
    });
    sendError(res, 404, "NOT_FOUND", "Not found.");
});

app.use((err, req, res, next) => {
    const invalidJson = err && err.type === "entity.parse.failed";
    logRequestError({
        uid: req.user && req.user.uid,
        code: invalidJson ? "INVALID_INPUT" : "INTERNAL",
        err,
    });
    if (res.headersSent) {
        next(err);
        return;
    }
    if (invalidJson) {
        sendError(res, 400, "INVALID_INPUT", "Request body must be valid JSON.");
        return;
    }
    sendError(res, 500, "INTERNAL", "Something went wrong.");
});

// -------- Export HTTPS function --------

exports.api = onRequest(
    {
        cors: true,
        secrets: [OPENAI_API_KEY],
    },
    app
);
