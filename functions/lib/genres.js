const MAX_TOP_GENRES = 3;
const MAX_GENRE_LENGTH = 50;
const MIN_POOL = 8;
const POOL_CAP = 80;

function normalizeTopGenres(topGenres) {
    if (!Array.isArray(topGenres)) return [];

    const seen = new Set();
    const capped = [];

    for (const item of topGenres) {
        if (capped.length >= MAX_TOP_GENRES) break;
        if (typeof item !== "string") continue;

        const name = item.trim().slice(0, MAX_GENRE_LENGTH);
        if (!name) continue;

        const key = name.toLowerCase();
        if (seen.has(key)) continue;

        seen.add(key);
        capped.push(name);
    }

    return capped;
}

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

function genreName(genre) {
    return String(genre && genre.name ? genre.name : "").trim().toLowerCase();
}

function filterByClientGenres(candidates, topGenres) {
    const wanted = new Set(topGenres.map((name) => name.toLowerCase()));
    return candidates.filter((game) =>
        (game.genres || []).some((genre) => wanted.has(genreName(genre)))
    );
}

function withoutFavoriteNames(games, favorites) {
    const favoritesLower = favorites.map((name) => name.toLowerCase());
    return games.filter(
        (game) => !favoritesLower.includes((game.name || "").toLowerCase())
    );
}

function capPool(pool) {
    if (pool.length <= POOL_CAP) return pool;

    return pool
        .map((game, index) => ({ game, index }))
        .sort((a, b) => {
            const addedA = Number(a.game && a.game.added);
            const addedB = Number(b.game && b.game.added);
            const scoreA = Number.isFinite(addedA) ? addedA : Number.NEGATIVE_INFINITY;
            const scoreB = Number.isFinite(addedB) ? addedB : Number.NEGATIVE_INFINITY;
            if (scoreB !== scoreA) return scoreB - scoreA;
            return a.index - b.index;
        })
        .slice(0, POOL_CAP)
        .map((entry) => entry.game);
}

function nameGenrePool(candidates, favorites) {
    const genreFiltered = filterByGenre(candidates, favorites);
    let pool = withoutFavoriteNames(genreFiltered, favorites);
    if (pool.length < MIN_POOL) pool = genreFiltered;
    if (pool.length < MIN_POOL) pool = candidates;

    const genreSource = pool !== candidates && genreFiltered !== candidates ? "names" : "none";
    return { pool, genreSource };
}

function selectCandidatePool(candidates, favorites, topGenres) {
    const genres = normalizeTopGenres(topGenres);
    if (genres.length > 0) {
        const matched = filterByClientGenres(candidates, genres);
        const withoutFavorites = withoutFavoriteNames(matched, favorites);
        if (withoutFavorites.length >= MIN_POOL) {
            const pool = capPool(withoutFavorites);
            return { pool, genreSource: "client" };
        }
    }

    const named = nameGenrePool(candidates, favorites);
    return { pool: capPool(named.pool), genreSource: named.genreSource };
}

module.exports = {
    MAX_TOP_GENRES,
    MAX_GENRE_LENGTH,
    POOL_CAP,
    normalizeTopGenres,
    filterByGenre,
    selectCandidatePool,
};
