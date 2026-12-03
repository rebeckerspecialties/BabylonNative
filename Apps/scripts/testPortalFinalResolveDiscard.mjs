import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";

test("keep the resolved output; refuse to discard a resumed pass or reload a discarded view", async () => {
    let descriptor;
    class Engine {
        async initAsync() {
            this._device = { createCommandEncoder: () => ({ beginRenderPass: d => { descriptor = d; } }) };
            this._currentRenderTarget = { samples: 4 };
        }
    }
    const source = readFileSync(new URL("./diagnostics/portalFinalResolveDiscard.js", import.meta.url), "utf8");
    vm.runInNewContext(source, { BABYLON: { WebGPUEngine: Engine }, console });
    const engine = new Engine();
    await engine.initAsync();
    const enc = engine._device.createCommandEncoder();
    const make = () => ({ label: "PostProcessRTT-SSAOOriginalSceneColor - RenderPass",
        colorAttachments: [{view:{}, resolveTarget:{}, loadOp:"clear", storeOp:"store"}],
        depthStencilAttachment: {view:{}, depthLoadOp:"clear", stencilLoadOp:"clear", depthStoreOp:"store", stencilStoreOp:"store"} });
    for (const change of [d=>d.label="another pass", d=>delete d.colorAttachments[0].resolveTarget,
        d=>d.depthStencilAttachment.depthLoadOp="load", d=>d.colorAttachments.push({}), d=>d.colorAttachments[0].loadOp="load"]) {
        const pass=make(); change(pass); enc.beginRenderPass(pass); assert.equal(descriptor,pass);
    }
    const pass = make();
    enc.beginRenderPass(pass);
    assert.equal(descriptor.colorAttachments[0].resolveTarget,pass.colorAttachments[0].resolveTarget);
    assert.equal(descriptor.colorAttachments[0].storeOp,"discard");
    assert.equal(descriptor.depthStencilAttachment.depthStoreOp,"discard");
    assert.equal(descriptor.depthStencilAttachment.stencilStoreOp,"discard");
    assert.equal(pass.colorAttachments[0].storeOp,"store");
    const resumed = make();
    resumed.colorAttachments[0] = {...pass.colorAttachments[0], loadOp:"load"};
    assert.throws(()=>enc.beginRenderPass(resumed),/Unsafe MSAA color reload/);
    resumed.colorAttachments=[];
    resumed.depthStencilAttachment={...pass.depthStencilAttachment,stencilLoadOp:"load"};
    assert.throws(()=>enc.beginRenderPass(resumed),/Unsafe MSAA depth\/stencil reload/);
});
