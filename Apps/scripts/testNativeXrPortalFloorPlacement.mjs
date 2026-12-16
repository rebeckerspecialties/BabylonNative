import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";

const require = createRequire(new URL("../package.json", import.meta.url));
const BABYLON = require("babylonjs");
const source = readFileSync(new URL("../Playground/Scripts/native_xr_babylon_portal_demo.js", import.meta.url), "utf8");
const context = vm.createContext({ BABYLON });
vm.runInContext(source, context);
const findFloor = context.findNativeArPortalFloorForPosition;
test("AR prefers an advertised 60 Hz without requiring rate selection for placement", async () => {
    const requests = [], errors = [];
    const update = rate => { requests.push(rate); };
    for (const rates of [null, new Float32Array(), new Float32Array([72]), new Float32Array([60, 72])]) {
        await context.preferPortalArFrameRate({ frameRate: 72, supportedFrameRates: rates, updateTargetFrameRate: update }, e => errors.push(e));
    }
    await context.preferPortalArFrameRate({ frameRate: 60, supportedFrameRates: [60], updateTargetFrameRate: update }, e => errors.push(e));
    await context.preferPortalArFrameRate({ frameRate: 72, supportedFrameRates: [60] }, e => errors.push(e));
    assert.deepEqual(requests, [60]);
    assert.deepEqual(errors, []);
    await context.preferPortalArFrameRate({ supportedFrameRates: [60], async updateTargetFrameRate() { throw Error("session ended"); } }, e => errors.push(e));
    assert.match(errors[0], /session ended/);
});
const point = (x, y, z) => new BABYLON.Vector3(x, y, z);
const pose = (matrix) => ({ transform: { matrix: matrix.asArray() } });
const downwardAim = pose(BABYLON.Matrix.RotationX(-Math.PI / 4).multiply(BABYLON.Matrix.Translation(0, 1, 0)));

test("controller selection uses the reference floor, not a head or eye position", () => {
    const floor = pose(BABYLON.Matrix.Translation(3, -1.5, 4));
    for (const rightHanded of [true, false]) {
        const hit = context.portalReferenceFloorPoint(downwardAim, floor, rightHanded);
        assert.ok(hit.equalsWithEpsilon(point(3, -1.5, rightHanded ? 3 : -3), 1e-5));
    }
});

test("a level viewer can place ahead on the calibrated floor; a parallel controller ray cannot", () => {
    const floor = pose(BABYLON.Matrix.Translation(2, -0.75, 3));
    const viewer = pose(BABYLON.Matrix.Translation(0, 1.2, 0));
    assert.ok(context.portalReferenceFloorPoint(viewer, floor, true, true).equalsWithEpsilon(point(2, -0.75, 1.2)));
    assert.equal(context.portalReferenceFloorPoint(viewer, floor, true, false), null);
    assert.equal(context.portalReferenceFloorPoint(viewer, { ...floor, emulatedPosition: true }, true, true), null);
    assert.equal(context.portalReferenceFloorPoint({ ...viewer, emulatedPosition: true }, floor, true, true), null);
});

test("missing, emulated, parallel, upward and excessively distant rays do not place", () => {
    const floor = pose(BABYLON.Matrix.Identity());
    for (const aim of [null, { ...downwardAim, emulatedPosition: true }, floor,
        pose(BABYLON.Matrix.RotationX(0.6).multiply(BABYLON.Matrix.Translation(0, 1, 0))),
        pose(BABYLON.Matrix.RotationX(-0.01).multiply(BABYLON.Matrix.Translation(0, 1, 0)))]) {
        assert.equal(context.portalReferenceFloorPoint(aim, floor, true), null);
    }
    assert.equal(context.portalReferenceFloorPoint(downwardAim, null, true), null);
});

