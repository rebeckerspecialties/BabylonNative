import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

test("the launch preset is explicit, and only first-generation Quest defaults to the geometry control", t => {
    const dir = mkdtempSync(join(tmpdir(), "portal-launch-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, "adb"), '#!/bin/sh\nif [ "$4" = getprop ]; then printf "%s\\r\\n" "$MODEL"; else printf "%s\\n" "$@"; fi\n', { mode: 0o755 });
    writeFileSync(join(dir, "xcrun"), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
    const run = (model, ...args) => spawnSync("sh", [fileURLToPath(new URL("./runPortalAr.sh", import.meta.url)), ...args], {
        encoding: "utf8", env: { ...process.env, MODEL: model, PATH: dir + ":" + process.env.PATH },
    });
    const quest = run("monterey", "adb:test");
    assert.equal(quest.status, 0);
    assert.match(quest.stderr, /gt-vbao-geometry/);
    assert.match(quest.stdout, /native_xr_babylon_portal_demo\.js/);
    assert.match(quest.stdout, /gtvbao_cosine_validation/);
    assert.match(quest.stdout, /contact_strength\.js app:\/\/\/Scripts\/native_xr_portal_gtvbao_cosine_validation/);
    assert.doesNotMatch(quest.stdout, /profile_prepass/);
    for (const result of [run("monterey", "adb:test", "gt-vbao"), run("other", "adb:test"), run("", "ios-udid")]) {
        assert.equal(result.status, 0);
        assert.match(result.stdout, /native_xr_portal_gtvbao_cosine_validation/);
        assert.match(result.stdout, /native_xr_portal_profile_prepass/);
    }
    for (const model of ["monterey", "sparrow"]) {
        const prepass = run(model, "adb:test", "gt-vbao").stdout;
        const geometry = run(model, "adb:test", "gt-vbao-geometry").stdout;
        assert.match(geometry, /contact_strength/);
        assert.equal(prepass.replace("app:///Scripts/native_xr_portal_profile_prepass.js ", ""), geometry);
    }
    assert.doesNotMatch(run("", "ios-udid").stdout, /contact_strength/);
    const pico2x = spawnSync("sh", [fileURLToPath(new URL("./runPortalAr.sh", import.meta.url)), "adb:test", "gt-vbao"], {
        encoding: "utf8", env: { ...process.env, MODEL: "sparrow", PATH: dir + ":" + process.env.PATH, XR_PORTAL_NATIVE_MSAA2: "true" },
    });
    assert.equal(pico2x.status, 0);
    assert.match(pico2x.stdout, /--ez\nportalNative2x\ntrue\n/);
    assert.doesNotMatch(run("monterey", "adb:test", "ssao2-geometry").stdout, /contact_strength/);
    assert.match(run("monterey", "adb:test", "ssao2").stdout, /native_xr_portal_profile_prepass/);
    assert.equal(run("monterey", "adb:test", "invalid").status, 2);
    const temporal = run("monterey", "adb:test", "gt-vbao-temporal");
    assert.equal(temporal.status, 0);
    assert.match(temporal.stdout, /contact_strength\.js .*native_xr_portal_temporal_ao\.js app:\/\/\/Scripts\/native_xr_babylon_portal_demo/);
    assert.doesNotMatch(quest.stdout, /temporal_ao/);
    assert.equal(run("other", "adb:test", "gt-vbao-temporal").status, 2);
    assert.equal(run("", "ios-udid", "gt-vbao-temporal").status, 2);
    const baked = run("unused", "print:quest1");
    assert.equal(baked.status, 0);
    assert.match(baked.stdout, /^--xr-only /);
    assert.doesNotMatch(run("", "ios-udid").stdout, /--xr-only/);
    assert.ok(run("monterey", "adb:test").stdout.includes("'" + baked.stdout.trim() + "'"));
    const ios = run("", "print:ios");
    assert.equal(ios.status, 0);
    assert.deepEqual(ios.stdout.trim().split(" "), run("", "ios-udid").stdout.split("\n").filter(line => line.startsWith("app:///")));
});

test("the Home-screen entry uses the exact script bytes in launch order and fails closed if one is absent", t => {
    const dir = mkdtempSync(join(tmpdir(), "portal-home-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const app = join(dir, "Playground.app"), scripts = join(app, "Scripts");
    mkdirSync(scripts, { recursive: true });
    const preset = spawnSync("sh", [fileURLToPath(new URL("./runPortalAr.sh", import.meta.url)), "print:ios"], { encoding: "utf8" });
    const names = preset.stdout.trim().split(" ").map(url => url.split("/").pop());
    const entry = join(scripts, "webgpu_smoke.js");
    const build = () => spawnSync(process.execPath, [fileURLToPath(new URL("./stageIosPortalEntry.mjs", import.meta.url)), app]);
    writeFileSync(entry, "original");
    for (const name of names.slice(0, -1)) writeFileSync(join(scripts, name), "// " + name);
    assert.notEqual(build().status, 0);
    assert.equal(readFileSync(entry, "utf8"), "original");
    writeFileSync(join(scripts, names.at(-1)), "// " + names.at(-1));
    assert.equal(build().status, 0);
    assert.equal(readFileSync(entry, "utf8"), names.map(name => "// " + name + "\n;\n").join(""));
});
