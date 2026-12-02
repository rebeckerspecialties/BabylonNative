// Diagnostic prelude for the portal's separate geometry-buffer, two-pass XR preset.
(() => {
    const start = globalThis.__nativeArPortalStartProfile;
    globalThis.__nativeArPortalStartProfile = (scene, status) => {
        start(scene, status);
        const rig = scene.activeCamera;
        const pipeline = scene.postProcessRenderPipelineManager.supportedPipelines.find(p => p.name === "native-xr-portal-ssao2");
        const target = pipeline._geometryBufferRenderer.getGBuffer();
        const ao = pipeline._ssaoPostProcess.onApplyObservable;
        const events = [];
        let frames = 0;
        const collect = type => events.push(type + rig.rigCameras.indexOf(scene.activeCamera));
        const bind = target.onBeforeBindObservable.add(() => collect("geometry"));
        const apply = ao.add(() => collect("ao"));
        const after = scene.onAfterRenderObservable.add(() => {
            const sequence = events.join(",");
            events.length = 0;
            // Skip shader warmup until both eyes have actually applied AO.
            if (!frames && !(sequence.includes("ao0") && sequence.includes("ao1"))) return;
            const ok = sequence === "geometry0,ao0,geometry1,ao1";
            if (ok && ++frames < 3) return;
            target.onBeforeBindObservable.remove(bind);
            ao.remove(apply);
            scene.onAfterRenderObservable.remove(after);
            if (!ok) throw new Error("Incorrect per-eye AO scheduling: " + sequence);
            status("portal-eye-geometry:pass:" + frames + ":" + sequence);
        });
    };
})();