test("floor placement survives a native adapter that reuses its pose for both lookups", () => {
    const reused = { transform: { matrix: new Float32Array(16) } };
    const frame = { getPose(source) {
        reused.transform.matrix.set(source === "floor" ? BABYLON.Matrix.Translation(2, -1.5, 4).asArray() : downwardAim.transform.matrix);
        return reused;
    } };
    const hit = context.portalTrackedFloorPoint(frame, "aim", "floor", "local", true, { transform: { matrix: new Float32Array(16) } });
    assert.ok(hit.equalsWithEpsilon(point(2, -1.5, 3), 1e-5));
});
const plane = (points = [[-1, -1], [1, -1], [1, 1], [-1, 1]], transform = BABYLON.Matrix.Identity(), previous) =>
    context.updatePortalFloorFootprint(points.map(([x, z]) => point(x, 0, z)), transform, previous);

test("automatic reference-floor placement requires an uninterrupted stable aim from the same source", () => {
    const state = { source: null, origin: point(0, 0, 0), last: 0, since: 0 };
    const aim = (time, source = "controller", x = 0) =>
        context.updatePortalFloorAim(state, source, x === null ? null : point(x, 0, 1), time);
    assert.equal(aim(0), false);
    for (let t = 50; t <= 300; t += 50) assert.equal(aim(t), false);
    assert.equal(aim(350), true);
    assert.equal(aim(400, "viewer"), false);
    assert.equal(aim(460, "viewer", null), false);
    assert.equal(aim(500, "viewer"), false);
    assert.equal(aim(1000, "viewer"), false);
    for (let i = 1; i <= 12; ++i) assert.equal(aim(1000 + i * 50, "viewer", i * 0.01), false);
});

// XR poses are right-handed; Babylon's plane polygon is in the scene's handedness.
const trackedFloor = (space, rightHanded = true, corners = [[-1,-1],[1,-1],[1,1],[-1,1]]) => ({
    space, localPolygon: corners.map(([x,z]) => point(x, 0, rightHanded ? z : -z)),
});
function castBounded(aim, floors, rightHanded, out) {
    const scratch = {transform: {matrix: new Float32Array(16)}};
    return context.portalDetectedFloorPoint({ getPose(source, space) {
        assert.equal(space, "reference");
        const located = source === "ray" ? aim : source?.m ? pose(source) : source;
        if (!located || located.emulatedPosition) return located;
        scratch.transform.matrix.set(located.transform.matrix);
        return scratch;
    }}, "ray", "reference", floors, rightHanded, out);
}

test("a tracked ray chooses the first bounded floor along it in either handedness", () => {
    for (const rightHanded of [false, true]) {
        const sign = rightHanded ? -1 : 1;
        const floors = {
            outside: trackedFloor(BABYLON.Matrix.Translation(4, 0.75, -1), rightHanded),
            lower: trackedFloor(BABYLON.Matrix.Translation(0, -0.4, -1), rightHanded),
            0: trackedFloor(BABYLON.Matrix.Translation(0, 0, -1), rightHanded),
        };
        const out = { position: point(9, 9, 9) };
        assert.equal(castBounded(downwardAim, floors, rightHanded, out), out.position);
        assert.ok(out.position.equalsWithEpsilon(point(0, 0, sign), 1e-5));
        assert.equal(out.floorPlaneId, "0");
        delete floors[0];
        assert.ok(castBounded(downwardAim, floors, rightHanded, out).equalsWithEpsilon(point(0, -0.4, sign * 1.4), 1e-5));
        assert.equal(out.floorPlaneId, "lower");
        delete floors.lower;
        assert.equal(castBounded(downwardAim, floors, rightHanded, out), null);
        assert.equal(out.floorPlaneId, null);
    }
});

