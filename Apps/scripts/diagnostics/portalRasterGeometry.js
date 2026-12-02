// Desk diagnostic only: several phases intentionally produce an incomplete or blank picture.
globalThis.__nativePlaygroundRequiredFeatures = [...new Set([...(globalThis.__nativePlaygroundRequiredFeatures || []), "timestamp-query"])];
(() => {
    const configure = globalThis.__nativePlaygroundConfigureEngine;
    globalThis.__nativePlaygroundConfigureEngine = engine => {
        configure?.(engine);
        engine.enableGPUTimingMeasurements = true;
    };
    const start = globalThis.__nativeArPortalStartProfile;
    globalThis.__nativeArPortalStartProfile = (scene, status) => {
        start?.(scene, status);
        let timer = setTimeout(run, 8000);
        const undo = [];
        function cleanup() {
            clearTimeout(timer);
            while (undo.length) undo.pop()();
        }
        scene.onDisposeObservable.addOnce(cleanup);
        function replace(object, key, fn) {
            const descriptor = Object.getOwnPropertyDescriptor(object, key);
            const original = object[key];
            object[key] = fn(original);
            undo.push(() => {
                if (descriptor) Object.defineProperty(object, key, descriptor);
                else delete object[key];
            });
        }
        function run() {
            const engine = scene.getEngine();
            const world = new Set(scene.getTransformNodeByName("rootScene").getChildMeshes());
            const phases = [["full", false, false], ["pixel", true, false], ["pixel-triangle", true, true],
                ["triangle", false, true], ["restored", false, false]];
            let phase = -1, clip = false, trim = false, inWorld = false;
            let frames, indices, draws, passes, narrowed, samples, begin, lastCount;
            replace(Object.getPrototypeOf(engine._renderEncoder), "beginRenderPass", original => function(desc) {
                const pass = original.call(this, desc);
                ++passes;
                if (clip) {
                    ++narrowed;
                    const set = pass.setScissorRect;
                    set.call(pass, 0, 0, 1, 1);
                    pass.setScissorRect = function(x, y, w, h) {
                        return set.call(this, 0, 0, x === 0 && w > 0 ? 1 : 0, y === 0 && h > 0 ? 1 : 0);
                    };
                }
                return pass;
            });
            replace(BABYLON.Mesh.prototype, "_draw", original => function() {
                const previous = inWorld;
                inWorld = world.has(this);
                try { return original.apply(this, arguments); } finally { inWorld = previous; }
            });
            replace(engine, "drawElementsType", original => function(mode, first, count, instances) {
                if (inWorld) {
                    if (trim) count = Math.min(count, 3);
                    indices += count * (instances || 1);
                    ++draws;
                }
                return original.call(this, mode, first, count, instances);
            });
            const observer = scene.onAfterRenderObservable.add(() => {
                ++frames;
                const counter = engine.getGPUFrameTimeCounter();
                if (performance.now() - begin >= 2000 && counter.count !== lastCount && counter.current > 0) {
                    samples.push(counter.current / 1e6);
                    lastCount = counter.count;
                }
            });
            undo.push(() => scene.onAfterRenderObservable.remove(observer));
            function advance() {
                const now = performance.now();
                if (phase >= 0) {
                    const n = samples.length;
                    samples.sort((a, b) => a - b);
                    const gpuMedianMs = n ? (samples[(n - 1) >> 1] + samples[n >> 1]) / 2 : null;
                    status("portal-raster:" + JSON.stringify({phase: phases[phase][0], ms: now - begin,
                        frames, draws, indices, passes, narrowed, samples: n, gpuMedianMs}));
                }
                if (++phase === phases.length) return cleanup();
                [, clip, trim] = phases[phase];
                frames = indices = draws = passes = narrowed = 0;
                samples = [];
                begin = now;
                lastCount = engine.getGPUFrameTimeCounter().count;
                timer = setTimeout(advance, 10000);
            }
            advance();
        }
    };
})();
