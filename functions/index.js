const path = require("path");
const cors = require("cors");
const express = require("express");
const admin = require("firebase-admin");
const { FieldValue, Timestamp } = require("firebase-admin/firestore");
const { onRequest } = require("firebase-functions/v2/https");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { defineSecret } = require("firebase-functions/params");
const OpenAI = require("openai");
const {
    normalizeFavorites,
    favoriteChangeRatio,
    withoutCurrentFavorites,
} = require("./lib/favorites");
const { chicagoDateString, nextChicagoMidnight } = require("./lib/usage-time");
const {
    serializeRawgGame,
    rawgError,
    rawgTransportDetail,
    rawgGamesUrl,
} = require("./lib/rawg");
const {
    classifyAIError,
    openaiErrorFields,
    responseIsUnusable,
    mapRecommendations,
} = require("./lib/ai-errors");
require("dotenv").config({
    path: path.join(__dirname, ".env.local"),
    quiet: true,
});

// Bound on the functions below. .value() is only valid during a request.
const OPENAI_API_KEY = defineSecret("OPENAI_API_KEY");
const RAWG_API_KEY = defineSecret("RAWG_API_KEY");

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

const AI_UNAVAILABLE_MESSAGE = "Recommendations are temporarily unavailable.";
const CANDIDATES_UNAVAILABLE_MESSAGE = "Game candidates are temporarily unavailable.";
const USAGE_UNAVAILABLE_MESSAGE = "Usage limits are temporarily unavailable.";
const DAILY_LIMIT_USER_MESSAGE = "You have reached today's recommendation limit.";
const DAILY_LIMIT_GLOBAL_MESSAGE = "Today's recommendation limit has been reached.";

const USER_DAILY_LIMIT = 20;
const GLOBAL_DAILY_LIMIT = 500;
const USAGE_TTL_DAYS = 3;
const USAGE_COLLECTION = "usage";
const OWNER_EMAILS = ["yzhou677@gmail.com"];

const CANDIDATES_COLLECTION = "rawgTopGames";
const BATCH_LIMIT = 500;
const RAWG_PAGE_SIZE = 40;
const RAWG_TARGET_COUNT = 200;
const RAWG_MIN_COUNT = 100;
const RAWG_ORDERING = "-added";
const RAWG_TIMEOUT_MS = 20000;

// -------- Firebase Admin init --------

admin.initializeApp();

const db = admin.firestore();

// -------- errors --------