test("bounded rays intersect the tilted floor surface; missing poses, level rays and holes cannot place", () => {
    const out = { position: point(0, 0, 0) };
    const tilted = trackedFloor(BABYLON.Matrix.RotationX(0.1), true, [[-2,-2],[2,-2],[2,2],[-2,2]]);
    const hit = castBounded(downwardAim, { tilted }, true, out);
    assert.ok(hit && Math.abs(hit.y + Math.tan(0.1) * hit.z) < 1e-5);
    const flipped = trackedFloor(BABYLON.Matrix.RotationX(Math.PI));
    assert.ok(castBounded(downwardAim, { flipped }, true, out).equalsWithEpsilon(point(0, 0, -1)));
    for (const rightHanded of [true, false]) {
        const notch = trackedFloor(BABYLON.Matrix.Identity(), rightHanded, [[-2,-2],[0,0],[2,-2],[2,2],[-2,2]]);
        assert.equal(castBounded(downwardAim, { notch }, rightHanded, out), null);
    }
    for (const aim of [null, { ...downwardAim, emulatedPosition: true }, pose(BABYLON.Matrix.Translation(0, 1, 0))]) {
        assert.equal(castBounded(aim, { tilted }, true, out), null);
    }
    for (const y of [0.9, 1.2, -6.1]) {
        assert.equal(castBounded(downwardAim, { floor: trackedFloor(BABYLON.Matrix.Translation(0, y, 0)) }, true, out), null);
    }
    assert.equal(castBounded(downwardAim, { unavailable: trackedFloor({emulatedPosition: true}) }, true, out), null);
});

test("switching overlapping floor ids restarts dwell even at the same position", () => {
    const state = { source: null, origin: point(0, 0, 0), last: 0, since: 0 };
    const hit = point(0, 0, 1);
    for (let t = 0; t <= 300; t += 50) assert.equal(context.updatePortalFloorAim(state, "viewer", hit, t, "one"), false);
    for (let t = 350; t < 700; t += 50) assert.equal(context.updatePortalFloorAim(state, "viewer", hit, t, "two"), false);
    assert.equal(context.updatePortalFloorAim(state, "viewer", hit, 700, "two"), true);
});

test("a pose refinement without a polygon update moves the hit; a lost floor produces no hit", () => {
    const floors = { floor: trackedFloor("floorSpace") };
    const out = { position: point(0, 0, 0) };
    let floorPose = pose(BABYLON.Matrix.Identity());
    const frame = { getPose(space, base) {
        assert.equal(base, "local");
        return space === "ray" ? downwardAim : floorPose;
    }};
    const cast = () => context.portalDetectedFloorPoint(frame, "ray", "local", floors, true, out);
    assert.ok(cast().equalsWithEpsilon(point(0, 0, -1)));
    floorPose = pose(BABYLON.Matrix.Translation(0, 0.4, 0));
    assert.ok(cast().equalsWithEpsilon(point(0, 0.4, -0.6), 1e-5));
    floorPose = null;
    assert.equal(cast(), null);
    assert.equal(out.floorPlaneId, null);
});

test("hit-test matching uses this frame's plane pose even when the polygon hasn't changed", () => {
    for (const rightHanded of [false, true]) {
        const sign = rightHanded ? 1 : -1;
        const floor = plane();
        Object.assign(floor, { space: "plane", localPolygon: floor.polygon.map(p => p.clone()), hitMatrix: new BABYLON.Matrix() });
        const floors = { 0: floor };
        const scratch = new BABYLON.Matrix();
        let current = pose(BABYLON.Matrix.Translation(0, 0, 3));
        const frame = { getPose(space, referenceSpace) {
            assert.equal(space, "plane");
            assert.equal(referenceSpace, "reference");
            return current;
        }};
        const match = (x, y, z) => findFloor(point(x, y, z * sign), floors)?.id;
        const refresh = () => context.refreshPortalHitFootprints(floors, frame, "reference", rightHanded, scratch);
        refresh();
        assert.equal(match(0, 0, 3), "0");
        current.transform.matrix.set(BABYLON.Matrix.Translation(4, 1, -2).asArray());
        refresh();
        assert.equal(match(0, 0, 3), undefined);
        assert.equal(match(4, 1, -2), "0");
        const reacquired = current;
        for (current of [null, { ...reacquired, emulatedPosition: true }]) {
            refresh();
            assert.equal(match(4, 1, -2), undefined);
        }
        current = reacquired;
        refresh();
        assert.equal(match(4, 1, -2), "0");
        context.refreshPortalHitFootprints(floors, null, "reference", rightHanded, scratch);
        assert.equal(match(4, 1, -2), undefined);
    }
});

