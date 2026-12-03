import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
function harness(fourTap = false) {
    const store = { ssao2PixelShader: original };
    const context = {
        __nativeArPortalBilinearHistory: fourTap,
        BABYLON: { Matrix, Constants: {}, ShaderStore: { ShadersStoreWGSL: store } },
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
    const eyes = [camera(2), camera(4)],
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
                if (key === "portalReproject") transforms.push(m.value);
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
