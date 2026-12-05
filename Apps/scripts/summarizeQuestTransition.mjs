import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// Epoch logcat plus application frame-end gap events. A compositor FPS bin
// overlapping the trigger is useful for comparison, but isn't a frame timestamp.
export function summarizeTransition(log, { event = "native-xr-portal:placed:portal=", seconds = 5 } = {}) {
    if (!Number.isFinite(seconds) || seconds <= 0 || !event) throw new Error("Expected an event and a positive window in seconds");
    const rows = [];
    for (const line of log.split("\n")) {
        const match = /^\s*(\d+\.\d+)\s+(\d+)\s+\d+\s+\w\s+(\S+)\s*:\s*(.*)$/.exec(line);
        if (match) rows.push({ time: Number(match[1]), pid: match[2], tag: match[3], text: match[4] });
    }
    const triggers = rows.filter((r) => r.tag === "BabylonNative" && r.text.includes(event));
    if (triggers.length !== 1) throw new Error(`Expected exactly one transition; found ${triggers.length}`);
    const { time: trigger, pid } = triggers[0];
    const app = rows.filter((r) => r.pid === pid);
    const bad = app.find((r) => /runner:(?:renderloop-error|stop:startup-error)|\[Uncaught Error\]|FATAL EXCEPTION|Fatal signal|native-xr-portal:ssao2-error:/.test(r.text));
    if (bad) throw new Error(bad.text);
    const state = (r) => /OpenXR session state: (\d+)/.exec(r.text)?.[1];
    if (app.filter((r) => r.time <= trigger && state(r)).at(-1)?.text.match(/OpenXR session state: 5\b/) == null)
        throw new Error("Transition was not focused");
    const end = trigger + seconds;
    if (app.at(-1).time < end || app.some((r) => r.time > trigger && r.time < end && state(r) && state(r) !== "5"))
        throw new Error("Incomplete or unfocused transition window");
    const window = app.filter((r) => r.time >= trigger && r.time < end);
    const fps = window.filter((r) => r.tag === "VrApi" && /LCnt=[1-9]/.test(r.text))
        .map((r) => ({ time: r.time, rate: /\bFPS=(\d+)\/(\d+)/.exec(r.text) })).filter((r) => r.rate);
    if (!fps.length || fps[0].time - trigger > 1.6 || end - fps.at(-1).time > 1.6 ||
        fps.some((r, i) => i && r.time - fps[i - 1].time > 1.6) || new Set(fps.map((r) => r.rate[2])).size !== 1)
        throw new Error("Missing compositor reports or changed refresh rate");
    // The app logs on frame *completion*. A long frame can span this entire
    // window and only be reported afterwards. Use the monotonic duration;
    // logcat receipt time is an approximation of the completion timestamp.
    const overlaps = (start, finish, low, high) => start < high && finish > low;
    let largestBefore = null, largestAfter = null, crossing = null;
    for (const row of app) {
        if (row.tag !== "BabylonNative") continue;
        const match = /^XR-FRAME-GAP [\d.]+ (\d+(?:\.\d+)?)\s*$/.exec(row.text);
        if (!match) continue;
        const duration = Number(match[1]);
        const start = row.time - duration / 1000;
        if (overlaps(start, row.time, trigger - seconds, trigger)) largestBefore = Math.max(largestBefore ?? 0, duration);
        if (overlaps(start, row.time, trigger, end)) largestAfter = Math.max(largestAfter ?? 0, duration);
        if (start < trigger && row.time > trigger) crossing = Math.max(crossing ?? 0, duration);
    }
    return { pid, refreshHz: Number(fps[0].rate[2]), bins: fps.length, minimumBinFps: Math.min(...fps.map((r) => Number(r.rate[1]))),
        largestReportedFrameGapMs: largestAfter, largestReportedPreTriggerGapMs: largestBefore,
        reportedGapSpanningTriggerMs: crossing };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const [path, event, seconds] = process.argv.slice(2);
    if (!path) throw new Error("Usage: node summarizeQuestTransition.mjs EPOCH_LOG [EVENT [SECONDS]]");
    console.log(JSON.stringify(summarizeTransition(readFileSync(path, "utf8"), { event, seconds: seconds === undefined ? 5 : Number(seconds) }), null, 2));
}
