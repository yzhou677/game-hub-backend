const { spawn } = require("child_process");
const path = require("path");
const { startFakeServers } = require("./fake-servers");

const root = path.resolve(__dirname, "../../..");
const project = "gamehub-ai-8002f";
const firebaseJs = "C:\\Users\\runze\\AppData\\Roaming\\npm\\node_modules\\firebase-tools\\lib\\bin\\firebase.js";

function emulatorEnv(fake) {
    const env = { ...process.env };
    delete env.VSCODE_CWD;
    env.JAVA_HOME = "C:\\Program Files\\Java\\jdk-17";
    const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") || "PATH";
    env[pathKey] = `C:\\nvm4w\\nodejs;${env.JAVA_HOME}\\bin;${env[pathKey] || ""}`;
    env.OPENAI_BASE_URL = `${fake.openaiUrl}/v1`;
    env.RAWG_API_BASE = fake.rawgUrl;
    env.FAKE_OPENAI_URL = fake.openaiUrl;
    env.FAKE_RAWG_URL = fake.rawgUrl;
    return env;
}

async function main() {
    const fake = await startFakeServers();
    let code = 1;
    try {
        const child = spawn(process.execPath, [
            firebaseJs,
            "emulators:exec",
            "--only",
            "auth,functions,firestore,pubsub",
            "--project",
            project,
            "node --test functions/test/emulator/api.test.js",
        ], {
            cwd: root,
            env: emulatorEnv(fake),
            stdio: "inherit",
            windowsHide: true,
        });
        code = await new Promise((resolve, reject) => {
            child.on("error", reject);
            child.on("exit", (exitCode) => resolve(exitCode == null ? 1 : exitCode));
        });
    } finally {
        fake.close();
    }
    process.exit(code);
}

main().catch((err) => {
    console.error(err && err.message ? err.message : err);
    process.exit(1);
});
