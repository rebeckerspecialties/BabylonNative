// Call during rendering with an acquired, two-slice projection texture. Only the
// private color texture is copied: COPY_SRC on the eye would change the path tested.
globalThis.checkDirectEyeDepth = function (engine, eyeTexture, layer) {
    const device = engine._device;
    const size = [eyeTexture.width, eyeTexture.height];
    const depth = device.createTexture({ size, format: "depth32float", usage: GPUTextureUsage.RENDER_ATTACHMENT });
    const color = device.createTexture({ size, format: "rgba8unorm", usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
    const read = device.createBuffer({ size: 8 * 256, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const eyeView = eyeTexture.createView({ dimension: "2d", baseArrayLayer: layer, arrayLayerCount: 1 });
    const depthView = depth.createView();
    const colorView = color.createView();
    const module = device.createShaderModule({ code: `
        @vertex fn vs(@builtin(vertex_index) i: u32, @builtin(instance_index) z: u32) -> @builtin(position) vec4f {
            let xy = array<vec2f, 3>(vec2f(-1, -1), vec2f(3, -1), vec2f(-1, 3));
            return vec4f(xy[i], f32(z) * 0.25, 1);
        }
        @fragment fn fs() -> @location(0) vec4f { return vec4f(1, 0, 0, 1); }
    ` });
    const pipeline = (format, writeMask, depthWriteEnabled) => device.createRenderPipeline({
        layout: "auto", vertex: { module, entryPoint: "vs" },
        fragment: { module, entryPoint: "fs", targets: [{ format, writeMask }] },
        depthStencil: { format: "depth32float", depthCompare: "less", depthWriteEnabled },
    });
    const writeDepth = pipeline(eyeTexture.format, 0, true);
    const probe = pipeline("rgba8unorm", GPUColorWrite.ALL, false);
    engine._endCurrentRenderPass();
    const encoder = engine._renderEncoder;
    const eyePass = (clear) => encoder.beginRenderPass({
        colorAttachments: [{ view: eyeView, loadOp: "load", storeOp: "store" }],
        depthStencilAttachment: { view: depthView, depthLoadOp: clear === undefined ? "load" : "clear", depthClearValue: clear, depthStoreOp: "store" },
    });
    const check = (id, z) => {
        const pass = encoder.beginRenderPass({
            colorAttachments: [{ view: colorView, loadOp: "clear", clearValue: [0, 0, 0, 1], storeOp: "store" }],
            depthStencilAttachment: { view: depthView, depthLoadOp: "load", depthStoreOp: "store" },
        });
        pass.setPipeline(probe);
        pass.setScissorRect(0, 0, 1, 1);
        pass.draw(3, 1, 0, z);
        pass.end();
        encoder.copyTextureToBuffer({ texture: color }, { buffer: read, offset: id * 256, bytesPerRow: 256 }, [1, 1]);
    };
    eyePass(0.5).end();
    check(0, 3);
    check(1, 1);
    const writer = eyePass(0.5);
    writer.setPipeline(writeDepth);
    writer.setScissorRect(0, 0, 1, 1);
    writer.draw(3, 1, 0, 1);
    writer.end();
    check(2, 2);
    eyePass().end();
    check(3, 2);
    check(4, 0);
    eyePass(0).end();
    check(5, 0);
    eyePass(1).end();
    check(6, 3);
    check(7, 4);
    return new Promise((resolve, reject) => engine.onEndFrameObservable.addOnce(async () => {
        try {
            await read.mapAsync(GPUMapMode.READ);
            const bytes = new Uint8Array(read.getMappedRange());
            const observed = Array.from({ length: 8 }, (_, i) => bytes[i * 256]).join(",");
            if (observed !== "0,255,0,0,255,0,255,0") {
                throw new Error("Eye " + layer + " depth pixels: " + observed);
            }
            resolve();
        } catch (error) {
            reject(error);
        } finally {
            if (read.mapState === "mapped") { read.unmap(); }
            read.destroy();
            color.destroy();
            depth.destroy();
        }
    }));
};
