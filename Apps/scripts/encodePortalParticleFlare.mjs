import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const assets = fileURLToPath(new URL("../Playground/Scripts/native_xr_portal_assets/", import.meta.url));
const png = path.join(assets, "native_xr_portal_particle_flare.png");
const dest = process.argv[2] || path.join(assets, "native_xr_portal_particle_flare.ktx");
const coverage = process.argv.includes("--coverage");
const temp = mkdtempSync(path.join(tmpdir(), "portal-flare-"));

// Match a full-screen bilinear blit to the next mip, including odd extents
// (e.g. 3 rows -> 1 samples the middle row, not the mean of all three).
function blit(src, w, h, dw, dh) {
    const out = Buffer.alloc(dw * dh);
    for (let y = 0; y < dh; ++y) {
        const sy = Math.max(0, (y + 0.5) * h / dh - 0.5), y0 = Math.floor(sy), y1 = Math.min(h - 1, y0 + 1);
        for (let x = 0; x < dw; ++x) {
            const sx = Math.max(0, (x + 0.5) * w / dw - 0.5), x0 = Math.floor(sx), x1 = Math.min(w - 1, x0 + 1);
            const top = src[y0 * w + x0] + (src[y0 * w + x1] - src[y0 * w + x0]) * (sx - x0);
            const bottom = src[y1 * w + x0] + (src[y1 * w + x1] - src[y1 * w + x0]) * (sx - x0);
            out[y * dw + x] = Math.round(top + (bottom - top) * (sy - y0));
        }
    }
    return out;
}

try {
    let [w, h] = execFileSync("magick", ["identify", "-format", "%w %h", png], { encoding: "utf8" }).split(" ").map(Number);
    let dw = Math.ceil(w / 4) * 4, dh = Math.ceil(h / 4) * 4;
    const rgba = execFileSync("magick", [png, "-flip", "-depth", "8", "rgba:-"]);
    let src = Buffer.alloc(w * h);
    for (let i = 0; i < src.length; ++i) {
        const [r, g, b, a] = rgba.subarray(i * 4, i * 4 + 4);
        if (r !== g || r !== b || a !== 255) throw new Error("Expected an opaque grayscale particle flare");
        src[i] = r;
    }
    const chunks = [];
    function mask(intensity) {
        const pixels = Buffer.alloc(4 * intensity.length, 255);
        for (let i = 0; i < intensity.length; ++i) pixels[4 * i + 3] = intensity[i];
        return pixels;
    }
    if (coverage) execFileSync("magick", ["-size", w + "x" + h, "-depth", "8", "rgba:-", "-flip", "PNG32:" + dest.replace(/\.ktx$/, ".png")], {input: mask(src)});
    let header;
    for (let level = 0;; ++level) {
        const name = "level" + level;
        const input = dw === w && dh === h ? src : blit(src, w, h, dw, dh);
        execFileSync("magick", ["-size", dw + "x" + dh, "-depth", "8", coverage ? "rgba:-" : "gray:-", name + ".png"], { cwd: temp, input: coverage ? mask(input) : input });
        const run = args => execFileSync(process.env.BASISU || "basisu", args, { cwd: temp, stdio: ["ignore", "ignore", "inherit"] });
        run(["-ktx2", "-ktx2_no_zstandard", "-astc_ldr_4x4", "-linear", "-effort", "4", "-file", name + ".png"]);
        run(["-unpack", name + ".ktx2", "-ktx_only"]);
        const bytes = readFileSync(path.join(temp, name + "_transcoded_ASTC_LDR_4X4_RGBA_layer_0000.ktx"));
        const at = 64 + bytes.readUInt32LE(60);
        const expected = Math.ceil(dw / 4) * Math.ceil(dh / 4) * 16;
        if (bytes.readUInt32LE(28) !== 0x93b0 || bytes.readUInt32LE(36) !== dw || bytes.readUInt32LE(40) !== dh ||
            bytes.readUInt32LE(56) !== 1 || bytes.readUInt32LE(at) !== expected || bytes.length !== at + 4 + expected) {
            throw new Error("Unexpected single-mip ASTC KTX for " + name);
        }
        header ??= Buffer.from(bytes.subarray(0, at));
        chunks.push(bytes.subarray(at));
        if (dw === 1 && dh === 1) break;
        const nw = Math.max(1, w >> 1), nh = Math.max(1, h >> 1);
        src = blit(src, w, h, nw, nh);
        w = nw; h = nh; dw = Math.max(1, dw >> 1); dh = Math.max(1, dh >> 1);
    }
    header.writeUInt32LE(chunks.length, 56);
    writeFileSync(dest, Buffer.concat([header, ...chunks]));
} finally {
    rmSync(temp, { recursive: true, force: true });
}
