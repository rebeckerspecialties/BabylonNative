// Diagnostic prelude: observe when the actual frame timer writes its starting timestamp.
globalThis.__nativePlaygroundRequiredFeatures = ["timestamp-query"];
(() => {
    const configure = globalThis.__nativePlaygroundConfigureEngine;
    globalThis.__nativePlaygroundConfigureEngine = (engine) => {
        configure?.(engine);
        engine.enableGPUTimingMeasurements = true;
    };
    const profile = globalThis.__nativeArPortalStartProfile;
    globalThis.__nativeArPortalStartProfile = (scene, status) => {
        profile(scene, status);
        const engine = scene.getEngine();
        const query = engine._timestampQuery;
        const begin = engine.beginFrame, flush = engine.flushFramebuffer, start = query.startFrame;
        const starts = { begin: 0, midFlush: 0, endFlush: 0, other: 0 };
        let scope = "other", flushes = 0, last = -1;
        const samples = [];
        setTimeout(() => {
            engine.beginFrame = function () {
                const previous = scope;
                scope = "begin";
                try { return begin.apply(this, arguments); } finally { scope = previous; }
            };
            engine.flushFramebuffer = function (end) {
                const previous = scope;
                scope = end ? "endFlush" : "midFlush";
                if (!end) ++flushes;
                try { return flush.apply(this, arguments); } finally { scope = previous; }
            };
            query.startFrame = function () {
                const before = this._measureDurationState;
                const result = start.apply(this, arguments);
                if (before === 0 && this._measureDurationState === 1) ++starts[scope];
                return result;
            };
            const counter = engine.getGPUFrameTimeCounter();
            last = counter.count;
            const observer = scene.onAfterRenderObservable.add(() => {
                if (last !== counter.count && counter.current > 0) samples.push(counter.current / 1e6);
                last = counter.count;
            });
            setTimeout(() => {
                scene.onAfterRenderObservable.remove(observer);
                engine.beginFrame = begin;
                engine.flushFramebuffer = flush;
                query.startFrame = start;
                samples.sort((a, b) => a - b);
                const pass = starts.begin >= 10 && samples.length >= 10 && flushes > 0 && !starts.other && !starts.endFlush && !starts.midFlush;
                status("portal-frame-timestamp-scope:" + JSON.stringify({ pass, starts, flushes, samples: samples.length, medianMs: samples[samples.length >> 1] }));
            }, 10000);
        }, 7500);
    };
})();
