import assert from "node:assert/strict";
import test from "node:test";
import { summarizeTransition } from "./summarizeQuestTransition.mjs";

const data = [
    "0.1 11 12 I BabylonNative: NativeXR OpenXR session state: 5",
    "1.1 11 12 I BabylonNative: native-xr-portal:placed:portal=0,0,0",
    "1.2 11 12 I BabylonNative: XR-FRAME-GAP 123 509.1",
    "1.5 11 13 I VrApi   : FPS=14/60,LCnt=2",
    "2.5 11 13 I VrApi   : FPS=24/60,LCnt=2",
    "3.2 11 12 I BabylonNative: still rendering",
];
const score = (lines) => summarizeTransition(lines.join("\n"), { seconds: 2 });
test("keeps the application gap separate from submitted FPS bins and ignores another PID", () => {
    assert.deepEqual(score([...data, "3.3 99 99 E BabylonNative: runner:renderloop-error:other app"]),
        { pid: "11", refreshHz: 60, bins: 2, minimumBinFps: 14, largestReportedFrameGapMs: 509.1,
            largestReportedPreTriggerGapMs: 509.1, reportedGapSpanningTriggerMs: 509.1 });
    assert.equal(score(data.filter((l) => !l.includes("XR-FRAME-GAP"))).largestReportedFrameGapMs, null);
});
test("counts a freeze ending after the window, and separates one moved into warmup", () => {
    const input = data.filter(l => !l.includes("XR-FRAME-GAP"));
    const result = score([...input, "3.6 11 12 I BabylonNative: XR-FRAME-GAP 1480 2300"]);
    assert.equal(result.largestReportedFrameGapMs, 2300);
    assert.equal(result.reportedGapSpanningTriggerMs, null);
    const warmup = score([...input, "0.98 11 12 I BabylonNative: XR-FRAME-GAP 110 376",
        "3.7 11 12 I BabylonNative: XR-FRAME-GAP 1600 100",
        "3.8 77 12 I BabylonNative: XR-FRAME-GAP 5 3600"]);
    assert.equal(warmup.largestReportedPreTriggerGapMs, 376);
    assert.equal(warmup.largestReportedFrameGapMs, null);
    assert.equal(warmup.reportedGapSpanningTriggerMs, null);
});
test("a placed portal with a broken effect fails, even if it keeps delivering frames", () => {
    assert.throws(() => score([...data, "3.3 11 12 E BabylonNative: runner:renderloop-error:R8 AO initialized too late"]), /R8 AO/);
});
test("an incomplete interval, refresh switch or focus loss cannot qualify", () => {
    assert.throws(() => score(data.slice(0, -1)), /Incomplete/);
    assert.throws(() => score(data.map(l => l.replace("24/60", "24/72"))), /refresh/);
    assert.throws(() => score([...data.slice(0, 4), "2.0 11 12 I BabylonNative: OpenXR session state: 4", ...data.slice(4)]), /unfocused/);
    assert.throws(() => score(data.filter(l => !l.includes("placed:"))), /one transition/);
});
