import assert from "node:assert/strict";
import { test } from "node:test";
import { checkComputeReuse } from "./checkQuestPortalComputeReuse.mjs";

const line = (event, pid = 7) => `  10.000 ${pid} 9 I BabylonNative: [status] native-xr-portal:${event}\n`;
const active = line("placed:floorPlane=none") + line("virtual-world:meshes=136");
const stats = (groups = 0, count = 30, draws = count * 346) =>
    line(`stats:frames=${count}:draws=${draws}:pipelines=0:bindGroups=${groups}`);

test("requires the placed, draw-heavy workload in the receipt PID", () => {
    for (const input of [stats().repeat(2), active + stats(0, 60, 0), active + stats(0, 60), (active + stats().repeat(2)).replaceAll("7 9 I", "8 9 I")]) {
        assert.throws(() => checkComputeReuse(input, 7), /Insufficient/);
    }
});

test("isolates warmup and catches recurring or late bind-group creation", () => {
    const warmup = active + stats(10, 8, 180);
    assert.deepEqual(checkComputeReuse(warmup + stats().repeat(2), 7), { pid: "7", frames: 60, windows: 2, groups: 0 });
    assert.throws(() => checkComputeReuse(warmup + stats(360).repeat(2), 7), /720 bind groups over 60/);
    assert.throws(() => checkComputeReuse(warmup + stats().repeat(2) + stats(1), 7), /1 bind groups over 90/);
    assert.throws(() => checkComputeReuse(warmup + stats().repeat(2) + stats(0, 1, 0), 7), /Workload changed/);
    assert.throws(() => checkComputeReuse(warmup + stats().replace(":bindGroups=0", ""), 7), /Incomplete/);
});
