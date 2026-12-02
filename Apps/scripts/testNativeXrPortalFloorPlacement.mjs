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
const plane = (points = [[-1, -1], [1, -1], [1, 1], [-1, 1]], transform = BABYLON.Matrix.Identity(), previous) => context.updatePortalFloorFootprint({
    polygonDefinition: points.map(([x, z]) => point(x, 0, z)),
    transformationMatrix: transform,
}, previous);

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
