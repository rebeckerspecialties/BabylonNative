// Qualification only. Load after the normal AO prelude, before the portal.
(() => {
    const store = BABYLON.ShaderStore.ShadersStoreWGSL;
    const newer = store.ssao2PixelShader;
    const guard = "let p = point * 64.0h;";
    if (!newer.includes(guard)) throw Error("Portal comparison requires the half-precision AO shader");
    store.portalControlPixelShader = newer.replace(guard,
        "let p = point * select(1.0h, 64.0h, max(abs(point.x), abs(point.y)) < 0.015625h);");
    const report = globalThis.__nativePlaygroundStatus;
    globalThis.__nativePlaygroundStatus = message => {
        report(message);
        if (!message.startsWith("native-xr-portal:placed:portal=")) return;
        globalThis.__nativePlaygroundStatus = report;
        const scene = BABYLON.EngineStore.LastCreatedScene;
        const stages = ["portalControl", "ssao2", "ssao2", "portalControl"];
        const samples = new Float64Array(10000);
        let stage = -1, switched = performance.now(), previous = 0, count = 0;
        let lo = Infinity, hi = 0, pose = null, drift = 0;
        const token = scene.onAfterRenderObservable.add(() => {
            const now = performance.now();
            const pass = scene.postProcessRenderPipelineManager.supportedPipelines
                .find(p => p.name === "native-xr-portal-ssao2")?._ssaoPostProcess;
            if (!pass?.getEffect()?.isReady()) return;
            const effect = pass.getEffect();
            if (stage < 0 && now - switched < 8000) return;
            if (stage >= 0 && now - switched < 5000) return;
            if (stage >= 0) {
                if (effect.name.fragment !== stages[stage] || !store[stages[stage] + "PixelShader"].includes("portalSliceCdfHalf")) {
                    scene.onAfterRenderObservable.remove(token);
                    report("portal-comparison-error:expected " + stages[stage] + ", got " + JSON.stringify(effect.name));
                    return;
                }
                const m = scene.activeCamera.getViewMatrix().m;
                if (!pose) pose = m.slice();
                for (let i = 0; i < 16; ++i) drift = Math.max(drift, Math.abs(m[i] - pose[i]));
                const active = scene.getActiveMeshes().length;
                lo = Math.min(lo, active); hi = Math.max(hi, active);
                if (previous && count < samples.length) samples[count++] = now - previous;
                previous = now;
                if (now - switched < 40000) return;
                const sorted = samples.subarray(0, count).sort();
                const ms = sorted.reduce((a, b) => a + b, 0);
                report("portal-placed-shader:" + JSON.stringify({stage, shader: stages[stage], count, ms,
                    fps: count * 1000 / ms, median: sorted[count >> 1], p95: sorted[Math.floor(count * .95)],
                    p99: sorted[Math.floor(count * .99)], active: [lo, hi], maxViewMatrixDelta: drift}));
            }
            ++stage;
            if (stage === stages.length) scene.onAfterRenderObservable.remove(token);
            // ThinSSAO2PostProcess.updateEffect ignores its arguments and always
            // selects the stock shader. Preserve its bindings and change only source.
            BABYLON.EffectWrapper.prototype.updateEffect.call(pass._effectWrapper, effect.defines, null, null, undefined, undefined,
                (_effect, error) => report("portal-comparison-error:" + error), undefined, stages[stage] || "ssao2");
            switched = now; previous = count = hi = drift = 0; lo = Infinity;
        });
    };
})();
