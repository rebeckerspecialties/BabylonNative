import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("./diagnostics/portalPipelineReceipts.js", import.meta.url), "utf8");
function setup(createRenderPipeline) {
    const log = [];
    const device = { createShaderModule: () => ({}), createRenderPipeline, createRenderPipelineAsync() {} };
    const asyncOriginal = device.createRenderPipelineAsync;
    const context = vm.createContext({ console: { log: value => log.push(value) }, __nativePlaygroundConfigureEngine: () => log.push("previous") });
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

test("propagates the original pipeline exception, including for a pre-existing vertex module", () => {
    const failure = new Error("pipeline");
    const { device, log } = setup(() => { throw failure; });
    assert.throws(() => device.createRenderPipeline({ vertex: { module: {} } }), e => e === failure);
    assert.equal(log.at(-1), "portal-pipeline:threw:1");
    assert.equal(log.some(line => line.includes(":returned:")), false);
});
