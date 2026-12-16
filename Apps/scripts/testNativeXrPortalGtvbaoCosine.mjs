import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";

const require = createRequire(import.meta.url);
const B = require("babylonjs/babylon.max.js");
const source = readFileSync(new URL("../Playground/Scripts/native_xr_portal_gtvbao_cosine_validation.js", import.meta.url), "utf8");

function context(transform = (store) => store, transformIncludes = (includes) => includes) {
    const published = B.ShaderStore.ShadersStoreWGSL;
    const store = transform({ ssao2PixelShader: published.ssao2PixelShader, ssaoCombinePixelShader: published.ssaoCombinePixelShader });
    const includes = transformIncludes({ pbrBlockPrePass: B.ShaderStore.IncludesShadersStoreWGSL.pbrBlockPrePass });
    // The arithmetic tests evaluate the 32-bit shader; half precision, the default, has its own test.
    return vm.createContext({ __nativeArPortalAoPrecision: "full", BABYLON: { ShaderStore: { ShadersStoreWGSL: store, IncludesShadersStoreWGSL: includes }, Camera: B.Camera, Constants: B.Constants, ShaderLanguage: B.ShaderLanguage } });
}

// The body of a WGSL function in a shader string.
function functionBody(shader, name) {
    const start = shader.indexOf("fn " + name + "(");
    assert.ok(start >= 0, name);
    const open = shader.indexOf("{", start);
    let depth = 0;
    for (let i = open; i < shader.length; i++) {
        depth += shader[i] === "{" ? 1 : shader[i] === "}" ? -1 : 0;
        if (depth === 0) return shader.slice(open + 1, i);
    }
    throw new Error("unterminated " + name);
}

function install() {
    const c = context();
    vm.runInContext(source, c);
    return c;
}

test("opaque AO prepares each rig eye independently and never rebinds or clears the aperture during color rendering", () => {
    const c = install();
    c.BABYLON.Matrix = B.Matrix;
    c.BABYLON.PostProcess = class { updateEffect() {} dispose() {} };
    const pass = () => ({ _textures: [], onApplyObservable: new B.Observable(), onBeforeRenderObservable: new B.Observable(), updateEffect() {} });
    const [color, ao, h, v, combine] = Array.from({ length: 5 }, pass);
    Object.assign(color, { samples: 1, _options: 1, _textureFormat: B.Constants.TEXTUREFORMAT_RGBA,
        _textureType: B.Constants.TEXTURETYPE_UNSIGNED_BYTE, inputTexture: {} });
    const eyes = [0, 1].map(i => ({ _postProcesses: [color], minZ: 0.05, viewport: { x:0, y:0, width:1, height:1 }, outputRenderTarget: { renderTarget: { i } } }));
    const camera = { mode: B.Camera.PERSPECTIVE_CAMERA, rigCameras: eyes, _postProcesses: [color, ao, h, v, combine],
        detachPostProcess(p) { this._postProcesses.splice(this._postProcesses.indexOf(p), 1); } };
    color.inputTexture.width = 200;
    color.inputTexture.height = 100;
    let bounds = null;
    const p = { name: "native-xr-portal-ssao2", _getPortalReceiverBounds: () => bounds, _geometryBufferRenderer: {}, _originalColorPostProcess: color,
        _ssaoPostProcess: ao, _blurHPostProcess: h, _blurVPostProcess: v, _ssaoCombinePostProcess: combine };
    let priorCalls = 0, draws = 0, fail = false;
    const prior = () => { ++priorCalls; }, group = { onBeforeTransparentRendering: prior };
    let state = [false, true, 2];
    const scissors = [];
    const engine = { getCaps: () => ({ maxMSAASamples: 4 }), _currentRenderTarget: color.inputTexture,
        _scissorCached: { x:0, y:0, z:-1, w:0 }, enableScissor(...args) { scissors.push(args); }, disableScissor() { scissors.push("restore"); },
        getDepthBuffer: () => state[0], getDepthWrite: () => state[1], getAlphaMode: () => state[2],
        setDepthBuffer: d => state[0] = d, setDepthWrite: w => state[1] = w, setAlphaMode: a => state[2] = a };
    const preps = [], discards = [];
    c.__questPortalNative2x = true;
    engine._renderEncoder = { _discardResolvedMSAA(...textures) { discards.push(textures); } };
    let frame = 1;
    const projection = B.Matrix.Identity();
    projection.m[11] = 1;
    projection.m[15] = 0;
    const scene = { activeCamera: camera, materials: [], postProcessesEnabled: true, getFrameId: () => frame, getEngine: () => engine,
        getTransformMatrix: () => projection,
        postProcessRenderPipelineManager: { supportedPipelines: [p] },
        _renderingManager: { getRenderingGroup(i) { assert.equal(i, 1); return group; } },
        postProcessManager: { directRender(passes, target, full, face, lod, keepBound, count) {
            if (count) {
                assert.deepEqual([...passes].slice(1), [ao,h,v,combine]);
                assert.equal(count, 4, "do not shade the eye before opaque color exists");
                preps.push(target);
            } else {
                assert.deepEqual([...passes], [combine]);
                assert.equal(target, null);
                assert.equal(keepBound, true);
                ++draws;
                state = [true, false, 0];
                if (fail) throw Error("draw failed");
            }
        } }, onBeforeRenderObservable: { addOnce: cb => cb() },
        onAfterRenderTargetsRenderObservable: new B.Observable(), onDisposeObservable: new B.Observable() };
    c.__nativeArPortalStartProfile(scene, () => {});
    assert.deepEqual(camera._postProcesses,[color]);
    // Only the resolved XR copy ends the lifetime of these private attachments.
    const t = color.inputTexture, resolve = {}, ms = {}, z = {};
    t.samples = 4;
    t.texture = { _hardwareTexture: { underlyingResource: resolve, getMSAATexture: () => ms } };
    t._depthStencilTexture = { _hardwareTexture: { getMSAATexture: () => z } };
    color.autoClear = scene._allowPostProcessClearColor = true;
    color.alphaMode = B.Constants.ALPHA_DISABLE;
    scene.activeCamera = eyes[0];
    color.onBeforeRenderObservable.notifyObservers();
    engine._currentRenderTarget = eyes[0].outputRenderTarget.renderTarget;
    color.onBeforeRenderObservable.notifyObservers();
    scene._allowPostProcessClearColor = false;
    color.onBeforeRenderObservable.notifyObservers();
    assert.deepEqual(discards, [[ms, z, resolve]]);
    delete t.texture;
    engine._currentRenderTarget = t;
    assert.equal(combine.alphaMode, B.Constants.ALPHA_MULTIPLY);
    const store = c.BABYLON.ShaderStore.ShadersStoreWGSL;
    assert.doesNotMatch(store.portalOpaqueAoPixelShader, /originalColor/);
    assert.doesNotMatch(store.portalAoGeometryPixelShader, /var textureSampler/);
    assert.match(store.portalOpaqueAoPixelShader, /vec4f\(vec3f\(factor\), 0\.0\)/);
    const prep = eye => { scene.activeCamera = eye; scene.onAfterRenderTargetsRenderObservable.notifyObservers(scene); };
    const draw = () => group.onBeforeTransparentRendering();
    prep({}); draw();
    prep(eyes[0]); scene.activeCamera = eyes[1]; draw();
    prep(eyes[1]); engine._currentRenderTarget = {}; draw();
    assert.equal(draws, 0);
    engine._currentRenderTarget = color.inputTexture;
    draw(); draw();
    assert.equal(draws, 1);
    assert.deepEqual(scissors, [], "inside uses the whole target");
    assert.deepEqual(state, [false, true, 2]);
    prep(eyes[1]); frame++; draw();
    assert.equal(draws, 1, "a skipped camera cannot apply a previous frame's visibility");
    fail = true;
    bounds = [{ x: -0.5, y: 0, z: 1 }, { x: 0.5, y: 0, z: 1 }];
    prep(eyes[0]); assert.throws(draw, /draw failed/);
    assert.deepEqual(scissors, [[47, 0, 106, 100], "restore"]);
    assert.deepEqual(state, [false, true, 2]);
    assert.deepEqual(preps, [eyes[0],eyes[1],eyes[1],eyes[0]].map(e => e.outputRenderTarget.renderTarget));
    assert.equal(priorCalls, 7);
    fail = false;
    bounds[0].z = -0.01;
    prep(eyes[0]); draw();
    bounds[0].z = 1;
    engine._scissorCached.z = 30;
    prep(eyes[0]); draw();
    assert.equal(scissors.length, 2, "near-plane crossings and existing scissors stay untouched");
    const warmed = [];
    engine.createRenderPipelineAsync = entry => { warmed.push(entry); return []; };
    prep(eyes[0]);
    assert.equal(warmed.length, 0, "wait for the actual quad and target");
    color.inputTexture.texture = { _hardwareTexture: { format: "rgba8unorm" } };
    color.inputTexture.samples = 4;
    ao.inputTexture = { texture: {} };
    scene.postProcessManager._vertexBuffers = {};
    scene.postProcessManager._indexBuffer = {};
    combine.isReady = () => true;
    combine.getEffect = () => combine;
    prep(eyes[0]); prep(eyes[1]);
    assert.equal(warmed.length, 1);
    assert.equal(warmed[0].mesh.geometry.getVertexBuffers(), scene.postProcessManager._vertexBuffers);
    assert.equal(warmed[0].mesh.geometry.getIndexBuffer(), scene.postProcessManager._indexBuffer);
    assert.equal(warmed[0].textures.geometrySampler, ao.inputTexture.texture);
    assert.equal(warmed[0].sampleCount, 4);
    assert.equal(warmed[0].alphaMode, B.Constants.ALPHA_MULTIPLY);
    assert.deepEqual(state, [false, true, 2]);
    scene.onDisposeObservable.notifyObservers(scene);
    assert.equal(group.onBeforeTransparentRendering, prior);
});

