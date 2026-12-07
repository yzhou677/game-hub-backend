const MAX_FAVORITES = 50;
const MAX_FAVORITE_LENGTH = 100;

function normalizeFavorites(favorites) {
    const seen = new Set();
    const capped = [];

    for (const favorite of favorites) {
        if (capped.length >= MAX_FAVORITES) break;

        const name = String(favorite ?? "").trim().slice(0, MAX_FAVORITE_LENGTH);
        if (!name) continue;

        const key = name.toLowerCase();
        if (seen.has(key)) continue;

        seen.add(key);
        capped.push(name);
    }

    return capped;
}

function favoriteChangeRatio(oldFavorites, newFavorites) {
    const oldSet = new Set(oldFavorites.map((name) => String(name).toLowerCase()));
    const newSet = new Set(newFavorites.map((name) => String(name).toLowerCase()));
    let added = 0;
    let removed = 0;

    for (const name of newSet) {
        if (!oldSet.has(name)) added += 1;
    }
    for (const name of oldSet) {
        if (!newSet.has(name)) removed += 1;
    }

    const denominator = Math.max(oldFavorites.length, newFavorites.length);
    if (denominator === 0) return 1;
    return (added + removed) / denominator;
}

function withoutCurrentFavorites(recommendations, favorites) {
    const favoriteNames = new Set(favorites.map((f) => f.toLowerCase()));

    return (recommendations || []).filter((game) => {
        const name = String(game && game.name ? game.name : "").trim().toLowerCase();
        if (!name) return true;
        return !favoriteNames.has(name);
    });
}

module.exports = {
    MAX_FAVORITES,
    MAX_FAVORITE_LENGTH,
    normalizeFavorites,
    favoriteChangeRatio,
    withoutCurrentFavorites,
};
