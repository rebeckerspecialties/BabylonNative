// Run after native_xr_portal_gtvbao_cosine_validation.js, without starting XR.
globalThis.__babylonPlaygroundSelfManagedScript = true;
(async () => {
    const device = await (await navigator.gpu.requestAdapter()).requestDevice();
    const shader = BABYLON.ShaderStore.ShadersStoreWGSL.ssao2PixelShader;
    const acos = shader.match(/fn portalAcos\([^}]+}/)?.[0];
    const projection = shader.match(/let projectedSquared[^;]+;\s*let inverseProjected[^;]+;\s*let sinGamma[^;]+;/)?.[0];
    if (!acos || !projection) throw new Error("Missing portal slice-angle arithmetic");
    const n = 65536, size = n * 8;
    const code = `${acos}
@group(0) @binding(0) var<storage, read_write> results: array<vec2f>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) gid: vec3u) {
    let normalTangent = f32(gid.x) / 65536.0;
    let normalView = 0.00002;
    ${projection}
    results[gid.x] = vec2f(sinGamma, portalAcos(abs(sinGamma)));
}`;
    const pipe = device.createComputePipeline({ layout: "auto", compute: { module: device.createShaderModule({code}), entryPoint: "main" } });
    const out = device.createBuffer({size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC});
    const read = device.createBuffer({size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ});
    try {
        const enc = device.createCommandEncoder(), pass = enc.beginComputePass();
        pass.setPipeline(pipe);
        pass.setBindGroup(0, device.createBindGroup({layout: pipe.getBindGroupLayout(0), entries: [{binding: 0, resource: {buffer: out}}]}));
        pass.dispatchWorkgroups(n / 64);
        pass.end();
        enc.copyBufferToBuffer(out, 0, read, 0, size);
        device.queue.submit([enc.finish()]);
        await read.mapAsync(GPUMapMode.READ);
        const values = new Float32Array(read.getMappedRange());
        let overshoots = 0, invalid = 0;
        for (let i = 0; i < values.length; i += 2) {
            if (values[i] > 1) ++overshoots;
            if (!Number.isFinite(values[i+1]) || values[i+1] < 0 || values[i+1] > Math.PI) ++invalid;
        }
        const first = values[1];
        read.unmap();
        console.log("portal-grazing:" + JSON.stringify({samples: n, overshoots, invalid, first}));
        if (invalid || Math.abs(first - Math.PI / 2) > 1e-5) throw new Error("Invalid portal slice angle or missing compute output");
    } finally {
        read.destroy();
        out.destroy();
    }
    TestUtils.exit(0);
})().catch(e => { console.error(String(e.stack || e)); TestUtils.exit(1); });