test("the R8 combine shades display RGB in linear light and leaves compositor coverage alone", () => {
    const c = install();
    vm.runInContext(readFileSync(new URL("../Playground/Scripts/native_xr_portal_ao_r8_validation.js", import.meta.url), "utf8"), c);
    const combine = c.BABYLON.ShaderStore.ShadersStoreWGSL.ssaoCombinePixelShader;
    assert.match(combine, /#if USE_EXACT_SRGB_CONVERSIONS\s+sceneColor = vec4f\(toGammaSpaceExact\(toLinearSpaceExact\(sceneColor\.rgb\) \* ssaoColor\.r\), sceneColor\.a\)/);
    assert.match(combine, /if \(uniforms\.portalSourceInGammaSpace > 0\.5 && ssaoColor\.r > 0\.0 && ssaoColor\.r < 1\.0\)/);
    const exponent = /pow\(ssaoColor\.r, (\d+\.\d+) \/ (\d+\.\d+)\)/.exec(combine);
    assert.ok(exponent);
    for (const color of [0.02, 0.18, 0.9]) {
        for (const visibility of [0, 0.25, 0.5, 1]) {
            const display = color * visibility ** (Number(exponent[1]) / Number(exponent[2]));
            assert.ok(Math.abs(display ** 2.2 - color ** 2.2 * visibility) < 1e-6);
        }
    }
    assert.match(combine, /fragmentOutputs\.color = vec4f\(sceneColor\.rgb \* ssaoColor\.r, sceneColor\.a\)/);
});

// Evaluates the shader's own cumulative-distribution code, not a copy of it.
function sliceCdf(shader) {
    const body = (name) => functionBody(shader, name);
    const toJs = (text) => text.replace(/\blet\b/g, "const").replace(/(\d+\.\d+(?:e-?\d+)?)/g, "$1");
    const helpers = "const abs = Math.abs, sqrt = Math.sqrt, min = Math.min, max = Math.max; const inverseSqrt = (x) => 1 / Math.sqrt(x);" +
        "const clamp = (x, a, b) => Math.min(Math.max(x, a), b); const select = (f, t, c) => (c ? t : f);" +
        "const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];";
    const acos = new Function("x", helpers + toJs(body("portalAcos")));
    const cdf = new Function("portalAcos", "x", "y", "sinGamma", "cosGamma", "lower", "inverseTotal", helpers + toJs(body("portalSliceCdf")));
    // Takes a direction with the view vector and the slice tangent it is measured against.
    const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    return { acos, cdf: (delta, view, tangent, ...slice) => cdf(acos, dot(delta, view), dot(delta, tangent), ...slice) };
}

test("rounded grazing-angle sine stays at the hemisphere endpoint", () => {
    const shader = install().BABYLON.ShaderStore.ShadersStoreWGSL.ssao2PixelShader;
    const { acos } = sliceCdf(shader);
    const f = Math.fround, tangent = 6893 / 65536, view = f(0.00002);
    const sine = f(tangent * f(1 / Math.sqrt(f(f(tangent * tangent) + f(view * view)))));
    assert.equal(sine, 1 + 2 ** -23);
    assert.equal(acos(sine), acos(1));
    assert.equal(acos(-sine), acos(-1));
    assert.ok(acos(1 - 2 ** -24) > 0);
});

test("installs the geometry, AO, filter and upsample shaders together", () => {
    const c = install();
    const store = c.BABYLON.ShaderStore.ShadersStoreWGSL;
    assert.equal(c.__nativeArPortalBenchmarkLabel, "gtvbao-cosine-v5");
    assert.equal(c.__nativeArPortalSSAORadius, 0.5);
    assert.match(store.portalAoGeometryPixelShader, /uniform normalToView: mat3x3f;/);
    assert.match(store.ssao2PixelShader, /const PORTAL_SLICE_COUNT: u32 = 3u;\s*const PORTAL_STEPS_PER_SIDE: u32 = 2u;/);
    // Sixteen ordered phases need a filter that weights every residue modulo four equally.
    assert.match(store.ssao2PixelShader, /for \(var i = -2; i <= 2; i\+\+\)/);
    assert.match(store.ssao2PixelShader, /select\(2\.0, 1\.0, abs\(i\) == 2\)/);
    assert.match(store.ssaoCombinePixelShader, /textureSample\(originalColor,originalColorSampler,uv\);\s*var ssaoColor = vec4f\(1\.0\);[\s\S]*?if \(any\(sceneColor != vec4f\(0\.0\)\)\) \{\s*ssaoColor = vec4f\(portalUpsampleAo\(uv\)\);/);
    assert.match(store.ssaoCombinePixelShader, /return mix\(portalSurfaceAo\(uv\), 0\.8500, coverage\);/);
    // Texels whose depth belongs to a cutout neither receive nor occlude, and no filter or upsample tap reads them.
    assert.equal(store.ssao2PixelShader.match(/dot\((sampleGeometry|tapGeometry)\.xyz, \1\.xyz\) < 0\.5/g).length, 2);
    assert.match(store.ssaoCombinePixelShader, /tapDepth == 0\.0 \|\| dot\(geometry\.xyz, geometry\.xyz\) < 0\.5/);
    assert.match(store.portalAoGeometryPixelShader, /if \(farLength < 0\.6\)/);
    assert.equal(store.ssaoCombinePixelShader.match(/@fragment/g).length, 1);
    // The AO pass reads only the AO-resolution geometry it is handed.
    const ao = store.ssao2PixelShader.slice(0, store.ssao2PixelShader.indexOf("#else"));
    assert.doesNotMatch(ao, /depthSampler|normalSampler|randomSampler/);
});

test("a radius chosen before loading is kept", () => {
    const c = context();
    c.__nativeArPortalSSAORadius = 0.85;
    vm.runInContext(source, c);
    assert.equal(c.__nativeArPortalSSAORadius, 0.85);
});

test("the two-step contact preset fades only unresolved samples and keeps near occlusion intact", () => {
    const sourceFor = (enabled, layout) => {
        const c = context();
        c.__nativeArPortalFilterSubpixelContact = enabled;
        c.__nativeArPortalAoSampleLayout = layout;
        vm.runInContext(source, c);
        return c.BABYLON.ShaderStore.ShadersStoreWGSL.ssao2PixelShader;
    };
    const pattern = /\* (mix\(0\.2, 1\.0, smoothstep\(6\.0, 16\.0, safeRadius \/ \(depth \* texelFootprint\)\)\))/;
    assert.doesNotMatch(sourceFor(false, "3x2-paired"), pattern);
    assert.doesNotMatch(sourceFor(true, "8x4-paired"), pattern);
    const expression = sourceFor(true, "3x2-paired").match(pattern)[1];
    const weight = new Function("safeRadius", "depth", "texelFootprint", "mix", "smoothstep", "return " + expression);
    const evaluate = (depth, texel) => weight(.5, depth, texel, (a,b,t) => a + (b-a)*t, (lo,hi,x) => {
        const t = Math.min(1,Math.max(0,(x-lo)/(hi-lo)));
        return t*t*(3-2*t);
    });
    assert.equal(evaluate(2, .01), 1);
    assert.equal(evaluate(25, .01), .2);
    assert.ok(Math.abs(evaluate(5, .5/55) - .6) < 1e-6);
    assert.equal(evaluate(10, .005), evaluate(5, .01), "scale with projected size, not viewing distance");
});

test("sample layouts set the slice and step counts and how the two sides are read", () => {
    const build = (layout) => {
        const c = context();
        if (layout) vm.runInContext(readFileSync(new URL(`../Playground/Scripts/native_xr_portal_ao_layout_${layout}.js`, import.meta.url), "utf8"), c);
        vm.runInContext(source, c);
        return c.BABYLON.ShaderStore.ShadersStoreWGSL.ssao2PixelShader;
    };
    const paired = /for \(var side = -1\.0; side <= 1\.0; side \+= 2\.0\) \{/;
    const alternating = /let side = select\(-1\.0, 1\.0, \(\(stepIndex \+ slice \+ cell\.x \+ cell\.y\) & 1u\) == 0u\);/;
    for (const [layout, slices, steps, pattern, other] of [
        [undefined, 3, 2, paired, alternating], ["2x3", 2, 3, paired, alternating], ["2x2", 2, 2, paired, alternating],
        ["8x4", 8, 4, paired, alternating], ["2x5", 2, 5, alternating, paired],
    ]) {
        const shader = build(layout);
        assert.ok(shader.includes(`const PORTAL_SLICE_COUNT: u32 = ${slices}u;\nconst PORTAL_STEPS_PER_SIDE: u32 = ${steps}u;`), String(layout));
        assert.match(shader, pattern);
        assert.doesNotMatch(shader, other);
    }
    const c = context();
    c.__nativeArPortalAoSampleLayout = "4x4";
    const before = { ...c.BABYLON.ShaderStore.ShadersStoreWGSL };
    assert.throws(() => vm.runInContext(source, c), /Unknown portal AO sample layout: 4x4/);
    assert.deepEqual({ ...c.BABYLON.ShaderStore.ShadersStoreWGSL }, before);
});

test("slices are rotated by constants and samples are reconstructed without dividing", () => {
    const build = (layout) => {
        const c = context();
        if (layout) c.__nativeArPortalAoSampleLayout = layout;
        vm.runInContext(source, c);
        const shader = c.BABYLON.ShaderStore.ShadersStoreWGSL.ssao2PixelShader;
        return shader.slice(0, shader.indexOf("#else")).replace(/\/\/.*/g, "");
    };
    for (const [layout, slices] of [[undefined, 3], ["2x2-paired", 2], ["8x4-paired", 8]]) {
        const ao = build(layout);
        const step = /let nextTangent = tangent \* (\d\.\d+) \+ crossTangent \* (\d\.\d+);\s*crossTangent = crossTangent \* (\d\.\d+) - tangent \* (\d\.\d+);\s*tangent = nextTangent;/.exec(ao);
        assert.ok(step, String(layout));
        assert.ok(Math.abs(Number(step[1]) - Math.cos(Math.PI / slices)) < 1e-8 && step[1] === step[3]);
        assert.ok(Math.abs(Number(step[2]) - Math.sin(Math.PI / slices)) < 1e-8 && step[2] === step[4]);
        // One sine and cosine per texel, for the ordered phase; none per slice.
        assert.equal(ao.match(/\bcos\(/g).length, 2);
        assert.equal(ao.match(/\bsin\(/g).length, 2);
        // Per sample, the only divisions written out are the step spacing by a constant and the perspective divide.
        const loop = ao.slice(ao.indexOf("for (var stepIndex"), ao.indexOf("occlusion +="));
        assert.deepEqual(loop.match(/\/ [^;]*/g).map((division) => division.slice(0, 12)), ["/ f32(PORTAL", "/ clip.w) + "]);
        assert.match(loop, /let sampleRay = vec3f\(vec2f\(pixel\) \* rayScale \+ rayOffset, depthSign\);/);
    }
    // Depth times the ray through a texel is the view position the other passes reconstruct.
    const ao = build();
    assert.match(ao, /let rayScale = 2\.0 \* inverseSize \* vec2f\(uniforms\.xViewport, uniforms\.yViewport\);/);
    assert.match(ao, /let rayOffset = \(inverseSize - 1\.0 - uniforms\.projection\[2\]\.xy \* depthSign\) \* vec2f\(uniforms\.xViewport, uniforms\.yViewport\);/);
    const size = [806, 372], viewport = [0.61, 0.28], center = [0.013, -0.02];
    for (const [pixel, depth, sign] of [[[0, 0], 3.5, 1], [[805, 371], 40, -1], [[400, 100], 0.7, 1]]) {
        for (const axis of [0, 1]) {
            const uv = (pixel[axis] + 0.5) / size[axis];
            const shared = (uv * 2 - 1 - center[axis] * sign) * viewport[axis] * depth;
            const ray = pixel[axis] * (2 / size[axis]) * viewport[axis] + (1 / size[axis] - 1 - center[axis] * sign) * viewport[axis];
            assert.ok(Math.abs(ray * depth - shared) < 1e-12);
        }
    }
});

test("half precision, the default, evaluates the same slab and slice distribution on 16-bit floats", () => {
    const c = context();
    delete c.__nativeArPortalAoPrecision;
    vm.runInContext(source, c);
    const shader = c.BABYLON.ShaderStore.ShadersStoreWGSL.ssao2PixelShader;
    // Reconstruction, the plane test and the thickness stay f32; only the slab and the slice angles narrow.
    assert.match(shader, /let delta = sampleRay \* sampleDepth - position;/);
    assert.match(shader, /let offset = vec3h\(delta \* inverseRadius\);/);
    assert.match(shader, /let far = min\(f16\(thickness \* inverseRadius\), extent - b\);/);
    assert.doesNotMatch(shader, /portalClipSlab\(delta, ray|enable f16/);
    const full = sliceCdf(install().BABYLON.ShaderStore.ShadersStoreWGSL.ssao2PixelShader).cdf;
    const body = functionBody(shader, "portalSliceCdfHalf").replace(/(\d)h\b/g, "$1").replace(/\blet\b/g, "const")
        .replace("point * 64.0", "scale(point, 64.0)");
    const half = new Function("point", "slice", "const abs = Math.abs, sqrt = Math.sqrt, max = Math.max; const inverseSqrt = (x) => 1 / Math.sqrt(x);" +
        "const clamp = (x, a, b) => Math.min(Math.max(x, a), b); const select = (f, t, c) => (c ? t : f);" +
        "const dot = (a, b) => a.x * b.x + a.y * b.y; const scale = (a, k) => ({ x: a.x * k, y: a.y * k });" + body);
    for (const gamma of [-1.2, 0, 0.4, 1.1]) {
        const sinGamma = Math.sin(gamma);
        const cosGamma = Math.cos(gamma);
        const total = cosGamma + gamma * sinGamma;
        const lower = 0.25 * cosGamma + 0.5 * (gamma - Math.PI / 2) * sinGamma;
        // From contact distance to the full radius, in units of the radius.
        for (const length of [0.00024, 0.0004, 0.01, 1 / 64, 0.3, 1]) {
            for (let theta = -3; theta <= 3; theta += 0.05) {
                const x = length * Math.cos(theta);
                const y = length * Math.sin(theta);
                const expected = full([y, 0, x], [0, 0, 1], [1, 0, 0], sinGamma, cosGamma, lower, 1 / total);
                assert.ok(Math.abs(half({ x, y }, { x: sinGamma, y: cosGamma, z: lower, w: 1 / total }) - expected) < 1e-9, `${gamma} ${length} ${theta}`);
            }
        }
    }
    // The enable directive goes on the finished AO shader only, once.
    const processor = { finalizeShaders: (vertexCode, fragmentCode) => ({ vertexCode, fragmentCode }) };
    c.__nativePlaygroundConfigureEngine({ enabledExtensions: ["shader-f16"], _getShaderProcessor: () => processor });
    assert.deepEqual(Array.from(c.__nativePlaygroundRequiredFeatures), ["shader-f16"]);
    assert.equal(processor.finalizeShaders("v", shader).fragmentCode, "enable f16;\n" + shader);
    assert.equal(processor.finalizeShaders("v", "enable f16;\n" + shader).fragmentCode, "enable f16;\n" + shader);
    assert.deepEqual(processor.finalizeShaders("v", "fn main() {}"), { vertexCode: "v", fragmentCode: "fn main() {}" });
    const explicit = context();
    explicit.__nativeArPortalAoPrecision = "half";
    vm.runInContext(source, explicit);
    assert.throws(() => explicit.__nativePlaygroundConfigureEngine({ enabledExtensions: [] }), /requires shader-f16/);
    const unknown = context();
    unknown.__nativeArPortalAoPrecision = "quarter";
    assert.throws(() => vm.runInContext(source, unknown), /Unknown portal AO precision: quarter/);
    // Full precision needs no feature.
    const plain = context();
    delete plain.__nativeArPortalAoPrecision;
    vm.runInContext(readFileSync(new URL("../Playground/Scripts/native_xr_portal_ao_full_precision.js", import.meta.url), "utf8"), plain);
    vm.runInContext(source, plain);
    assert.doesNotMatch(plain.BABYLON.ShaderStore.ShadersStoreWGSL.ssao2PixelShader, /vec3h|f16|portalSliceCdfHalf/);
    assert.equal(plain.__nativePlaygroundRequiredFeatures, undefined);
    c.__nativePlaygroundConfigureEngine({ enabledExtensions: [] });
    assert.equal(c.BABYLON.ShaderStore.ShadersStoreWGSL.ssao2PixelShader, plain.BABYLON.ShaderStore.ShadersStoreWGSL.ssao2PixelShader);
});

test("the bilinear switch keeps the published AO read and adds only the cutout visibility", () => {
    const c = context();
    vm.runInContext(readFileSync(new URL("../Playground/Scripts/native_xr_portal_ao_bilinear_upsample.js", import.meta.url), "utf8"), c);
    vm.runInContext(source, c);
    const store = c.BABYLON.ShaderStore.ShadersStoreWGSL;
    const published = B.ShaderStore.ShadersStoreWGSL.ssaoCombinePixelShader;
    const read = /var ssaoColor:\s*vec4f\s*=\s*textureSample\(textureSampler,\s*textureSamplerSampler,\s*uv\);/.exec(published)[0];
    assert.ok(store.ssaoCombinePixelShader.includes(read + "\nssaoColor = vec4f(mix(ssaoColor.r, 0.8500, portalCutoutCoverage(uv)));"));
    assert.doesNotMatch(store.ssaoCombinePixelShader, /portalUpsampleAo|geometrySampler|depthSampler/);
    assert.equal(store.ssaoCombinePixelShader.match(/@fragment/g).length, 1);
    assert.match(store.ssao2PixelShader, /fn portalSliceCdf/);
    // The filter is centered on the texel, so the plain read needs no offset.
    assert.match(store.ssao2PixelShader, /for \(var i = -2; i <= 2; i\+\+\)/);
});

test("fails closed on a drifted SSAO layout, combine contract or pre-pass normal output", () => {
    const same = (value) => value;
    for (const [drift, driftIncludes] of [
        [(store) => ({ ...store, ssao2PixelShader: store.ssao2PixelShader.replace("#ifdef SSAO", "#ifdef OTHER") }), same],
        [(store) => ({ ...store, ssaoCombinePixelShader: store.ssaoCombinePixelShader.replace("textureSample(textureSampler", "textureSampleLevel(textureSampler") }), same],
        [(store) => ({ ...store, ssaoCombinePixelShader: store.ssaoCombinePixelShader + "\n@fragment\n" }), same],
        [(store) => ({ ...store, ssaoCombinePixelShader: undefined }), same],
        [same, (includes) => ({ pbrBlockPrePass: includes.pbrBlockPrePass.replace("vec4f(normalW,", "vec4f(normalV,") })],
        [same, (includes) => ({ pbrBlockPrePass: includes.pbrBlockPrePass + includes.pbrBlockPrePass })],
        [same, () => ({})],
    ]) {
        const c = context(drift, driftIncludes);
        const before = { ...c.BABYLON.ShaderStore.ShadersStoreWGSL };
        const includesBefore = { ...c.BABYLON.ShaderStore.IncludesShadersStoreWGSL };
        assert.throws(() => vm.runInContext(source, c), /Portal AO requires/);
        assert.deepEqual({ ...c.BABYLON.ShaderStore.ShadersStoreWGSL }, before);
        assert.deepEqual({ ...c.BABYLON.ShaderStore.IncludesShadersStoreWGSL }, includesBefore);
    }
});

test("cutout materials write a zero normal blended by their alpha, other materials their normal", () => {
    const published = B.ShaderStore.IncludesShadersStoreWGSL.pbrBlockPrePass;
    const block = install().BABYLON.ShaderStore.IncludesShadersStoreWGSL.pbrBlockPrePass;
    const marker = "\n#if defined(ALPHABLEND) || defined(ALPHATEST)\nfragData[PREPASS_NORMAL_INDEX] = vec4f(vec3f(0.0), finalColor.a);\n#else\n";
    // Only the world-space and the view-space normal outputs are wrapped.
    let expected = published;
    for (const write of [
        /fragData\[PREPASS_NORMAL_INDEX\]\s*=\s*vec4f\(normalW,\s*writeGeometryInfo\);/,
        /fragData\[PREPASS_NORMAL_INDEX\]\s*=\s*vec4f\(normalize\(\(scene\.view\s*\*\s*vec4f\(normalW,\s*0\.0\)\)\.rgb\),\s*writeGeometryInfo\);/,
    ]) {
        const original = write.exec(published)[0];
        expected = expected.replace(original, marker + original + "\n#endif\n");
    }
    assert.notEqual(expected, published);
    assert.equal(block, expected);
});

test("cutout coverage is the share of the normal that the cutouts removed", () => {
    const combine = install().BABYLON.ShaderStore.ShadersStoreWGSL.ssaoCombinePixelShader;
    const expression = /return (clamp\(.*\));/.exec(functionBody(combine, "portalCutoutCoverage"))[1];
    const coverage = new Function("normal", "const clamp = (x, a, b) => Math.min(Math.max(x, a), b), min = Math.min; const length = (v) => Math.hypot(...v); return " + expression + ";");
    const texel = (normalLength, alpha) => ({ xyz: [0, normalLength, 0], a: alpha });
    // An opaque surface, including half-float rounding of its unit normal.
    assert.equal(coverage(texel(1, 1)), 0);
    assert.equal(coverage(texel(0.995, 1)), 0);
    // Nothing drawn.
    assert.equal(coverage(texel(0, 0)), 0);
    // One cutout of alpha 0.3 over an opaque surface (alpha accumulates past one), and over nothing.
    assert.ok(Math.abs(coverage(texel(0.7, 1.3)) - 0.3) < 0.03);
    assert.ok(Math.abs(coverage(texel(0, 0.3)) - 0.3) < 0.03);
    // Two cutouts of alpha 0.5 over an opaque surface, and a fully covering one.
    assert.ok(Math.abs(coverage(texel(0.25, 2)) - 0.75) < 0.03);
    assert.equal(coverage(texel(0, 1)), 1);
    let previous = 0;
    for (let alpha = 0; alpha <= 1.0001; alpha += 0.05) {
        const value = coverage(texel(1 - alpha, 1 + alpha));
        assert.ok(value >= previous && value <= 1);
        previous = value;
    }
});

test("the cutout visibility is configurable and validated", () => {
    const c = context();
    c.__nativeArPortalCutoutAoVisibility = 0.9;
    vm.runInContext(source, c);
    assert.match(c.BABYLON.ShaderStore.ShadersStoreWGSL.ssaoCombinePixelShader, /mix\(portalSurfaceAo\(uv\), 0\.9000, coverage\)/);
    for (const invalid of [0, -0.1, 1.5, "none"]) {
        const rejected = context();
        rejected.__nativeArPortalCutoutAoVisibility = invalid;
        const before = { ...rejected.BABYLON.ShaderStore.ShadersStoreWGSL };
        assert.throws(() => vm.runInContext(source, rejected), /cutout visibility/);
        assert.deepEqual({ ...rejected.BABYLON.ShaderStore.ShadersStoreWGSL }, before);
    }
});

test("the ordered sequence gives every 4x4 block all sixteen phases", () => {
    const shader = install().BABYLON.ShaderStore.ShadersStoreWGSL.ssao2PixelShader;
    const expression = /fn portalOrdered\(cell: vec2u\) -> f32 \{\s*let q = cell\.x \^ cell\.y;\s*return \(f32\((.*)\) \+ 0\.5\) \/ 16\.0;/.exec(shader);
    assert.ok(expression);
    const index = new Function("cell", "q", "return " + expression[1].replace(/(\d)u/g, "$1") + ";");
    const direction = new Set();
    const offset = new Set();
    for (let y = 0; y < 4; y++) {
        for (let x = 0; x < 4; x++) {
            direction.add(index({ x, y }, x ^ y));
            // The radial offset reads the same sequence at the rotated cell.
            offset.add(index({ x: 3 - y, y: x }, (3 - y) ^ x));
        }
    }
    assert.equal(direction.size, 16);
    assert.equal(offset.size, 16);
});

test("the slice distribution is the cosine-weighted cumulative integral", () => {
    const { cdf } = sliceCdf(install().BABYLON.ShaderStore.ShadersStoreWGSL.ssao2PixelShader);
    const view = [0, 0, 1];
    const tangent = [1, 0, 0];
    for (const gamma of [-1.2, -0.6, 0, 0.4, 1.1]) {
        const sinGamma = Math.sin(gamma);
        const cosGamma = Math.cos(gamma);
        const total = cosGamma + gamma * sinGamma;
        const lower = 0.25 * cosGamma + 0.5 * (gamma - Math.PI / 2) * sinGamma;
        const weight = (t) => Math.cos(t - gamma) * Math.abs(Math.sin(t));
        let integral = 0;
        let previous = -1;
        const steps = 2000;
        const start = gamma - Math.PI / 2;
        for (let i = 0; i <= steps; i++) {
            const theta = start + (Math.PI * i) / steps;
            if (i > 0) integral += weight(theta - Math.PI / (2 * steps)) * (Math.PI / steps);
            const value = cdf([Math.sin(theta), 0, Math.cos(theta)], view, tangent, sinGamma, cosGamma, lower, 1 / total);
            // The shader uses a two-term arccosine; half a bit of the 32-bit mask is ample.
            assert.ok(Math.abs(value - integral / total) < 0.012, `gamma ${gamma} theta ${theta}: ${value} vs ${integral / total}`);
            assert.ok(value >= previous - 0.004, "monotonic");
            previous = value;
        }
        // Directions behind the surface saturate at the nearer end of the slice.
        assert.equal(cdf([Math.sin(start - 0.3), 0, Math.cos(start - 0.3)], view, tangent, sinGamma, cosGamma, lower, 1 / total), 0);
        assert.equal(cdf([Math.sin(start + Math.PI + 0.3), 0, Math.cos(start + Math.PI + 0.3)], view, tangent, sinGamma, cosGamma, lower, 1 / total), 1);
    }
});

test("setup rejects cameras and pipelines it cannot reshape", () => {
    const c = install();
    const observers = [];
    const scene = (overrides) => ({
        activeCamera: { mode: B.Camera.PERSPECTIVE_CAMERA },
        onBeforeRenderObservable: { addOnce: (callback) => observers.push(callback) },
        postProcessRenderPipelineManager: { supportedPipelines: [] },
        getEngine: () => ({}),
        ...overrides,
    });
    c.__nativeArPortalStartProfile(scene({ activeCamera: { mode: B.Camera.ORTHOGRAPHIC_CAMERA } }), () => {});
    assert.throws(() => observers.pop()(), /perspective camera/);
    c.__nativeArPortalStartProfile(scene({}), () => {});
    assert.throws(() => observers.pop()(), /unallocated SSAO2 pipeline/);
    const pass = (allocated) => ({ _textures: { length: allocated ? 1 : 0 }, _options: 0.3 });
    c.__nativeArPortalStartProfile(scene({ postProcessRenderPipelineManager: { supportedPipelines: [{
        name: "native-xr-portal-ssao2", _prePassRenderer: {}, _ssaoPostProcess: pass(false),
        _blurHPostProcess: pass(false), _blurVPostProcess: pass(true), _ssaoCombinePostProcess: pass(false) }] } }), () => {});
    assert.throws(() => observers.pop()(), /unallocated SSAO2 pipeline/);
});

for (const separateGeometry of [true, false]) {
    test("each eye binds current geometry and projection; separate geometry=" + separateGeometry, () => {
        const c = install();
        Object.assign(c.BABYLON, { GeometryBufferRenderer: B.GeometryBufferRenderer, Matrix: B.Matrix, PostProcess: class {} });
        const pass = () => ({ _textures: [], _options: 0.5, onApplyObservable: new B.Observable(), onBeforeRenderObservable: new B.Observable() });
        const ao = pass(), h = pass(), v = pass(), combine = pass();
        const left = B.Matrix.Identity(), right = B.Matrix.Identity();
        left.m[8] = -0.05;
        right.m[8] = 0.05;
        left.m[0] = 2;
        right.m[0] = 4;
        left.m[5] = -4;
        right.m[5] = 2;
        let eye = 0, installed;
        const camera = { mode: B.Camera.PERSPECTIVE_CAMERA, _postProcesses: [ao, h, v, combine],
            attachPostProcess: p => { installed = p; } };
        const target = () => ({ textures: eye ? ["R-normal", "R-depth"] : ["L-depth", "L-normal"] });
        const index = (isDepth) => isDepth ? eye : 1 - eye;
        const renderer = separateGeometry ?
            { getGBuffer: target, getTextureIndex: type => index(type === B.GeometryBufferRenderer.DEPTH_TEXTURE_TYPE) } :
            { getRenderTarget: target, getIndex: type => index(type === B.Constants.PREPASS_DEPTH_TEXTURE_TYPE) };
        const pipeline = { name: "native-xr-portal-ssao2", _ssaoPostProcess: ao, _blurHPostProcess: h, _blurVPostProcess: v,
            _ssaoCombinePostProcess: combine, [separateGeometry ? "_geometryBufferRenderer" : "_prePassRenderer"]: renderer };
        const scene = { activeCamera: camera, materials: [], getEngine: () => ({}),
            postProcessRenderPipelineManager: { supportedPipelines: [pipeline] }, onBeforeRenderObservable: { addOnce: cb => cb() }, onDisposeObservable: new B.Observable() };
        c.__nativeArPortalStartProfile(scene, () => {});
        for (eye of [0, 1, 0]) {
            scene.activeCamera = { getProjectionMatrix: () => eye ? right : left };
            const bound = {};
            installed.onApply({ setTexture: (k, value) => { bound[k] = value; }, setMatrix: (k, value) => { bound[k] = value; }, setFloat() {}, setMatrix3x3() {} });
            assert.deepEqual(bound, { depthSampler: eye ? "R-depth" : "L-depth", normalSampler: eye ? "R-normal" : "L-normal", projection: eye ? right : left });
            // The thin SSAO wrapper has just bound scales from camera.fov and the spectator aspect.
            const kernel = { xViewport: 10, yViewport: 5, projection: null };
            ao.onBeforeRenderObservable.notifyObservers({
                setMatrix: (key, value) => { kernel[key] = value; },
                setFloat: (key, value) => { kernel[key] = value; },
            });
            assert.deepEqual(kernel, { xViewport: eye ? 0.25 : 0.5, yViewport: eye ? 0.5 : -0.25, projection: eye ? right : left });
        }
        if (separateGeometry) {
            scene.activeCamera = camera;
            renderer.normalsAreUnsigned = true;
            assert.throws(() => c.__nativeArPortalStartProfile(scene, () => {}), /signed geometry-buffer normals/);
        }
    });
}

for (const retainColorCopy of [true, false]) {
    test("geometry feeds AO without replacing scene color; color copy=" + retainColorCopy, () => {
        const c = install();
        const pass = () => ({ _textures: [], _options: 0.5, onApplyObservable: new B.Observable(), onBeforeRenderObservable: new B.Observable() });
        const color = pass(), ssao = pass(), blurH = pass(), blurV = pass(), combine = pass();
        const chain = [...(retainColorCopy ? [color] : []), ssao, blurH, blurV, combine];
        const camera = { mode: B.Camera.PERSPECTIVE_CAMERA, _postProcesses: chain, attachPostProcess(p, i) { chain.splice(i, 0, p); } };
        c.BABYLON.Matrix = B.Matrix;
        c.BABYLON.PostProcess = class { constructor(name) { this.name = name; } };
        const pipeline = { name: "native-xr-portal-ssao2", _prePassRenderer: {}, _originalColorPostProcess: color,
            _ssaoPostProcess: ssao, _blurHPostProcess: blurH, _blurVPostProcess: blurV, _ssaoCombinePostProcess: combine };
        c.__nativeArPortalStartProfile({ activeCamera: camera, materials: [], getEngine: () => ({}),
            postProcessRenderPipelineManager: { supportedPipelines: [pipeline] },
            onBeforeRenderObservable: { addOnce: cb => cb() }, onDisposeObservable: new B.Observable() }, () => {});
        const geometry = chain.find(p => p.name === "portalAoGeometry");
        assert.ok(geometry);
        assert.deepEqual(chain, [...(retainColorCopy ? [color] : []), geometry, ssao, blurH, blurV, combine]);
    });
}

for (const mode of ["stereo", "opt-out", "unsupported", "supersampled", "downstream-pass", "scaled-viewport", "mono", "multisample", "half-float", "shared-mrt", "other-first-pass"]) {
    test("retain only the matching separate stereo eye color: " + mode, () => {
        const c = install();
        const nativeGrid = ["stereo", "opt-out", "unsupported"].includes(mode);
        if (mode === "supersampled") {
            vm.runInContext(readFileSync(new URL("../Playground/Scripts/native_xr_portal_contact_strength.js", import.meta.url), "utf8"), c);
        } else {
            c.__nativeArPortalSupersampleTownColor = !nativeGrid;
        }
        if (mode === "opt-out") c.__nativeArPortalTownColorMSAA = false;
        c.BABYLON.Matrix = B.Matrix;
        c.BABYLON.PostProcess = class {};
        const pass = () => ({ _textures: [], _options: 0.5, onApplyObservable: new B.Observable(), onBeforeRenderObservable: new B.Observable() });
        const [color, ao, h, v, combine] = Array.from({ length: 5 }, pass);
        let fragment;
        Object.assign(color, {
            samples: mode === "multisample" ? 4 : 1, _options: 1,
            adaptScaleToCurrentViewport: mode === "scaled-viewport", renderTargetSamplingMode: B.Constants.TEXTURE_BILINEAR_SAMPLINGMODE,
            _textureType: mode === "half-float" ? B.Constants.TEXTURETYPE_HALF_FLOAT : B.Constants.TEXTURETYPE_UNSIGNED_BYTE,
            _textureFormat: B.Constants.TEXTUREFORMAT_RGBA, updateEffect(...args) { fragment = args.at(-1); },
        });
        const chain = [color, ao, h, v, combine];
        const downstream = mode === "downstream-pass" ? [pass()] : [];
        chain.push(...downstream);
        if (mode === "other-first-pass") chain.unshift(pass());
        const camera = { mode: B.Camera.PERSPECTIVE_CAMERA, rigCameras: mode === "mono" ? [] : [{}, {}], _postProcesses: chain,
            attachPostProcess(p, i) { chain.splice(i, 0, p); } };
        const thin = { _ssaoCombinePostProcess: {} };
        const pipeline = { name: "native-xr-portal-ssao2", _thinSSAORenderingPipeline: thin, _originalColorPostProcess: color,
            _ssaoPostProcess: ao, _blurHPostProcess: h, _blurVPostProcess: v, _ssaoCombinePostProcess: combine,
            [mode === "shared-mrt" ? "_prePassRenderer" : "_geometryBufferRenderer"]: {} };
        const scene = { activeCamera: camera, materials: [], onBeforeCameraRenderObservable: new B.Observable(), getEngine: () => ({ getCaps: () => ({ maxMSAASamples: mode === "unsupported" ? 1 : 4 }) }),
            postProcessRenderPipelineManager: { supportedPipelines: [pipeline] },
            onBeforeRenderObservable: { addOnce: cb => cb() }, onDisposeObservable: new B.Observable() };
        c.__nativeArPortalStartProfile(scene, () => {});
        assert.equal(color.renderTargetSamplingMode, nativeGrid ? B.Constants.TEXTURE_NEAREST_SAMPLINGMODE : B.Constants.TEXTURE_BILINEAR_SAMPLINGMODE);
        assert.equal(color.samples, ["stereo", "supersampled", "multisample"].includes(mode) ? 4 : 1);
        for (const pass of [ao, h, v, combine]) assert.equal(pass.samples, undefined);
        assert.equal(color._options, mode === "supersampled" ? 1.25 : 1);
        if (mode === "supersampled") {
            const eye = camera.rigCameras[0];
            for (const [width, expected] of [[1216, 1.25], [1800, 2032 / 1800], [2032, 1], [2300, 1], [1216, 1.25]]) {
                eye.outputRenderTarget = { getRenderWidth: () => width };
                scene.onBeforeCameraRenderObservable.notifyObservers(eye);
                assert.equal(color._options, expected);
            }
            scene.onBeforeCameraRenderObservable.notifyObservers({ outputRenderTarget: {getRenderWidth: () => 4096} });
            assert.equal(color._options, 1.25);
        }
        assert.equal(ao._options, 0.5);
        if (!nativeGrid && !["supersampled", "downstream-pass", "scaled-viewport"].includes(mode)) {
            assert.equal(fragment, undefined);
            assert.equal(combine.onApply, undefined);
            assert.equal(chain.indexOf(ao), chain.indexOf(color) + 2);
            return;
        }
        assert.equal(fragment, "portalAoGeometry");
        assert.deepEqual(chain, [color, ao, h, v, combine, ...downstream]);
        assert.equal(scene.onDisposeObservable.hasObservers(), false, "the pipeline owns the reused pass");
        for (const eye of [camera.rigCameras[0], camera.rigCameras[1], camera.rigCameras[0]]) {
            scene.activeCamera = eye;
            color.inputTexture = { eye };
            color._outputTexture = { geometry: true };
            let read;
            combine.onApply({ setTextureFromPostProcess(name, p) { assert.equal(name, "originalColor"); read = p.inputTexture; } });
            assert.equal(read, color.inputTexture);
            assert.equal(thin._ssaoCombinePostProcess.camera, eye);
        }
    });
}

test("multiview stereo keeps the full GT-VBAO chain attached and adapts supersampling from camera.outputRenderTarget", () => {
    const c = context();
    c.__nativeArPortalSupersampleTownColor = true;
    vm.runInContext(source, c);
    c.BABYLON.Matrix = B.Matrix;
    c.BABYLON.PostProcess = class { updateEffect() {} dispose() {} };
    const pass = () => ({ _textures: [], onApplyObservable: new B.Observable(), onBeforeRenderObservable: new B.Observable(), updateEffect() {} });
    const [color, ao, h, v, combine] = Array.from({ length: 5 }, pass);
    Object.assign(color, {
        samples: 1,
        _options: 1,
        _textureFormat: B.Constants.TEXTUREFORMAT_RGBA,
        _textureType: B.Constants.TEXTURETYPE_UNSIGNED_BYTE,
        inputTexture: {},
    });
    h._options = 0.5;
    const chain = [color, ao, h, v, combine];
    const camera = {
        mode: B.Camera.PERSPECTIVE_CAMERA,
        _renderingMultiview: true,
        outputRenderTarget: { isMultiview: true, getRenderWidth: () => 1216, getRenderHeight: () => 1344 },
        rigCameras: [{ outputRenderTarget: null }, { outputRenderTarget: null }],
        _postProcesses: chain,
        attachPostProcess(p, i) { chain.splice(i, 0, p); },
        detachPostProcess(p) { const i = chain.indexOf(p); if (i >= 0) chain.splice(i, 1); },
    };
    const pipeline = {
        name: "native-xr-portal-ssao2",
        _thinSSAORenderingPipeline: { _ssaoCombinePostProcess: {} },
        _originalColorPostProcess: color,
        _ssaoPostProcess: ao,
        _blurHPostProcess: h,
        _blurVPostProcess: v,
        _ssaoCombinePostProcess: combine,
        _geometryBufferRenderer: {},
        _getPortalReceiverBounds: () => [],
    };
    const statuses = [];
    const scene = {
        activeCamera: camera,
        materials: [],
        onBeforeCameraRenderObservable: new B.Observable(),
        getEngine: () => ({ getCaps: () => ({ maxMSAASamples: 4 }) }),
        postProcessRenderPipelineManager: { supportedPipelines: [pipeline] },
        onBeforeRenderObservable: { addOnce: cb => cb() },
        onDisposeObservable: new B.Observable(),
    };
    c.__nativeArPortalStartProfile(scene, (s) => statuses.push(s));

    // Under multiview, opaqueFirst must NOT detach [ssao, blurH, blurV, combine] into the 2-pass hook
    assert.deepEqual(chain, [color, ao, h, v, combine]);
    assert.equal(statuses.some(s => s.includes("opaque-before-transparency")), false);
    assert.equal(color.samples, 4);
    assert.equal(color._options, 1.25);

    // Adapts supersampling ratio from parent camera.outputRenderTarget (1216px Quest 1 -> 1.25, 2032px Pico 4 Ultra -> 1.0)
    camera.outputRenderTarget = { isMultiview: true, getRenderWidth: () => 2032, getRenderHeight: () => 2245 };
    scene.onBeforeCameraRenderObservable.notifyObservers(camera);
    assert.equal(color._options, 1);

    camera.outputRenderTarget = { isMultiview: true, getRenderWidth: () => 1216, getRenderHeight: () => 1344 };
    scene.onBeforeCameraRenderObservable.notifyObservers(camera);
    assert.equal(color._options, 1.25);
});

test("multiview stereo with multiviewMSAA uses direct-to-swapchain in-tile opaque-first AO and discards resolved MSAA", () => {
    const c = context();
    c.__nativeArPortalSupersampleTownColor = true;
    vm.runInContext(source, c);
    c.BABYLON.Matrix = B.Matrix;
    c.BABYLON.PostProcess = class { updateEffect() {} dispose() {} };
    c.BABYLON.DrawWrapper = class { constructor() { this.effect = null; } };
    const pass = () => ({ _textures: [], onApplyObservable: new B.Observable(), onBeforeRenderObservable: new B.Observable(), updateEffect() {} });
    const [color, ao, h, v, combine] = Array.from({ length: 5 }, pass);
    Object.assign(color, {
        samples: 1,
        _options: 1,
        _textureFormat: B.Constants.TEXTUREFORMAT_RGBA,
        _textureType: B.Constants.TEXTURETYPE_UNSIGNED_BYTE,
        inputTexture: {},
    });
    h._options = 0.5;
    combine._textureFormat = B.Constants.TEXTUREFORMAT_RED;
    const chain = [color, ao, h, v, combine];
    const ms = {}, z = {}, resolve = {};
    const outWrapper = {
        width: 2032, height: 2245, _samples: 1, get samples() { return this._samples; },
        texture: { _hardwareTexture: { underlyingResource: resolve, _getExistingMSAATexture: () => ms } },
        _depthStencilTexture: { _hardwareTexture: { _getExistingMSAATexture: () => z } },
    };
    const eyes = [0, 1].map(() => {
        const eyePPs = [color, ao, h, v, combine];
        return {
            minZ: 0.05,
            outputRenderTarget: null,
            _postProcesses: eyePPs,
            getViewMatrix: () => B.Matrix.Identity(),
            getProjectionMatrix: () => B.Matrix.Identity(),
            detachPostProcess(p) { const i = eyePPs.indexOf(p); if (i >= 0) eyePPs.splice(i, 1); },
        };
    });
    const camera = {
        mode: B.Camera.PERSPECTIVE_CAMERA,
        _renderingMultiview: false,
        viewport: { x: 0, y: 0, width: 1, height: 1 },
        outputRenderTarget: null,
        rigCameras: eyes,
        _postProcesses: chain,
        attachPostProcess(p, i) { chain.splice(i, 0, p); },
        detachPostProcess(p) { const i = chain.indexOf(p); if (i >= 0) chain.splice(i, 1); },
    };
    const eyeTargets = [
        { textures: [{ id: "d0" }, { id: "n0" }] },
        { textures: [{ id: "d1" }, { id: "n1" }] },
    ];
    const gbuffer = {
        getGBuffer: () => ({
            textures: [],
            _useEyeTarget() {},
            _getEyeTarget: (i) => eyeTargets[i],
        }),
        getTextureIndex: (t) => t,
    };
    const pipeline = {
        name: "native-xr-portal-ssao2",
        maxZ: 48,
        _thinSSAORenderingPipeline: { _ssaoCombinePostProcess: {} },
        _originalColorPostProcess: color,
        _ssaoPostProcess: ao,
        _blurHPostProcess: h,
        _blurVPostProcess: v,
        _ssaoCombinePostProcess: combine,
        _geometryBufferRenderer: gbuffer,
        _getPortalReceiverBounds: () => null,
    };
    const discards = [];
    const createdEffects = [];
    const group = { onBeforeTransparentRendering: null, _renderOpaque() {}, _renderAlphaTest() {}, _renderTransparent() {} };
    const engine = {
        isWebGPU: true,
        _currentRenderTarget: outWrapper,
        _scissorCached: { x: 0, y: 0, z: -1, w: 0 },
        _renderEncoder: { _discardResolvedMSAA(...args) { discards.push(args); return true; } },
        getCaps: () => ({ maxMSAASamples: 4, multiview: true, multiviewMSAA: true }),
        createEffect(name, opts) {
            const fx = { name, opts, isReady: () => true, _bindTexture() {}, setFloat() {}, setFloat2() {}, setMatrix() {}, dispose() {} };
            createdEffects.push(fx);
            return fx;
        },
        createRenderTargetTexture(size, opts) { return { width: size.width, height: size.height, texture: { label: opts.label }, dispose() {} }; },
        enableEffect() {}, setState() {}, setDepthBuffer() {}, setDepthWrite() {}, setAlphaMode() {},
        getDepthBuffer: () => true, getDepthWrite: () => true, getAlphaMode: () => 0,
        bindBuffers() {}, drawElementsType() {}, unBindFramebuffer() {},
    };
    const statuses = [];
    const beforeRenderObs = new B.Observable();
    let directRenderCalls = 0;
    const scene = {
        activeCamera: camera,
        _activeCamera: camera,
        _settledOutputCamera: null,
        _clearDeferred: true,
        materials: [],
        postProcessesEnabled: true,
        imageProcessingConfiguration: { isEnabled: false, applyByPostProcess: false },
        getFrameId: () => 1,
        getEngine: () => engine,
        updateTransformMatrix() {},
        _bindFrameBuffer() {},
        _renderingManager: { getRenderingGroup: () => group },
        postProcessManager: { directRender() { directRenderCalls++; }, _prepareBuffers() {}, _vertexBuffers: {}, _indexBuffer: {} },
        postProcessRenderPipelineManager: { supportedPipelines: [pipeline] },
        onBeforeRenderObservable: beforeRenderObs,
        onBeforeCameraRenderObservable: new B.Observable(),
        onAfterCameraRenderObservable: new B.Observable(),
        _onRenderTargetsRenderedObservable: new B.Observable(),
        onDisposeObservable: new B.Observable(),
    };
    c.BABYLON.GeometryBufferRenderer = { DEPTH_TEXTURE_TYPE: 0, NORMAL_TEXTURE_TYPE: 1 };
    c.__nativeArPortalStartProfile(scene, (s) => statuses.push(s));
    beforeRenderObs.notifyObservers(scene);

    assert.ok(statuses.includes("native-xr-portal:ao-order=multiview-opaque-before-transparency"));
    assert.equal(createdEffects.length, 1);
    assert.equal(createdEffects[0].opts.defines, "#define MULTIVIEW");
    assert.match(c.BABYLON.ShaderStore.ShadersStoreWGSL.portalMultiviewOpaqueAoVertexShader, /vertexOutputs\.vEyeLayer = vertexInputs\.viewIndex;/);
    assert.match(c.BABYLON.ShaderStore.ShadersStoreWGSL.portalMultiviewOpaqueAoPixelShader, /flat varying vEyeLayer: u32;/);
    // Must not register any onBeforeCameraRenderObservable observer, which would disable Scene's deferred camera clear.
    assert.equal(scene.onBeforeCameraRenderObservable.observers.length, 0);

    // Before XR enters, only [color] remains; once multiview XR runs in onBeforeRenderObservable, color detaches from parent + rig cameras and output gets 4x MSAA + discard.
    assert.deepEqual(chain, [color]);
    camera._renderingMultiview = true;
    camera.outputRenderTarget = { isMultiview: true, renderTarget: outWrapper, getRenderWidth: () => 2032, getRenderHeight: () => 2245 };
    beforeRenderObs.notifyObservers(scene);
    assert.deepEqual(chain, []);
    assert.deepEqual(eyes[0]._postProcesses, []);
    assert.deepEqual(eyes[1]._postProcesses, []);
    assert.equal(outWrapper._samples, 4);

    // Scene-level custom RT notification (_settledOutputCamera === null) must NOT run AO or bind the output target.
    scene._onRenderTargetsRenderedObservable.notifyObservers(scene);
    assert.equal(directRenderCalls, 0);

    // Camera-level notification inside _renderForCamera (_settledOutputCamera === camera) runs AO once (2 eyes).
    scene._settledOutputCamera = camera;
    scene._onRenderTargetsRenderedObservable.notifyObservers(scene);
    assert.equal(directRenderCalls, 2);
    group.onBeforeTransparentRendering();
    scene._settledOutputCamera = null;
    scene.onAfterCameraRenderObservable.notifyObservers(camera);
    assert.deepEqual(discards, [[ms, z, resolve]]);
    assert.ok(statuses.includes("native-xr-portal:multiview-direct=1:clearDeferred=true:samples=4:eyePPs=0/0/0:discard=true:gbufMv=0:aoMv=0"));
    scene.onDisposeObservable.notifyObservers(scene);
});

test("multiview stereo with single-pass multiview G-buffer uses 4-pass multiview AO, 4-sampler array combine, WebGPU XY scissor, and Early-Z", () => {
    const c = install();
    const statuses = [];
    const createdEffects = [];
    const postProcesses = [];
    c.BABYLON.Matrix = B.Matrix;
    c.BABYLON.DrawWrapper = class { constructor(e) { this.engine = e; } };
    c.BABYLON.PostProcess = class {
        constructor(name, frag, opts) { this.name = name; this.fragment = frag; this.opts = opts; postProcesses.push(this); }
        dispose() {}
    };
    const pass = () => ({ _textures: [], _options: 0.5, onApplyObservable: new B.Observable(), onBeforeRenderObservable: new B.Observable() });
    const [color, ao, h, v, combine] = Array.from({ length: 5 }, pass);
    Object.assign(color, { samples: 1, _options: 1, _textureType: B.Constants.TEXTURETYPE_UNSIGNED_BYTE, _textureFormat: B.Constants.TEXTUREFORMAT_RGBA });
    const chain = [color, ao, h, v, combine];
    const proj = B.Matrix.Identity();
    proj.m[11] = 1;
    proj.m[15] = 0;
    const eyes = [0, 1].map(() => ({
        minZ: 0.05,
        _postProcesses: [],
        detachPostProcess(p) { const i = this._postProcesses.indexOf(p); if (i >= 0) this._postProcesses.splice(i, 1); },
        getProjectionMatrix: () => proj,
        getViewMatrix: () => B.Matrix.Identity(),
    }));
    const camera = {
        mode: B.Camera.PERSPECTIVE_CAMERA,
        viewport: { x: 0, y: 0, width: 1, height: 1 },
        _postProcesses: chain,
        rigCameras: eyes,
        _renderingMultiview: true,
        detachPostProcess(p) { const i = chain.indexOf(p); if (i >= 0) chain.splice(i, 1); },
    };
    const outWrapper = {
        width: 2032,
        height: 2245,
        samples: 4,
        _samples: 4,
        _disableEngineYFlip: true,
        texture: { _hardwareTexture: { underlyingResource: {}, getMSAATexture: () => ({}) } },
        _depthStencilTexture: { _hardwareTexture: { getMSAATexture: () => ({}) } },
    };
    camera.outputRenderTarget = { isMultiview: true, renderTarget: outWrapper, getRenderWidth: () => 2032, getRenderHeight: () => 2245 };
    const arrayDepthTex = { getInternalTexture: () => ({ id: "mv-depth" }) };
    const arrayNormalTex = { getInternalTexture: () => ({ id: "mv-normal" }) };
    const gbufRt = { width: 1218, height: 1346, _disableEngineYFlip: false };
    let gbufDraws = 0;
    const gbuf = {
        isMultiview: true,
        renderTarget: gbufRt,
        customRenderFunction() { gbufDraws++; },
        textures: [arrayDepthTex, arrayNormalTex],
        onBeforeBindObservable: { observers: [] },
        onClearObservable: { observers: [] },
        onAfterUnbindObservable: { observers: [] },
    };
    const gbuffer = {
        getGBuffer: () => gbuf,
        getTextureIndex: (t) => t,
        normalsAreUnsigned: false,
        generateNormalsInWorldSpace: true,
    };
    let bounds = [
        { x: -0.4, y: -0.2, z: 1 },
        { x: 0.4, y: 0.6, z: 1 },
    ];
    const pipeline = {
        name: "native-xr-portal-ssao2",
        maxZ: 100,
        radius: 0.5,
        totalStrength: 1.2,
        base: 0,
        _geometryBufferRenderer: gbuffer,
        _originalColorPostProcess: color,
        _ssaoPostProcess: ao,
        _blurHPostProcess: h,
        _blurVPostProcess: v,
        _ssaoCombinePostProcess: combine,
        _getPortalReceiverBounds: () => bounds,
    };
    const boundTextures = {};
    const boundFloats = {};
    const boundRts = [];
    const scissors = [];
    const depthFuncs = [];
    let currentDepthFunc = B.Constants.GEQUAL;
    const engine = {
        isWebGPU: true,
        useReverseDepthBuffer: true,
        useExactSrgbConversions: false,
        _currentRenderTarget: outWrapper,
        _scissorEnabled: false,
        _scissorCached: { x: 0, y: 0, z: 0, w: 0 },
        _renderEncoder: { _discardResolvedMSAA: () => true },
        getCaps: () => ({ multiview: true, multiviewMSAA: true, maxMSAASamples: 4, textureHalfFloat: true }),
        createEffect: (name, opts) => {
            const eff = {
                name, opts,
                isReady: () => true,
                _bindTexture: (k, tex) => { boundTextures[name.fragment + ":" + k] = tex; },
                setFloat: (k, val) => { boundFloats[name.fragment + ":" + k] = val; },
                setMatrix() {}, setMatrix3x3() {}, setFloat2() {}, dispose() {},
            };
            createdEffects.push(eff);
            return eff;
        },
        createRenderTargetTexture: (size, opts) => ({ width: size.width, height: size.height, texture: { label: opts.label, type: opts.type }, dispose() {} }),
        bindFramebuffer(rt) { boundRts.push(rt.texture.label); },
        clear() {},
        enableScissor(...args) { this._scissorEnabled = true; scissors.push(args); },
        disableScissor() { this._scissorEnabled = false; scissors.push("restore"); },
        getDepthBuffer: () => true, getDepthWrite: () => true, getAlphaMode: () => 0,
        getDepthFunction: () => currentDepthFunc,
        setDepthFunction(fn) { currentDepthFunc = fn; depthFuncs.push(fn); },
        enableEffect() {}, setState() {}, setDepthBuffer() {}, setDepthWrite() {}, setAlphaMode() {},
        bindBuffers() {}, drawElementsType() {}, unBindFramebuffer() {},
    };
    const group = { onBeforeTransparentRendering: null, _renderOpaque() {}, _renderAlphaTest() {}, _renderTransparent() {} };
    const beforeRenderObs = new B.Observable();
    let directRenderCalls = 0;
    const scene = {
        activeCamera: camera,
        _activeCamera: camera,
        _settledOutputCamera: camera,
        _clearDeferred: true,
        materials: [],
        postProcessesEnabled: true,
        imageProcessingConfiguration: { isEnabled: false, applyByPostProcess: false },
        getFrameId: () => 1,
        getEngine: () => engine,
        updateTransformMatrix() {},
        _bindFrameBuffer() {},
        _renderingManager: { getRenderingGroup: () => group },
        postProcessManager: { directRender() { directRenderCalls++; }, _prepareBuffers() {}, _vertexBuffers: {}, _indexBuffer: {} },
        postProcessRenderPipelineManager: { supportedPipelines: [pipeline] },
        onBeforeRenderObservable: beforeRenderObs,
        onBeforeCameraRenderObservable: new B.Observable(),
        onAfterCameraRenderObservable: new B.Observable(),
        _onRenderTargetsRenderedObservable: new B.Observable(),
        onDisposeObservable: new B.Observable(),
    };
    c.BABYLON.GeometryBufferRenderer = { DEPTH_TEXTURE_TYPE: 0, NORMAL_TEXTURE_TYPE: 1 };
    assert.equal(c.__nativeArPortalSupportsMultiviewGbuffer, true);
    c.__nativeArPortalStartProfile(scene, (s) => statuses.push(s));
    beforeRenderObs.notifyObservers(scene);

    assert.equal(createdEffects.length, 6);
    assert.ok(createdEffects.some((e) => e.name.fragment === "portalSsaoMv" && /PORTAL_FAST_SAMPLES/.test(e.opts.defines || "")));
    assert.doesNotMatch(c.BABYLON.ShaderStore.ShadersStoreWGSL.portalMultiviewOpaqueAoPixelShader, /aoReproject|gbufReproject/);
    assert.deepEqual(Array.from(createdEffects[0].opts.samplers), ["aoSampler", "geometrySampler", "depthSampler", "normalSampler"]);
    assert.match(c.BABYLON.ShaderStore.ShadersStoreWGSL.portalMultiviewOpaqueAoPixelShader, /var aoSampler: texture_2d_array<f32>;/);
    assert.match(c.BABYLON.ShaderStore.ShadersStoreWGSL.portalMultiviewOpaqueAoPixelShader, /textureGather\(0, aoSampler, aoSamplerSampler/);
    assert.match(c.BABYLON.ShaderStore.ShadersStoreWGSL.portalMultiviewOpaqueAoPixelShader, /var depthSampler: texture_2d_array<f32>;/);
    assert.match(c.BABYLON.ShaderStore.ShadersStoreWGSL.portalMultiviewOpaqueAoPixelShader, /var normalSampler: texture_2d_array<f32>;/);

    // G-buffer customRenderFunction scissors the multiview G-buffer pass to doorway bounds.
    engine._currentRenderTarget = gbufRt;
    gbuf.customRenderFunction([], [], [], []);
    assert.equal(gbufDraws, 1);
    assert.equal(scissors.length, 2);
    assert.equal(scissors[1], "restore");
    engine._currentRenderTarget = outWrapper;

    scene._onRenderTargetsRenderedObservable.notifyObservers(scene);
    // 4 single-pass multiview AO passes run directly instead of 8 single-view directRender passes.
    assert.equal(directRenderCalls, 0);
    assert.deepEqual(boundRts, ["portalMultiviewAoGeom", "portalMultiviewAoRaw", "portalMultiviewAoBlurH", "portalMultiviewAo"]);

    group._renderOpaque([]);
    group._renderAlphaTest([]);
    group.onBeforeTransparentRendering();
    group._renderTransparent([]);
    assert.equal(boundTextures["portalMultiviewOpaqueAo:depthSampler"].id, "mv-depth");
    assert.equal(boundTextures["portalMultiviewOpaqueAo:normalSampler"].id, "mv-normal");
    assert.equal(boundTextures["portalMultiviewOpaqueAo:aoSampler"].label, "portalMultiviewAo");
    assert.equal(boundTextures["portalMultiviewOpaqueAo:geometrySampler"].label, "portalMultiviewAoGeom");
    assert.equal(boundTextures["portalMultiviewOpaqueAo:geometrySampler"].type, B.Constants.TEXTURETYPE_HALF_FLOAT);
    // Reverse depth uses quadZ=0.0 + LESS for hardware Early-Z, then restores GEQUAL.
    assert.equal(boundFloats["portalMultiviewOpaqueAo:quadZ"], 0.0);
    assert.deepEqual(depthFuncs, [B.Constants.LESS, B.Constants.GEQUAL]);
    // WebGPU XY scissor fires for: 1 G-buffer + 4 AO passes + 3 Hill Valley sub-lists + 1 OUT AO combine = 9 pairs (18 entries).
    assert.equal(scissors.length, 18);
    const outScissor = scissors[14];
    assert.ok(outScissor[0] > 0 && outScissor[2] < outWrapper.width);
    assert.ok(outScissor[1] > 400 && outScissor[1] < 460 && outScissor[3] < outWrapper.height);
    assert.equal(scissors[15], "restore");

    scene.onAfterCameraRenderObservable.notifyObservers(camera);
    assert.ok(statuses.some((s) => s.includes("gbufMv=1:aoMv=1")));

    // Near-plane straddling (standing close to / stepping through the portal) must NOT turn AO off.
    let frameId = 2;
    scene.getFrameId = () => frameId;
    bounds = [
        { x: -0.5, y: -0.5, z: -0.2 },
        { x: 0.5, y: 0.5, z: 0.8 },
    ];
    boundRts.length = 0;
    scissors.length = 0;
    beforeRenderObs.notifyObservers(scene);
    assert.equal(gbuf.refreshRate, 1);
    scene._onRenderTargetsRenderedObservable.notifyObservers(scene);
    assert.deepEqual(boundRts, ["portalMultiviewAoGeom", "portalMultiviewAoRaw", "portalMultiviewAoBlurH", "portalMultiviewAo"]);
    // Full-screen (no scissor) when corners straddle minZ.
    assert.equal(scissors.length, 0);

    // Truly offscreen (all corners behind the viewer in both eyes) cleanly skips AO.
    frameId = 3;
    bounds = [
        { x: -0.5, y: -0.5, z: -2.0 },
        { x: 0.5, y: 0.5, z: -1.0 },
    ];
    boundRts.length = 0;
    beforeRenderObs.notifyObservers(scene);
    assert.equal(gbuf.refreshRate, 0);
    scene._onRenderTargetsRenderedObservable.notifyObservers(scene);
    assert.deepEqual(boundRts, []);

    scene.onDisposeObservable.notifyObservers(scene);
});
