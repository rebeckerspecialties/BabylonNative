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

test("private glow warmup waits for the opposite winding and keeps live blend, buffers and depth unchanged", async () => {
    const ctx = vm.createContext({});
    vm.runInContext(source, ctx);
    for (const winding of [1, 2, null]) {
        const onAfterComposeObservable = observable(), effect = {}, error = Error("glow pipeline failed");
        const layer = { _mergeDrawWrapper: [{ effect }], _options: { alphaBlendingMode: 1 }, _vertexBuffers: {}, _indexBuffer: {} };
        const seen = [];
        const engine = { depthCullingState: { frontFace: winding }, _colorFormat: "rgba8unorm", _depthTextureFormat: "depth24plus-stencil8", currentSampleCount: 1,
            createRenderPipelineAsync(spec) { seen.push(spec); return [winding === 1 ? Promise.reject(error) : Promise.resolve()]; } };
        const warm = ctx.preparePortalGlowWinding(engine, { _thinEffectLayer: layer, onAfterComposeObservable });
        onAfterComposeObservable.tick();
        if (winding === 1) await assert.rejects(warm.finish(), e => e === error); else await warm.finish();
        assert.equal(seen.length, winding ? 1 : 0);
        if (winding) {
            const [spec] = seen;
            assert.equal(spec.frontFace, winding === 1 ? 2 : 1);
            assert.equal(spec.effect, effect);
            assert.equal(spec.alphaMode, 1);
            assert.equal(spec.mesh.geometry.getVertexBuffers(), layer._vertexBuffers);
            assert.equal(spec.mesh.geometry.getIndexBuffer(), layer._indexBuffer);
            assert.equal(spec.depthStencilFormat, engine._depthTextureFormat);
            assert.ok(!spec.depthWrite && !spec.depthTest && !spec.cullEnabled && !spec.stencilEnabled);
        }
        assert.equal(engine.depthCullingState.frontFace, winding);
        warm.dispose();
        onAfterComposeObservable.tick();
        assert.equal(seen.length, winding ? 1 : 0);
    }
});

test("town readiness waits for each visible geometry variant, even with a shared material", async () => {
    const ctx = vm.createContext({});
    vm.runInContext(source, ctx);
    const pending = [], requested = [];
    const material = { forceCompilationAsync(mesh) {
        requested.push(mesh);
        return new Promise(resolve => pending.push(resolve));
    } };
    const a = { isVisible: true, geometry: {}, material }, b = { ...a };
    let ready = false;
    const result = ctx.preparePortalTownMaterials([a, { ...a, geometry: null }, b, { ...a, isVisible: false }, { ...a, material: null }]).then(() => ready = true);
    assert.deepEqual(requested, [a, b]);
    pending[1]();
    await new Promise(setImmediate);
    assert.equal(ready, false);
    pending[0]();
    await result;
    assert.equal(ready, true);
    await ctx.preparePortalTownMaterials([]);
    const error = Error("town material compilation failed");
    await assert.rejects(ctx.preparePortalTownMaterials([{ ...a, material: { forceCompilationAsync: () => Promise.reject(error) } }]), e => e === error);
});

test("prepares both depth keys before a dedicated render loop without lending the depth state to async callbacks", async () => {
    const ctx = vm.createContext({});
    vm.runInContext(source, ctx);
    const engine = { isWebGPU: true, reversed: false, activeRenderLoops: [], depthCullingState: { depthFunc: 123 },
        set useReverseDepthBuffer(value) { this.reversed = value; this.depthCullingState.depthFunc = value ? 518 : 515; },
        get useReverseDepthBuffer() { return this.reversed; },
        getDepthFunction() { return this.depthCullingState.depthFunc; } };
    for (const reject of [false, true]) {
        const seen = [], error = Error("compilation failed");
        const mesh = { isVisible: true, geometry: {}, material: { forceCompilationAsync() {
            const reversed = engine.useReverseDepthBuffer;
            seen.push(reversed);
            return Promise.resolve().then(() => {
                assert.equal(engine.useReverseDepthBuffer, false);
                if (reversed && reject) throw error;
            });
        } } };
        const result = ctx.preparePortalDepthVariants(engine, [mesh], true);
        if (reject) await assert.rejects(result, cause => cause === error);
        else await result;
        assert.deepEqual(seen, [false, true]);
        assert.equal(engine.useReverseDepthBuffer, false);
        assert.equal(engine.depthCullingState.depthFunc, 123);
    }
});

