import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const demoText = readFileSync(new URL("../Playground/Scripts/native_xr_babylon_portal_demo.js", import.meta.url), "utf8");

function makeObservable() {
    const cbs = [];
    return {
        add(fn) {
            cbs.push(fn);
            return fn;
        },
        addOnce(fn) {
            const wrapped = (...args) => {
                const idx = cbs.indexOf(wrapped);
                if (idx >= 0) cbs.splice(idx, 1);
                fn(...args);
            };
            cbs.push(wrapped);
            return wrapped;
        },
        remove(obs) {
            const idx = cbs.indexOf(obs);
            if (idx >= 0) cbs.splice(idx, 1);
        },
        notify(...args) {
            for (const fn of cbs.slice()) fn(...args);
        },
        count() {
            return cbs.length;
        },
    };
}

function makeVec3(x = 0, y = 0, z = 0) {
    return {
        x, y, z,
        set(nx, ny, nz) { this.x = nx; this.y = ny; this.z = nz; return this; },
        copyFrom(o) { this.x = o.x; this.y = o.y; this.z = o.z; return this; },
        addInPlace(o) { this.x += o.x; this.y += o.y; this.z += o.z; return this; },
        scaleInPlace(s) { this.x *= s; this.y *= s; this.z *= s; return this; },
        clone() { return makeVec3(this.x, this.y, this.z); },
    };
}

function makeMesh(name, vertices = 24, enabled = true, children = []) {
    let disposed = false;
    return {
        name,
        parent: null,
        position: makeVec3(),
        isVisible: true,
        isPickable: true,
        receiveShadows: true,
        material: null,
        getTotalVertices: () => vertices,
        isEnabled: () => enabled,
        getChildMeshes: () => children,
        computeWorldMatrix() {},
        getBoundingInfo: () => ({ boundingBox: { centerWorld: makeVec3(0, 1, 2) } }),
        isDisposed: () => disposed,
        dispose() { disposed = true; },
    };
}

function extractHelperContext(extraGlobals = {}) {
    const defaultsEnd = demoText.indexOf("// Plane hit tests");
    const gbufferStart = demoText.indexOf("function createPortalAoGeometryRenderer");
    const gbufferEnd = demoText.indexOf("function updatePortalFloorFootprint");
    const probeStart = demoText.indexOf("function isPortalReflectiveMaterial");
    const probeEnd = demoText.indexOf("async function createPortalEnvironmentTexture");

    assert.ok(defaultsEnd > 0 && gbufferStart > 0 && gbufferEnd > gbufferStart && probeStart > 0 && probeEnd > probeStart);

    const statuses = [];
    const ctx = vm.createContext({
        globalThis: undefined,
        reportStatus(s) { statuses.push(s); },
        formatVector3(v) { return `${v.x},${v.y},${v.z}`; },
        materialNameMatches(mat, re) { return !!(mat && re.test(String(mat.name || ""))); },
        BABYLON: {
            Vector3: Object.assign(function Vector3(x, y, z) { return makeVec3(x, y, z); }, { Zero: () => makeVec3() }),
            Color3: function Color3(r, g, b) { this.r = r; this.g = g; this.b = b; },
            StandardMaterial: function StandardMaterial(name) { this.name = name; },
            MeshBuilder: {
                CreateGround(name) { return makeMesh(name, 4, true); },
            },
            RenderTargetTexture: { REFRESHRATE_RENDER_ONCE: 0 },
            Constants: {
                TEXTURETYPE_FLOAT: 1,
                TEXTURETYPE_HALF_FLOAT: 2,
                TEXTUREFORMAT_R: 6,
            },
            GeometryBufferRenderer: { DEPTH_TEXTURE_TYPE: 0 },
            ReflectionProbe: function ReflectionProbe(name, size) {
                this.name = name;
                this.size = size;
                this.position = makeVec3();
                this.renderList = [];
                this.refreshCount = 0;
                this.cubeTexture = {
                    onBeforeRenderObservable: makeObservable(),
                    onAfterRenderObservable: makeObservable(),
                    resetRefreshCounter: () => { this.refreshCount++; },
                };
            },
        },
        ...extraGlobals,
    });
    ctx.globalThis = ctx;
    vm.runInContext(
        demoText.slice(demoText.indexOf("function setNativeArPortalDefault"), defaultsEnd) + "\n" +
        demoText.slice(gbufferStart, gbufferEnd) + "\n" +
        demoText.slice(probeStart, probeEnd),
        ctx
    );
    return { ctx, statuses };
}

