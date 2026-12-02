import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const [compare, stereo] = vm.runInNewContext(readFileSync(new URL("./diagnostics/portalOpaqueGeometryReplay.js", import.meta.url), "utf8") + "\n[compareOpaquePortalReplay, compareOpaquePortalEyes]");
const stock = [Float32Array.of(0, 2), Float32Array.of(0, 0, 0, 0, 0, 1, 0, 1)];
test("equal output only qualifies an executed bundle", () => {
    assert.equal(compare(1, stock, stock).pass, true);
    assert.equal(compare(0, stock, stock).pass, false);
});
test("depth and normals must both be nonempty, finite and equal", () => {
    for (const index of [0, 1]) {
        const candidate = stock.map(a => a.slice());
        candidate[index][0] = 0.01;
        assert.equal(compare(1, stock, candidate).pass, false);
        candidate[index][0] = NaN;
        assert.equal(compare(1, candidate, candidate).pass, false);
        candidate[index].fill(0);
        assert.equal(compare(1, candidate, candidate).pass, false);
    }
    assert.throws(() => compare(1, [], []), /Missing/);
    assert.throws(() => compare(1, stock, [stock[0], stock[0]]), /layout/);
});

test("stereo requires two independently successful eyes and different silhouettes", () => {
    const l = new Float32Array(128), r = new Float32Array(128);
    l.fill(1, 0, 56);
    r.fill(1, 56, 112);
    assert.equal(stereo(l, r, [true, true]).silhouetteDisparity, 112);
    assert.equal(stereo(l, r, [true, true]).pass, true);
    assert.equal(stereo(l, l.slice(), [true, true]).pass, false);
    assert.equal(stereo(l, r, [false, true]).pass, false);
    assert.equal(stereo(l, r, [true]).pass, false);
    assert.throws(() => stereo(l, r.subarray(1), [true, true]), /dimensions/);
});
