// Run on a staged Release .app, before signing. The iOS Playground loads
// webgpu_smoke.js then playground_runner.js when launched from the Home screen.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const [app] = process.argv.slice(2);
if (!app || !app.endsWith(".app") || process.argv.length !== 3) throw new Error("Usage: node stageIosPortalEntry.mjs <staged Playground.app>");
const scripts = join(app, "Scripts");
const launch = fileURLToPath(new URL("./runPortalAr.sh", import.meta.url));
const urls = execFileSync("sh", [launch, "print:ios"], { encoding: "utf8" }).trim().split(/\s+/);
const pieces = [];
for (const url of urls) {
    const name = /^app:\/\/\/Scripts\/([\w.-]+\.js)$/.exec(url)?.[1];
    if (!name) throw new Error("Unexpected portal entry: " + url);
    const bytes = readFileSync(join(scripts, name));
    pieces.push(bytes, Buffer.from("\n;\n"));
    console.log(createHash("sha256").update(bytes).digest("hex"), name);
}
writeFileSync(join(scripts, "webgpu_smoke.js"), Buffer.concat(pieces));
