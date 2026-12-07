const CHICAGO_TZ = "America/Chicago";

function chicagoParts(date) {
    const fmt = new Intl.DateTimeFormat("en-US", {
        timeZone: CHICAGO_TZ,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23",
    });
    const map = {};
    for (const part of fmt.formatToParts(date)) {
        if (part.type !== "literal") map[part.type] = part.value;
    }

    let hour = Number(map.hour);
    if (hour === 24) hour = 0;

    return {
        year: Number(map.year),
        month: Number(map.month),
        day: Number(map.day),
        hour,
        minute: Number(map.minute),
        second: Number(map.second),
    };
}

function chicagoDateString(date = new Date()) {
    const parts = chicagoParts(date);
    const month = String(parts.month).padStart(2, "0");
    const day = String(parts.day).padStart(2, "0");
    return `${parts.year}-${month}-${day}`;
}

function chicagoOffsetMs(instant) {
    const parts = chicagoParts(instant);
    const wallAsUtc = Date.UTC(
        parts.year,
        parts.month - 1,
        parts.day,
        parts.hour,
        parts.minute,
        parts.second
    );
    return wallAsUtc - instant.getTime();
}

function nextChicagoMidnight(now = new Date()) {
    const parts = chicagoParts(now);
    const nextDay = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + 1));
    const wallAsUtc = Date.UTC(
        nextDay.getUTCFullYear(),
        nextDay.getUTCMonth(),
        nextDay.getUTCDate(),
        0,
        0,
        0
    );
    let utc = wallAsUtc - chicagoOffsetMs(new Date(wallAsUtc));
    const adjusted = wallAsUtc - chicagoOffsetMs(new Date(utc));
    if (adjusted !== utc) utc = adjusted;
    return new Date(utc).toISOString();
}

module.exports = {
    chicagoDateString,
    nextChicagoMidnight,
};
