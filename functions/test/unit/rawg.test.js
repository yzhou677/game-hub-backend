const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const {
    serializeRawgGame,
    rawgError,
    rawgTransportDetail,
    rawgGamesUrl,
} = require("../../lib/rawg");

const KEY = "super-secret-rawg-key";

describe("serializeRawgGame", () => {
    test("keeps only the stored fields", () => {
        const game = serializeRawgGame({
            id: 12,
            slug: "hades",
            name: "Hades",
            background_image: "https://img.example/hades.jpg",
            rating: 4.5,
            metacritic: 93,
            released: "2020-09-17",
            added: 100,
            description: "do not store",
            website: "https://example.invalid",
            genres: [{ id: 1, name: "Indie", slug: "indie" }],
            publishers: [{ id: 2, name: "Supergiant", extra: true }],
            parent_platforms: [{ platform: { id: 3, name: "PC", slug: "pc", extra: true } }],
            tags: [{ id: 4, name: "Roguelike", slug: "roguelike", language: "eng" }],
        });

        assert.deepEqual(Object.keys(game), [
            "id",
            "slug",
            "name",
            "background_image",
            "rating",
            "metacritic",
            "released",
            "added",
            "genres",
            "publishers",
            "parent_platforms",
            "tags",
            "updatedAt",
            "batchMonth",
        ]);
        assert.deepEqual(game.genres, [{ id: 1, name: "Indie" }]);
        assert.deepEqual(game.publishers, [{ id: 2, name: "Supergiant" }]);
        assert.deepEqual(game.parent_platforms, [{ platform: { id: 3, name: "PC", slug: "pc" } }]);
        assert.deepEqual(game.tags, [{ id: 4, name: "Roguelike", slug: "roguelike" }]);
        assert.equal(game.description, undefined);
        assert.match(game.batchMonth, /^\d{4}-\d{2}$/);
        assert.notEqual(game.updatedAt, undefined);
    });
});

describe("RAWG errors", () => {
    test("default games URL matches the production host and query order", () => {
        const legacy = new URL("https://api.rawg.io/api/games");
        legacy.searchParams.set("key", KEY);
        legacy.searchParams.set("page", "2");
        legacy.searchParams.set("page_size", "40");
        legacy.searchParams.set("ordering", "-added");

        assert.equal(rawgGamesUrl(KEY, 2, 40, "-added").href, legacy.href);
    });

    test("timeout, network, and status=401 never put the key in the message", () => {
        const timeout = new Error(`timed out ${rawgGamesUrl(KEY, 1, 40, "-added").href}`);
        timeout.name = "TimeoutError";
        assert.equal(rawgTransportDetail(timeout), "timeout");

        const aborted = new TypeError("fetch failed");
        aborted.cause = { name: "AbortError", message: rawgGamesUrl(KEY, 3, 40, "-added").href };
        assert.equal(rawgTransportDetail(aborted), "timeout");

        const network = new TypeError(`fetch failed ${rawgGamesUrl(KEY, 1, 40, "-added").href}`);
        network.name = "TypeError";
        network.code = "ECONNRESET";
        assert.equal(rawgTransportDetail(network), "network");

        for (const detail of ["timeout", "network", "status=401"]) {
            const err = rawgError(1, detail);
            assert.equal(err.rawgPage, 1);
            assert.equal(err.rawgDetail, detail);
            assert.equal(err.message.includes(KEY), false);
            assert.equal(err.message.includes("api.rawg.io"), false);
        }
    });
});
