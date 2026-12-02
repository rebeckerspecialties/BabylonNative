import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("./diagnostics/portalStereoAperture.js", import.meta.url), "utf8");
const hidden = vm.runInNewContext(source + "\nhiddenByPortalMask");
const point = (x, y, z) => ({ x, y, z });
const radius = point(0.01, 0.01, 0.01);
test("keeps one-eye slivers and boxes crossing the mask or touching the padded aperture", () => {
    const left = point(-0.032, 1, 0), right = point(0.032, 1, 0);
    assert.equal(hidden(left, point(1.31, -1, 0), radius), false);
    assert.equal(hidden(right, point(1.31, -1, 0), radius), true);
    for (const p of [point(0, -3, 0), point(5, 1, 0), point(5, 0, 0), point(250, -2, 0)]) {
        assert.equal(hidden(left, p, radius), false);
    }
    assert.equal(hidden(point(0, 0.1, 0), point(50, -2, 0), radius), false);
    assert.equal(hidden(point(NaN, 1, 0), point(5, -3, 0), radius), false);
});

test("every rejected box projects wholly outside one side and inside the finite mask", () => {
    let state = 42532, culled = 0;
    const random = () => ((state = (Math.imul(1664525, state) + 1013904223) >>> 0) / 4294967296);
    for (let i = 0; i < 10000; i++) {
        const eye = point(random()*8-4, random()*8-4, random()*8-4);
        const c = point(random()*14-7, random()*14-7, random()*14-7);
        const r = point(random()*2, random()*2, random()*2);
        if (!hidden(eye, c, r)) continue;
        culled++;
        const x = [], z = [];
        for (const dx of [-r.x, r.x]) for (const dy of [-r.y, r.y]) for (const dz of [-r.z, r.z]) {
            const t = eye.y / (eye.y-c.y-dy);
            assert.ok(t > 0 && t < 1);
            x.push(eye.x + t * (c.x+dx-eye.x));
            z.push(eye.z + t * (c.z+dz-eye.z));
        }
        assert.ok(Math.max(...x) < -0.65 || Math.min(...x) > 0.65 || Math.max(...z) < -1.15 || Math.min(...z) > 1.15);
        assert.ok(x.concat(z).every(v => Math.abs(v) < 250));
    }
    assert.ok(culled > 1000);
});
