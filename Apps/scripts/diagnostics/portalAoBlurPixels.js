// Untimed Quest prelude: independently check the two R8 filters in each eye.
(() => {
    const shader = `
@group(0) @binding(0) var geometry: texture_2d<f32>;
@group(0) @binding(1) var visibility: texture_2d<f32>;
@group(0) @binding(2) var horizontal: texture_2d<f32>;
@group(0) @binding(3) var vertical: texture_2d<f32>;
@group(0) @binding(4) var<uniform> projection: vec4f;
@group(0) @binding(5) var<storage, read_write> result: array<vec2u>;

fn position(p: vec2i, size: vec2i, depth: f32, zSign: f32) -> vec3f {
    let ndc = (vec2f(p) + 0.5) / vec2f(size) * 2.0 - 1.0;
    return vec3f((ndc - projection.xy * zSign) * projection.zw * depth, zSign * depth);
}
fn inputAo(p: vec2i, axis: vec2i) -> f32 {
    if (axis.x == 1) { return textureLoad(visibility, p, 0).r; }
    return textureLoad(horizontal, p, 0).r;
}
fn expected(p: vec2i, size: vec2i, axis: vec2i) -> f32 {
    let c = textureLoad(geometry, p, 0);
    let depth = abs(c.w);
    if (depth == 0.0 || dot(c.xyz, c.xyz) <= 0.5) { return inputAo(p, axis); }
    let center = position(p, size, depth, sign(c.w));
    var total = 0.0;
    var weights = 0.0;
    for (var i = -2; i <= 2; i++) {
        let q = p + i * axis;
        if (any(q < vec2i(0)) || any(q >= size)) { continue; }
        let t = textureLoad(geometry, q, 0);
        if (t.w == 0.0 || dot(t.xyz, t.xyz) < 0.5) { continue; }
        if (abs(dot(c.xyz, position(q, size, abs(t.w), sign(c.w)) - center)) > 0.04 + 0.004 * depth) { continue; }
        let weight = select(2.0, 1.0, abs(i) == 2);
        total += weight * inputAo(q, axis);
        weights += weight;
    }
    return total / weights;
}
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) {
    let p = vec2i(id.xy);
    let size = vec2i(textureDimensions(geometry));
    if (any(p >= size)) { return; }
    let h = textureLoad(horizontal, p, 0).r;
    let v = textureLoad(vertical, p, 0).r;
    let reference = vec2f(expected(p, size, vec2i(1, 0)), expected(p, size, vec2i(0, 1)));
    let quantized = floor(reference * 255.0 + 0.5) / 255.0;
    result[p.y * size.x + p.x] = vec2u(pack4x8unorm(vec4f(h, v, quantized)), pack4x8unorm(vec4f(textureLoad(visibility, p, 0).r)));
}`;

    const start = globalThis.__nativeArPortalStartProfile;
    globalThis.__nativeArPortalStartProfile = (scene, status) => {
        start(scene, status);
        const engine = scene.getEngine(), device = engine._device, eyes = scene.activeCamera.rigCameras;
        const root = scene.getTransformNodeByName("rootPortal");
        const ao = scene.postProcessRenderPipelineManager.supportedPipelines.find(p => p.name === "native-xr-portal-ssao2");
        const hooks = [], buffers = [], samples = [0, 0], peaks = [0, 0], changed = [0, 0];
        let frame = 0, pipeline, position, finished = false;
        function finish(error) {
            if (finished) return;
            finished = true;
            clearTimeout(timeout);
            clearTimeout(launch);
            for (const [observable, observer] of hooks) observable.remove(observer);
            if (position) root.position.copyFrom(position);
            for (const b of buffers) b.destroy();
            status("portal-blur-pixels:" + JSON.stringify({pass: !error, error: error && String(error), samples, peaks, changed}));
        }
        const timeout = setTimeout(() => finish("Missing eye samples"), 45000);
        const launch = setTimeout(async () => {
            try {
                pipeline = await device.createComputePipelineAsync({layout: "auto", compute: {module: device.createShaderModule({code: shader}), entryPoint: "main"}});
                if (finished) return;
                if (!ao || !root || eyes.length !== 2) throw Error("Expected placed two-eye GT-VBAO scene");
                position = root.position.clone();
                const targets = [ao._ssaoPostProcess, ao._blurHPostProcess, ao._blurVPostProcess, ao._ssaoCombinePostProcess];
                const slots = [];
                function buffer(size, usage) {
                    const b = device.createBuffer({size, usage});
                    buffers.push(b);
                    return b;
                }
                hooks.push([scene.onBeforeRenderObservable, scene.onBeforeRenderObservable.add(() => {
                    frame++;
                    root.position.x = position.x + (frame <= 48 ? 0.20 * Math.sin(frame * Math.PI / 12) : 0);
                })]);
                hooks.push([scene.onAfterCameraRenderObservable, scene.onAfterCameraRenderObservable.add(camera => {
                    const eye = eyes.indexOf(camera);
                    if (eye < 0 || !frame || frame > 48 || frame % 6) return;
                    try {
                        const tex = targets.map(t => t.inputTexture.texture._hardwareTexture.underlyingResource);
                        const {width, height} = tex[0], size = width * height * 8;
                        if (!tex.every(t => t.width === width && t.height === height) || !tex.slice(1).every(t => t.format === "r8unorm")) {
                            throw Error("Expected matching geometry and R8 blur grids");
                        }
                        const slot = slots[eye] ??= {
                            uniform: buffer(16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST),
                            output: buffer(size, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC),
                            read: buffer(size, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST),
                        };
                        if (slot.pending || slot.read.size !== size) throw Error("Overlapping readback or resized eye");
                        slot.pending = true;
                        const m = camera.getProjectionMatrix().m;
                        device.queue.writeBuffer(slot.uniform, 0, new Float32Array([m[8], m[9], 1 / m[0], 1 / m[5]]));
                        const entries = tex.map((t, binding) => ({binding, resource: t.createView()}));
                        entries.push({binding: 4, resource: {buffer: slot.uniform}}, {binding: 5, resource: {buffer: slot.output}});
                        engine._endCurrentRenderPass();
                        const enc = engine._renderEncoder, pass = enc.beginComputePass();
                        pass.setPipeline(pipeline);
                        pass.setBindGroup(0, device.createBindGroup({layout: pipeline.getBindGroupLayout(0), entries}));
                        pass.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8));
                        pass.end();
                        enc.copyBufferToBuffer(slot.output, 0, slot.read, 0, size);
                        engine.onEndFrameObservable.addOnce(async () => {
                            if (finished) return;
                            try {
                                await slot.read.mapAsync(GPUMapMode.READ);
                                if (finished) return;
                                const pairs = new Uint32Array(slot.read.getMappedRange()), contrast = [0, 0];
                                for (let j = 0; j < pairs.length; j += 2) {
                                    const p = pairs[j], h = p & 255, v = (p >>> 8) & 255, raw = pairs[j + 1] & 255;
                                    peaks[0] = Math.max(peaks[0], Math.abs(h - ((p >>> 16) & 255)));
                                    peaks[1] = Math.max(peaks[1], Math.abs(v - (p >>> 24)));
                                    contrast[0] += Math.abs(h - raw) > 1;
                                    contrast[1] += Math.abs(v - h) > 1;
                                }
                                slot.read.unmap();
                                slot.pending = false;
                                if (contrast.some(n => n < 32) || peaks.some(n => n > 1)) throw Error("Missing filtered detail or incorrect R8 result");
                                changed[0] += contrast[0];
                                changed[1] += contrast[1];
                                samples[eye]++;
                                if (samples.every(n => n === 8)) finish();
                            } catch (err) { finish(err); }
                        });
                    } catch (err) { finish(err); }
                })]);
            } catch (err) { finish(err); }
        }, 8500);
        hooks.push([scene.onDisposeObservable, scene.onDisposeObservable.addOnce(() => finish("Scene disposed"))]);
    };
})();
