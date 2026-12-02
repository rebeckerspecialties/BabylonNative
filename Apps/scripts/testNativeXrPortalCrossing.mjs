import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";

const require = createRequire(new URL("../package.json", import.meta.url));
const context = vm.createContext({ BABYLON: require("babylonjs") });
vm.runInContext(readFileSync(new URL("../Playground/Scripts/native_xr_babylon_portal_demo.js", import.meta.url), "utf8"), context);
const tracker = () => context.createPortalCrossingTracker(0.62, 1.08, 0.05);
const p = (z, x = 0, y = 0) => ({ x, y, z });

test("a Babylon camera with a retained or emulated position is not a tracked head", () => {
    const { TRACKING, TRACKING_LOST, NOT_TRACKING } = context.BABYLON.WebXRTrackingState;
    const position = p(1), globalPosition = p(2);
    for (const trackingState of [TRACKING_LOST, NOT_TRACKING]) {
        assert.equal(context.trackedPortalHeadPosition({ trackingState, position, globalPosition }), null);
    }
    assert.equal(context.trackedPortalHeadPosition(null), null);
    assert.equal(context.trackedPortalHeadPosition({ trackingState: TRACKING, position, globalPosition }), globalPosition);
});

for (const hz of [12, 36, 60, 72, 120]) {
    for (const sign of [-1, 1]) {
        test(`walk through and back at 1 m/s, ${hz} Hz, front sign ${sign}`, () => {
            const path = tracker();
            let transitions = 0;
            for (let i = 0; i <= 2 * hz; ++i) {
                const z = Math.abs(hz - i) / hz - 0.5;
                const previous = path.inside;
                path.update(p(sign * z));
                transitions += Number(previous !== path.inside);
                if (z > 0.05) assert.equal(path.inside, false);
                if (z < -0.05) assert.equal(path.inside, true);
            }
            assert.equal(transitions, 2);
        });
    }
}

test("the intersection, not the end of a long step, must be in the doorway", () => {
    for (const axis of ["x", "y"]) {
        const sample = (z, offset) => ({ ...p(z), [axis]: offset });
        const through = tracker(), around = tracker();
        through.update(sample(0.1, 0));
        assert.equal(through.update(sample(-1, 2)), true);
        around.update(sample(0.1, 2));
        assert.equal(around.update(sample(-1, 0)), false);
        assert.equal(around.update(p(-2)), false);
    }
});

test("jitter that returns to the front does not commit a crossing", () => {
    const path = tracker();
    for (const z of [0.3, 0, -0.03, 0.02, -0.04, 0.1]) assert.equal(path.update(p(z)), false);
    for (const z of [0.04, -0.01, -0.03, -0.049]) assert.equal(path.update(p(z)), false);
    assert.equal(path.update(p(-0.051)), true);
    for (const z of [0.03, 0, -0.04, -0.2]) assert.equal(path.update(p(z)), true);
});

test("walking along the plane and leaving through the wall does not enter", () => {
    const path = tracker();
    for (const sample of [p(0.1), p(0), p(0, 2), p(-0.03, 2), p(-0.2)]) assert.equal(path.update(sample), false);
});

test("the most recent crossing inside the dead band determines where the path went", () => {
    const path = tracker();
    for (const sample of [p(0.1), p(-0.01), p(0.01, 2), p(-0.01, 2), p(-0.1)]) assert.equal(path.update(sample), false);
    assert.equal(path.update(p(0.2)), false);
    assert.equal(path.update(p(-0.2)), true);
});

test("missing or invalid poses break the segment and retain the last confirmed state", () => {
    for (const missing of [null, p(NaN), p(0, Infinity)]) {
        const path = tracker();
        path.update(p(0.2));
        path.update(p(-0.02));
        assert.equal(path.update(missing), false);
        assert.equal(path.update(p(-0.2)), false);
        path.update(p(0.2));
        assert.equal(path.update(p(-0.2)), true);
        path.update(missing);
        assert.equal(path.update(p(0.2)), true);
    }
});
