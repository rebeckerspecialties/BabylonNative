// Untimed Quest two-pass test. Load after the AO preludes and before the scene.
// Moves the portal on a stationary headset; does not sample the passthrough cameras.
(() => {
    const width = 152, height = 168, bytes = width * height * 8;
    const code = `
@group(0) @binding(0) var sceneColor: texture_2d<f32>;
@group(0) @binding(1) var projection: texture_2d<f32>;
@group(0) @binding(2) var<storage,read_write> pairs: array<vec2u>;
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) id: vec3u) {
    if (id.x >= ${width}u || id.y >= ${height}u) { return; }
    let size = vec2i(textureDimensions(sceneColor));
    let uv = (vec2f(id.xy) + 0.5) / vec2f(${width}, ${height});
    let src = vec2i(uv * vec2f(size));
    // XR disables the intermediate framebuffer Y flip. Reflect the integer
    // texel, not the coarser sampling grid: those differ by one source row.
    let dst = vec2i(src.x, size.y - 1 - src.y);
    pairs[id.y * ${width}u + id.x] = vec2u(pack4x8unorm(textureLoad(sceneColor, src, 0)),
        pack4x8unorm(textureLoad(projection, dst, 0)));
}`;

    function classify(pairs) {
        let opaque = 0, empty = 0, holes = 0, filled = 0, white = 0, black = 0, shaded = 0;
        for (let i = 0; i < pairs.length; i += 2) {
            const s = pairs[i], d = pairs[i + 1], a = s >>> 24, b = d >>> 24;
            if (a === 0) { empty++; filled += b > 8; }
            if (a !== 255) continue;
            opaque++;
            holes += b < 254;
            const r = s & 255, g = (s >>> 8) & 255, bl = (s >>> 16) & 255;
            const R = d & 255, G = (d >>> 8) & 255, B = (d >>> 16) & 255;
            white += Math.min(R, G, B) > 245 && Math.min(r, g, bl) < 210;
            black += Math.max(R, G, B) < 12 && Math.max(r, g, bl) > 64;
            shaded += Math.max(r - R, g - G, bl - B) > 3;
        }
        return { opaque, empty, shaded, holes, filled, white, black };
    }

    const start = globalThis.__nativeArPortalStartProfile;
    globalThis.__nativeArPortalStartProfile = (scene, status) => {
        start(scene, status);
        const engine = scene.getEngine(), device = engine._device;
        const portal = scene.getTransformNodeByName("rootPortal"), eyes = scene.activeCamera.rigCameras;
        const ao = scene.postProcessRenderPipelineManager.supportedPipelines.find(p => p.name === "native-xr-portal-ssao2");
        const slots = [], hooks = [], timers = [];
        let origin, pipeline, frame = 0, finished = false;
        function finish(error) {
            if (finished) return;
            finished = true;
            for (const timer of timers) clearTimeout(timer);
            for (const [observable, observer] of hooks) observable.remove(observer);
            if (origin) portal.position.copyFrom(origin);
            for (const slot of slots) { slot.gpu.destroy(); slot.read.destroy(); }
            status("portal-projection-pixels:" + JSON.stringify({ pass: !error, error: error && String(error), samples: slots.map(s => s.count) }));
        }
        function sample(camera) {
            const eye = eyes.indexOf(camera), slot = slots[eye];
            if (!slot || frame % 5 || frame === 0 || frame > 60 || finished) return;
            try {
                if (slot.pending) throw Error("Previous eye readback is still pending");
                slot.pending = true;
                const src = ao._originalColorPostProcess.inputTexture.texture._hardwareTexture.underlyingResource;
                const dst = camera.outputRenderTarget.getInternalTexture()._hardwareTexture.underlyingResource;
                if (src.width !== dst.width || src.height !== dst.height || dst.depthOrArrayLayers !== 2 ||
                    !(dst.usage & GPUTextureUsage.TEXTURE_BINDING)) throw Error("Expected equal-size scene color and sampleable stereo projection");
                const bindings = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
                    { binding: 0, resource: src.createView() },
                    { binding: 1, resource: dst.createView({ dimension: "2d", baseArrayLayer: eye, arrayLayerCount: 1 }) },
                    { binding: 2, resource: { buffer: slot.gpu } }
                ] });
                engine._endCurrentRenderPass();
                const encoder = engine._renderEncoder, pass = encoder.beginComputePass();
                pass.setPipeline(pipeline); pass.setBindGroup(0, bindings);
                pass.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8)); pass.end();
                encoder.copyBufferToBuffer(slot.gpu, 0, slot.read, 0, bytes);
                // Map only after the normal end-of-frame submit; don't force an
                // extra submit or access the projection image after XR release.
                const captured = frame;
                engine.onEndFrameObservable.addOnce(async () => {
                    if (finished) return;
                    try {
                        await slot.read.mapAsync(GPUMapMode.READ);
                        if (finished) return;
                        const result = classify(new Uint32Array(slot.read.getMappedRange()));
                        slot.read.unmap(); slot.pending = false;
                        status("projection-eye:" + JSON.stringify({ eye, frame: captured, ...result }));
                        if (result.opaque < 250 || result.empty < 250 || !result.shaded || result.holes || result.filled ||
                            result.white || result.black) slot.failed = true;
                        slot.count++;
                        if (slots.every(s => s.count === 12)) {
                            finish(slots.some(s => s.failed) ? "Missing scene, coverage change or color outlier; see projection-eye counts" : undefined);
                        }
                    } catch (error) { finish(error); }
                });
            } catch (error) { finish(error); }
        }
        hooks.push([scene.onDisposeObservable, scene.onDisposeObservable.addOnce(() => finish("Scene disposed"))]);
        timers.push(setTimeout(() => finish("Timed out waiting for both eye sequences"), 45000));
        timers.push(setTimeout(async () => {
            try {
                if (eyes.length !== 2 || !portal || !ao) throw Error("Expected a placed two-eye GT-VBAO portal");
                pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module: device.createShaderModule({ code }), entryPoint: "main" } });
                if (finished) return;
                for (const _ of eyes) slots.push({ pending: false, count: 0,
                    gpu: device.createBuffer({ size: bytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC }),
                    read: device.createBuffer({ size: bytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST }) });
                origin = portal.position.clone();
                hooks.push([scene.onBeforeRenderObservable, scene.onBeforeRenderObservable.add(() => {
                    frame++;
                    portal.position.x = origin.x + (frame <= 60 ? 0.16 * Math.sin(2 * Math.PI * frame / 30) : 0);
                })]);
                hooks.push([scene.onAfterCameraRenderObservable, scene.onAfterCameraRenderObservable.add(sample)]);
            } catch (error) { finish(error); }
        }, 6500));
    };
})();
