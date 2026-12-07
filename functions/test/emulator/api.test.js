const { describe, before, test } = require("node:test");
const assert = require("node:assert/strict");
const admin = require("firebase-admin");
const { Timestamp } = require("firebase-admin/firestore");
const { chicagoDateString, nextChicagoMidnight } = require("../../lib/usage-time");

const PROJECT = "gamehub-ai-8002f";
const API = `http://127.0.0.1:5001/${PROJECT}/us-central1/api`;
const FUNCTIONS = "http://127.0.0.1:5001";
const VERSION = "test-v1";

if (!process.env.FIRESTORE_EMULATOR_HOST || !process.env.FIREBASE_AUTH_EMULATOR_HOST) {
    throw new Error("Refusing to run without the Auth and Firestore emulators.");
}
if (!process.env.FAKE_OPENAI_URL || !process.env.FAKE_RAWG_URL) {
    throw new Error("Refusing to run without the local OpenAI and RAWG stubs.");
}

admin.initializeApp({ projectId: PROJECT });
const db = admin.firestore();

const users = {};

function dateKey(uid) {
    return `${chicagoDateString()}_${uid}`;
}

async function signUp(email) {
    const body = email
        ? { email, password: "test-password-1", returnSecureToken: true }
        : { returnSecureToken: true };
    const response = await fetch(
        "http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:signUp?key=fake",
        {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
        }
    );
    const data = await response.json();
    if (!data.idToken || !data.localId) {
        throw new Error(`auth emulator signup failed status=${response.status}`);
    }
    return { token: data.idToken, uid: data.localId };
}

async function recommend(token, favorites, extra = {}) {
    const response = await fetch(`${API}/recommend`, {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ favorites, ...extra }),
    });
    const text = await response.text();
    let body = null;
    if (text) {
        body = JSON.parse(text);
    }
    return { status: response.status, body };
}

async function usageCount(key) {
    const snap = await db.collection("usage").doc(dateKey(key)).get();
    if (!snap.exists) return 0;
    const count = Number(snap.get("count"));
    return Number.isFinite(count) ? count : 0;
}

async function setUsage(key, count) {
    await db.collection("usage").doc(dateKey(key)).set({ count });
}

async function clearUser(uid) {
    await db.collection("recommendCache").doc(uid).delete();
    await db.collection("usage").doc(dateKey(uid)).delete();
}

async function resetOpenAI() {
    const response = await fetch(`${process.env.FAKE_OPENAI_URL}/__test/reset`, { method: "POST" });
    assert.equal(response.status, 204);
}

async function setOpenAIMode(mode) {
    const response = await fetch(`${process.env.FAKE_OPENAI_URL}/__test/mode`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode }),
    });
    assert.equal(response.status, 204);
}

async function openaiCalls() {
    const response = await fetch(`${process.env.FAKE_OPENAI_URL}/__test/requests`);
    assert.equal(response.status, 200);
    return response.json();
}

async function setRawgMode(mode) {
    const response = await fetch(`${process.env.FAKE_RAWG_URL}/__test/mode`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode }),
    });
    assert.equal(response.status, 204);
}

async function seedCandidates() {
    const batch = db.batch();
    for (let id = 1; id <= 10; id += 1) {
        batch.set(db.collection("rawgTopGames").doc(String(id)), {
            id,
            name: `Game ${id}`,
            genres: [{ id: 1, name: "Indie" }],
            rating: 4,
        });
    }
    batch.set(db.collection("meta").doc("candidates"), {
        version: VERSION,
        count: 10,
    });
    await batch.commit();
}

async function writeCache(uid, favorites, names) {
    const createdAt = Timestamp.now();
    await db.collection("recommendCache").doc(uid).set({
        favorites,
        result: {
            summary: "cached summary",
            recommendations: names.map((name) => ({ id: name, name, reason: "cached" })),
        },
        candidatesVersion: VERSION,
        createdAt,
        expireAt: Timestamp.fromMillis(createdAt.toMillis() + 7 * 24 * 60 * 60 * 1000),
    });
}

