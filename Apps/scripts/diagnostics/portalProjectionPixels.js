// Untimed Quest two-pass test. Load after the AO preludes and before the scene.
// Moves the portal on a stationary headset; does not sample the passthrough cameras.
(() => {
    const tile = 8, words = 12;
    const code = `
@group(0) @binding(0) var sceneColor: texture_2d<f32>;
@group(0) @binding(1) var projection: texture_2d<f32>;
struct Counts { coverage: vec4u, color: vec4u, source: vec4u }
@group(0) @binding(2) var<storage,read_write> tiles: array<Counts>;
const rasterReference = ${globalThis.__nativeArPortalSupersampleTownColor === true};
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) id: vec3u) {
    let size = vec2i(textureDimensions(projection));
    let start = vec2i(id.xy) * ${tile};
    if (any(start >= size)) { return; }
    let end = min(size, start + ${tile});
    var c: Counts;
    for (var y = start.y; y < end.y; y++) {
        for (var x = start.x; x < end.x; x++) {
            let reference = textureLoad(sceneColor, vec2i(x, select(y, size.y - 1 - y, rasterReference)), 0);
            let s = vec4i(round(clamp(reference, vec4f(0), vec4f(1)) * 255.0));
            let d = vec4i(round(clamp(textureLoad(projection, vec2i(x, size.y - 1 - y), 0), vec4f(0), vec4f(1)) * 255.0));
            c.source.w++;
            c.color.w += u32(d.a != s.a);
            c.source.z = max(c.source.z, u32(abs(d.a - s.a)));
            if (s.a == 0) {
                c.coverage.y++;
                c.coverage.w += u32(d.a > 8);
            }
            if (s.a != 255) { continue; }
            c.coverage.x++;
            c.coverage.z += u32(d.a < 254);
            c.color.x += u32(any(s.rgb - d.rgb > vec3i(3)));
            c.color.y += u32(all(d.rgb > vec3i(245)) && any(s.rgb < vec3i(210)));
            c.color.z += u32(all(d.rgb < vec3i(12)) && any(s.rgb > vec3i(64)));
            c.source.x += u32(all(s.rgb > vec3i(245)));
            c.source.y += u32(all(s.rgb < vec3i(12)));
        }
    }
    tiles[id.y * ((u32(size.x) + ${tile - 1}u) / ${tile}u) + id.x] = c;
}`;

    function classify(counts) {
        const totals = new Array(words).fill(0);
        for (let i = 0; i < counts.length; i += words) {
            for (let j = 0; j < words; j++) {
                if (j === 10) totals[j] = Math.max(totals[j], counts[i + j]);
                else totals[j] += counts[i + j];
            }
        }
        const [opaque, empty, holes, filled, shaded, white, black, alphaChanged, sourceWhite, sourceBlack, maxAlphaDelta, pixels] = totals;
        return { pixels, opaque, empty, shaded, holes, filled, white, black, alphaChanged, maxAlphaDelta, sourceWhite, sourceBlack };
    }

    const start = globalThis.__nativeArPortalStartProfile;
    globalThis.__nativeArPortalStartProfile = (scene, status) => {
        start(scene, status);
        const engine = scene.getEngine(), device = engine._device;
        const portal = scene.getTransformNodeByName("rootPortal"), eyes = scene.activeCamera.rigCameras;
        const ao = scene.postProcessRenderPipelineManager.supportedPipelines.find(p => p.name === "native-xr-portal-ssao2");
        const slots = [], hooks = [], timers = [];
        const filtered = globalThis.__nativeArPortalSupersampleTownColor === true;
        let origin, pipeline, sampler, downsample, frame = 0, finished = false;
        function finish(error) {
            if (finished) return;
            finished = true;
            for (const timer of timers) clearTimeout(timer);
            for (const [observable, observer] of hooks) observable.remove(observer);
            if (origin) portal.position.copyFrom(origin);
            for (const slot of slots) { slot.gpu?.destroy(); slot.read?.destroy(); slot.reference?.destroy(); }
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
                const scale = filtered ? 1.25 : 1;
                if (src.width !== Math.floor(dst.width * scale) || src.height !== Math.floor(dst.height * scale) || dst.depthOrArrayLayers !== 2 ||
                    !(dst.usage & GPUTextureUsage.TEXTURE_BINDING)) throw Error("Unexpected scene color size or non-sampleable stereo projection");
                const width = Math.ceil(dst.width / tile), height = Math.ceil(dst.height / tile);
                const bytes = width * height * words * 4;
                slot.gpu ??= device.createBuffer({ size: bytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
                slot.read ??= device.createBuffer({ size: bytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
                if (slot.read.size !== bytes) throw Error("Projection resized during comparison");
                engine._endCurrentRenderPass();
                const encoder = engine._renderEncoder;
                if (filtered) {
                    slot.reference ??= device.createTexture({ size: [dst.width, dst.height], format: "rgba8unorm",
                        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
                    const pass = encoder.beginRenderPass({ colorAttachments: [{ view: slot.reference.createView(), loadOp: "clear",
                        clearValue: [0, 0, 0, 0], storeOp: "store" }] });
                    pass.setPipeline(downsample);
                    pass.setBindGroup(0, device.createBindGroup({ layout: downsample.getBindGroupLayout(0), entries: [
                        {binding: 0, resource: src.createView()}, {binding: 1, resource: sampler}
                    ] }));
                    pass.draw(6); pass.end();
                }
                const bindings = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
                    { binding: 0, resource: (slot.reference ?? src).createView() },
                    { binding: 1, resource: dst.createView({ dimension: "2d", baseArrayLayer: eye, arrayLayerCount: 1 }) },
                    { binding: 2, resource: { buffer: slot.gpu } }
                ] });
                const pass = encoder.beginComputePass();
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
                        if (result.pixels !== dst.width * dst.height || result.opaque < 250 || result.empty < 250 || !result.shaded || result.holes || result.filled ||
                            result.white || result.black || result.alphaChanged) slot.failed = true;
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
                if (filtered) {
                    // Pure color, no AO, using the same two triangles as PostProcessManager.
                    // Raster interpolation and UNORM conversion belong in the reference too.
                    const module = device.createShaderModule({ code: `
struct Vertex { @builtin(position) p: vec4f, @location(0) uv: vec2f }
@vertex fn vs(@builtin(vertex_index) i: u32) -> Vertex {
    let vertices = array<vec2f,6>(vec2f(1,1),vec2f(-1,1),vec2f(-1,-1),vec2f(1,1),vec2f(-1,-1),vec2f(1,-1));
    let p = vertices[i]; return Vertex(vec4f(p,0,1), p*0.5+0.5);
}
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var linearClamp: sampler;
@fragment fn fs(v: Vertex) -> @location(0) vec4f { return textureSample(source, linearClamp, v.uv); }` });
                    downsample = await device.createRenderPipelineAsync({ layout: "auto", vertex: { module, entryPoint: "vs" },
                        fragment: { module, entryPoint: "fs", targets: [{format: "rgba8unorm"}] } });
                    sampler = device.createSampler({ minFilter: "linear", magFilter: "linear" });
                }
                if (finished) return;
                for (const _ of eyes) slots.push({ pending: false, count: 0 });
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
