// Use the moving-camera GT-VBAO contact strength without enabling profiling.
globalThis.__nativeArPortalSSAOStrength ??= 1.2;
globalThis.__nativeArPortalSupersampleTownColor ??= true;
globalThis.__nativeArPortalFilterSubpixelContact ??= true;
globalThis.__nativeArPortalPrepareStereoPasses ??= true;
globalThis.__nativePlaygroundGpuTimingScope ??= "frame";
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
    let board, texture, frames = 0, since = 0, seen = -1, reported = false;
    const reset = () => {
        if (board) board.dispose(false, true);
        board = texture = null;
        reported = false;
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
            && Array.prototype.includes.call(frame.session.inputSources, c.inputSource)
            && frame.getPose(c.inputSource.gripSpace || c.inputSource.targetRaySpace, session.referenceSpace));
        if (!controller) { if (board) board.setEnabled(false); return; }
        if (!board || board.isDisposed()) {
            board = BABYLON.MeshBuilder.CreatePlane("Controller frame times", {width: 0.14, height: 0.067,
                sideOrientation: BABYLON.Mesh.DOUBLESIDE}, scene);
            board.billboardMode = BABYLON.Mesh.BILLBOARDMODE_ALL;
            board.isPickable = false;
            // A read-only HUD needs neither pointer picking nor DOM font metrics.
            texture = new BABYLON.DynamicTexture("Controller timings", {width:384,height:160}, scene, false);
            const material = new BABYLON.StandardMaterial("Controller timings", scene);
            material.disableLighting = true;
            material.emissiveTexture = texture;
            material.specularColor = BABYLON.Color3.Black();
            board.material = material;
        }
        board.parent = controller.grip || controller.pointer;
        board.position.set(0, 0.11, 0);
        board.setEnabled(true);
        const fresh = counter.count > 0 && counter.count !== seen && Number.isFinite(counter.current) && counter.current > 0;
        seen = counter.count;
        const gpu = fresh ? (counter.current / 1e6).toFixed(1) + " ms" : "--";
        const ctx = texture.getContext();
        ctx.fillStyle = "#15171c";
        ctx.fillRect(0, 0, 384, 160);
        ctx.font = "48px sans-serif";
        ctx.fillStyle = "white";
        ctx.fillText(fps.toFixed(1) + " FPS", 12, 62);
        ctx.fillText("GPU " + gpu, 12, 135);
        texture.update();
        if (fresh && !reported) {
            reported = true;
            globalThis.__nativePlaygroundStatus?.("portal-controller-hud:" + controller.inputSource.handedness + ":gpu=" + gpu);
        }
    });
};
