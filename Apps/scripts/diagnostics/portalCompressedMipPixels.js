// Untimed WebGPU upload check. Load after the AO preludes and before the portal.
(() => {
    const start = globalThis.__nativeArPortalStartProfile;
    globalThis.__nativeArPortalStartProfile = (scene, status) => {
        start(scene, status);
        check(scene.getEngine()).then(
            values => status("portal-compressed-mip:pass:" + JSON.stringify(values)),
            error => status("portal-compressed-mip:fail:" + String(error))
        );
    };

    // ASTC LDR void-extent blocks have one little-endian UNORM16 value per channel.
    function solidBlock(dst, at, channel) {
        dst.fill(255, at, at + 8);
        dst[at] = 0xfc;
        dst[at + 1] = 0xfd;
        dst.fill(0, at + 8, at + 16);
        dst.fill(255, at + 8 + 2 * channel, at + 10 + 2 * channel);
        dst.fill(255, at + 14, at + 16);
    }

    async function check(engine) {
        const d = engine._device, format = "astc-4x4-unorm";
        const texture = d.createTexture({ size: [128, 16, 2], mipLevelCount: 2, format, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
        const result = d.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
        const read = d.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        try {
            const mip = new Uint8Array(new ArrayBuffer(1056), 16, 1024);
            for (let i = 0; i < mip.length; i += 16) solidBlock(mip, i, i < 512 ? 0 : 1);
            engine._textureHelper.updateTexture(mip, texture, 64, 8, 2, format, 0, 1);
            mip.fill(0);
            const blue = new Uint8Array(16);
            solidBlock(blue, 0, 2);
            engine._textureHelper.updateTexture(blue, texture, 4, 4, 1, format, 1, 1, false, false, 60, 4);
            const module = d.createShaderModule({ code: `
                @group(0) @binding(0) var source: texture_2d_array<f32>;
                @group(0) @binding(1) var<storage, read_write> colors: array<u32, 4>;
                @compute @workgroup_size(4) fn main(@builtin(local_invocation_index) i: u32) {
                    let p = select(vec2i(0), vec2i(63,7), i%2u != 0u);
                    colors[i] = pack4x8unorm(textureLoad(source, p, i32(i/2u), 1));
                }` });
            const pipeline = d.createComputePipeline({ layout: "auto", compute: { module, entryPoint: "main" } });
            const group = d.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
                { binding: 0, resource: texture.createView({ dimension: "2d-array" }) },
                { binding: 1, resource: { buffer: result } }
            ] });
            const encoder = d.createCommandEncoder(), pass = encoder.beginComputePass();
            pass.setPipeline(pipeline);
            pass.setBindGroup(0, group);
            pass.dispatchWorkgroups(1);
            pass.end();
            encoder.copyBufferToBuffer(result, 0, read, 0, 16);
            d.queue.submit([encoder.finish()]);
            await read.mapAsync(GPUMapMode.READ);
            const values = Array.from(new Uint32Array(read.getMappedRange()), v => v.toString(16));
            read.unmap();
            if (values.join() !== "ff0000ff,ff0000ff,ff00ff00,ffff0000") throw new Error("Unexpected RGBA8 texels: " + values);
            return values;
        } finally {
            read.destroy();
            result.destroy();
            texture.destroy();
        }
    }
})();
