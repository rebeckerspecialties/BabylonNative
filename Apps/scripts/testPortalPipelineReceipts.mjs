import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("./diagnostics/portalPipelineReceipts.js", import.meta.url), "utf8");
function setup(createRenderPipeline, SubMesh) {
    const log = [];
    const device = { createShaderModule: () => ({}), createRenderPipeline, createRenderPipelineAsync() {} };
    const asyncOriginal = device.createRenderPipelineAsync;
    const context = vm.createContext({ BABYLON: { SubMesh }, console: { log: value => log.push(value) }, __nativePlaygroundConfigureEngine: () => log.push("previous") });
    vm.runInContext(source, context);
    context.__nativePlaygroundConfigureEngine({ _device: device });
    assert.deepEqual(log, ["previous", "portal-pipeline:installed"]);
    assert.equal(device.createRenderPipelineAsync, asyncOriginal);
    return { device, log };
}

test("records the finished shader sources, target holes and write masks before the native call", () => {
    const result = {};
    const { device, log } = setup(function (descriptor) {
        assert.equal(this, device);
        assert.equal(descriptor, input);
        assert.match(log.at(-1), /^portal-pipeline:begin:1:/);
        return result;
    });
    const module = code => device.createShaderModule({ code: "// SHADER_NAME fragment:ssao2\n" + code });
    const input = { vertex: { module: module("a") }, fragment: { module: module("b"), targets: [null, { format: "r8unorm", writeMask: 0 }] } };
    assert.equal(device.createRenderPipeline(input), result);
    const record = JSON.parse(log[2].slice("portal-pipeline:begin:1:".length));
    assert.notEqual(record.vertex.hash, record.fragment.hash);
    assert.equal(record.fragment.name, "SHADER_NAME fragment:ssao2");
    assert.deepEqual(record.targets, [null, ["r8unorm", 0, false]]);
    assert.equal(log[3], "portal-pipeline:returned:1");
});

test("attributes nested draw pipelines to the active material and clears attribution after an exception", () => {
    class SubMesh {
        constructor(name) { this.name = name; }
        getMesh() { return this; }
        getMaterial() { return {name: this.name + "-mat"}; }
        render(callback) { return callback(); }
    }
    const {device, log} = setup(() => ({}), SubMesh);
    const input = {vertex: {module: {}, buffers: [null, {arrayStride: 12, attributes: [{shaderLocation: 0, format: "float32x3", offset: 0}]}]}, primitive: {frontFace: "cw"}};
    const compile = () => device.createRenderPipeline(input);
    new SubMesh("controller").render(() => {
        assert.throws(() => new SubMesh("nested").render(() => { compile(); throw Error("draw"); }), /draw/);
        compile();
    });
    compile();
    const states = log.filter(line => line.startsWith("portal-pipeline:begin:")).map(line => JSON.parse(line.slice(line.indexOf("{"))));
    assert.deepEqual(states.map(s => [s.mesh, s.material]), [["nested", "nested-mat"], ["controller", "controller-mat"], [undefined, undefined]]);
    assert.deepEqual(states[0].buffers, [null, [12, [[0, "float32x3", 0]]]]);
    assert.equal(states[0].winding, "cw");
    assert.equal(states[0].cull, "none");
});

test("propagates the original pipeline exception, including for a pre-existing vertex module", () => {
    const failure = new Error("pipeline");
    const { device, log } = setup(() => { throw failure; });
    assert.throws(() => device.createRenderPipeline({ vertex: { module: {} } }), e => e === failure);
    assert.equal(log.at(-1), "portal-pipeline:threw:1");
    assert.equal(log.some(line => line.includes(":returned:")), false);
});
