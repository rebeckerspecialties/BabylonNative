import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const ctx = vm.createContext({});
vm.runInContext(readFileSync(new URL("../Playground/Scripts/native_xr_babylon_portal_demo.js", import.meta.url), "utf8"), ctx);

test("bloom composites once after each requesting eye, without deferring spectators or leaking depth state", () => {
    const left = { outputRenderTarget: {} }, right = { outputRenderTarget: {} }, rig = { rigCameras: [left, right] };
    let finish, depth = true, count = 0, frame = 1, fail = false;
    const engine = { isWebGPU: true, getDepthBuffer: () => depth, setDepthBuffer: v => { depth = v; } };
    const scene = { getEngine: () => engine, getFrameId: () => frame, activeCamera: left,
        onAfterCameraRenderObservable: { add(fn, mask, first) { assert.equal(first, true); finish = fn; } } };
    const glow = { render() { assert.equal(this, glow); count++; if (fail) throw Error("compose"); } };
    ctx.compositePortalGlowAfterStereoAo(scene, rig, glow);
    glow.render(); finish(right); assert.equal(count, 0);
    finish(left); finish(left); assert.equal(count, 1);
    scene.activeCamera = right; glow.render(); finish(right); assert.equal(count, 2);
    scene.activeCamera = { outputRenderTarget: {} }; glow.render(); assert.equal(count, 3);
    scene.activeCamera = left; glow.render(); frame++; finish(left); assert.equal(count, 3);
    glow.render(); fail = true; assert.throws(() => finish(left), /compose/);
    assert.equal(depth, true); finish(left); assert.equal(count, 4);
});

test("submit the first completed projection eye once per stereo frame", () => {
    const draws = [], hooks = [];
    let frame = 0;
    const engine = { isWebGPU: true, flushFramebuffer: () => draws.push(frame) };
    const scene = { getEngine: () => engine, getFrameId: () => frame, onAfterCameraRenderObservable: { add: fn => hooks.push(fn) } };
    const eye = () => ({ outputRenderTarget: {} });
    const left = eye(), right = eye(), spectator = eye(), rig = { rigCameras: [left, right] };
    ctx.overlapPortalStereoEyes(scene, rig);
    rig.skipUnusedParentFramebufferClear = true;
    engine.isWebGPU = false;
    ctx.overlapPortalStereoEyes(scene, rig);
    assert.equal(hooks.length, 0);
    engine.isWebGPU = true;
    ctx.overlapPortalStereoEyes(scene, rig);
    assert.equal(hooks.length, 1);
    const render = hooks[0];
    for (const eyes of [[], [left], [left, right, spectator], [left, left]]) {
        rig.rigCameras = eyes;
        render(left);
    }
    rig.rigCameras = [left, right];
    render(rig); // A single multiview pass renders the parent, not a completed first eye.
    render(right);
    render(spectator);
    engine.snapshotRendering = true;
    render(left);
    engine.snapshotRendering = false;
    for (const camera of [left, right]) {
        camera.outputRenderTarget = null;
        render(left);
        camera.outputRenderTarget = {};
    }
    assert.deepEqual(draws, []);
    render(left);
    render(left);
    render(right);
    frame++;
    render(left);
    assert.deepEqual(draws, [0, 1]);
});
