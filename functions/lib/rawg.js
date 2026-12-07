const { FieldValue } = require("firebase-admin/firestore");

function serializeRawgGame(raw) {
    const list = (items, mapItem) => (Array.isArray(items) ? items.map(mapItem) : []);

    return {
        id: raw.id,
        slug: raw.slug ?? null,
        name: raw.name ?? null,
        background_image: raw.background_image ?? null,
        rating: raw.rating ?? null,
        metacritic: raw.metacritic ?? null,
        released: raw.released ?? null,
        added: raw.added ?? null,
        genres: list(raw.genres, (genre) => ({
            id: genre?.id ?? null,
            name: genre?.name ?? null,
        })),
        publishers: list(raw.publishers, (publisher) => ({
            id: publisher?.id ?? null,
            name: publisher?.name ?? null,
        })),
        parent_platforms: list(raw.parent_platforms, (entry) => ({
            platform: {
                id: entry?.platform?.id ?? null,
                name: entry?.platform?.name ?? null,
                slug: entry?.platform?.slug ?? null,
            },
        })),
        tags: list(raw.tags, (tag) => ({
            id: tag?.id ?? null,
            name: tag?.name ?? null,
            slug: tag?.slug ?? null,
        })),
        updatedAt: FieldValue.serverTimestamp(),
        batchMonth: new Date().toISOString().slice(0, 7),
    };
}

function rawgError(page, detail) {
    const err = new Error(`rawg_failed ${detail} page=${page}`);
    err.rawgDetail = detail;
    err.rawgPage = page;
    return err;
}

// Classify from error names only. Messages and URLs can contain the API key.
function rawgTransportDetail(err) {
    let current = err;
    for (let depth = 0; current && depth < 4; depth += 1) {
        const name = String(current.name || "");
        const code = String(current.code || "");
        if (/timeout|abort/i.test(name) || /timeout|abort/i.test(code)) {
            return "timeout";
        }
        current = current.cause;
    }
    return "network";
}

function rawgGamesUrl(apiKey, page, pageSize, ordering, base = "https://api.rawg.io") {
    const url = new URL(`${String(base).replace(/\/+$/, "")}/api/games`);
    url.searchParams.set("key", apiKey);
    url.searchParams.set("page", String(page));
    url.searchParams.set("page_size", String(pageSize));
    url.searchParams.set("ordering", ordering);
    return url;
}

module.exports = {
    serializeRawgGame,
    rawgError,
    rawgTransportDetail,
    rawgGamesUrl,
};