test("never changes the depth convention of a running engine, flat launch, or already-reversed engine", async () => {
    const ctx = vm.createContext({});
    vm.runInContext(source, ctx);
    for (const [dedicated, webgpu, busy, reversed] of [[false, true, false, false], [true, false, false, false], [true, true, true, false], [true, true, false, true]]) {
        const seen = [];
        const engine = Object.freeze({ isWebGPU: webgpu, activeRenderLoops: busy ? [() => {}] : [], useReverseDepthBuffer: reversed });
        await ctx.preparePortalDepthVariants(engine, [{ geometry: {}, isVisible: true, material: { forceCompilationAsync() { seen.push(engine.useReverseDepthBuffer); } } }], dedicated);
        assert.deepEqual(seen, [reversed]);
    }
});

for (const mode of ["ready", "handheld", "single eye", "draw throws", "prepare rejects", "queue rejects", "running loop", "live target"]) {
    test("pre-session stereo passes: " + mode, async () => {
        const eyes = [{ outputRenderTarget: mode === "live target" ? {} : null }, { outputRenderTarget: null }];
        const viewCount = mode === "handheld" ? 1 : 2;
        eyes.length = viewCount;
        const camera = { rigCameras: eyes, _updateNumberOfRigCameras: n => assert.equal(n, viewCount) };
        const engine = { isWebGPU: true, activeRenderLoops: mode === "running loop" ? [() => {}] : [],
            useReverseDepthBuffer: false, getDepthFunction: () => 515, depthCullingState: { depthFunc: 515 },
            beginFrame: () => ++begins, endFrame: () => ++ends,
            _device: { queue: { onSubmittedWorkDone: async () => { ++fences; if (mode === "queue rejects") throw error; } } } };
        const scene = { getEngine: () => engine, activeCamera: {}, skipFrustumClipping: false, onDisposeObservable: observable() };
        const manager = { onXRSessionEnded: observable() }, contexts = [], retired = [];
        const original = scene.activeCamera, originalTarget = eyes[0].outputRenderTarget;
        const error = Error(mode);
        let begins = 0, ends = 0, fences = 0, creates = 0, disposals = 0, callback;
        const ctx = vm.createContext({ setTimeout: cb => cb(), BABYLON: { ObjectRenderer: class {
            dispose() { retired.push(this); }
        }, RenderTargetTexture: class {
            constructor(_name, _size, _scene, options) { ++creates; contexts.push(options.existingObjectRenderer); } dispose() { ++disposals; }
        } } });
        vm.runInContext(source, ctx);
        const result = ctx.preparePortalStereoPasses(scene, camera, async () => {
            assert.equal(scene.activeCamera, camera);
            assert.ok(eyes[0].outputRenderTarget);
            if (viewCount === 2) assert.notEqual(eyes[0].outputRenderTarget, eyes[1].outputRenderTarget);
            assert.ok(scene.skipFrustumClipping && engine.useReverseDepthBuffer);
            if (mode === "prepare rejects") throw error;
            return { onAfterRenderObservable: { add(fn) { callback = fn; return { remove() { callback = undefined; } }; } } };
        }, () => {
            if (mode === "draw throws") throw error;
            // A left-eye-only warmup cannot satisfy the readiness barrier.
            for (const eye of mode === "single eye" || begins === 1 ? eyes.slice(0, 1) : eyes) {
                scene.activeCamera = eye;
                callback();
            }
            scene.activeCamera = camera;
        }, manager, viewCount);
        if (mode.includes("throws") || mode.includes("rejects")) await assert.rejects(result, e => e === error);
        else assert.equal(await result, mode === "ready" || mode === "handheld");
        assert.equal(begins, ends);
        assert.equal(creates, disposals);
        if (mode === "ready") {
            assert.equal(ends, 3);
            assert.equal(fences, 1);
            assert.equal(retired.length, 0);
            assert.equal(manager._takePreparedProjectionRenderer("none"), undefined);
            assert.equal(manager._takePreparedProjectionRenderer("right"), contexts[1]);
            assert.equal(manager._takePreparedProjectionRenderer("right"), undefined);
            assert.equal(manager._takePreparedProjectionRenderer("left"), contexts[0]);
            assert.notEqual(contexts[0], contexts[1]);
        }
        if (mode === "handheld") {
            assert.equal(manager._takePreparedProjectionRenderer("none"), contexts[0]);
            assert.equal(manager._takePreparedProjectionRenderer("left"), undefined);
        }
        manager.onXRSessionEnded.tick();
        scene.onDisposeObservable.tick();
        assert.equal(manager._takePreparedProjectionRenderer, undefined);
        if (mode === "ready" || mode === "handheld") {
            assert.equal(Object.prototype.hasOwnProperty.call(manager, "_takePreparedProjectionRenderer"), true);
        }
        assert.deepEqual(retired, contexts);
        if (mode === "single eye") assert.equal(ends, 16);
        if (mode === "running loop" || mode === "live target") assert.equal(creates, 0);
        assert.equal(callback, undefined);
        assert.equal(scene.activeCamera, original);
        assert.equal(scene.skipFrustumClipping, false);
        assert.equal(engine.useReverseDepthBuffer, false);
        assert.equal(eyes[0].outputRenderTarget, originalTarget);
        if (viewCount === 2) assert.equal(eyes[1].outputRenderTarget, null);
    });
}