test("a batch of hit results locates each floor once and never selects the stale first hit", () => {
    const floor = plane();
    const floors = { 0: Object.assign(floor, { space: "plane", localPolygon: floor.polygon.map(p => p.clone()), hitMatrix: new BABYLON.Matrix() }) };
    let calls = 0;
    const frame = { getPose() { ++calls; return pose(BABYLON.Matrix.Translation(4, 2, -3)); } };
    const matrix = new BABYLON.Matrix(), position = new BABYLON.Vector3();
    const select = hits => context.selectPortalFloorHit(hits, floors, frame, "local", true, matrix, position);
    assert.equal(select([]), null);
    assert.equal(calls, 0);
    const oldHit = { transformationMatrix: BABYLON.Matrix.Identity() };
    const liveHit = { transformationMatrix: BABYLON.Matrix.Translation(4, 2, -3) };
    assert.equal(select([null, oldHit, liveHit]), liveHit);
    assert.equal(calls, 1);
    assert.equal(liveHit.__nativeFloorPlaneId, "0");
    assert.equal(oldHit.__nativeFloorPlaneId, undefined);
});

test("zero floors and incomplete polygons cannot place", () => {
    assert.equal(findFloor(point(0, 0, 0), {}), null);
    assert.equal(findFloor(point(0, 0, 0), { floor: plane([]) }), null);
    assert.equal(findFloor(point(0, 0, 0), { floor: plane([[0, 0], [1, 1]]) }), null);
    assert.equal(findFloor(point(0, 0, 0), { floor: {} }), null);
});

test("semantic hits must dwell around one origin on one tracked plane", () => {
    const state = { floorId: null, origin: point(0, 0, 0), frames: 0 };
    const aim = (id, x) => {
        context.updatePortalMarkerDwell(state, id, id === null ? null : point(x, 0, 0), 0.018);
        return state.frames;
    };
    for (let i = 0; i < 100; ++i) assert.ok(aim("0", i * 0.01) < 2);
    assert.equal(aim("1", 0.99), 0);
    for (let i = 1; i <= 24; ++i) assert.equal(aim("1", i % 2 ? 0.98 : 1), i);
    assert.equal(aim(null), 0);
    assert.equal(aim("1", 0.99), 0);
    assert.equal(aim("1", 0.99), 1);
});

test("one floor accepts its interior and exact boundary, including id zero", () => {
    for (const p of [point(0, 0, 0), point(1, 0, 0), point(-1, 0, -1)]) {
        assert.equal(findFloor(p, { 0: plane() })?.id, "0");
    }
});

test("rejects the observed infinite-floor extension instead of expanding by 1.5 metres", () => {
    assert.equal(findFloor(point(2.612, 0, 0), { floor: plane() }), null);
    assert.equal(findFloor(point(-2.612, 0, 0), { floor: plane() }), null);
});

test("allows small edge noise but rejects points beyond it on either side", () => {
    for (const sign of [-1, 1]) {
        assert.equal(findFloor(point(sign * 1.04, 0, 0), { floor: plane() })?.id, "floor");
        assert.equal(findFloor(point(sign * 1.06, 0, 0), { floor: plane() }), null);
    }
    assert.equal(findFloor(point(1.04, 0, 1.04), { floor: plane() }), null);
});

test("uses the polygon rather than its bounding box, in both winding orders", () => {
    const points = [[0, -1], [1, 0], [0, 1], [-1, 0]];
    for (const polygon of [points, points.toReversed()]) {
        assert.equal(findFloor(point(0.8, 0, 0.8), { floor: plane(polygon) }), null);
        assert.equal(findFloor(point(0.2, 0, 0.2), { floor: plane(polygon) })?.id, "floor");
    }
});

