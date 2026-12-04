// Untimed, after the GT-VBAO preludes. Test the installed WGSL on the scene device.
(() => {
    const start = globalThis.__nativeArPortalStartProfile;
    globalThis.__nativeArPortalStartProfile = (scene, status) => {
        start(scene, status);
        check(scene.getEngine()._device)
            .then((n) => status("portal-ao-upsample:pass:" + n))
            .catch((e) => status("portal-ao-upsample:fail:" + e));
    };
    async function check(device) {
        const shader = BABYLON.ShaderStore.ShadersStoreWGSL.ssaoCombinePixelShader;
        const part = (from, to) => {
            const a = shader.indexOf("fn " + from),
                b = shader.indexOf(to, a);
            if (a < 0 || b < 0) throw Error("Missing shipped " + from);
            return shader.slice(a, b);
        };
        const module = device.createShaderModule({
            code: `
            @group(0) @binding(0) var textureSampler: texture_2d<f32>;
            @group(0) @binding(1) var textureSamplerSampler: sampler;
            @group(0) @binding(2) var geometrySampler: texture_2d<f32>;
            @group(0) @binding(3) var depthSampler: texture_2d<f32>;
            @group(0) @binding(4) var<storage,read_write> out: array<f32>;
            struct U { maxZ:f32, projection:mat4x4f, xViewport:f32, yViewport:f32 }
            const uniforms = U(10.0, mat4x4f(), 1.0, 1.0);
            ${part("portalViewPosition", "var normalSampler")}
            ${part("portalAoTaps", "fn portalUpsampleAo")}
            @compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id: vec3u) {
                let dims = textureDimensions(textureSampler);
                let grid = 4u * dims + 1u;
                let uv = vec2f(id.xy) / vec2f(grid - 1u);
                out[id.y * grid.x + id.x] = portalSurfaceAo(uv);
            }`,
        });
        const pipeline = device.createComputePipeline({ layout: "auto", compute: { module, entryPoint: "main" } });
        const sampler = device.createSampler({ addressModeU: "repeat", addressModeV: "mirror-repeat" });
        let count = 0;
        for (const [w, h, neutral, loneNeighbor] of [
            [2, 1, false, true],
            [1, 1, false],
            [1, 5, false],
            [4, 1, false],
            [3, 5, false],
            [3, 5, true],
        ]) {
            const resources = [];
            const texture = (format, bytes, stride) => {
                const t = device.createTexture({ size: [w, h], format, usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING });
                resources.push(t);
                device.queue.writeTexture({ texture: t }, bytes, { bytesPerRow: w * stride }, [w, h]);
                return t.createView();
            };
            const grid = [4 * w + 1, 4 * h + 1],
                size = 4 * grid[0] * grid[1];
            const ao = Uint8Array.from({ length: w * h }, (_, i) => (neutral ? 255 : [37, 254, 0, 193, 255, 72, 141][i % 7]));
            const depths = Uint8Array.from(ao, (_, i) => [128, 128, 192, 0][i % 4]);
            const geom = Uint8Array.from({ length: w * h * 4 }, (_, k) =>
                k % 4 === 2 ? ((k >> 2) % 5 === 3 ? 0 : 255) : k % 4 === 3 ? 128 : 0,
            );
            if (loneNeighbor) {
                // At the first texel center the only valid geometry tap is its
                // black neighbor with zero weight. It must cause no darkening.
                geom[2] = 0;
                ao[1] = 0;
            }
            const index = (x, y) => Math.max(0, Math.min(h - 1, y)) * w + Math.max(0, Math.min(w - 1, x));
            try {
                const output = device.createBuffer({ size, usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.STORAGE });
                resources.push(output);
                const read = device.createBuffer({ size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
                resources.push(read);
                const group = device.createBindGroup({
                    layout: pipeline.getBindGroupLayout(0),
                    entries: [
                        { binding: 0, resource: texture("r8unorm", ao, 1) },
                        { binding: 1, resource: sampler },
                        { binding: 2, resource: texture("rgba8unorm", geom, 4) },
                        { binding: 3, resource: texture("r8unorm", depths, 1) },
                        { binding: 4, resource: { buffer: output } },
                    ],
                });
                const enc = device.createCommandEncoder(),
                    pass = enc.beginComputePass();
                pass.setPipeline(pipeline);
                pass.setBindGroup(0, group);
                pass.dispatchWorkgroups(...grid);
                pass.end();
                enc.copyBufferToBuffer(output, 0, read, 0, size);
                device.queue.submit([enc.finish()]);
                await read.mapAsync(GPUMapMode.READ);
                const result = new Float32Array(read.getMappedRange());
                for (let y = 0; y < grid[1]; y++)
                    for (let x = 0; x < grid[0]; x++) {
                        const cx = x / 4 - 0.5,
                            cy = y / 4 - 0.5,
                            bx = Math.floor(cx),
                            by = Math.floor(cy);
                        let expected = 1;
                        if (depths[index(Math.floor(x / 4), Math.floor(y / 4))] === 128) {
                            for (let j = 0; j < 2; j++)
                                for (let i = 0; i < 2; i++) {
                                    const k = index(bx + i, by + j);
                                    if (!geom[k * 4 + 2]) continue;
                                    const weight = (i ? cx - bx : 1 - cx + bx) * (j ? cy - by : 1 - cy + by);
                                    expected -= (1 - ao[k] / 255) * weight;
                                }
                        }
                        const actual = result[y * grid[0] + x];
                        if (!(Math.abs(expected - actual) < 0.00001)) throw Error([w, h, x, y, expected, actual].join(","));
                        count++;
                    }
                read.unmap();
            } finally {
                resources.forEach((r) => r.destroy());
            }
        }
        return count;
    }
})();
