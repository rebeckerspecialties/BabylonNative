import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(new URL("../package.json", import.meta.url));
const BABYLON = require("babylonjs");
const assets = new URL("../Playground/Scripts/native_xr_portal_assets/", import.meta.url);
const emitters = [488, 489].map(id => JSON.parse(readFileSync(new URL(`native_xr_portal_particle_${id}.json`, assets))));

test("portal particle pools cover the full authored emission envelope", () => {
    for (const spec of emitters) {
        assert.equal(spec.manualEmitCount, -1);
        assert.ok(!spec.emitRateGradients?.length && !spec.animations?.length);
        const live = Math.ceil(spec.emitRate * spec.maxLifeTime);
        assert.ok(spec.capacity >= live);
        assert.ok(spec.capacity <= 256);
    }
});

test("both portal emitters resolve the original flare to one cached texture", () => {
    const engine = new BABYLON.NullEngine();
    try {
        const scene = new BABYLON.Scene(engine);
        const [top, side] = emitters.map(spec => {
            const bytes = readFileSync(new URL(spec.texture.name, assets));
            assert.equal(createHash("sha256").update(bytes).digest("hex"), "ab36346bebef9b15c54e26f4b0a64b8b46aa501f4e489e08f38d57d170ca16f8");
            return BABYLON.Texture.Parse(spec.texture, scene, "app:///Scripts/");
        });
        assert.equal(top.url, "app:///Scripts/native_xr_portal_particle_flare.png");
        assert.equal(side.url, top.url);
        assert.ok(top.getInternalTexture());
        assert.equal(side.getInternalTexture(), top.getInternalTexture());
    } finally {
        engine.dispose();
    }
});
