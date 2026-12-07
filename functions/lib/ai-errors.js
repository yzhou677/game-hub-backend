const OpenAI = require("openai");

const QUOTA_CODES = new Set([
    "insufficient_quota",
    "credit_balance_exhausted",
    "project_spend_limit_exceeded",
]);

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

module.exports = {
    classifyAIError,
    openaiErrorFields,
    responseIsUnusable,
    mapRecommendations,
};
