import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// The ordinary desk qualification launcher records one PID, placement, world
// attachment, and interval counters. Never count a pre-placement or idle frame.
export function checkComputeReuse(log, pid) {
    if (!/^\d+$/.test(String(pid))) throw new Error("Expected the launch receipt PID");
    let placed = false, loaded = false, frames = 0, windows = 0, groups = 0;
    for (const line of log.split("\n")) {
        const match = /^\s*\d+\.\d+\s+(\d+)\s+\d+ I BabylonNative: \[status\] native-xr-portal:(.*)$/.exec(line);
        if (!match || match[1] !== String(pid)) continue;
        const event = match[2];
        if (event.startsWith("placed:")) placed = true;
        if (event.startsWith("virtual-world:meshes=")) loaded = Number.parseInt(event.slice("virtual-world:meshes=".length), 10) > 0;
        if (!placed || !loaded || !event.startsWith("stats:")) continue;
        const fields = Object.fromEntries(event.slice(6).split(":").map(pair => pair.split("=")));
        const { frames: count, draws, pipelines, bindGroups } = fields;
        if (![count, draws, pipelines, bindGroups].every(field => /^\d+$/.test(field))) throw new Error("Incomplete interval counters");
        // Ignore startup intervals, but never silently skip a regression after warmup.
        if (Number(pipelines) || !Number(count) || Number(draws) < 200 * Number(count)) {
            if (windows) throw new Error("Workload changed after warmup");
            continue;
        }
        frames += Number(count);
        groups += Number(bindGroups);
        windows++;
    }
    if (windows < 2 || frames < 60) throw new Error(`Insufficient settled workload: ${frames} frames in ${windows} windows`);
    if (groups) throw new Error(`Created ${groups} bind groups over ${frames} settled frames`);
    return { pid: String(pid), frames, windows, groups };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const [log, receipt] = process.argv.slice(2);
    console.log(JSON.stringify(checkComputeReuse(readFileSync(log, "utf8"), JSON.parse(readFileSync(receipt, "utf8")).pid)));
}
