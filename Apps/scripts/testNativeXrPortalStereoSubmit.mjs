import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const ctx = vm.createContext({});
vm.runInContext(readFileSync(new URL("../Playground/Scripts/native_xr_babylon_portal_demo.js", import.meta.url), "utf8"), ctx);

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
