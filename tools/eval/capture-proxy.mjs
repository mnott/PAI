// Launcher: the proxy is TypeScript (it imports the router's stream loop detector), so run it through tsx.
//   LISTEN_PORT=8045 UP_PORT=8035 CAP_DIR=<dir> node tools/eval/capture-proxy.mjs      |      node tools/eval/capture-proxy.mjs --summary <dir>
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../..");
const child = spawn(join(root, "node_modules/.bin/tsx"), [join(here, "capture-proxy.ts"), ...process.argv.slice(2)], { stdio: "inherit", cwd: root });
for (const s of ["SIGTERM", "SIGINT"]) process.on(s, () => child.kill(s));
child.on("exit", (code) => process.exit(code ?? 0));
