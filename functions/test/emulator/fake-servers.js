const http = require("http");

function readBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        req.on("data", (chunk) => chunks.push(chunk));
        req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
        req.on("error", reject);
    });
}

function listen(server) {
    return new Promise((resolve) => {
        server.listen(0, "127.0.0.1", () => {
            const { port } = server.address();
            resolve(`http://127.0.0.1:${port}`);
        });
    });
}

function startFakeServers() {
    let openaiMode = "ok";
    const openaiRequests = [];
    let rawgMode = "ok";
    const rawgPages = [];

    const openai = http.createServer(async (req, res) => {
        const body = await readBody(req);
        const path = new URL(req.url, "http://127.0.0.1").pathname;

        if (req.method === "POST" && path === "/__test/mode") {
            openaiMode = JSON.parse(body).mode;
            res.writeHead(204);
            res.end();
            return;
        }
        if (req.method === "POST" && path === "/__test/reset") {
            openaiRequests.length = 0;
            openaiMode = "ok";
            res.writeHead(204);
            res.end();
            return;
        }
        if (req.method === "GET" && path === "/__test/requests") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify(openaiRequests));
            return;
        }

        let input = null;
        try {
            input = JSON.parse(body).input || null;
        } catch {
            input = null;
        }
        openaiRequests.push({ path, input });

        if (openaiMode === "fail") {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({
                error: { message: "forced failure", type: "invalid_request_error", code: "invalid_request" },
            }));
            return;
        }

        const output = {
            summary: "These match the favorites.",
            recommendations: Array.from({ length: 8 }, (_, index) => ({
                index,
                reason: `reason ${index}`,
            })),
        };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
            id: "resp_test",
            status: "completed",
            output_text: JSON.stringify(output),
            output: [],
        }));
    });

    const rawg = http.createServer(async (req, res) => {
        const body = await readBody(req);
        const url = new URL(req.url, "http://127.0.0.1");

        if (req.method === "POST" && url.pathname === "/__test/mode") {
            rawgMode = JSON.parse(body).mode;
            rawgPages.length = 0;
            res.writeHead(204);
            res.end();
            return;
        }
        if (req.method === "GET" && url.pathname === "/__test/state") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ mode: rawgMode, pages: rawgPages.slice() }));
            return;
        }

        const page = Number(url.searchParams.get("page") || "1");
        rawgPages.push(page);

        if (rawgMode === "401") {
            res.writeHead(401, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "unauthorized" }));
            return;
        }

        let count = 40;
        if (rawgMode === "few") {
            if (page === 1) count = 40;
            else if (page === 2) count = 10;
            else count = 0;
        }

        const results = Array.from({ length: count }, (_, index) => ({
            id: page * 1000 + index + 1,
            slug: `game-${page}-${index}`,
            name: `Rawg Game ${page}-${index}`,
            description: "drop me",
            background_image: null,
            rating: 4,
            metacritic: null,
            released: "2020-01-01",
            added: 10,
            genres: [],
            publishers: [],
            parent_platforms: [],
            tags: [],
        }));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ results }));
    });

    return Promise.all([listen(openai), listen(rawg)]).then(([openaiUrl, rawgUrl]) => ({
        openaiUrl,
        rawgUrl,
        close() {
            openai.close();
            rawg.close();
        },
    }));
}

module.exports = { startFakeServers };
