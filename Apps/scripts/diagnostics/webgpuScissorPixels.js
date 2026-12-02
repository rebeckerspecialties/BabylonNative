globalThis.__babylonPlaygroundSelfManagedScript = true;
(async () => {
  const device = await (await navigator.gpu.requestAdapter()).requestDevice();
  const code = `@vertex fn vs(@builtin(vertex_index) i:u32)->@builtin(position) vec4f{
        let p=array<vec2f,3>(vec2f(-1,-1),vec2f(-1,3),vec2f(3,-1));return vec4f(p[i],0,1);}
        @fragment fn red()->@location(0) vec4f{return vec4f(1,0,0,1);}
        @fragment fn green()->@location(0) vec4f{return vec4f(0,1,0,1);}`;
  const m = device.createShaderModule({ code });
  const pipelines = ["red", "green"].map((entryPoint) =>
    device.createRenderPipeline({
      layout: "auto",
      vertex: { module: m, entryPoint: "vs" },
      fragment: { module: m, entryPoint, targets: [{ format: "rgba8unorm" }] },
    }),
  );
  for (const mode of ["clipped", "disable", "explicit-full"]) {
    const texture = device.createTexture({
      size: [8, 4],
      format: "rgba8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    const read = device.createBuffer({ size: 1024, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const enc = device.createCommandEncoder();
    const pass = enc.beginRenderPass({
      colorAttachments: [{ view: texture.createView(), clearValue: [0, 0, 1, 1], loadOp: "clear", storeOp: "store" }],
    });
    const engine = Object.assign(Object.create(BABYLON.WebGPUEngine.prototype), {
      _scissorsCurrent: { x: 0, y: 0, w: 0, h: 0 },
      _scissorCached: { x: 0, y: 0, z: 0, w: 0 },
      _currentRenderTarget: { width: 8, height: 4 },
      _rttRenderPassWrapper: { colorAttachmentViewDescriptor: { baseMipLevel: 0 } },
      _getCurrentRenderPass: () => pass,
      _flushRenderPassCommands() {},
    });
    function draw(pipeline) {
      if (engine._mustUpdateScissor()) engine._applyScissor(null);
      pass.setPipeline(pipeline);
      pass.draw(3);
    }
    engine.enableScissor(2, 1, 4, 2);
    draw(pipelines[0]);
    if (mode !== "clipped") {
      if (mode === "disable") engine.disableScissor();
      else engine.enableScissor(0, 0, 8, 4);
      draw(pipelines[1]);
    }
    pass.end();
    enc.copyTextureToBuffer({ texture }, { buffer: read, bytesPerRow: 256 }, [8, 4]);
    device.queue.submit([enc.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const a = new Uint8Array(read.getMappedRange());
    const counts = [0, 0, 0];
    for (let y = 0; y < 4; y++)
      for (let x = 0; x < 8; x++) {
        for (let c = 0; c < 3; c++) counts[c] += a[y * 256 + 4 * x + c] === 255 ? 1 : 0;
      }
    read.unmap();
    read.destroy();
    texture.destroy();
    const expected = mode === "clipped" ? [8, 0, 24] : [0, 32, 0];
    if (!counts.every((v, i) => v === expected[i])) throw new Error(mode + ": expected " + expected + ", got " + counts);
    console.log("scissor-pixel:" + mode + ":" + counts);
  }
  TestUtils.exit(0);
})().catch((e) => {
  console.error("scissor-pixel:error:" + e.stack);
  TestUtils.exit(1);
});
