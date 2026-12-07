const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const OpenAI = require("openai");
const {
    classifyAIError,
    responseIsUnusable,
    mapRecommendations,
} = require("../../lib/ai-errors");

describe("classifyAIError", () => {
    test("quota codes are not retried, including a 429", () => {
        for (const code of ["insufficient_quota", "credit_balance_exhausted", "project_spend_limit_exceeded"]) {
            assert.deepEqual(classifyAIError({ status: 429, code }), { reason: "quota", retry: false });
            assert.deepEqual(classifyAIError({ status: 429, type: code }), { reason: "quota", retry: false });
        }
    });

    test("timeout and connection errors retry as timeout or upstream", () => {
        assert.deepEqual(
            classifyAIError(new OpenAI.APIConnectionTimeoutError()),
            { reason: "timeout", retry: true }
        );
        assert.deepEqual(
            classifyAIError({ name: "APIConnectionTimeoutError" }),
            { reason: "timeout", retry: true }
        );
        assert.deepEqual(
            classifyAIError(new OpenAI.APIConnectionError({})),
            { reason: "upstream", retry: true }
        );
    });

    test("auth, bad request, rate limit, 5xx, and everything else", () => {
        assert.deepEqual(classifyAIError({ status: 401 }), { reason: "auth", retry: false });
        assert.deepEqual(classifyAIError({ status: 403 }), { reason: "auth", retry: false });
        assert.deepEqual(classifyAIError({ status: 400 }), { reason: "upstream", retry: false });
        assert.deepEqual(classifyAIError({ status: 429, code: "rate_limit_exceeded" }), {
            reason: "rate_limit",
            retry: true,
        });
        assert.deepEqual(classifyAIError({ status: 503 }), { reason: "upstream", retry: true });
        assert.deepEqual(classifyAIError({ status: 418 }), { reason: "upstream", retry: false });
    });
});

describe("responseIsUnusable", () => {
    test("rejects empty, failed, incomplete, and refusal payloads", () => {
        assert.equal(responseIsUnusable(null), true);
        assert.equal(responseIsUnusable({ error: { message: "nope" }, output_text: "{}" }), true);
        assert.equal(responseIsUnusable({ status: "incomplete", output_text: "{}" }), true);
        assert.equal(responseIsUnusable({ status: "completed", output_text: "  " }), true);
        assert.equal(responseIsUnusable({
            status: "completed",
            output_text: "{}",
            output: [{ type: "refusal" }],
        }), true);
        assert.equal(responseIsUnusable({
            status: "completed",
            output_text: "{}",
            output: [{ type: "message", content: [{ type: "refusal" }] }],
        }), true);
    });

    test("accepts completed text without a refusal", () => {
        assert.equal(responseIsUnusable({ status: "completed", output_text: "{\"summary\":\"ok\"}" }), false);
        assert.equal(responseIsUnusable({ output_text: "{\"summary\":\"ok\"}" }), false);
    });
});

describe("mapRecommendations", () => {
    const pool = [
        { id: 1, name: "Hades" },
        { id: "", name: "Celeste" },
        { id: null, name: "  " },
        { name: "Dead Cells" },
    ];

    test("keeps unique games, copies the reason, and drops blanks and duplicates", () => {
        const games = mapRecommendations([
            { index: 0, reason: "combat" },
            { index: 0, reason: "again" },
            { index: 1, reason: "platform" },
            { index: 2, reason: "blank" },
            { index: 3, reason: "action" },
            { index: 3, reason: "duplicate name" },
            { index: 9, reason: "missing" },
            null,
        ], pool);

        assert.deepEqual(games, [
            { id: 1, name: "Hades", reason: "combat" },
            { id: "", name: "Celeste", reason: "platform" },
            { name: "Dead Cells", reason: "action" },
        ]);
    });
});