test("Hill Valley AR defaults enable the 1-2 fps live reflection probe", () => {
    const { ctx } = extractHelperContext();
    assert.equal(ctx.__nativeArPortalUseSceneReflectionProbe, true);
    assert.ok(ctx.__nativeArPortalReflectionProbeHz >= 1 && ctx.__nativeArPortalReflectionProbeHz <= 2);
});

test("createPortalAoGeometryRenderer sizes from multiview camera.outputRenderTarget instead of falling back to 76x76 canvas", () => {
    const { ctx } = extractHelperContext();
    let requestedSize = null;
    const resized = [];
    const scene = {
        geometryBufferRenderer: null,
        onBeforeRenderObservable: makeObservable(),
        getEngine: () => ({
            isWebGPU: true,
            getCaps: () => ({ textureFloat: true, textureFloatLinearFiltering: true }),
        }),
        enableGeometryBufferRenderer(size) {
            requestedSize = size ? { ...size } : "canvas-fallback";
            const renderer = {
                getGBuffer: () => ({ resize(s) { resized.push({ ...s }); } }),
            };
            scene.geometryBufferRenderer = renderer;
            return renderer;
        },
    };
    const multiviewCamera = {
        outputRenderTarget: { isMultiview: true, getRenderWidth: () => 2032, getRenderHeight: () => 2245 },
        rigCameras: [{ outputRenderTarget: null }, { outputRenderTarget: null }],
    };

    const renderer = ctx.createPortalAoGeometryRenderer(scene, multiviewCamera, 0.3);
    assert.ok(renderer);
    assert.deepEqual(requestedSize, {
        width: 2 * Math.floor(2032 * 0.3),
        height: 2 * Math.floor(2245 * 0.3),
    });

    // Resize updates from camera.outputRenderTarget cleanly
    multiviewCamera.outputRenderTarget = { isMultiview: true, getRenderWidth: () => 1216, getRenderHeight: () => 1344 };
    scene.onBeforeRenderObservable.notify();
    assert.deepEqual(resized, [{
        width: 2 * Math.floor(1216 * 0.3),
        height: 2 * Math.floor(1344 * 0.3),
    }]);
});

