#!/usr/bin/env node

const childProcess = require("child_process");
const crypto = require("node:crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

// Builds the packaged ASTC cubemap used for portal reflections from a loose
// Hill Valley source-asset tree. ImageMagick decodes the source JPEGs for the
// diffuse irradiance integral; the renderer samples the KTX for specular light.

function fail(message) {
    console.error(message);
    process.exit(1);
}

function parseArgs(argv) {
    const args = {
        sourceDir: path.resolve(__dirname, "../Playground/Scripts/native_xr_portal_assets"),
        outputDir: path.resolve(__dirname, "../Playground/Scripts/native_xr_portal_assets"),
        basisu: process.env.BASISU || "basisu",
        astcBlock: "8x8",
        effort: "6",
    };

    for (let index = 2; index < argv.length; index++) {
        const arg = argv[index];
        const next = argv[index + 1];
        if (arg === "--source-dir" && next) {
            args.sourceDir = path.resolve(next);
            index++;
        } else if (arg === "--output-dir" && next) {
            args.outputDir = path.resolve(next);
            index++;
        } else if (arg === "--basisu" && next) {
            args.basisu = next;
            index++;
        } else if (arg === "--astc-block" && next) {
            args.astcBlock = next;
            index++;
        } else if (arg === "--effort" && next) {
            args.effort = next;
            index++;
        } else {
            fail("Usage: generateNativeXrPortalEnvironment.js [--source-dir dir] [--output-dir dir] [--basisu path] [--astc-block 8x8] [--effort 6]");
        }
    }

    return args;
}

function run(command, args, options = {}) {
    childProcess.execFileSync(command, args, {
        cwd: options.cwd,
        env: process.env,
        stdio: process.env.BASISU_VERBOSE === "1" ? "inherit" : (options.stdio || "pipe"),
    });
}

function writeIrradiance(inputFiles, ktxPath) {
    const B = require("babylonjs");
    const cube = { type: B.Constants.TEXTURETYPE_FLOAT, format: B.Constants.TEXTUREFORMAT_RGBA, gammaSpace: false };
    const faceNames = ["right", "left", "up", "down", "front", "back"];
    for (const [index, file] of inputFiles.entries()) {
        const [width, height] = childProcess.execFileSync("magick", ["identify", "-format", "%w %h", file], { encoding: "utf8" }).split(" ").map(Number);
        if (width !== height || (index && width !== cube.size)) throw new Error("Expected six square, equally sized cube faces");
        cube.size = width;
        const bytes = childProcess.execFileSync("magick", [file, "-depth", "8", "rgba:-"], { maxBuffer: width * height * 4 + 1024 });
        if (bytes.length !== width * height * 4) throw new Error("Incomplete cubemap face: " + file);
        cube[faceNames[index]] = Float32Array.from(bytes, byte => {
            const value = byte / 255;
            return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
        });
    }
    const p = B.CubeMapToSphericalPolynomialTools.ConvertCubeMapToSphericalPolynomial(cube);
    // SphericalPolynomial.FromArray order (note the three cross terms).
    const coefficients = ["x", "y", "z", "xx", "yy", "zz", "yz", "zx", "xy"].map(k => p[k].asArray());
    const sha256 = crypto.createHash("sha256").update(fs.readFileSync(ktxPath)).digest("hex");
    fs.writeFileSync(ktxPath + ".json", JSON.stringify({ sha256, coefficients }) + "\n");
}

function generateCubeKtx(args) {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bn-hv-env-"));
    const faceFiles = [
        ["native_xr_portal_cubmap_hhv_px.jpg", "px"],
        ["native_xr_portal_cubmap_hhv_nx.jpg", "nx"],
        ["native_xr_portal_cubmap_hhv_py.jpg", "py"],
        ["native_xr_portal_cubmap_hhv_ny.jpg", "ny"],
        ["native_xr_portal_cubmap_hhv_pz.jpg", "pz"],
        ["native_xr_portal_cubmap_hhv_nz.jpg", "nz"],
    ];

    try {
        const inputFiles = [];
        for (const [fileName, token] of faceFiles) {
            const sourcePath = path.join(args.sourceDir, fileName);
            if (!fs.existsSync(sourcePath)) {
                throw new Error(`Source cubemap face '${sourcePath}' was not found. The packaged Playground keeps only optimized ASTC assets; pass --source-dir with a local Hill Valley loose-asset tree.`);
            }
            const outputPath = path.join(tempRoot, `native_xr_portal_environment_${token}.jpg`);
            fs.copyFileSync(sourcePath, outputPath);
            inputFiles.push(outputPath);
        }

        run(args.basisu, [
            "-ktx2",
            "-ktx2_no_zstandard",
            "-cubemap",
            `-astc_ldr_${args.astcBlock}`,
            "-effort",
            String(args.effort),
            "-mipmap",
            "-output_file",
            "native_xr_portal_environment.ktx2",
            ...inputFiles,
        ], { cwd: tempRoot });

        run(args.basisu, ["-unpack", "native_xr_portal_environment.ktx2", "-ktx_only"], { cwd: tempRoot });

        const blockToken = `ASTC_LDR_${args.astcBlock.toUpperCase().replace("X", "x").replace("x", "X")}_RGBA`;
        let candidates = fs.readdirSync(tempRoot).filter((file) => file.endsWith(".ktx") && file.includes(blockToken) && file.includes("_cubemap_"));
        if (candidates.length === 0) {
            candidates = fs.readdirSync(tempRoot).filter((file) => file.endsWith(".ktx") && file.includes(blockToken));
        }
        if (candidates.length !== 1) {
            throw new Error(`Expected one ${blockToken} cube KTX candidate, found ${candidates.length}.`);
        }

        fs.mkdirSync(args.outputDir, { recursive: true });
        const output = path.join(args.outputDir, "native_xr_portal_environment.ktx");
        fs.copyFileSync(path.join(tempRoot, candidates[0]), output);
        writeIrradiance(inputFiles, output);
    } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
}

module.exports = { writeIrradiance };
if (require.main === module) {
    const args = parseArgs(process.argv);
    generateCubeKtx(args);
    console.log(`Wrote cubemap and irradiance in ${args.outputDir}`);
}
