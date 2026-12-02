// Untimed native multiview feasibility check. Does not replace the portal's renderer.
function comparePortalStereoGeometry(a, b, pixels, components) {
    const plane = pixels * components;
    if (!pixels || ![1, 4].includes(components) || a.length !== 2 * plane || b.length !== a.length) throw Error("Invalid stereo readback layout");
    const changed = [0, 0], covered = [0, 0];
    let nonfinite = 0, silhouetteDisparity = 0;
    for (let j = 0; j < plane; j++) {
        const coverageChannel = j % components === components - 1;
        if (coverageChannel) silhouetteDisparity += (a[j] !== 0) !== (a[j + plane] !== 0);
        for (let eye = 0; eye < 2; eye++) {
            const k = eye * plane + j;
            changed[eye] += a[k] !== b[k];
            if (coverageChannel) covered[eye] += a[k] !== 0;
            nonfinite += (a[k] & 0x7c00) === 0x7c00 || (b[k] & 0x7c00) === 0x7c00;
        }
    }
    return {pass: !nonfinite && changed.every(x => x === 0) && covered.every(x => x > 32 && x < pixels - 32) && silhouetteDisparity > 32,
        changed, covered, silhouetteDisparity, nonfinite};
}

(() => {
    const profile = globalThis.__nativeArPortalStartProfile;
    globalThis.__nativeArPortalStartProfile = (scene, status) => {
        profile(scene, status);
        setTimeout(() => compare(scene).then(result => status("portal-mrt-stereo:" + JSON.stringify(result)))
            .catch(error => status("portal-mrt-stereo:fail:" + String(error.stack || error))), 6000);
    };
    async function compare(scene) {
        const device = scene.getEngine()._device, mesh = scene.getMeshByName("D1_ext_carrosserie");
        const eyes = scene.activeCamera.rigCameras;
        if (!mesh || eyes.length !== 2 || !device._nativeFeatures?.has("xr-stereo-multiview")) {
            throw Error("Missing stereo fixture: mesh=" + !!mesh + ", eyes=" + eyes.length + ", native features=" + Array.from(device._nativeFeatures || []));
        }
        const owned = [];
        const keep = resource => (owned.push(resource), resource);
        const size = 256;
        function upload(array, usage) {
            const b = keep(device.createBuffer({size: array.byteLength, usage: usage | GPUBufferUsage.COPY_DST}));
            device.queue.writeBuffer(b, 0, array);
            return b;
        }
        const formats = ["r16float", "rgba16float", "depth16unorm"];
        function targets() {
            return formats.map((format, i) => keep(device.createTexture({format, size: [size, size, 2],
                usage: GPUTextureUsage.RENDER_ATTACHMENT | (i < 2 ? GPUTextureUsage.COPY_SRC : 0)})));
        }
        device.pushErrorScope("validation");
        let pendingScope = true;
        try {
            const positions = upload(Float32Array.from(mesh.getVerticesData("position")), GPUBufferUsage.VERTEX);
            const normals = upload(Float32Array.from(mesh.getVerticesData("normal")), GPUBufferUsage.VERTEX);
            const indices = Uint32Array.from(mesh.getIndices()), index = upload(indices, GPUBufferUsage.INDEX);
            const matrices = [mesh.computeWorldMatrix(), ...eyes.map(c => c.getTransformationMatrix()), ...eyes.map(c => c.getViewMatrix())];
            const uniform = upload(Float32Array.from(matrices.flatMap(m => Array.from(m.m))), GPUBufferUsage.UNIFORM);
            const images = [targets(), targets()];
            const encoder = device.createCommandEncoder();
            for (const stereo of [false, true]) {
                const module = device.createShaderModule({code: `
struct Camera { world: mat4x4f, vp: array<mat4x4f,2>, view: array<mat4x4f,2> };
@group(0) @binding(0) var<uniform> camera: Camera;
struct Vertex { @builtin(position) clip: vec4f, @location(0) z: f32, @location(1) n: vec3f };
@vertex fn vs(@location(0) p: vec3f, @location(1) n: vec3f, @builtin(${stereo ? "view_index" : "instance_index"}) eye: u32) -> Vertex {
    let world = camera.world * vec4f(p,1);
    return Vertex(camera.vp[eye] * world, (camera.view[eye] * world).z, normalize((camera.world * vec4f(n,0)).xyz));
}
struct Geometry { @location(0) z: f32, @location(1) n: vec4f };
@fragment fn fs(v: Vertex) -> Geometry { return Geometry(v.z, vec4f(normalize(v.n),1)); }`});
                const views = stereo ? { _xrViewCount: 2 } : {};
                const pipeline = device.createRenderPipeline({...views, layout: "auto",
                    vertex: {module, entryPoint: "vs", buffers: [0,1].map(shaderLocation => ({arrayStride: 12,
                        attributes: [{shaderLocation, format: "float32x3", offset: 0}]}))},
                    fragment: {module, entryPoint: "fs", targets: formats.slice(0,2).map(format => ({format}))},
                    depthStencil: {format: formats[2], depthWriteEnabled: true, depthCompare: "greater-equal"}});
                const group = device.createBindGroup({layout: pipeline.getBindGroupLayout(0), entries: [{binding: 0, resource: {buffer: uniform}}]});
                for (let eye = 0; eye < (stereo ? 1 : 2); eye++) {
                    const v = images[Number(stereo)].map(t => t.createView({dimension: stereo ? "2d-array" : "2d", baseArrayLayer: eye, arrayLayerCount: stereo ? 2 : 1}));
                    const pass = encoder.beginRenderPass({...views, colorAttachments: v.slice(0,2).map(view => ({
                        view, loadOp: "clear", storeOp: "store", clearValue: [0,0,0,0]})),
                        depthStencilAttachment: {view: v[2], depthClearValue: 0, depthLoadOp: "clear", depthStoreOp: "discard"}});
                    pass.setPipeline(pipeline); pass.setBindGroup(0, group); pass.setVertexBuffer(0, positions);
                    pass.setVertexBuffer(1, normals); pass.setIndexBuffer(index, "uint32"); pass.drawIndexed(indices.length, 1, 0, 0, eye); pass.end();
                }
            }
            const readbacks = images.map(ts => ts.slice(0,2).map((texture,i) => {
                const bytesPerRow = size * (i === 0 ? 2 : 8);
                const buffer = keep(device.createBuffer({size: bytesPerRow*size*2, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ}));
                encoder.copyTextureToBuffer({texture}, {buffer, bytesPerRow, rowsPerImage: size}, [size,size,2]);
                return buffer;
            }));
            device.queue.submit([encoder.finish()]);
            pendingScope = false;
            const error = await device.popErrorScope();
            if (error) throw Error(error.message);
            const arrays = await Promise.all(readbacks.map(bs => Promise.all(bs.map(async b => {
                await b.mapAsync(GPUMapMode.READ);
                try { return new Uint16Array(b.getMappedRange()).slice(); } finally { b.unmap(); }
            }))));
            const checks = formats.slice(0,2).map((format,i) => ({format,
                ...comparePortalStereoGeometry(arrays[0][i], arrays[1][i], size * size, i === 0 ? 1 : 4)}));
            return {pass: checks.every(r => r.pass), indices:indices.length, checks};
        } finally {
            if (pendingScope) await device.popErrorScope();
            owned.forEach(o => o.destroy());
        }
    }
})();
