// Run with a WebGPU implementation, e.g. node checkPortalAoTransfer.mjs /path/to/webgpu/index.js
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";

const B = createRequire(import.meta.url)("babylonjs/babylon.max.js");
const { globals, create } = await import(process.argv[2] || "webgpu");
Object.assign(globalThis, globals);
const gpu = create([]);
const adapter = await gpu.requestAdapter();
assert.ok(adapter, "No WebGPU adapter");
const device = await adapter.requestDevice();
const store = { ...B.ShaderStore.ShadersStoreWGSL };
const ctx = vm.createContext({ BABYLON: { ShaderStore: { ShadersStoreWGSL: store, IncludesShadersStoreWGSL: { ...B.ShaderStore.IncludesShadersStoreWGSL } } } });
for (const name of ["gtvbao_cosine_validation", "ao_r8_validation"]) {
    vm.runInContext(readFileSync(new URL("../../Playground/Scripts/native_xr_portal_" + name + ".js", import.meta.url), "utf8"), ctx);
}
const combine = store.ssaoCombinePixelShader.match(/if \(uniforms\.portalSourceInGammaSpace[^]*?fragmentOutputs\.color\s*=\s*([^;]+);/)[0];
const helpers = B.ShaderStore.IncludesShadersStoreWGSL.helperFunctions;
const results = device.createBuffer({ size: 8 * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
const read = device.createBuffer({ size: results.size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
const decode = c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
const encode = c => c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
try {
    for (const exact of [false, true]) {
        const body = combine.replace(/#if USE_EXACT_SRGB_CONVERSIONS([^]*?)#else([^]*?)#endif/, (_, a, b) => exact ? a : b)
            .replace("uniforms.portalSourceInGammaSpace", "display").replace("fragmentOutputs.color", "result[id.x]");
        const module = device.createShaderModule({ code: `
            ${exact ? ["toLinearSpaceExact", "toGammaSpaceExact"].map(name => helpers.match(new RegExp("fn " + name + "[^}]+}"))[0]).join("\n") : ""}
            @group(0) @binding(0) var<storage, read_write> result: array<vec4f>;
            @compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id: vec3u) {
                let display = f32(id.x / 4u);
                var sceneColor = vec4f(0.02, 0.18, 0.9, 0.375);
                var ssaoColor = vec4f(array<f32,4>(0.0,0.25,0.5,1.0)[id.x % 4u]);
                ${body}
            }` });
        const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "main" } });
        const encoder = device.createCommandEncoder(), pass = encoder.beginComputePass();
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: results } }] }));
        pass.dispatchWorkgroups(8);
        pass.end();
        encoder.copyBufferToBuffer(results, 0, read, 0, read.size);
        device.queue.submit([encoder.finish()]);
        await read.mapAsync(GPUMapMode.READ);
        const values = new Float32Array(read.getMappedRange());
        for (let i = 0; i < 8; i++) {
            const v = [0, 0.25, 0.5, 1][i % 4];
            [0.02, 0.18, 0.9].forEach((c, ch) => {
                const want = i < 4 ? c * v : exact ? encode(decode(c) * v) : c * v ** (1 / 2.2);
                assert.ok(Math.abs(values[4 * i + ch] - want) < 0.00005, `${exact}:${i}:${ch} expected ${want}, got ${values[4 * i + ch]}`);
            });
            assert.equal(values[4 * i + 3], 0.375);
        }
        read.unmap();
    }
    console.log("Passed 16 linear/display RGBA probes on " + adapter.info.description);
} finally {
    read.destroy();
    results.destroy();
    device.destroy();
}