for (const mode of ["consume", "late cancellation", "early disposal", "failed load"]) {
    test("detached portal container: " + mode, async () => {
        const ctx = vm.createContext({});
        vm.runInContext(source, ctx);
        const closed = observable(), error = Error("missing town GLB");
        let finish, disposed = 0;
        const asset = { dispose() { disposed++; } };
        const ticket = ctx.preloadPortalTown({ onDisposeObservable: closed }, () => new Promise((resolve, reject) => {
            finish = () => mode === "failed load" ? reject(error) : resolve(asset);
        }));
        await Promise.resolve();
        if (mode === "early disposal") closed.tick();
        finish();
        await ticket.ready;
        if (mode === "late cancellation") ticket.cancel();
        if (mode === "failed load") await assert.rejects(ticket.take(), e => e === error);
        else if (mode === "consume") {
            assert.equal(await ticket.take(), asset);
            await assert.rejects(ticket.take(), /no longer available/);
        } else await assert.rejects(ticket.take(), /no longer available/);
        ticket.cancel();
        assert.equal(disposed, Number(mode === "early disposal" || mode === "late cancellation"));
    });
}

for (const mode of ["success", "failed draw", "placed", "snapshot", "visible glow"]) {
    test("private glow preparation: " + mode, () => {
        const ctx = vm.createContext({});
        vm.runInContext(source, ctx);
        const previous = {}, error = Error("blur draw failed"), errors = [];
        const engine = { asynchronousPipelineCreation: true, _pipelineWaitOwner: previous, _drawsMayWait: false, snapshotRendering: mode === "snapshot" };
        const after = observable(), beforeDraw = observable(), afterDraw = observable();
        let ready = false, draws = 0;
        const target = { useCameraPostProcesses: true, render(...args) {
            draws++;
            assert.deepEqual(args, [false, false]);
            assert.equal(this.useCameraPostProcesses, false);
            beforeDraw.tick();
            assert.notEqual(engine._pipelineWaitOwner, previous);
            assert.equal(engine._drawsMayWait, true);
            if (mode === "failed draw") throw error;
            afterDraw.tick();
            assert.equal(engine._pipelineWaitOwner, previous);
        } };
        ctx.preparePrivatePortalGlow({ getEngine: () => engine, onAfterRenderObservable: after },
            { mainTexture: target, isEnabled: mode === "visible glow", _postProcesses: [{ isReady: () => ready, onBeforeRenderObservable: beforeDraw, onAfterRenderObservable: afterDraw }] },
            () => mode === "placed", e => errors.push(e));
        after.tick();
        assert.equal(draws, 0);
        ready = true;
        after.tick();
        after.tick();
        beforeDraw.tick();
        assert.equal(draws, Number(mode === "success" || mode === "failed draw"));
        assert.equal(engine._pipelineWaitOwner, previous);
        assert.equal(engine._drawsMayWait, false);
        assert.equal(target.useCameraPostProcesses, true);
        assert.deepEqual(errors, mode === "failed draw" ? [error] : []);
    });
}

