import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import test from "node:test";
const source = readFileSync(new URL("./diagnostics/portalApertureCulling.js", import.meta.url), "utf8");
const xyz = (x, y, z) => ({ x, y, z });
function setup(l = xyz(-.04, 0, 2), r = xyz(.04, 0, 2), inside = false) {
    const c = runInNewContext(source + "\ncreatePortalApertureCull()");
    c.update(xyz(0,0,0), xyz(1,0,0), xyz(0,0,1), .5, 1, l, r, inside);
    return c;
}
test("conservative stereo union keeps a box visible to only one eye and a box crossing the side", () => {
    const c = setup();
    assert.equal(c.outside(xyz(1.03, 0, -2), xyz(1.035, .1, -2)), false);
    assert.equal(c.outside(xyz(1.06, 0, -2), xyz(1.1, .1, -2)), true);
    assert.equal(c.outside(xyz(-8, -5, -3), xyz(8, 5, -1)), false);
    assert.equal(c.outside(xyz(-.2, 3, -2), xyz(.2, 4, -2)), true);
});
test("near-plane crossing, unavailable tracking and inside always fall back", () => {
    for (const c of [setup(xyz(0,0,.2)), setup(null), setup(undefined,undefined,true)]) {
        assert.equal(c.outside(xyz(30,30,-3), xyz(31,31,-2)), false);
    }
});
test("a stationary box becomes visible when the viewer changes sides", () => {
    const c = setup(xyz(0,0,-2), xyz(0,0,-2));
    assert.equal(c.outside(xyz(-.2,0,3), xyz(.2,.1,4)), false);
    assert.equal(c.outside(xyz(4,0,3), xyz(5,.1,4)), true);
});
