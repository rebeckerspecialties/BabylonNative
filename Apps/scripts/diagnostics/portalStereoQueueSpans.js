// Desk diagnostic only. Run without Babylon GPU instrumentation or other submit/readback probes.
globalThis.__nativePlaygroundRequiredFeatures = [...new Set([...(globalThis.__nativePlaygroundRequiredFeatures || []), "timestamp-query"])];
(() => {
    const profile = globalThis.__nativeArPortalStartProfile;
    globalThis.__nativeArPortalStartProfile = (scene, status) => {
        profile(scene, status);
        const warmup = setTimeout(run, 8500);
        scene.onDisposeObservable.addOnce(() => clearTimeout(warmup));
        function run() {
            const engine = scene.getEngine(), device = engine._device;
            const querySet = device.createQuerySet({ type: "timestamp", count: 8 });
            const resolve = device.createBuffer({ size: 64, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
            const result = device.createBuffer({ size: 64, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
            const begin = engine.beginFrame, flush = engine.flushFramebuffer;
            const gpu = [], host = [];
            let sequence = 0, frame = -1, active = false, midSubmits = 0, invalid = 0;
            let pending = false, finished = false, events = [];
            const stamp = (encoder, index, end) => encoder.beginComputePass({
                timestampWrites: { querySet, [end ? "endOfPassWriteIndex" : "beginningOfPassWriteIndex"]: index },
            }).end();
            function medians(rows) {
                return rows[0]?.map((_, k) => rows.map(r => r[k]).sort((a, b) => a - b)[rows.length >> 1]) ?? [];
            }
            function finish(reason) {
                if (finished) return;
                finished = true;
                clearTimeout(deadline);
                engine.beginFrame = begin;
                engine.flushFramebuffer = flush;
                querySet.destroy();
                resolve.destroy();
                result.destroy();
                status("portal-queue-spans:" + JSON.stringify({ reason, pairs: gpu.length, invalid, gpuMs: medians(gpu), hostMs: medians(host) }));
            }
            const deadline = setTimeout(() => finish("timeout"), 35000);
            scene.onDisposeObservable.addOnce(() => finish("disposed"));
            engine.beginFrame = function () {
                if (active) { invalid++; frame = -1; active = false; }
                if (!pending && frame < 0 && ++sequence % 5 === 0) { frame = 0; events = []; }
                if (frame >= 0) {
                    events.push(performance.now());
                    active = true;
                    midSubmits = 0;
                    stamp(this._uploadEncoder, frame * 4, false);
                }
                return begin.apply(this, arguments);
            };
            engine.flushFramebuffer = function (end) {
                if (!active) {
                    if (frame === 1) { invalid++; frame = -1; }
                    return flush.apply(this, arguments);
                }
                events.push(performance.now());
                // flushFramebuffer always closes the render pass before finishing the encoders.
                this._endCurrentRenderPass();
                if (!end && ++midSubmits === 1) stamp(this._renderEncoder, frame * 4 + 1, true);
                if (end && midSubmits === 1) {
                    stamp(this._renderEncoder, frame * 4 + 3, true);
                    if (frame === 1) {
                        this._renderEncoder.resolveQuerySet(querySet, 0, 8, resolve, 0);
                        this._renderEncoder.copyBufferToBuffer(resolve, 0, result, 0, 64);
                    }
                }
                const value = flush.apply(this, arguments);
                events.push(performance.now());
                if (!end) {
                    if (midSubmits === 1) stamp(this._uploadEncoder, frame * 4 + 2, false);
                    return value;
                }
                active = false;
                if (midSubmits !== 1) { frame = -1; invalid++; return value; }
                if (frame++ === 0) return value;
                frame = -1;
                pending = true;
                const intervals = events.slice(1).map((t, i) => t - events[i]);
                result.mapAsync(GPUMapMode.READ).then(() => {
                    if (finished) return;
                    const times = new BigUint64Array(result.getMappedRange());
                    const spans = Array.from({ length: 7 }, (_, i) => Number(times[i + 1] - times[i]) / 1e6);
                    result.unmap();
                    pending = false;
                    if (spans.some(ms => ms < 0 || !Number.isFinite(ms))) invalid++;
                    else { gpu.push(spans); host.push(intervals); }
                    if (gpu.length === 24) finish("complete");
                }).catch(error => finish(String(error)));
                return value;
            };
        }
    };
})();
