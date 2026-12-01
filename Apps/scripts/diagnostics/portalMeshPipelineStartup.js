// Load after the GT-VBAO preludes, before the portal. Diagnostic runs only.
(() => {
    const start = globalThis.__nativeArPortalStartProfile;
    globalThis.__nativeArPortalStartProfile = (scene, status) => {
        start(scene, status);
        const engine = scene.getEngine();
        if (engine.asynchronousPipelineCreation !== false) throw new Error("Expected the default synchronous mesh pipeline policy");
        engine.asynchronousPipelineCreation = globalThis.__portalTestAsyncMeshes === true;
        const stats = () => navigator.gpu._backendStats();
        let previous = stats(), last = performance.now();
        const frames = [];
        const observer = engine.onEndFrameObservable.add(() => {
            const now = performance.now(), current = stats();
            frames.push([Math.round(now - last), current.drawCallCount - previous.drawCallCount,
                current.renderPipelineCreateCount - previous.renderPipelineCreateCount,
                current.asyncRenderPipelineCreateCount - previous.asyncRenderPipelineCreateCount]);
            previous = current;
            last = now;
            if (frames.length === 60) {
                engine.onEndFrameObservable.remove(observer);
                for (let i = 0; i < frames.length; i += 15) status("portal-world-frame:" + JSON.stringify(frames.slice(i, i + 15)));
            }
        });
    };
})();
