import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";

const require = createRequire(new URL("../package.json", import.meta.url));
const BABYLON = require("babylonjs");
const assets = new URL("../Playground/Scripts/native_xr_portal_assets/", import.meta.url);
const emitters = [488, 489].map(id => JSON.parse(readFileSync(new URL(`native_xr_portal_particle_${id}.json`, assets))));
const ctx = vm.createContext({ __nativePlaygroundRequiredFeatures: ["timestamp-query", "texture-compression-astc"] });
vm.runInContext(readFileSync(new URL("../Playground/Scripts/native_xr_babylon_portal_demo.js", import.meta.url), "utf8"), ctx);
test("portal startup requests compression without duplicating or losing an existing feature", () => {
    assert.deepEqual(Array.from(ctx.__nativePlaygroundRequiredFeatures), ["timestamp-query", "texture-compression-astc"]);
    const fresh = vm.createContext({});
    vm.runInContext(readFileSync(new URL("../Playground/Scripts/native_xr_babylon_portal_demo.js", import.meta.url), "utf8"), fresh);
    assert.deepEqual(Array.from(fresh.__nativePlaygroundRequiredFeatures), ["texture-compression-astc"]);
});

test("only the authored WebGPU flare selects ASTC, leaving CPU fallback and sampler settings intact", () => {
    const spec = emitters[0];
    for (const [webgpu, astc] of [[false, false], [false, true], [true, false], [true, true]]) {
        const engine = { isWebGPU: webgpu, getCaps: () => ({ astc }) };
        const chosen = ctx.portalParticleDefinition(spec, engine, BABYLON.ParticleSystem.BLENDMODE_STANDARD);
        assert.equal(chosen.texture.name, "native_xr_portal_particle_coverage." + (webgpu && astc ? "ktx" : "png"));
        assert.equal(chosen.texture.hasAlpha,true);
        assert.equal(chosen.blendMode,BABYLON.ParticleSystem.BLENDMODE_STANDARD);
        assert.ok(chosen.minEmitPower > 0);
        assert.deepEqual({...chosen.texture, name:spec.texture.name, hasAlpha:spec.texture.hasAlpha},spec.texture);
        const other = {texture:{name:"another.png"}};
        assert.equal(ctx.portalParticleDefinition(other,engine,1),other);
    }
});

test("the 64-sprite envelope retains the authored colors, peaks between the two accepted controls and dies transparent", () => {
    for (const spec of emitters) {
        const source = JSON.stringify(spec);
        const result = ctx.portalParticleDefinition(spec, { isWebGPU: false }, 1);
        assert.equal(result.isLocal, spec.emitterId === "pilar3");
        for (const [i, stop] of spec.colorGradients.entries()) {
            for (const key of ["color1", "color2"]) {
                const color = Array.from(result.colorGradients[i ? 2 : 0][key]);
                assert.deepEqual(color.slice(0, 3), stop[key].slice(0, 3));
                if (!i) assert.ok(color[3] > 0.18 && color[3] < 0.20);
                else assert.equal(color[3], 0);
                assert.ok(result.colorGradients[1][key][3] > 0.18);
            }
        }
        assert.equal(result.sizeGradients.at(-1).factor1, 0);
        assert.equal(result.sizeGradients.at(-1).factor2, 0);
        assert.equal(JSON.stringify(spec), source);
    }
});

test("the linear ASTC flare has every mip through 1x1 with no trailing or missing blocks", () => {
    const bytes = readFileSync(new URL("native_xr_portal_particle_coverage.ktx", assets));
    assert.equal(bytes.readUInt32LE(28), 0x93b0);
    assert.deepEqual([36, 40, 52, 56].map(i => bytes.readUInt32LE(i)), [512, 492, 1, 10]);
    let offset = 64 + bytes.readUInt32LE(60);
    for (let mip = 0; mip < 10; ++mip) {
        const n = Math.ceil(Math.max(1, 512 >> mip) / 4) * Math.ceil(Math.max(1, 492 >> mip) / 4) * 16;
        assert.equal(bytes.readUInt32LE(offset), n);
        offset += 4 + n;
    }
    assert.equal(offset, bytes.length);
});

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
