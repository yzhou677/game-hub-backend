const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const { chicagoDateString, nextChicagoMidnight } = require("../../lib/usage-time");

describe("Chicago usage day", () => {
    test("a normal afternoon stays on that Chicago date", () => {
        const afternoon = new Date("2026-07-15T18:00:00.000Z");
        assert.equal(chicagoDateString(afternoon), "2026-07-15");
        assert.equal(nextChicagoMidnight(afternoon), "2026-07-16T05:00:00.000Z");
    });

    test("11:59 PM Chicago is still that date, and midnight rolls over", () => {
        const before = new Date("2026-07-16T04:59:00.000Z");
        const midnight = new Date("2026-07-16T05:00:00.000Z");
        assert.equal(chicagoDateString(before), "2026-07-15");
        assert.equal(nextChicagoMidnight(before), "2026-07-16T05:00:00.000Z");
        assert.equal(chicagoDateString(midnight), "2026-07-16");
        assert.equal(nextChicagoMidnight(midnight), "2026-07-17T05:00:00.000Z");
    });

    test("2026-03-08 spring forward", () => {
        const beforeJump = new Date("2026-03-08T07:30:00.000Z");
        const late = new Date("2026-03-09T04:59:00.000Z");
        assert.equal(chicagoDateString(beforeJump), "2026-03-08");
        assert.equal(nextChicagoMidnight(beforeJump), "2026-03-09T05:00:00.000Z");
        assert.equal(chicagoDateString(late), "2026-03-08");
        assert.equal(nextChicagoMidnight(late), "2026-03-09T05:00:00.000Z");
    });

    test("2026-11-01 fall back", () => {
        const firstOneThirty = new Date("2026-11-01T06:30:00.000Z");
        const late = new Date("2026-11-02T05:59:00.000Z");
        assert.equal(chicagoDateString(firstOneThirty), "2026-11-01");
        assert.equal(nextChicagoMidnight(firstOneThirty), "2026-11-02T06:00:00.000Z");
        assert.equal(chicagoDateString(late), "2026-11-01");
        assert.equal(nextChicagoMidnight(late), "2026-11-02T06:00:00.000Z");
    });
});
