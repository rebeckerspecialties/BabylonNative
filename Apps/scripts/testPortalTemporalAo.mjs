import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../Playground/Scripts/native_xr_portal_temporal_ao.js", import.meta.url), "utf8");
const original = "#ifdef BLUR\nfragmentOutputs.color = vec4f(result, result, result, 1.0);";
class Signal {
    add(callback) {
        this.callback = callback;
    }
    addOnce(callback) {
        this.add(callback);
    }
    fire(arg) {
        this.callback(arg);
    }
}
class Matrix {
    static Identity() {
        return new Matrix();
    }
    invertToRef(to) {
        to.value = -this.value;
    }
    multiplyToRef(other, to) {
        to.value = this.value + other.value;
    }
    copyFrom(other) {
        this.value = other.value;
    }
}
function harness(fourTap = false, matrixType = Matrix, rigEyes) {
    const store = { ssao2PixelShader: original };
    const context = {
        __nativeArPortalBilinearHistory: fourTap,
        BABYLON: { Matrix: matrixType, Constants: {}, ShaderStore: { ShadersStoreWGSL: store } },
        __nativePlaygroundConfigureEngine: () => {
            store.ssao2PixelShader = "// f32\n" + original;
        },
    };
    runInNewContext(source, context);
    const texture = [],
        output = {},
        inputs = [],
        valid = [],
        transforms = [];
    const engine = {
        createRenderTargetTexture(d) {
            const t = {
                texture: texture.length,
                ...d,
                dispose() {
                    this.disposed = true;
                },
            };
            texture.push(t);
            return t;
        },
        _bindTexture(_slot, t) {
            inputs.push(t);
        },
    };
    context.__nativePlaygroundConfigureEngine(engine);
    const camera = (id) => ({
        getViewMatrix: () => Object.assign(new Matrix(), { value: id }),
        getProjectionMatrix: () => Object.assign(new Matrix(), { value: 1 }),
    });
    const eyes = rigEyes ?? [camera(2), camera(4)],
        blur = {
            width: 128,
            height: 96,
            onActivateObservable: new Signal(),
            onBeforeRenderObservable: new Signal(),
            onAfterRenderObservable: new Signal(),
        };
    const s = {
        activeCamera: { rigCameras: eyes },
        getEngine: () => engine,
        onBeforeRenderObservable: new Signal(),
        onDisposeObservable: new Signal(),
        postProcessRenderPipelineManager: {
            supportedPipelines: [{ name: "native-xr-portal-ssao2", _blurVPostProcess: blur, _ssaoCombinePostProcess: output }],
        },
    };
    output.restoreDefaultInputTexture = () => {
        delete output.inputTexture;
    };
    context.__nativeArPortalStartProfile(s, () => {});
    s.onBeforeRenderObservable.fire();
    const render = (eye, draw = true) => {
        blur.onActivateObservable.fire(eyes[eye]);
        blur.onBeforeRenderObservable.fire({
            setMatrix(key, m) {
                if (key === "portalReproject") transforms.push(m.clone ? m.clone() : m.value);
            },
            setFloat(key, n) {
                valid.push(n);
            },
        });
        const dst = output.inputTexture.texture;
        if (draw) blur.onAfterRenderObservable.fire();
        return dst;
    };
    return { store, render, inputs, valid, texture, transforms, blur, s, output, engine };
}
test("shader negotiation instruments the selected full-precision variant exactly once", () => {
    const { store } = harness();
    assert.match(store.ssao2PixelShader, /^\/\/ f32/);
    assert.equal(store.ssao2PixelShader.match(/fn octEncode/g).length, 1);
});
test("the default shader performs one history load; the four-tap experiment is compiled separately", () => {
    assert.doesNotMatch(harness().store.ssao2PixelShader, /let base = vec2i\(floor\(pos\)\)/);
    assert.match(harness(true).store.ssao2PixelShader, /let base = vec2i\(floor\(pos\)\)/);
});
test("each eye reads only its own most recently drawn texture, including skipped draws", () => {
    const h = harness();
    const left = h.render(0),
        right = h.render(1);
    const skipped = h.render(0, false);
    assert.equal(h.render(0), skipped);
    h.render(1);
    assert.deepEqual(h.valid, [0, 0, 1, 1, 1]);
    assert.deepEqual(h.inputs.slice(2), [left, left, right]);
    assert.equal(h.transforms[2], 1);
    assert.equal(h.transforms[4], 1);
    assert.notEqual(left, right);
    assert.equal(h.texture.length, 4);
});
test("reprojection maps a translated and rotated view back to the last drawn pose of the same eye", () => {
    const { Matrix: M, Vector3: V } = createRequire(import.meta.url)("babylonjs");
    let moved = false;
    const eyes = [-1, 1].map(side => {
        const first = M.LookAtLH(new V(side * 0.032, 1.6, 0), new V(side * 0.032, 1.6, 3), V.Up());
        const second = M.LookAtLH(new V(0.29 + side * 0.032, 1.73, 0.18), new V(1.2, 1.45, 3), V.Up());
        const projection = M.PerspectiveFovLH(1.4, 0.91, 0.05, 100);
        projection.addAtIndex(8, side * 0.12);
        projection.addAtIndex(9, -0.04);
        return { first, second, projection, getViewMatrix: () => moved ? second : first, getProjectionMatrix: () => projection };
    });
    const h = harness(false, M, eyes);
    h.render(0);
    h.render(1);
    moved = true;
    const world = new V(0.8, 1.1, 4.2);
    for (let i = 0; i < eyes.length; i++) {
        h.render(i);
        const eye = eyes[i], fromWorld = V.TransformCoordinates;
        const actual = fromWorld(fromWorld(world, eye.second), h.transforms.at(-1));
        const expected = fromWorld(fromWorld(world, eye.first), eye.projection);
        const other = eyes[1 - i];
        const wrongEye = fromWorld(fromWorld(world, other.first), other.projection);
        assert.ok(V.Distance(actual, expected) < 1e-5);
        assert.ok(V.Distance(actual, wrongEye) > 0.1);
    }
});
test("resize invalidates only that eye and all targets are released on teardown", () => {
    const h = harness();
    h.render(0);
    h.render(1);
    h.blur.width++;
    h.render(0);
    assert.deepEqual(h.valid, [0, 0, 0]);
    assert.deepEqual(
        h.texture.map((t) => !!t.disposed),
        [true, true, false, false, false, false],
    );
    h.s.onDisposeObservable.fire();
    assert.ok(h.texture.every((t) => t.disposed));
    assert.equal(h.output.inputTexture, undefined);
});
test("a failed resize releases the partial pair without invalidating the last rendered pair", () => {
    const h = harness();
    const drawn = h.render(0);
    const create = h.engine.createRenderTargetTexture;
    let attempts = 0;
    h.engine.createRenderTargetTexture = (size) => {
        if (++attempts === 2) throw Error("failed to allocate second history");
        return create(size);
    };
    h.blur.height++;
    assert.throws(() => h.render(0), /second history/);
    assert.deepEqual(h.texture.map(t => !!t.disposed), [false, false, true]);
    h.blur.height--;
    assert.notEqual(h.render(0), drawn);
    assert.equal(h.inputs.at(-1), drawn);
    assert.equal(h.valid.at(-1), 1);
});
