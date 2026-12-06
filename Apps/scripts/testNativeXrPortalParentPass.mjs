import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const B = createRequire(new URL("../package.json", import.meta.url))(process.env.BABYLONJS_BUNDLE || "babylonjs");

test("ending a projection-only frame unbinds without opening the canvas; spectator frames still render", () => {
    const engine = new B.NullEngine();
    try {
        engine._isWebGPU = true;
        const scene = new B.Scene(engine);
        const camera = name => new B.FreeCamera(name, B.Vector3.Zero(), scene);
        const parent = camera("rig"), left = camera("left"), right = camera("right"), spectator = camera("spectator");
        parent.cameraRigMode = B.Constants.RIG_MODE_CUSTOM;
        parent._rigCameras = [left, right];
        const canvas = [0, 0];
        let bound = canvas, unbindOnly;
        engine._currentFrameBufferIsDefaultFrameBuffer = () => bound === canvas;
        engine.restoreDefaultFramebuffer = only => { unbindOnly = only === true; bound = canvas; };
        engine.clear = (_color, color) => { if (color) bound.fill(1); };
        const eyeTarget = () => ({
            renderTarget: {}, pixels: [0, 0], onClearObservable: new B.Observable(),
            _bindFrameBuffer() { bound = this.pixels; }
        });
        left.outputRenderTarget = eyeTarget();
        right.outputRenderTarget = eyeTarget();
        scene._renderForCamera = function (c) {
            this._bindFrameBuffer(c);
            bound[1] = c === left ? 2 : c === right ? 3 : 4;
            bound = canvas; // Eye pass has ended; no main pass is open.
        };
        function frame(skip, cameras) {
            parent.skipUnusedParentFramebufferClear = skip;
            scene.activeCamera = parent;
            scene.activeCameras = cameras;
            canvas.fill(9);
            unbindOnly = undefined;
            scene.render(false);
            assert.deepEqual(left.outputRenderTarget.pixels, [1, 2]);
            assert.deepEqual(right.outputRenderTarget.pixels, [1, 3]);
            return [unbindOnly, ...canvas];
        }
        assert.deepEqual(frame(false, null), [false, 1, 1]);
        assert.deepEqual(frame(true, null), [true, 9, 9]);
        assert.deepEqual(frame(true, [parent, spectator]), [false, 1, 4]);
        assert.deepEqual(frame(true, null), [true, 9, 9]);
    } finally {
        engine.dispose();
    }
});
