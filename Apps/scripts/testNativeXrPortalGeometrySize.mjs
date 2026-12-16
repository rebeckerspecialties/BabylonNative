import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";

const require = createRequire(new URL("../package.json", import.meta.url));
const BABYLON = require("babylonjs");
const context = vm.createContext({ BABYLON });
vm.runInContext(readFileSync(new URL("../Playground/Scripts/native_xr_babylon_portal_demo.js", import.meta.url), "utf8"), context);
const eye = (w, h) => ({ outputRenderTarget: { getRenderWidth: () => w, getRenderHeight: () => h } });

test("the invisible aperture occludes AO without becoming an AO surface in either eye", () => {
    const mask = { disableColorWrite: true, forceDepthWrite: true };
    const sub = material => ({ getMaterial: () => material });
    const list = (...items) => {
        const array = new BABYLON.SmartArray(items.length);
        array.concat(items);
        return array;
    };
    const plate = sub(mask), floor = sub(mask), glass = sub({ ...mask }), opaque = list(), cutouts = list();
    let callback;
    const target = { customRenderFunction(...args) { callback(...args); } };
    context.routePortalMaskToGeometryDepth(target, mask);
    for (const [input, existing, expected, depth] of [
        [[glass, plate, floor], [glass], [glass], [glass, plate, floor]],
        [[floor], [floor], [], [floor]],
        [[glass], [], [glass], []],
        [[], [], [], []],
    ]) {
        const transparent = list(...input), depthOnly = list(...existing);
        callback = (o, a, t, d) => {
            assert.equal(o, opaque);
            assert.equal(a, cutouts);
            assert.deepEqual(t.data.slice(0, t.length), expected);
            assert.deepEqual(d.data.slice(0, d.length), depth);
            if (!input.some(s => s.getMaterial() === mask)) {
                assert.equal(t, transparent);
                assert.equal(d, depthOnly);
            }
        };
        target.customRenderFunction(opaque, cutouts, transparent, depthOnly);
        assert.deepEqual(transparent.data.slice(0, transparent.length), input);
        assert.deepEqual(depthOnly.data.slice(0, depthOnly.length), existing);
    }
    mask.disableColorWrite = false;
    const visible = list(plate);
    callback = (_o, _a, t) => assert.equal(t, visible);
    target.customRenderFunction(opaque, cutouts, visible, list());
});

test("an opaque emitter hides the town but never receives AO, including when the mask shares the depth list", () => {
    const mask = { disableColorWrite: true, forceDepthWrite: true }, emitter = {}, lit = {};
    const sub = material => ({ getMaterial: () => material });
    const frame = sub(emitter), jamb = sub(emitter), town = sub(lit), plate = sub(mask);
    const list = (...data) => ({ length: data.length, data });
    const used = a => a.data.slice(0, a.length);
    const input = list(town, frame, jamb), originalDepth = list(frame), transparent = list(plate);
    const target = { customRenderFunction(o, c, t, d) { return [used(o), used(t), used(d)]; } };
    context.routePortalMaskToGeometryDepth(target, mask, emitter);
    assert.deepEqual(target.customRenderFunction(input, list(), transparent, originalDepth), [[town], [], [frame, jamb, plate]]);
    mask.disableColorWrite = false;
    assert.deepEqual(target.customRenderFunction(input, list(), transparent, list()), [[town], [plate], [frame, jamb]]);
    assert.deepEqual(used(input), [town, frame, jamb]);
    assert.deepEqual(used(transparent), [plate]);
    assert.deepEqual(used(originalDepth), [frame]);
});

function fixture(caps = {}) {
    const calls = [], sizes = [];
    const scene = {
        getEngine: () => ({ isWebGPU: true, getCaps: () => caps }),
        onBeforeRenderObservable: new BABYLON.Observable(),
        enableGeometryBufferRenderer(...args) {
            calls.push(args);
            return this.geometryBufferRenderer = { getGBuffer: () => ({ resize: s => sizes.push([s.width, s.height]) }) };
        },
    };
    return { scene, calls, sizes };
}

test("use deferred placeholder without a complete projection and do not replace borrowed buffers", () => {
    for (const eyes of [[], [eye(0, 10)], [eye(10, 12), { outputRenderTarget: null }]]) {
        const { scene, calls } = fixture();
        const first = context.createPortalAoGeometryRenderer(scene, { rigCameras: eyes });
        assert.deepEqual([calls[0][0].width, calls[0][0].height], [64, 64]);
        assert.equal(context.createPortalAoGeometryRenderer(scene, { rigCameras: [eye(200, 160)] }), first);
        assert.equal(calls.length, 1);
        assert.equal(scene.onBeforeRenderObservable.hasObservers(), true);
    }
});

