// Run after native_xr_portal_gtvbao_cosine_validation.js, without an XR session.
globalThis.__babylonPlaygroundSelfManagedScript = true;
(async () => {
    const device = await (await navigator.gpu.requestAdapter()).requestDevice();
    const geometry = BABYLON.ShaderStore.ShadersStoreWGSL.portalAoGeometryPixelShader;
    const entry = "fn portalViewPosition";
    if (!geometry?.includes(entry)) throw new Error("Load the portal GT-VBAO shader before this probe.");
    // Run the shipped reduction body, replacing only Babylon's shader declarations.
    const code = `
struct FragmentInputs { @builtin(position) position: vec4f, @location(0) vUV: vec2f }
struct FragmentOutputs { @location(0) color: vec4f }
@group(0) @binding(0) var depthSampler: texture_2d<f32>;
@group(0) @binding(1) var normalSampler: texture_2d<f32>;
struct Uniforms { maxZ: f32, projection: mat4x4f, xViewport: f32, yViewport: f32, normalToView: mat3x3f }
const uniforms = Uniforms(48.0, mat4x4f(), 1.0, 1.0, mat3x3f(vec3f(1,0,0), vec3f(0,1,0), vec3f(0,0,1)));
@vertex fn vs(@builtin(vertex_index) i: u32) -> FragmentInputs {
    let uv = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
    return FragmentInputs(vec4f(uv * 2.0 - 1.0, 0, 1), uv);
}
` + geometry.slice(geometry.indexOf(entry)).replace("-> FragmentOutputs {", "-> FragmentOutputs { var fragmentOutputs: FragmentOutputs;");
    const module = device.createShaderModule({ code });
    const pipeline = device.createRenderPipeline({ layout: "auto", vertex: { module, entryPoint: "vs" },
        fragment: { module, entryPoint: "main", targets: [{ format: "rgba16float" }] } });
    const input = format => device.createTexture({ size: [2, 2], format, usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING });
    const depth = input("rgba16float"), normal = input("rgba8snorm");
    const target = device.createTexture({ size: [1, 1], format: "rgba16float", usage: GPUTextureUsage.COPY_SRC | GPUTextureUsage.RENDER_ATTACHMENT });
    const read = device.createBuffer({ size: 256, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    try {
        const bindings = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
            { binding: 0, resource: depth.createView() }, { binding: 1, resource: normal.createView() }
        ] });
        const one = 0x3c00, farClip = 0x5200; // 1 and 48 in binary16.
        for (const [name, signs, z, depths = [one, one, one, one], expectedDepth = one] of [
            ["aligned", [1, 1, 1, 1], 1], ["opposed", [1, -1, -1, 1], 1],
            ["reverse-opposed", [-1, 1, 1, -1], -1], ["majority", [1, -1, -1, -1], -1], ["cutout", [0, 0, 0, 0], 0],
            ["empty-and-clipped", [1, -1, 1, -1], 0, [0, farClip, 0, farClip], 0],
            ["one-covered", [-1, -1, 1, -1], 1, [0, farClip, one, 0]]
        ]) {
            const depths16 = new Uint16Array(16);
            depths.forEach((value, i) => { depths16[4 * i] = value; });
            device.queue.writeTexture({ texture: depth }, depths16, { bytesPerRow: 16 }, [2, 2]);
            const normals = new Int8Array(16);
            signs.forEach((sign, i) => { normals[4 * i + 2] = 127 * sign; });
            device.queue.writeTexture({ texture: normal }, normals, { bytesPerRow: 8 }, [2, 2]);
            const encoder = device.createCommandEncoder();
            const pass = encoder.beginRenderPass({ colorAttachments: [{ view: target.createView(), loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, 0] }] });
            pass.setPipeline(pipeline);
            pass.setBindGroup(0, bindings);
            pass.draw(3);
            pass.end();
            encoder.copyTextureToBuffer({ texture: target }, { buffer: read, bytesPerRow: 256 }, [1, 1]);
            device.queue.submit([encoder.finish()]);
            await read.mapAsync(GPUMapMode.READ);
            const words = Array.from(new Uint16Array(read.getMappedRange(), 0, 4), w => w === 0x8000 ? 0 : w);
            read.unmap();
            const expected = [0, 0, z === 0 ? 0 : z > 0 ? one : 0xbc00, expectedDepth];
            if (words.some((w, i) => w !== expected[i])) throw new Error(name + ": expected binary16 " + expected + ", got " + words);
            console.log("portal-geometry-pixel:" + name + ":" + words);
        }
    } finally {
        read.destroy();
        target.destroy();
        normal.destroy();
        depth.destroy();
    }
    TestUtils.exit(0);
})().catch(err => { console.error(err.stack || String(err)); TestUtils.exit(1); });