test("live reflection probe refreshes at 1-2 fps and includes door frame, exterior playspace floor, and 6DOF controller models", () => {
    let nowMs = 1000;
    const { ctx, statuses } = extractHelperContext({
        __nativeArPortalNowMs: () => nowMs,
        __nativeArPortalReflectionProbeHz: 1.5,
    });

    const carMaterial = { name: "D1_ext_carrosserie", reflectionTexture: null, environmentIntensity: 1 };
    const scene = {
        isDisposed: false,
        materials: [carMaterial],
        onBeforeRenderObservable: makeObservable(),
        onDisposeObservable: makeObservable(),
    };
    const townMesh = makeMesh("courthouse", 500, true);
    const deloreanMesh = makeMesh("D1_delorean_body", 800, true);
    const doorFrame = makeMesh("pilar1", 108, true);
    const doorway = { left: doorFrame, right: makeMesh("pilar2", 0), top: makeMesh("pilar3", 0) };
    const rootPortal = { name: "rootPortal" };

    const leftControllerBody = makeMesh("oculus-touch-left-body", 320, true);
    const rightControllerBody = makeMesh("oculus-touch-right-body", 320, true);
    const leftController = {
        grip: makeMesh("left-grip", 0, true, []),
        motionController: {
            rootMesh: makeMesh("left-mc-root", 0, true, [leftControllerBody]),
            onModelLoadedObservable: makeObservable(),
        },
        onMotionControllerInitObservable: makeObservable(),
    };
    const rightController = {
        grip: makeMesh("right-grip", 0, true, []),
        motionController: null,
        onMotionControllerInitObservable: makeObservable(),
    };

    const xr = {
        input: {
            controllers: [leftController],
            onControllerAddedObservable: makeObservable(),
            onControllerRemovedObservable: makeObservable(),
        },
    };

    const probe = ctx.createSceneReflectionProbeForPortal(scene, [townMesh, deloreanMesh], makeVec3(0, 0, 0), {
        rootPortal,
        doorway,
        xr,
    });

    assert.ok(probe);
    assert.equal(carMaterial.reflectionTexture, probe.cubeTexture);
    assert.equal(probe.refreshCount, 1, "initial capture triggered immediately");

    // World (minus DeLorean self-reflection) + door frame + exterior playspace floor + initial left controller
    assert.ok(probe.renderList.includes(townMesh), "includes Hill Valley world mesh");
    assert.equal(probe.renderList.includes(deloreanMesh), false, "excludes DeLorean self-reflection");
    assert.ok(probe.renderList.includes(doorFrame), "includes doorway frame");
    assert.ok(probe.renderList.includes(leftControllerBody), "includes tracked left controller 6DOF mesh");

    const floorProxy = probe._playspaceFloorProxy;
    assert.ok(floorProxy, "creates exterior playspace floor proxy");
    assert.equal(floorProxy.parent, rootPortal);
    assert.ok(floorProxy.position.z < 0, "playspace floor extends into user playspace outside the doorway (-Z)");
    assert.ok(probe.renderList.includes(floorProxy), "includes playspace floor in probe renderList");
    assert.equal(floorProxy.isVisible, false, "hidden during main AR passthrough rendering");

    // Visible ONLY while probe faces render
    probe.cubeTexture.onBeforeRenderObservable.notify();
    assert.equal(floorProxy.isVisible, true);
    probe.cubeTexture.onAfterRenderObservable.notify();
    assert.equal(floorProxy.isVisible, false);

    // Hot-plugging a second controller and loading its GLB model updates probe renderList dynamically
    xr.input.controllers.push(rightController);
    xr.input.onControllerAddedObservable.notify(rightController);
    assert.equal(probe.renderList.includes(rightControllerBody), false);
    rightController.motionController = {
        rootMesh: makeMesh("right-mc-root", 0, true, [rightControllerBody]),
        onModelLoadedObservable: makeObservable(),
    };
    rightController.onMotionControllerInitObservable.notify(rightController.motionController);
    assert.ok(probe.renderList.includes(rightControllerBody), "includes dynamically added right controller mesh");

    // Throttled 1.5 Hz refresh (~667 ms interval): 126 frames at 60 fps (~2.1 s) trigger 3 live refreshes (total = 4)
    // Steady-state refreshes must reuse the existing probe.renderList without reallocating when no controllers changed.
    const stableRenderList = probe.renderList;
    for (let frame = 1; frame <= 126; frame++) {
        nowMs = 1000 + frame * (1000 / 60);
        scene.onBeforeRenderObservable.notify();
    }
    assert.equal(probe.refreshCount, 4, "1 initial + 3 throttled refreshes over ~2.1 seconds at 1.5 Hz");
    assert.equal(probe.renderList, stableRenderList, "steady-state probe refresh reuses renderList without slicing");
    assert.ok(statuses.some(s => s.includes("hz=1.50") && s.includes("doorFrame=1") && s.includes("playspaceFloor=1") && s.includes("controllerMeshes=1")));

    // Disposal cleans up observers and exterior floor proxy
    scene.onDisposeObservable.notify();
    assert.equal(floorProxy.isDisposed(), true);
    assert.equal(scene.onBeforeRenderObservable.count(), 0);
});