test("a shared stereo target uses the larger extent per axis and resizes only when needed", () => {
    const { scene, calls, sizes } = fixture();
    const camera = { rigCameras: [eye(1024, 1100), eye(1000, 1200)] };
    context.createPortalAoGeometryRenderer(scene, camera);
    const [size] = calls[0];
    assert.deepEqual([size.width, size.height], [1024, 1200]);
    for (const eyes of [[eye(1024, 1200)], [eye(2000, 2000), { outputRenderTarget: null }], [eye(1536, 1344)], [eye(1536, 1344)]]) {
        camera.rigCameras = eyes;
        scene.onBeforeRenderObservable.notifyObservers(scene);
    }
    assert.deepEqual(sizes, [[1536, 1344]]);
});

test("stereo GT-VBAO retains a two-by-two geometry footprint without resizing color or borrowed targets", () => {
    const { scene, calls, sizes } = fixture();
    const camera = { rigCameras: [eye(1215, 1344), eye(1216, 1343)] };
    const renderer = context.createPortalAoGeometryRenderer(scene, camera, 0.3);
    const [size] = calls[0];
    assert.deepEqual([size.width, size.height], [728, 806]);
    assert.equal(camera.rigCameras[1].outputRenderTarget.getRenderWidth(), 1216);
    assert.equal(context.createPortalAoGeometryRenderer(scene, camera, 1), renderer);
    for (const dims of [[1216, 1344], [1000, 1000], [1000, 1000], [1, 1]]) {
        camera.rigCameras = [eye(...dims), eye(...dims)];
        scene.onBeforeRenderObservable.notifyObservers(scene);
    }
    assert.deepEqual(sizes, [[600, 600], [1, 1]]);
});

test("only a private stereo AO buffer excludes blended geometry", () => {
    const eyes = [eye(100, 100), eye(100, 100)];
    for (const [views, ratio, excluded] of [[eyes, 0.3, true], [eyes.slice(0, 1), 0.3, false], [eyes, undefined, false]]) {
        const { scene } = fixture();
        const renderer = context.createPortalAoGeometryRenderer(scene, { rigCameras: views }, ratio);
        assert.equal(renderer.renderTransparentMeshes === false, excluded);
        renderer.renderTransparentMeshes = true;
        assert.equal(context.createPortalAoGeometryRenderer(scene, { rigCameras: eyes }, 0.3), renderer);
        assert.equal(renderer.renderTransparentMeshes, true);
    }
});

test("one view and denser AO grids retain the original geometry detail", () => {
    for (const [views, ratio] of [[1, 0.3], [2, 0.5], [2, 1], [2, undefined]]) {
        const { scene, calls } = fixture();
        context.createPortalAoGeometryRenderer(scene, { rigCameras: Array(views).fill(eye(101, 99)) }, ratio);
        const [size] = calls[0];
        assert.deepEqual([size.width, size.height], [101, 99]);
    }
});

test("linear depth loses unused channels and normals use half-float when supported without losing depth precision", () => {
    const C = BABYLON.Constants;
    const depth = BABYLON.GeometryBufferRenderer.DEPTH_TEXTURE_TYPE;
    const normal = BABYLON.GeometryBufferRenderer.NORMAL_TEXTURE_TYPE;
    for (const [caps, expectedDepth, expectedNormal] of [
        [{ textureFloat: true, textureFloatLinearFiltering: true, textureHalfFloat: true, textureHalfFloatLinearFiltering: true }, C.TEXTURETYPE_FLOAT, C.TEXTURETYPE_HALF_FLOAT],
        [{ textureFloat: true, textureFloatLinearFiltering: true }, C.TEXTURETYPE_FLOAT, C.TEXTURETYPE_FLOAT],
        [{ textureHalfFloat: true, textureHalfFloatLinearFiltering: true }, C.TEXTURETYPE_HALF_FLOAT, C.TEXTURETYPE_HALF_FLOAT],
        [{ textureFloat: true }, undefined, undefined],
    ]) {
        const { scene, calls } = fixture(caps);
        context.createPortalAoGeometryRenderer(scene, { rigCameras: [eye(1216, 1344)] });
        const formats = calls[0][2];
        assert.equal(formats?.[depth].textureType, expectedDepth);
        if (expectedDepth !== undefined) {
            assert.equal(formats[depth].textureFormat, C.TEXTUREFORMAT_R);
            assert.equal(formats[normal].textureFormat, C.TEXTUREFORMAT_RGBA);
            assert.equal(formats[normal].textureType, expectedNormal);
            assert.deepEqual(Object.keys(formats), [String(depth), String(normal)]);
        }
    }
});