test("the tracked marker transfers its live emitter to the lintel without restarting", async () => {
    const ctx = vm.createContext({});
    vm.runInContext(source, ctx);
    const starts = [], systems = [0, 1, 2].map(i => ({start() { starts.push([i, this.emitter]); }}));
    const queue = ctx.createPortalEmitterQueue({onAfterRenderObservable:observable()}, i => systems[i], assert.fail);
    const cylinder = systems[0].particleEmitterType = {radius:0.2,height:1,radiusRange:1};
    Object.assign(systems[0], {minScaleX:1,maxScaleX:1,minScaleY:1,maxScaleY:1,minEmitPower:.12,maxEmitPower:.35,layerMask:15});
    await queue.prepareBeforeSession();
    queue.aim("torus"); queue.aim("torus");
    assert.deepEqual(cylinder, {radius:.075,height:.012,radiusRange:.16});
    assert.equal(systems[0].maxScaleX * .5, .04);
    queue.aim(null); assert.equal(systems[0].layerMask,0);
    queue.aim("torus"); assert.equal(systems[0].layerMask,15);
    queue.aim(null);
    queue.place(["top", "left", "right"]); queue.aim("retired torus");
    assert.deepEqual(starts, [[0,"torus"],[1,"left"],[2,"right"]]);
    assert.deepEqual(systems.map(system => system.emitter), ["top","left","right"]);
    assert.deepEqual(cylinder,{radius:.2,height:1,radiusRange:1});
    assert.equal(systems[0].maxScaleX,1);
    assert.equal(systems[0].maxEmitPower,.35);
    assert.equal(systems[0].layerMask,15);
});

for (const placedAt of [0, 1, 3]) {
    test("start each prepared particle system once when placed after " + placedAt + " loads", async () => {
        const ctx = vm.createContext({});
        vm.runInContext(source, ctx);
        const calls = [], starts = [], after = observable(), scene = { onAfterRenderObservable: after };
        const queue = ctx.createPortalEmitterQueue(scene, async i => {
            calls.push(i);
            return { start() { starts.push([i, this.emitter]); } };
        }, assert.fail);
        const origins = ["top", "left", "right"];
        queue.prepare();
        for (let i = 0; i <= 3; i++) {
            if (i === placedAt) {
                assert.equal(starts.length, 0);
                queue.place(origins);
                queue.place(["invalid"]);
            }
            if (i === 3) break;
            after.tick();
            await new Promise(setImmediate);
            assert.equal(calls.length, i + 1);
        }
        assert.deepEqual(starts, [[0, "top"], [1, "left"], [2, "right"]]);
    });
}

test("pre-session emitter preparation shares parses with a queued frame and waits without starting playback", async () => {
    const ctx = vm.createContext({ BABYLON: { Constants: { RENDERPASS_MAIN: 0 } } });
    vm.runInContext(source, ctx);
    const calls = [], ready = [], starts = [], effects = [], after = observable();
    let lastTextureReady = false;
    const engine = { currentRenderPassId: 9 };
    const queue = ctx.createPortalEmitterQueue({ onAfterRenderObservable: after, getEngine: () => engine }, i => {
        calls.push(i);
        return new Promise(resolve => ready[i] = () => resolve({
            getClassName: () => "ParticleSystem",
            isReady() { assert.equal(engine.currentRenderPassId, 0); effects.push([i, this.emitter]); return i !== 0 || lastTextureReady; },
            start() { starts.push([i, this.emitter]); }
        }));
    }, assert.fail);
    queue.prepare();
    const preparing = queue.prepareBeforeSession(), repeated = queue.prepareBeforeSession();
    after.tick();
    await Promise.resolve();
    assert.deepEqual(calls, [0, 1, 2]);
    for (const i of [2, 0, 1]) ready[i]();
    await Promise.all([preparing, repeated]);
    const origins = ["top", "left", "right"];
    assert.equal(queue.prepareEffects(origins), false);
    assert.deepEqual(effects, [[0, "top"], [1, "left"], [2, "right"]]);
    lastTextureReady = true;
    assert.equal(queue.prepareEffects(origins), true);
    assert.equal(engine.currentRenderPassId, 9);
    assert.deepEqual(starts, []);
    queue.place(["top", "left", "right"]);
    queue.place([]);
    assert.deepEqual(starts, [[0, "top"], [1, "left"], [2, "right"]]);
});

