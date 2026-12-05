// Use the moving-camera GT-VBAO contact strength without enabling profiling.
globalThis.__nativeArPortalSSAOStrength ??= 1.2;
globalThis.__nativeArPortalSupersampleTownColor ??= true;
globalThis.__nativeArPortalFilterSubpixelContact ??= true;
globalThis.__nativeArPortalPrepareStereoPasses ??= true;
globalThis.__nativePlaygroundRequiredFeatures = [...new Set([...(globalThis.__nativePlaygroundRequiredFeatures || []), "timestamp-query"])];
const configureContactEngine = globalThis.__nativePlaygroundConfigureEngine;
globalThis.__nativePlaygroundConfigureEngine = engine => {
    configureContactEngine?.(engine);
    engine.enableGPUTimingMeasurements = true;
    if (!globalThis.__questPortalNative2x) return;
    // Babylon normalizes all multisample requests to four. Translate only this
    // demo's device descriptors; single-sample resolves and XR images stay single-sampled.
    const device = engine._device;
    for (const name of ["createTexture", "createRenderBundleEncoder", "createRenderPipeline", "createRenderPipelineAsync"]) {
        const create = device[name];
        if (!create) continue;
        const pipeline = name.includes("Pipeline");
        device[name] = function(desc) {
            if (pipeline ? desc.multisample?.count === 4 : desc.sampleCount === 4) {
                desc = pipeline ? {...desc, multisample: {...desc.multisample, count: 2}} : {...desc, sampleCount: 2};
            }
            return create.call(this, desc);
        };
    }
};

globalThis.__nativeArPortalAttachControllerTiming = (scene, xr) => {
    const session = xr.baseExperience.sessionManager;
    const counter = scene.getEngine().getGPUFrameTimeCounter();
    let board, label, frames = 0, since = 0, seen = -1;
    const reset = () => {
        if (board) board.dispose(false, true);
        board = label = null;
        frames = since = 0;
        seen = -1;
    };
    session.onXRSessionEnded.add(reset);
    session.onXRFrameObservable.add(frame => {
        const now = performance.now();
        if (!since) { since = now; return; }
        ++frames;
        if (now - since < 500) return;
        const fps = 1000 * frames / (now - since);
        frames = 0; since = now;
        const controller = xr.input.controllers.find(c => c.inputSource.targetRayMode === "tracked-pointer"
            && frame.getPose(c.inputSource.gripSpace || c.inputSource.targetRaySpace, session.referenceSpace));
        if (!controller) { if (board) board.setEnabled(false); return; }
        if (!board || board.isDisposed()) {
            board = BABYLON.MeshBuilder.CreatePlane("Controller frame times", {width: 0.14, height: 0.067,
                sideOrientation: BABYLON.Mesh.DOUBLESIDE}, scene);
            board.billboardMode = BABYLON.Mesh.BILLBOARDMODE_ALL;
            board.isPickable = false;
            const surface = BABYLON.GUI.AdvancedDynamicTexture.CreateForMesh(board, 384, 160, false);
            surface.background = "#15171c";
            label = new BABYLON.GUI.TextBlock();
            label.fontSize = 50;
            label.color = "white";
            surface.addControl(label);
        }
        board.parent = controller.grip || controller.pointer;
        board.position.set(0, 0.11, 0);
        board.setEnabled(true);
        const fresh = counter.count > 0 && counter.count !== seen && Number.isFinite(counter.current) && counter.current > 0;
        seen = counter.count;
        label.text = fps.toFixed(1) + " FPS\nGPU " + (fresh ? (counter.current / 1e6).toFixed(1) + " ms" : "--");
    });
};
