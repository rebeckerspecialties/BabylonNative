import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const context = vm.createContext({});
vm.runInContext(readFileSync(new URL("./diagnostics/questPortalApertureCulling.js", import.meta.url), "utf8"), context);
const corners = [-1, 1].flatMap(x => [-1, 1].flatMap(y => [2, 2.1].map(z => ({ x, y, z }))));
const matrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0];
const makePlanes = () => Array.from({ length: 4 }, () => new Float64Array(4));
const box = (l, r, b, t, near, far) => ({ minimumWorld: { x: l, y: b, z: near }, maximumWorld: { x: r, y: t, z: far } });

test("absent, degenerate and near-plane-crossing doorways do not cull", () => {
    for (const c of [null, [], corners.slice(1), Array(8).fill(corners[0]), [{ ...corners[0], z: 0.05 }, ...corners.slice(1)]]) {
        assert.equal(context.portalAperturePlanes(c, matrix, 0.05, 1000, 900, makePlanes()), false);
    }
});

test("keeps intersecting boxes, with pixel coverage margin even for an asymmetric eye", () => {
    for (const offset of [-0.18, 0, 0.18]) {
        const projection = [...matrix], planes = makePlanes();
        projection[8] = offset;
        assert.ok(context.portalAperturePlanes(corners, projection, 0.05, 1000, 900, planes));
        for (const [bounds, keep] of [[box(-3, 3, -3, 3, 3.9, 4), true], [box(2, 2.01, 0, 1, 3.99, 4), true],
            [box(3, 4, 0, 1, 3.99, 4), false], [box(-4, -3, 0, 1, 3.99, 4), false], [box(0, 1, 3, 4, 3.99, 4), false]]) {
            assert.equal(context.portalBoxInAperture(bounds, planes), keep);
        }
    }
});

test("filters only the eye color pass and restores the opaque list even when drawing throws", () => {
    const eye = { minZ: .1, viewport: { x: 0, y: 0, width: 1, height: 1 } };
    const rt = { width: 1000, height: 900 }, engine = { _currentRenderTarget: rt };
    const boxOutside = box(6, 8, 0, 1, 3, 4);
    const sub = (where, extra = {}) => ({ getMesh: () => ({ getBoundingInfo: () => ({ boundingBox: where }), ...extra }) });
    const data = [sub(box(-1, 1, -1, 1, 4, 5)), sub(boxOutside), sub(boxOutside, { hasThinInstances: true })];
    const original = { data, length: 3 };
    let badDraw = false, cleanup;
    const group = { _opaqueSubMeshes: original, render() {
        if (badDraw) throw Error("draw failed");
        return [...this._opaqueSubMeshes.data].slice(0, this._opaqueSubMeshes.length);
    } };
    const old = group.render;
    const pipeline = { name: "native-xr-portal-ssao2", _originalColorPostProcess: { inputTexture: rt }, _getPortalReceiverBounds: () => corners };
    context.BABYLON = { SmartArray: class {
        data = [];
        reset() { this.data.length = 0; }
        push(v) { this.data.push(v); }
        get length() { return this.data.length; }
        dispose() { this.reset(); }
    } };
    const scene = { activeCamera: { rigCameras: [eye] }, getEngine: () => engine, _renderingManager: { getRenderingGroup: () => group },
        getTransformMatrix: () => ({ m: matrix }), postProcessRenderPipelineManager: { supportedPipelines: [pipeline] },
        onDisposeObservable: { addOnce(fn) { cleanup = fn; } } };
    context.__nativeArPortalStartProfile(scene, () => {});
    assert.deepEqual(group.render(), data);
    scene.activeCamera = eye;
    assert.deepEqual(group.render(), [data[0], data[2]]);
    assert.equal(group._opaqueSubMeshes, original);
    engine._currentRenderTarget = {};
    assert.deepEqual(group.render(), data);
    engine._currentRenderTarget = rt;
    assert.deepEqual(group.render(() => {}), data);
    badDraw = true;
    assert.throws(() => group.render(), /draw failed/);
    assert.equal(group._opaqueSubMeshes, original);
    cleanup();
    assert.equal(group.render, old);
});