function sendError(res, status, code, message, extra) {
    const error = { code, message };
    if (extra && extra.reason) {
        error.reason = extra.reason;
    }
    if (extra && extra.resetAt) {
        error.resetAt = extra.resetAt;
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
        const provider = decoded.firebase && decoded.firebase.sign_in_provider;

        if (provider === "anonymous") {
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
// Pool stays in memory until meta/candidates.version changes.
// Each /recommend reads that one doc, then re-reads rawgTopGames only on a new version.

let cachedGames = null;
let cachedVersion;

function candidatesMetaRef() {
    return db.collection("meta").doc("candidates");
}

async function readCandidatesMeta() {
    try {
        const snap = await candidatesMetaRef().get();
        const raw = snap.exists ? snap.get("version") : null;
        const version = typeof raw === "string" && raw ? raw : null;
        console.log(`candidates meta version=${version || "none"}`);
        return { version };
    } catch (err) {
        console.error("candidates meta read failed");
        if (cachedGames && cachedGames.length) {
            return { version: cachedVersion ?? null, fallback: true };
        }
        throw err;
    }
}

async function loadCandidateGames(meta) {
    if (meta.fallback) {
        console.log(`candidates memory version=${cachedVersion || "none"}`);
        return cachedGames;
    }

    if (cachedGames && cachedGames.length && cachedVersion === meta.version) {
        console.log(`candidates memory version=${meta.version || "none"}`);
        return cachedGames;
    }

    const started = Date.now();
    const snapshot = await db.collection(CANDIDATES_COLLECTION).get();
    const games = snapshot.docs.map((doc) => doc.data());
    cachedGames = games;
    cachedVersion = meta.version;
    console.log(
        `candidates loaded count=${games.length} ms=${Date.now() - started} version=${meta.version || "none"}`
    );
    return games;
}

async function fetchRawgPage(apiKey, page) {
    // RAWG_API_BASE is for tests. Unset in production, so the host stays api.rawg.io.
    const base = process.env.RAWG_API_BASE || "https://api.rawg.io";
    const url = rawgGamesUrl(apiKey, page, RAWG_PAGE_SIZE, RAWG_ORDERING, base);

    let response;
    try {
        response = await fetch(url, {
            signal: AbortSignal.timeout(RAWG_TIMEOUT_MS),
        });
    } catch (err) {
        throw rawgError(page, rawgTransportDetail(err));
    }

    if (!response.ok) {
        throw rawgError(page, `status=${response.status}`);
    }

    let body;
    try {
        body = await response.json();
    } catch {
        throw rawgError(page, "network");
    }
    if (!body || !Array.isArray(body.results)) {
        throw rawgError(page, "network");
    }
    return body.results;
}

async function fetchTopGames(apiKey) {
    const games = [];
    const seen = new Set();
    const maxPages = Math.ceil(RAWG_TARGET_COUNT / RAWG_PAGE_SIZE);

    for (let page = 1; page <= maxPages; page += 1) {
        const results = await fetchRawgPage(apiKey, page);
        if (results.length === 0) break;

        for (const game of results) {
            if (!game || game.id == null || seen.has(game.id)) continue;
            seen.add(game.id);
            games.push(game);
            if (games.length >= RAWG_TARGET_COUNT) return games;
        }

        if (results.length < RAWG_PAGE_SIZE) break;
    }

    return games;
}

async function commitOps(ops) {
    for (let index = 0; index < ops.length; index += BATCH_LIMIT) {
        const batch = db.batch();
        for (const apply of ops.slice(index, index + BATCH_LIMIT)) {
            apply(batch);
        }
        await batch.commit();
    }
}

async function replaceCandidatePool(games, version) {
    const collection = db.collection(CANDIDATES_COLLECTION);
    const existing = await collection.select("id").get();
    const nextIds = new Set(games.map((game) => String(game.id)));

    const sets = games.map((game) => (batch) => {
        batch.set(collection.doc(String(game.id)), game);
    });
    const deletes = [];
    for (const doc of existing.docs) {
        if (!nextIds.has(doc.id)) {
            deletes.push((batch) => batch.delete(doc.ref));
        }
    }

    const meta = (batch) => {
        batch.set(candidatesMetaRef(), {
            version,
            count: games.length,
            updatedAt: FieldValue.serverTimestamp(),
        });
    };

    // Sets, then deletes, then meta. One batch commits all of them or none.
    const gameOps = [...sets, ...deletes];
    if (gameOps.length + 1 <= BATCH_LIMIT) {
        await commitOps([...gameOps, meta]);
        return;
    }

    await commitOps(sets);
    await commitOps(deletes);
    await commitOps([meta]);
}

async function refreshCandidatePool() {
    const started = Date.now();
    const apiKey = String(RAWG_API_KEY.value() || "").trim();
    if (!apiKey) {
        const message = "candidates refresh skipped count=0 reason=no_key";
        console.error(message);
        throw new Error(message);
    }

    let games;
    try {
        games = await fetchTopGames(apiKey);
    } catch (err) {
        const detail = err && err.rawgDetail ? err.rawgDetail : "network";
        const page = err && Number.isInteger(err.rawgPage) ? err.rawgPage : 1;
        const message = `candidates refresh skipped count=0 reason=rawg_failed ${detail} page=${page}`;
        console.error(message);
        throw new Error(message);
    }

    if (games.length < RAWG_MIN_COUNT) {
        const message = `candidates refresh skipped count=${games.length} reason=too_few`;
        console.error(message);
        throw new Error(message);
    }

    const serialized = games.map(serializeRawgGame);
    const version = new Date().toISOString();
    await replaceCandidatePool(serialized, version);
    console.log(
        `candidates refreshed count=${serialized.length} ms=${Date.now() - started} version=${version}`
    );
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

    const clientOptions = {
        apiKey,
        maxRetries: 0,
        timeout: AI_TIMEOUT_MS,
    };
    // OPENAI_BASE_URL is for tests. Unset in production, so the SDK keeps its own host.
    if (process.env.OPENAI_BASE_URL) {
        clientOptions.baseURL = process.env.OPENAI_BASE_URL;
    }
    openaiClient = new OpenAI(clientOptions);
    console.log("OpenAI client initialized");
    return openaiClient;
}

// -------- recommendation cache --------

function timestampMillis(value) {
    if (!value) return 0;
    if (typeof value.toMillis === "function") return value.toMillis();
    if (value instanceof Date) return value.getTime();
    if (typeof value === "number") return value;
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? 0 : parsed;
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

async function writeRecommendCache(uid, favorites, result, candidatesVersion) {
    try {
        const createdAt = Timestamp.now();
        const expireAt = Timestamp.fromMillis(
            createdAt.toMillis() + CACHE_TTL_DAYS * 24 * 60 * 60 * 1000
        );

        await db.collection(RECOMMEND_CACHE_COLLECTION).doc(uid).set({
            favorites,
            result,
            candidatesVersion: candidatesVersion ?? null,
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

// -------- daily usage --------
// One Chicago day. Count only a cache miss that is about to call OpenAI.

function isOwner(user) {
    return Boolean(user && OWNER_EMAILS.includes(user.email));
}

function usageCount(snap) {
    if (!snap.exists) return 0;
    const count = Number(snap.get("count"));
    return Number.isFinite(count) ? count : 0;
}

function usageDoc(date, key) {
    return db.collection(USAGE_COLLECTION).doc(`${date}_${key}`);
}

async function reserveUsage(uid, owner) {
    const date = chicagoDateString();
    const userRef = usageDoc(date, uid);
    const globalRef = usageDoc(date, "global");
    const expireAt = Timestamp.fromMillis(Date.now() + USAGE_TTL_DAYS * 24 * 60 * 60 * 1000);

    try {
        return await db.runTransaction(async (tx) => {
            const userSnap = await tx.get(userRef);
            const globalSnap = await tx.get(globalRef);
            const userCount = usageCount(userSnap);
            const globalCount = usageCount(globalSnap);

            if (!owner && userCount >= USER_DAILY_LIMIT) {
                return { limited: true, code: "DAILY_LIMIT_USER", count: userCount };
            }
            if (globalCount >= GLOBAL_DAILY_LIMIT) {
                return { limited: true, code: "DAILY_LIMIT_GLOBAL", count: globalCount };
            }

            tx.set(userRef, { count: userCount + 1, expireAt }, { merge: true });
            tx.set(globalRef, { count: globalCount + 1, expireAt }, { merge: true });
            return { limited: false, date };
        });
    } catch (err) {
        return { unavailable: true, err };
    }
}

async function releaseUsage(uid, date) {
    const userRef = usageDoc(date, uid);
    const globalRef = usageDoc(date, "global");

    try {
        await db.runTransaction(async (tx) => {
            const userSnap = await tx.get(userRef);
            const globalSnap = await tx.get(globalRef);

            if (userSnap.exists) {
                tx.update(userRef, { count: Math.max(0, usageCount(userSnap) - 1) });
            }
            if (globalSnap.exists) {
                tx.update(globalRef, { count: Math.max(0, usageCount(globalSnap) - 1) });
            }
        });
    } catch (err) {
        console.error("usage release failed", JSON.stringify({
            uid,
            date,
            message: err && err.message ? err.message : "unknown",
        }));
    }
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

        let meta;
        try {
            meta = await readCandidatesMeta();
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

        if (uid) {
            const cached = await readRecommendCache(uid);
            if (cached && cached.candidatesVersion === meta.version) {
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
            candidates = await loadCandidateGames(meta);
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

        // Genre filtering based on the capped favorites list
        const genreFiltered = filterByGenre(candidates, normalizedFavorites);

        // Exclude favorites, but only if we still have at least 8 games left
        const favoritesLower = normalizedFavorites.map((f) => f.toLowerCase());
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
User favorites: ${normalizedFavorites.join(", ")}.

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

        const usage = await reserveUsage(uid, isOwner(req.user));
        if (usage.unavailable) {
            logRequestError({
                uid,
                code: "USAGE_UNAVAILABLE",
                attempts: 0,
                totalMs: Date.now() - requestStarted,
                err: usage.err,
            });
            return sendError(res, 503, "USAGE_UNAVAILABLE", USAGE_UNAVAILABLE_MESSAGE);
        }
        if (usage.limited) {
            console.log(JSON.stringify({ uid, code: usage.code, count: usage.count }));
            const message = usage.code === "DAILY_LIMIT_USER"
                ? DAILY_LIMIT_USER_MESSAGE
                : DAILY_LIMIT_GLOBAL_MESSAGE;
            return sendError(res, 429, usage.code, message, {
                resetAt: nextChicagoMidnight(),
            });
        }

        const rejectAI = async ({ reason, openaiStatus, openaiCode, attempts, totalMs, err }) => {
            await releaseUsage(uid, usage.date);
            logRequestError({
                uid,
                code: "AI_UNAVAILABLE",
                reason,
                openaiStatus,
                openaiCode,
                attempts,
                totalMs,
                err,
            });
            return sendError(res, 503, "AI_UNAVAILABLE", AI_UNAVAILABLE_MESSAGE, { reason });
        };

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
            return rejectAI({
                reason: decision.reason,
                openaiStatus: fields.status,
                openaiCode: fields.code,
                attempts: err.aiAttempts ?? attempts,
                totalMs: err.aiTotalMs ?? (Date.now() - requestStarted),
                err,
            });
        }

        if (responseIsUnusable(response)) {
            return rejectAI({
                reason: "bad_output",
                attempts,
                totalMs: openaiMs,
            });
        }

        let llmResult;
        try {
            llmResult = JSON.parse(response.output_text);
        } catch (err) {
            return rejectAI({
                reason: "bad_output",
                attempts,
                totalMs: openaiMs,
                err,
            });
        }

        const finalResult = mapRecommendations(llmResult && llmResult.recommendations, pool);
        if (finalResult.length < 8) {
            return rejectAI({
                reason: "bad_output",
                attempts,
                totalMs: openaiMs,
            });
        }

        const result = {
            summary: llmResult.summary,
            recommendations: finalResult,
        };

        if (uid) {
            await writeRecommendCache(uid, normalizedFavorites, result, meta.version);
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

// -------- Export functions --------

exports.refreshCandidates = onSchedule(
    {
        schedule: "0 3 * * 1",
        timeZone: "America/Chicago",
        region: "us-central1",
        timeoutSeconds: 120,
        secrets: [RAWG_API_KEY],
    },
    async () => {
        try {
            await refreshCandidatePool();
        } catch (err) {
            console.error("candidates refresh failed");
            console.error(err && err.stack ? err.stack : err);
            throw err;
        }
    }
);

exports.api = onRequest(
    {
        cors: true,
        secrets: [OPENAI_API_KEY],
        maxInstances: 5,
    },
    app
);
