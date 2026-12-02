import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const compare = vm.runInNewContext(readFileSync(new URL("./diagnostics/portalStereoGeometryPixels.js", import.meta.url), "utf8") + "\ncomparePortalStereoGeometry");
for (const channels of [1, 4]) {
    test(`requires finite, identically rendered, distinct eye silhouettes (${channels} channels)`, () => {
        const pixels = 256, plane = pixels * channels;
        const ref = new Uint16Array(2 * plane);
        ref.fill(0x3c00, 0, 64 * channels);
        ref.fill(0x3c00, plane + 64 * channels, plane + 128 * channels);
        const check = (a, b = a) => compare(a, b, pixels, channels).pass;
        assert.equal(check(ref, ref.slice()), true);
        const oneEye = ref.slice();
        oneEye.fill(0, plane);
        assert.equal(check(ref, oneEye), false);
        assert.equal(check(oneEye), false);
        const mono = ref.slice();
        mono.copyWithin(plane, 0, plane);
        assert.equal(check(mono), false);
        for (const invalid of [0x7c00, 0xfe00]) {
            const both = ref.slice();
            both[plane + 2] = invalid;
            assert.equal(check(both), false);
        }
        assert.throws(() => check(ref.subarray(1)), /layout/);
    });
}
