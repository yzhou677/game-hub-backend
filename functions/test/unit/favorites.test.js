const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const {
    normalizeFavorites,
    favoriteChangeRatio,
    withoutCurrentFavorites,
} = require("../../lib/favorites");

describe("normalizeFavorites", () => {
    test("trims, drops empty names, and keeps the first casing", () => {
        assert.deepEqual(
            normalizeFavorites(["  Hades ", "", "   ", "hades", " Celeste "]),
            ["Hades", "Celeste"]
        );
    });

    test("dedupes without regard to case and keeps request order", () => {
        assert.deepEqual(
            normalizeFavorites(["Portal", "portal", "Celeste", "PORTAL", "Hades"]),
            ["Portal", "Celeste", "Hades"]
        );
    });

    test("caps at the first 50 kept names", () => {
        const names = ["", "  ", ...Array.from({ length: 60 }, (_, i) => `Fav-${String(i + 1).padStart(2, "0")}`)];
        const kept = normalizeFavorites(names);
        assert.equal(kept.length, 50);
        assert.equal(kept[0], "Fav-01");
        assert.equal(kept[49], "Fav-50");
        assert.equal(kept.includes("Fav-51"), false);
    });

    test("cuts each name to 100 characters after trim", () => {
        const long = `  ${"a".repeat(120)}  `;
        const [name] = normalizeFavorites([long, "b".repeat(100)]);
        assert.equal(name.length, 100);
        assert.equal(name, "a".repeat(100));
    });
});

describe("favorite change helpers", () => {
    test("favoriteChangeRatio ignores case", () => {
        assert.equal(favoriteChangeRatio(["Hades", "Celeste"], ["hades", "CELESTE"]), 0);
        assert.equal(favoriteChangeRatio(["Hades"], ["HADES", "Celeste"]), 0.5);
    });

    test("withoutCurrentFavorites drops names that differ only by case", () => {
        const kept = withoutCurrentFavorites(
            [
                { name: "HADES" },
                { name: "Celeste" },
                { name: "  " },
                { name: "" },
            ],
            ["hades"]
        );
        assert.deepEqual(kept.map((game) => game.name), ["Celeste", "  ", ""]);
    });
});