test("private particle draws share only the texture and retain the live effect after the scratch pass retires", async () => {
    const texture = {}, engine = { currentRenderPassId: 9 }, scene = { getEngine: () => engine };
    let active = 0, allocations = 0, disposals = 0, failure;
    const preview = { isReady: () => true, getActiveCount: () => active, start: n => assert.equal(n, 0),
        dispose(disposeTexture) { assert.equal(disposeTexture, false); ++disposals; } };
    const ctx = vm.createContext({ BABYLON: { Constants: { RENDERPASS_MAIN: 0 }, GPUParticleSystem: {
        Parse(def, owner, root, stopped, count) {
            assert.deepEqual([owner, root, stopped, count], [scene, "", true, 8]);
            assert.deepEqual(def, { activeParticleCount: 8, randomTextureSize: 32 });
            ++allocations;
            return preview;
        }
    } } });
    vm.runInContext(source, ctx);
    const live = { getClassName: () => "GPUParticleSystem", particleTexture: texture, updateInAnimate: true,
        serialize: () => ({ textureName: "flare", texture: {}, activeParticleCount: 2048 }),
        isReady() { assert.equal(engine.currentRenderPassId, 0); if (failure) throw failure; return true; },
        start: assert.fail };
    const q = ctx.createPortalEmitterQueue(scene, async i => i === 1 ? live : null, assert.fail);
    await q.prepareBeforeSession();
    assert.equal(q.prepareEffects(["top", "left", "right"]), false);
    active = 1;
    assert.equal(q.prepareEffects(["top", "left", "right"]), true);
    assert.equal(preview.particleTexture, texture);
    assert.equal(preview.emitter, "left");
    failure = Error("not ready");
    assert.throws(() => q.prepareEffects([]), e => e === failure);
    assert.equal(engine.currentRenderPassId, 9);
    q.releasePreviews();
    q.releasePreviews();
    assert.deepEqual([allocations, disposals], [1, 1]);
});

test("a late particle parse cannot start when its scene has been disposed", async () => {
    const ctx = vm.createContext({});
    vm.runInContext(source, ctx);
    const after = observable(), scene = { onAfterRenderObservable: after }, errors = [];
    let resolve, starts = 0;
    const queue = ctx.createPortalEmitterQueue(scene, () => new Promise(r => { resolve = r; }), e => errors.push(e));
    queue.place([1, 2, 3]);
    after.tick();
    await new Promise(setImmediate);
    scene.isDisposed = true;
    resolve({ start() { starts++; } });
    await new Promise(setImmediate);
    assert.equal(starts, 0);
    assert.deepEqual(errors, []);
});

test("a missing side asset does not suppress the other emitters", async () => {
    const ctx = vm.createContext({});
    vm.runInContext(source, ctx);
    const after = observable(), errors = [], origins = [], error = Error("missing side asset");
    const queue = ctx.createPortalEmitterQueue({ onAfterRenderObservable: after }, async i => {
        if (i === 1) throw error;
        return { start() { origins.push(this.emitter); } };
    }, e => errors.push(e));
    queue.place(["top", "left", "right"]);
    for (let i = 0; i < 3; i++) {
        after.tick();
        await new Promise(setImmediate);
    }
    assert.deepEqual(origins, ["top", "right"]);
    assert.deepEqual(errors, [error]);
});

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
