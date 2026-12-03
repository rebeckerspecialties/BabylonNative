import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const text = readFileSync(new URL("../Playground/Scripts/native_xr_babylon_portal_demo.js", import.meta.url), "utf8");
const source = text.slice(text.indexOf("function preparePortalColorPipelines"), text.indexOf("function includeOnlyPortalMeshes"));
function observable() {
    let callback;
    const add = fn => { callback = fn; return { remove() { callback = undefined; } }; };
    return { add, addOnce: add, tick: () => callback?.() };
}

for (const finish of ["early placement", "completed warmup", "scene disposed"]) {
    test("restore scene geometry on " + finish, () => {
        let target, releases = 0, enabled = false;
        const c = vm.createContext({ BABYLON: { Constants: {}, RenderTargetTexture: class {
            constructor() { target = this; this.onAfterUnbindObservable = observable(); }
            dispose() { releases++; }
        } } });
        vm.runInContext(source, c);
        const scene = { customRenderTargets: [], onBeforeRenderObservable: observable(), onDisposeObservable: observable() };
        const meshes = [2, 7].map(layerMask => ({ layerMask, isVisible: true, subMeshes: [{}], getTotalVertices: () => 3 }));
        const eye = {};
        const stop = c.preparePortalDrawBindings(scene, { setEnabled(on) { enabled = on; } }, meshes, eye);
        assert.equal(target.activeCamera, eye);
        assert.equal(target.useCameraPostProcesses, false);
        assert.deepEqual(meshes.map(m => m.layerMask), [0, 0]);
        assert.equal(enabled, true);
        if (finish === "completed warmup") {
            target.onAfterUnbindObservable.tick();
            assert.equal(target.renderList[0], meshes[1]);
            target.onAfterUnbindObservable.tick();
            scene.onBeforeRenderObservable.tick();
        } else if (finish === "scene disposed") scene.onDisposeObservable.tick();
        else stop();
        stop();
        assert.equal(enabled, false);
        assert.equal(scene.customRenderTargets.length, 0);
        assert.deepEqual(meshes.map(m => m.layerMask), [2, 7]);
        assert.equal(releases, 1);
    });
}

test("color warmup uses the attachment's depth format, never the wrapper's r32float", () => {
    const c = vm.createContext({ BABYLON: { Constants: { TEXTUREFORMAT_DEPTH24_STENCIL8: 13, TEXTUREFORMAT_DEPTH24UNORM_STENCIL8: 17 } }, performance });
    vm.runInContext(source, c);
    const requests = [];
    const scene = { onAfterRenderObservable: observable(), getEngine: () => ({ createRenderPipelineAsync: options => { requests.push(options); return []; } }) };
    const mat = { _storeEffectOnSubMeshes: true, isReadyForSubMesh: () => true, needAlphaBlendingForMesh: () => false };
    const mesh = { geometry: {}, isVisible: true, subMeshes: [{ effect: {}, getMaterial: () => mat }] };
    const target = { samples: 4, texture: { _hardwareTexture: { format: "rgba8unorm" } }, depthStencilTexture: { format: 13, _hardwareTexture: { format: "r32float" } } };
    for (const [placed, format] of [[true,13],[false,99],[false,13]]) {
        target.depthStencilTexture.format = format;
        c.preparePortalColorPipelines(scene, [mesh], { inputTexture: target }, () => placed, assert.fail);
        scene.onAfterRenderObservable.tick();
    }
    assert.equal(requests.length, 1);
    assert.equal(requests[0].depthStencilFormat, "depth24plus-stencil8");
    assert.equal(requests[0].sampleCount, 4);
});
