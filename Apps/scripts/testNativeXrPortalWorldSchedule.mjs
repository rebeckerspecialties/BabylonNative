import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("../Playground/Scripts/native_xr_babylon_portal_demo.js", import.meta.url), "utf8");

test("only calibrated-floor placement defers loading; a detected-plane runtime can load during scanning", () => {
    const ctx = vm.createContext({});
    vm.runInContext(source, ctx);
    for (const features of [undefined, [], ["hit-test"], ["hit-test", "plane-detection"], ["local-floor", "hit-test", "plane-detection"]]) {
        assert.equal(ctx.portalFloorAimMode(features), null);
    }
    for (const features of [["local-floor"], ["local-floor", "hit-test"]]) {
        assert.equal(ctx.portalFloorAimMode(features), "reference");
    }
    for (const features of [["plane-detection"], ["local-floor", "plane-detection"]]) {
        assert.equal(ctx.portalFloorAimMode(features), "detected");
    }
});

test("competing requests start one load after the render returns unless the scene is disposed", async () => {
    for (const dispose of ["before", "after-frame", "never"]) {
        const timers = [], frames = [], errors = [];
        const ctx = vm.createContext({ setTimeout: fn => timers.push(fn) });
        vm.runInContext(source, ctx);
        const scene = { isDisposed: dispose === "before", onAfterRenderObservable: { addOnce: fn => frames.push(fn) } };
        const failure = new Error("asset unavailable");
        let calls = 0;
        const request = ctx.createPortalWorldScheduler(scene, async () => { calls++; throw failure; }, err => errors.push(err));
        request();
        request();
        assert.equal(frames.length, Number(dispose !== "before"));
        frames.forEach(fn => fn());
        assert.equal(calls, 0);
        scene.isDisposed ||= dispose === "after-frame";
        timers.forEach(fn => fn());
        request();
        await Promise.resolve();
        assert.equal(calls, Number(dispose === "never"));
        assert.deepEqual(errors, dispose === "never" ? [failure] : []);
    }
});
