const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const { normalizeTopGenres, selectCandidatePool, POOL_CAP } = require("../../lib/genres");

function game(name, genres, added) {
    return {
        name,
        added,
        genres: genres.map((genre) => ({ name: genre })),
    };
}

describe("normalizeTopGenres", () => {
    test("trims, drops empties and non-strings, dedupes case, and keeps the first 3", () => {
        assert.deepEqual(
            normalizeTopGenres(["  Action ", "", "action", " RPG ", 12, null, "Strategy", "Puzzle"]),
            ["Action", "RPG", "Strategy"]
        );
    });

    test("cuts each genre to 50 characters", () => {
        const [name] = normalizeTopGenres([`  ${"a".repeat(60)}  `]);
        assert.equal(name, "a".repeat(50));
    });

    test("a non-array is ignored", () => {
        assert.deepEqual(normalizeTopGenres("Action"), []);
        assert.deepEqual(normalizeTopGenres(null), []);
        assert.deepEqual(normalizeTopGenres({ 0: "Action" }), []);
    });
});

describe("selectCandidatePool", () => {
    test("client genres keep matching games and drop favorites", () => {
        const candidates = [
            game("Hades", ["Action"], 10),
            ...Array.from({ length: 8 }, (_, index) => game(`Action ${index}`, ["Action"], index)),
            game("Civ", ["Strategy"], 3),
        ];

        const selected = selectCandidatePool(candidates, ["Hades"], [" action "]);
        assert.equal(selected.genreSource, "client");
        assert.deepEqual(
            selected.pool.map((entry) => entry.name),
            Array.from({ length: 8 }, (_, index) => `Action ${index}`)
        );
    });

    test("fewer than 8 client matches falls back to the favorite-name path", () => {
        const candidates = [
            game("Hades", ["Action"], 10),
            ...Array.from({ length: 8 }, (_, index) => game(`Action ${index}`, ["Action"], index)),
            game("Civ", ["Strategy"], 3),
            game("Stellaris", ["Strategy"], 2),
        ];

        const selected = selectCandidatePool(candidates, ["Hades"], ["Strategy"]);
        const oldPath = selectCandidatePool(candidates, ["Hades"]);
        assert.equal(selected.genreSource, "names");
        assert.deepEqual(selected.pool, oldPath.pool);
        assert.equal(selected.pool.some((entry) => entry.name === "Civ"), false);
        assert.equal(selected.pool.some((entry) => entry.name === "Hades"), false);
        assert.equal(selected.pool.length, 8);
    });

    test("no valid topGenres keeps today's name filter, or none when names have no genres", () => {
        const candidates = [
            game("Hades", ["Action"], 4),
            ...Array.from({ length: 8 }, (_, index) => game(`Action ${index}`, ["Action"], index)),
            game("Civ", ["Strategy"], 1),
        ];

        const named = selectCandidatePool(candidates, ["Hades"], "nope");
        assert.equal(named.genreSource, "names");
        assert.equal(named.pool.some((entry) => entry.name === "Hades"), false);
        assert.equal(named.pool.some((entry) => entry.name === "Civ"), false);

        const unknown = selectCandidatePool(
            candidates,
            ["Not A Game"],
            ["", 4]
        );
        assert.equal(unknown.genreSource, "none");
        assert.equal(unknown.pool.length, candidates.length);
    });

    test("caps the pool at the 80 games with the highest added", () => {
        const candidates = Array.from({ length: 100 }, (_, index) =>
            game(`Game ${index}`, ["Action"], index)
        );

        const client = selectCandidatePool(candidates, ["Nope"], ["Action"]);
        assert.equal(client.genreSource, "client");
        assert.equal(client.pool.length, POOL_CAP);
        assert.equal(client.pool[0].name, "Game 99");
        assert.equal(client.pool[79].name, "Game 20");

        const oldPath = selectCandidatePool(candidates, ["Nope"]);
        assert.equal(oldPath.genreSource, "none");
        assert.equal(oldPath.pool.length, POOL_CAP);
        assert.deepEqual(
            oldPath.pool.map((entry) => entry.name),
            client.pool.map((entry) => entry.name)
        );
    });

    test("equal added values keep the earlier games", () => {
        const candidates = Array.from({ length: 81 }, (_, index) =>
            game(`Game ${index}`, ["Action"], 5)
        );
        const selected = selectCandidatePool(candidates, ["Nope"], ["Action"]);
        assert.equal(selected.pool.length, 80);
        assert.equal(selected.pool[0].name, "Game 0");
        assert.equal(selected.pool.some((entry) => entry.name === "Game 80"), false);
    });
});
