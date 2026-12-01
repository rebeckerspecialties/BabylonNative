// Untimed prelude after the GT-VBAO presets. Sample the actual emitter resource, not a second KTX load.
(() => {
    const profile = globalThis.__nativeArPortalStartProfile;
    globalThis.__nativeArPortalStartProfile = (scene, status) => {
        profile?.(scene, status);
        setTimeout(() => compare(scene).then(result => status("portal-flare-pixels:" + JSON.stringify(result)),
            error => status("portal-flare-error:" + String(error))), 8000);
    };

    async function compare(scene) {
        const systems = scene.particleSystems;
        const flare = systems[0]?.particleTexture?.getInternalTexture();
        if (!flare || systems.length !== 3 || !systems.every(p => p.getActiveCount() > 0 &&
            p.particleTexture.isReady() && p.particleTexture.getInternalTexture() === flare)) {
            throw new Error("Expected three live doorway emitters sharing one ready texture");
        }
        const d = scene.getEngine()._device, actual = flare._hardwareTexture.underlyingResource;
        if (!d.features.has("texture-compression-astc") || actual.format !== "astc-4x4-unorm" || actual.mipLevelCount !== 10) throw new Error(
            "Expected the complete linear ASTC chain, got " + [systems[0].particleTexture.url, actual.format, actual.mipLevelCount,
                scene.getEngine().getCaps().astc, d.features.has("texture-compression-astc")].join(","));
        let reference, output, mapped;
        try {
            await new Promise((resolve, reject) => {
                reference = new BABYLON.Texture("app:///Scripts/native_xr_portal_particle_flare.png", scene, false, true, 3, resolve, reject);
            });
            // onLoad can precede submission of Babylon's mip blits. Sample in the next frame, after endFrame submitted them.
            await new Promise(resolve => scene.onAfterRenderObservable.addOnce(() => scene.onBeforeRenderObservable.addOnce(resolve)));
            const original = reference.getInternalTexture()._hardwareTexture.underlyingResource;
            if (original.format !== "rgba8unorm" || original.mipLevelCount !== 10) throw new Error("Unexpected reference format or mip count");
            const shader = d.createShaderModule({ code: `
                @group(0) @binding(0) var a: texture_2d<f32>;
                @group(0) @binding(1) var b: texture_2d<f32>;
                @group(0) @binding(2) var s: sampler;
                @group(0) @binding(3) var<storage, read_write> results: array<vec2u>;
                @compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) p: vec3u) {
                    let uv = (vec2f(p.xy) + 0.5) / 128.;
                    results[p.x + p.y * 128u + p.z * 16384u] = vec2u(
                        pack4x8unorm(textureSampleLevel(a, s, uv, f32(p.z))),
                        pack4x8unorm(textureSampleLevel(b, s, uv, f32(p.z))));
                }` });
            const pipe = d.createComputePipeline({ layout: "auto", compute: { module: shader, entryPoint: "main" } });
            const size = 128 * 128 * 10 * 8;
            output = d.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
            mapped = d.createBuffer({ size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
            const group = d.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [
                { binding: 0, resource: original.createView() }, { binding: 1, resource: actual.createView() },
                { binding: 2, resource: d.createSampler({ minFilter: "linear", magFilter: "linear", mipmapFilter: "linear", addressModeU: "repeat", addressModeV: "repeat" }) },
                { binding: 3, resource: { buffer: output } },
            ] });
            const encoder = d.createCommandEncoder(), pass = encoder.beginComputePass();
            pass.setPipeline(pipe); pass.setBindGroup(0, group); pass.dispatchWorkgroups(16, 16, 10); pass.end();
            encoder.copyBufferToBuffer(output, 0, mapped, 0, size); d.queue.submit([encoder.finish()]);
            await mapped.mapAsync(GPUMapMode.READ);
            const bytes = new Uint8Array(mapped.getMappedRange());
            const levels = [];
            for (let mip = 0; mip < 10; ++mip) {
                let sum = 0, peak = 0, brightness = 0, opaque = true;
                for (let i = mip * 16384 * 8; i < (mip + 1) * 16384 * 8; i += 8) {
                    brightness += bytes[i];
                    opaque &&= bytes[i + 3] === 255 && bytes[i + 7] === 255;
                    for (let c = 0; c < 3; ++c) {
                        const delta = bytes[i + c] - bytes[i + c + 4];
                        sum += delta * delta;
                        peak = Math.max(peak, Math.abs(delta));
                    }
                }
                levels.push({ rms: Math.sqrt(sum / (3 * 16384)), peak, opaque, mean: brightness / 16384 });
            }
            mapped.unmap();
            return { pass: levels.every(x => x.opaque && x.mean > 10 && x.rms <= 1.5 && x.peak <= 10), levels };
        } finally {
            reference?.dispose(); output?.destroy(); mapped?.destroy();
        }
    }
})();
