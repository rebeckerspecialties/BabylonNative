import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const B = createRequire(new URL("../package.json", import.meta.url))("babylonjs");

test("the packaged hand feature creates joints only if the native session granted hand tracking", () => {
    const engine = new B.NullEngine();
    try {
        const scene = new B.Scene(engine);
        const manager = { scene, isNative: true, enabledFeatures: ["viewer", "local-floor"], onXRFrameObservable: new B.Observable() };
        const feature = new B.WebXRHandTracking(manager, {
            xrInput: { controllers: [], onControllerAddedObservable: new B.Observable(), onControllerRemovedObservable: new B.Observable() },
            handMeshes: { disableDefaultMeshes: true },
        });
        assert.equal(feature.attach(), false);
        assert.equal(scene.meshes.length, 0);
        assert.equal(manager.onXRFrameObservable.hasObservers(), false);
        manager.enabledFeatures.push("hand-tracking");
        assert.equal(feature.attach(), true);
        assert.ok(scene.meshes.length > 0);
        feature.dispose();
    } finally {
        engine.dispose();
    }
});