test("transforms local plane geometry into the same world space as the hit", () => {
    const transform = BABYLON.Matrix.RotationY(Math.PI / 4).multiply(BABYLON.Matrix.Translation(4, -1.2, -3));
    const floor = plane(undefined, transform);
    assert.equal(findFloor(point(4, -1.2, -3), { floor })?.id, "floor");
    assert.equal(findFloor(point(4, 0, -3), { floor }), null);
    assert.equal(findFloor(point(5.3, -1.2, -1.7), { floor }), null);
});

test("uses the surface height at the hit on a sloping floor, in either winding", () => {
    const transform = BABYLON.Matrix.RotationX(0.08).multiply(BABYLON.Matrix.Translation(4, 1.5, -3));
    const corners = [[-3, -3], [-3, 3], [3, 3], [3, -3]];
    for (const winding of [corners, corners.toReversed()]) {
        const floor = plane(winding, transform);
        for (const z of [-2.8, 2.8]) {
            const hit = BABYLON.Vector3.TransformCoordinates(point(0, 0, z), transform);
            assert.ok(findFloor(hit, { floor })?.verticalDistance < 1e-6);
            assert.equal(findFloor(point(hit.x, 1.5, hit.z), { floor }), null);
        }
    }
});

test("rejects concave notches and degenerate polygons", () => {
    const concave = plane([[-1, -1], [1, -1], [1, 1], [0, 0], [-1, 1]]);
    assert.equal(findFloor(point(0, 0, 0.8), { floor: concave }), null);
    assert.equal(findFloor(point(0, 0, -0.8), { floor: concave })?.id, "floor");
    assert.equal(findFloor(point(0, 0, 0), { floor: plane([[0, 0], [0, 0], [0, 0]]) }), null);
});

test("a refined pose and boundary replace the old footprint, reusing vertex storage", () => {
    const floor = plane();
    const first = floor.polygon[0];
    const moved = plane([[0, 0], [0, 1], [1, 0]], BABYLON.Matrix.Translation(4, 2, 0), floor);
    assert.equal(moved, floor);
    assert.equal(moved.polygon[0], first);
    assert.equal(moved.polygon.length, 3);
    assert.equal(findFloor(point(0, 0, 0), { moved }), null);
    assert.equal(findFloor(point(4.25, 2, 0.25), { moved })?.id, "moved");
    assert.equal(plane([[0, 0], [0, 1], [0, 2]], BABYLON.Matrix.Identity(), moved), null);
});

test("chooses the closest-height valid floor among several and ignores inherited entries", () => {
    const floors = Object.assign(Object.create({ inherited: plane() }), {
        low: plane(undefined, BABYLON.Matrix.Translation(0, -0.1, 0)),
        nearest: plane(undefined, BABYLON.Matrix.Translation(0, 0.02, 0)),
        distant: plane(undefined, BABYLON.Matrix.Translation(10, 0, 0)),
    });
    assert.equal(findFloor(point(0, 0, 0), floors)?.id, "nearest");
    assert.equal(findFloor(point(0, 0.2, 0), { floor: plane() }), null);
    assert.equal(findFloor(point(0, -0.2, 0), { floor: plane() }), null);
});

test("non-finite hits and plane vertices cannot create a placement", () => {
    for (const p of [null, point(NaN, 0, 0), point(0, Infinity, 0), point(0, 0, NaN)]) {
        assert.equal(findFloor(p, { floor: plane() }), null);
    }
    assert.equal(findFloor(point(0, 0, 0), { floor: plane([[0, 0], [NaN, 1], [1, 0]]) }), null);
});

test("portalReferenceFloorPoint writes into a caller-supplied scratch Vector3 without allocating", () => {
    const out = point(99, 99, 99);
    const floor = pose(BABYLON.Matrix.Identity());
    const hit = context.portalReferenceFloorPoint(downwardAim, floor, true, false, out);
    assert.equal(hit, out);
    assert.ok(out.equalsWithEpsilon(point(0, 0, -1)));
});