async function poolState() {
    const games = await db.collection("rawgTopGames").get();
    const meta = await db.collection("meta").doc("candidates").get();
    return {
        count: games.size,
        version: meta.exists ? meta.get("version") : null,
        metaCount: meta.exists ? meta.get("count") : null,
        sample: games.empty ? null : games.docs[0].data(),
    };
}

async function clearPool() {
    const games = await db.collection("rawgTopGames").get();
    const batch = db.batch();
    for (const doc of games.docs) batch.delete(doc.ref);
    batch.delete(db.collection("meta").doc("candidates"));
    await batch.commit();
}

async function invokeRefresh() {
    const probe = await fetch(`${FUNCTIONS}/functions/projects/${PROJECT}/triggers/missing`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
    });
    const text = await probe.text();
    const match = /valid functions are: (.+)/.exec(text);
    const trigger = (match ? match[1].split(",") : [])
        .map((name) => name.trim())
        .find((name) => name.includes("refreshCandidates"));
    assert.ok(trigger, "refreshCandidates was not registered");
    return fetch(`${FUNCTIONS}/functions/projects/${PROJECT}/triggers/${trigger}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
    });
}

describe("emulator", { concurrency: 1 }, () => {
    before(async () => {
        users.player = await signUp("player@example.com");
        users.limited = await signUp("limited@example.com");
        users.globalUser = await signUp("global-user@example.com");
        users.owner = await signUp("yzhou677@gmail.com");
        users.refund = await signUp("refund@example.com");
        users.many = await signUp("many@example.com");
        users.caseHit = await signUp("case-hit@example.com");
        users.caseDrop = await signUp("case-drop@example.com");
        users.genres = await signUp("genres@example.com");
        users.anon = await signUp(null);
        await seedCandidates();
        const status = await fetch(`${API}/status`);
        assert.equal(status.status, 200);
    });

    test("cache miss counts once, and the same favorites do not count again", async () => {
        await clearUser(users.player.uid);
        await setUsage("global", 0);
        await resetOpenAI();

        const first = await recommend(users.player.token, ["Hades"]);
        assert.equal(first.status, 200, JSON.stringify(first.body && first.body.error));
        assert.equal(first.body.cached, false);
        assert.equal(first.body.recommendations.length, 8);
        assert.equal(await usageCount(users.player.uid), 1);
        assert.equal(await usageCount("global"), 1);
        assert.equal((await openaiCalls()).length, 1);

        const second = await recommend(users.player.token, ["Hades"]);
        assert.equal(second.status, 200);
        assert.equal(second.body.cached, true);
        assert.equal(await usageCount(users.player.uid), 1);
        assert.equal(await usageCount("global"), 1);
        assert.equal((await openaiCalls()).length, 1);
    });

    test("a user at 20 gets 429 and the counts stay", async () => {
        await clearUser(users.limited.uid);
        await setUsage(users.limited.uid, 20);
        await setUsage("global", 3);
        await resetOpenAI();

        const result = await recommend(users.limited.token, ["Celeste"]);
        assert.equal(result.status, 429);
        assert.equal(result.body.error.code, "DAILY_LIMIT_USER");
        assert.equal(result.body.error.resetAt, nextChicagoMidnight());
        assert.equal(await usageCount(users.limited.uid), 20);
        assert.equal(await usageCount("global"), 3);
        assert.equal((await openaiCalls()).length, 0);
    });

    test("global 500 blocks a normal user and the owner", async () => {
        await setUsage("global", 500);
        await setUsage(users.globalUser.uid, 0);
        await setUsage(users.owner.uid, 0);
        await clearUser(users.globalUser.uid);
        await setUsage(users.globalUser.uid, 0);
        await clearUser(users.owner.uid);
        await setUsage(users.owner.uid, 0);
        await setUsage("global", 500);
        await resetOpenAI();
        const resetAt = nextChicagoMidnight();

        const normal = await recommend(users.globalUser.token, ["Hades"]);
        const owner = await recommend(users.owner.token, ["Hades"]);

        assert.equal(normal.status, 429);
        assert.equal(normal.body.error.code, "DAILY_LIMIT_GLOBAL");
        assert.equal(normal.body.error.resetAt, resetAt);
        assert.equal(owner.status, 429);
        assert.equal(owner.body.error.code, "DAILY_LIMIT_GLOBAL");
        assert.equal(owner.body.error.resetAt, resetAt);
        assert.equal(await usageCount("global"), 500);
        assert.equal(await usageCount(users.globalUser.uid), 0);
        assert.equal(await usageCount(users.owner.uid), 0);
        assert.equal((await openaiCalls()).length, 0);
    });

    test("the owner skips the user cap and still counts toward global", async () => {
        await clearUser(users.owner.uid);
        await setUsage(users.owner.uid, 20);
        await setUsage("global", 7);
        await resetOpenAI();

        const result = await recommend(users.owner.token, ["Dead Cells"]);
        assert.equal(result.status, 200, JSON.stringify(result.body && result.body.error));
        assert.equal(result.body.cached, false);
        assert.equal(await usageCount(users.owner.uid), 21);
        assert.equal(await usageCount("global"), 8);
    });

    test("an OpenAI failure refunds the user and global counts", async () => {
        await clearUser(users.refund.uid);
        await setUsage(users.refund.uid, 4);
        await setUsage("global", 8);
        await setOpenAIMode("fail");
        await resetOpenAI();
        await setOpenAIMode("fail");

        try {
            const result = await recommend(users.refund.token, ["Hades"]);
            assert.equal(result.status, 503);
            assert.equal(result.body.error.code, "AI_UNAVAILABLE");
            assert.equal(await usageCount(users.refund.uid), 4);
            assert.equal(await usageCount("global"), 8);
            assert.equal((await openaiCalls()).length, 1);
        } finally {
            await setOpenAIMode("ok");
        }
    });

    test("60 favorites put only the first 50 into the prompt", async () => {
        await clearUser(users.many.uid);
        await setUsage("global", 0);
        await resetOpenAI();
        const favorites = Array.from({ length: 60 }, (_, index) => {
            return `Fav-${String(index + 1).padStart(2, "0")}`;
        });

        const result = await recommend(users.many.token, favorites);
        assert.equal(result.status, 200, JSON.stringify(result.body && result.body.error));
        const calls = await openaiCalls();
        assert.equal(calls.length, 1);
        const match = String(calls[0].input).match(/User favorites: (.+)\./);
        assert.ok(match);
        const names = match[1].split(", ");
        assert.equal(names.length, 50);
        assert.equal(names[0], "Fav-01");
        assert.equal(names[49], "Fav-50");
        assert.equal(names.includes("Fav-51"), false);
    });

    test("an anonymous token is 403 and does not count", async () => {
        await setUsage("global", 2);
        await resetOpenAI();

        const result = await recommend(users.anon.token, ["Hades"]);
        assert.equal(result.status, 403);
        assert.equal(result.body.error.code, "FORBIDDEN");
        assert.equal(await usageCount(users.anon.uid), 0);
        assert.equal(await usageCount("global"), 2);
        assert.equal((await openaiCalls()).length, 0);
    });

    test("cached favorites with different case still hit", async () => {
        await clearUser(users.caseHit.uid);
        await setUsage("global", 1);
        await writeCache(users.caseHit.uid, ["Portal 2"], [
            "Game 1", "Game 2", "Game 3", "Game 4",
            "Game 5", "Game 6", "Game 7", "Game 8",
        ]);
        await resetOpenAI();

        const result = await recommend(users.caseHit.token, ["portal 2"]);
        assert.equal(result.status, 200, JSON.stringify(result.body && result.body.error));
        assert.equal(result.body.cached, true);
        assert.equal(result.body.summary, "cached summary");
        assert.equal(await usageCount(users.caseHit.uid), 0);
        assert.equal(await usageCount("global"), 1);
        assert.equal((await openaiCalls()).length, 0);
    });

    test("a recommended name that matches a favorite by case is dropped, and 8 remaining still hit", async () => {
        await clearUser(users.caseDrop.uid);
        await setUsage("global", 1);
        await writeCache(users.caseDrop.uid, ["Portal 2"], [
            "PORTAL 2",
            "Game 1", "Game 2", "Game 3", "Game 4",
            "Game 5", "Game 6", "Game 7", "Game 8",
        ]);
        await resetOpenAI();

        const result = await recommend(users.caseDrop.token, ["portal 2"]);
        assert.equal(result.status, 200, JSON.stringify(result.body && result.body.error));
        assert.equal(result.body.cached, true);
        assert.equal(result.body.recommendations.length, 8);
        assert.equal(
            result.body.recommendations.some((game) => String(game.name).toLowerCase() === "portal 2"),
            false
        );
        assert.equal(await usageCount(users.caseDrop.uid), 0);
        assert.equal((await openaiCalls()).length, 0);
    });

    test("topGenres Action sends only Action games to OpenAI", async () => {
        const games = [
            ...Array.from({ length: 8 }, (_, index) => ({
                id: index + 1,
                name: `Action ${index}`,
                genres: [{ id: 1, name: "Action" }],
                rating: 4,
                added: 10 + index,
            })),
            ...Array.from({ length: 2 }, (_, index) => ({
                id: index + 20,
                name: `RPG ${index}`,
                genres: [{ id: 2, name: "RPG" }],
                rating: 4,
                added: index,
            })),
        ];
        const existing = await db.collection("rawgTopGames").get();
        const batch = db.batch();
        for (const doc of existing.docs) batch.delete(doc.ref);
        for (const entry of games) {
            batch.set(db.collection("rawgTopGames").doc(String(entry.id)), entry);
        }
        batch.set(db.collection("meta").doc("candidates"), {
            version: "test-v2",
            count: games.length,
        });
        await batch.commit();

        await clearUser(users.genres.uid);
        await setUsage("global", 0);
        await resetOpenAI();

        const result = await recommend(users.genres.token, ["Hades"], { topGenres: ["Action"] });
        assert.equal(result.status, 200, JSON.stringify(result.body && result.body.error));
        assert.equal(result.body.cached, false);

        const calls = await openaiCalls();
        assert.equal(calls.length, 1);
        const match = String(calls[0].input).match(/Candidate games \(JSON array\):\n([\s\S]*?)\n\nFrom ONLY/);
        assert.ok(match);
        const sent = JSON.parse(match[1]);
        assert.ok(sent.length >= 8);
        assert.equal(sent.every((entry) =>
            (entry.genres || []).some((genre) => String(genre.name).toLowerCase() === "action")
        ), true);
        assert.equal(sent.some((entry) => String(entry.name).startsWith("RPG")), false);
    });

    test("refreshCandidates writes 200 games, and 401 or 50 games throw without writes", async () => {
        await clearPool();
        await setRawgMode("401");
        const denied = await invokeRefresh();
        assert.equal(denied.status, 500);
        let state = await poolState();
        assert.equal(state.count, 0);
        assert.equal(state.version, null);

        await setRawgMode("few");
        const short = await invokeRefresh();
        assert.equal(short.status, 500);
        state = await poolState();
        assert.equal(state.count, 0);
        assert.equal(state.version, null);

        await setRawgMode("ok");
        const filled = await invokeRefresh();
        assert.equal(filled.status, 200);
        state = await poolState();
        assert.equal(state.count, 200);
        assert.equal(state.metaCount, 200);
        assert.ok(state.version);
        assert.equal(state.sample.description, undefined);
        const version = state.version;

        await setRawgMode("401");
        const again = await invokeRefresh();
        assert.equal(again.status, 500);
        state = await poolState();
        assert.equal(state.count, 200);
        assert.equal(state.version, version);

        await setRawgMode("few");
        const still = await invokeRefresh();
        assert.equal(still.status, 500);
        state = await poolState();
        assert.equal(state.count, 200);
        assert.equal(state.version, version);
    });
});
