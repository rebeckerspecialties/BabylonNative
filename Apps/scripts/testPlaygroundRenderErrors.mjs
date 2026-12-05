import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

test("report a stack on first failure, persistence once, and rearm on recovery", async () => {
    const logs = [];
    let tick, failure = new Error("broken draw");
    const ready = new Promise(resolve => {
        const globals = {
            navigator: { gpu: { requestAdapter() {}, _createCanvasContext: () => ({}) } },
            BABYLON: { WebGPUEngine: class {
                initAsync() {}
                runRenderLoop(fn) { tick = fn; resolve(); }
            } },
            createScene: () => ({ render() { if (failure) throw failure; } }),
            setTimeout() {},
            __nativePlaygroundStatus(message) { logs.push(message); },
        };
        vm.runInNewContext(readFileSync(new URL("../Playground/Scripts/playground_runner.js", import.meta.url), "utf8"), globals);
    });
    await ready;
    for (let i = 0; i < 12; ++i) tick();
    const first = failure.stack;
    failure = null;
    tick();
    failure = "new failure";
    tick();
    assert.deepEqual(logs.filter(s => s.startsWith("runner:renderloop-error")), [
        "runner:renderloop-error:" + first, "runner:renderloop-error-persistent", "runner:renderloop-error:new failure",
    ]);
});
