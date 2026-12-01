// Untimed hardware reference for the portal's source-baked diffuse lighting.
(() => {
    const start = globalThis.__nativeArPortalStartProfile;
    globalThis.__nativeArPortalStartProfile = (scene, status) => {
        start(scene, status);
        const cube = scene.environmentTexture;
        if (!cube) { status("portal-irradiance:fail:missing environment"); return; }
        const check = () => compare(cube, scene.getEngine()._device)
            .then(error => status("portal-irradiance:" + (error < 0.001 ? "pass:" : "fail:") + error))
            .catch(error => status("portal-irradiance:fail:" + error));
        if (cube.isReady()) check(); else cube.onLoadObservable.addOnce(check);
    };
    async function compare(cube, device) {
        const texture = cube.getInternalTexture()._hardwareTexture.underlyingResource;
        if (texture.format !== "astc-8x8-unorm-srgb") throw new Error("Unexpected format: " + texture.format);
        const n = cube.getSize().width, faceLength = n * n * 4, size = 6 * faceLength * 4;
        const output = device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
        let staging;
        try {
            staging = device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
            const module = device.createShaderModule({ code: `
                @group(0) @binding(0) var env: texture_2d_array<f32>;
                @group(0) @binding(1) var<storage, read_write> pixels: array<vec4f>;
                @compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) p: vec3u) {
                    let dim = textureDimensions(env);
                    if (all(p.xy < dim)) {
                        pixels[(p.z * dim.y + p.y) * dim.x + p.x] = textureLoad(env, vec2i(p.xy), i32(p.z), 0);
                    }
                }` });
            const pipeline = device.createComputePipeline({ layout: "auto", compute: { module, entryPoint: "main" } });
            const encoder = device.createCommandEncoder(), pass = encoder.beginComputePass();
            pass.setPipeline(pipeline);
            pass.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
                { binding: 0, resource: texture.createView({ dimension: "2d-array", mipLevelCount: 1 }) },
                { binding: 1, resource: { buffer: output } },
            ] }));
            pass.dispatchWorkgroups(Math.ceil(n / 8), Math.ceil(n / 8), 6);
            pass.end();
            encoder.copyBufferToBuffer(output, 0, staging, 0, size);
            device.queue.submit([encoder.finish()]);
            await staging.mapAsync(GPUMapMode.READ);
            const pixels = new Float32Array(staging.getMappedRange());
            const info = { size: n, gammaSpace: false, type: BABYLON.Constants.TEXTURETYPE_FLOAT, format: BABYLON.Constants.TEXTUREFORMAT_RGBA };
            ["right", "left", "up", "down", "front", "back"].forEach((face, i) => {
                info[face] = pixels.subarray(i * faceLength, (i + 1) * faceLength);
            });
            const sampled = BABYLON.CubeMapToSphericalPolynomialTools.ConvertCubeMapToSphericalPolynomial(info);
            let error = 0;
            for (const key of ["x", "y", "z", "xx", "yy", "zz", "xy", "yz", "zx"]) {
                const baked = cube.sphericalPolynomial[key];
                for (const channel of ["x", "y", "z"]) error = Math.max(error, Math.abs(sampled[key][channel] - baked[channel]));
            }
            return error;
        } finally {
            staging?.destroy();
            output.destroy();
        }
    }
})();
