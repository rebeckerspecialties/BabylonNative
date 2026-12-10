import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Release year of each hardware profile in @webxr-input-profiles/assets.
// Profiles released before 2018 are excluded by default; 2018 ("pre-2019") profiles
// receive stronger meshopt simplification and ASTC 6x6 compression; 2019+ profiles
// receive gentle meshopt optimization and high-quality ASTC 4x4 (linear) / 6x6 (sRGB).
export const WEBXR_PROFILE_RELEASE_YEARS = Object.freeze({
    // Pre-2018 (excluded by default)
    "htc-vive": 2016,
    "google-daydream": 2016,
    "oculus-touch": 2016,
    "samsung-gearvr": 2017,
    "microsoft-mixed-reality": 2017,
    "windows-mixed-reality": 2017,
    "samsung-odyssey": 2017,

    // 2018 (pre-2019 tier: stronger meshopt + ASTC 6x6)
    "htc-vive-focus": 2018,
    "oculus-go": 2018,
    "pico-g2": 2018,
    "magicleap-one": 2018,

    // 2019+ (gentle meshopt + high-quality ASTC)
    "htc-vive-focus-plus": 2019,
    "oculus-touch-v2": 2019,
    "valve-index": 2019,
    "htc-vive-cosmos": 2019,
    "pico-neo2": 2020,
    "oculus-touch-v3": 2020,
    "hp-mixed-reality": 2020,
    "pico-neo3": 2021,
    "htc-vive-focus-3": 2021,
    "magicleap-two": 2022,
    "pico-4": 2022,
    "meta-quest-touch-pro": 2022,
    "yvr-touch": 2022,
    "meta-quest-touch-plus": 2023,
    "yvr-touch-v2": 2023,
    "logitech-mx-ink": 2024,
    "meta-quest-touch-plus-v2": 2024,
    "pico-4u": 2024,
    "samsung-galaxyxr": 2025,
});

export function isGenericProfile(id) {
    return typeof id === "string" && id.startsWith("generic-");
}

export function getProfileReleaseYear(id) {
    if (isGenericProfile(id)) {
        return null;
    }
    return WEBXR_PROFILE_RELEASE_YEARS[id] ?? 2025;
}

export function isProfileIncludedForMinYear(id, minYear = 2018) {
    if (isGenericProfile(id)) {
        return true;
    }
    const year = getProfileReleaseYear(id);
    return year === null || year >= minYear;
}

export function getOptimizationTier(id) {
    const year = getProfileReleaseYear(id);
    if (year !== null && year < 2019) {
        return "pre-2019";
    }
    return "2019-plus";
}

export function select2018PlusProfileIds(published, minYear = 2018) {
    return Object.keys(published)
        .filter((id) => {
            const entry = published[id];
            // Skip deprecated alias entries pointing to another profile directory (e.g. windows-mixed-reality -> microsoft-mixed-reality).
            if (!entry || entry.path !== `${id}/profile.json`) {
                return false;
            }
            return isProfileIncludedForMinYear(id, minYear);
        })
        .sort();
}

export function collectRiggingNodeNames(profile) {
    const names = new Set();
    for (const layout of Object.values(profile.layouts ?? {})) {
        for (const component of Object.values(layout.components ?? {})) {
            if (component.rootNodeName) {
                names.add(component.rootNodeName);
            }
            if (component.touchPointNodeName) {
                names.add(component.touchPointNodeName);
            }
            for (const response of Object.values(component.visualResponses ?? {})) {
                if (response.valueNodeName) {
                    names.add(response.valueNodeName);
                }
                if (response.minNodeName) {
                    names.add(response.minNodeName);
                }
                if (response.maxNodeName) {
                    names.add(response.maxNodeName);
                }
            }
        }
    }
    return names;
}

function parseGlb(buffer) {
    if (buffer.length < 20 || buffer.readUInt32LE(0) !== 0x46546c67) {
        throw new Error("Invalid GLB magic header");
    }
    const jsonLen = buffer.readUInt32LE(12);
    const jsonType = buffer.readUInt32LE(16);
    if (jsonType !== 0x4e4f534a) {
        throw new Error("Missing GLB JSON chunk");
    }
    const json = JSON.parse(buffer.subarray(20, 20 + jsonLen).toString("utf8"));
    let bin = Buffer.alloc(0);
    const binHeaderOffset = 20 + jsonLen;
    if (binHeaderOffset + 8 <= buffer.length) {
        const binLen = buffer.readUInt32LE(binHeaderOffset);
        const binType = buffer.readUInt32LE(binHeaderOffset + 4);
        if (binType === 0x004e4942) {
            bin = buffer.subarray(binHeaderOffset + 8, binHeaderOffset + 8 + binLen);
        }
    }
    return { json, bin };
}

function writeGlb(json, bin) {
    const jsonBytes = Buffer.from(JSON.stringify(json), "utf8");
    const jsonPad = (4 - (jsonBytes.length % 4)) % 4;
    const jsonChunkLen = jsonBytes.length + jsonPad;

    const binPad = (4 - (bin.length % 4)) % 4;
    const binChunkLen = bin.length + binPad;

    const hasBin = bin.length > 0;
    const totalLength = 12 + 8 + jsonChunkLen + (hasBin ? 8 + binChunkLen : 0);
    const out = Buffer.alloc(totalLength);

    out.writeUInt32LE(0x46546c67, 0); // glTF
    out.writeUInt32LE(2, 4); // version 2
    out.writeUInt32LE(totalLength, 8);

    out.writeUInt32LE(jsonChunkLen, 12);
    out.writeUInt32LE(0x4e4f534a, 16); // JSON
    jsonBytes.copy(out, 20);
    out.fill(0x20, 20 + jsonBytes.length, 20 + jsonChunkLen);

    if (hasBin) {
        const binOff = 20 + jsonChunkLen;
        out.writeUInt32LE(binChunkLen, binOff);
        out.writeUInt32LE(0x004e4942, binOff + 4); // BIN
        bin.copy(out, binOff + 8);
        out.fill(0x00, binOff + 8 + bin.length, binOff + 8 + binChunkLen);
    }
    return out;
}

function classifyImageColorSpace(json) {
    // Map imageIndex -> "srgb" | "linear"
    const usage = new Map();
    const textures = json.textures ?? [];
    const markTex = (texInfo, space) => {
        if (!texInfo || typeof texInfo.index !== "number") return;
        const tex = textures[texInfo.index];
        if (!tex || typeof tex.source !== "number") return;
        // Prefer sRGB if a texture is explicitly used as color/emissive; otherwise linear.
        if (space === "srgb" || !usage.has(tex.source)) {
            usage.set(tex.source, space);
        }
    };
    for (const mat of json.materials ?? []) {
        markTex(mat.pbrMetallicRoughness?.baseColorTexture, "srgb");
        markTex(mat.emissiveTexture, "srgb");
        markTex(mat.pbrMetallicRoughness?.metallicRoughnessTexture, "linear");
        markTex(mat.normalTexture, "linear");
        markTex(mat.occlusionTexture, "linear");
    }
    return usage;
}

function findExecutable(preferred, candidates) {
    if (preferred && existsSync(preferred)) {
        return preferred;
    }
    for (const candidate of candidates) {
        if (existsSync(candidate)) {
            return candidate;
        }
    }
    try {
        return execFileSync("which", [preferred || candidates[0]], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
        return null;
    }
}

function transcodeImageToAstcKtx1(imageBytes, mimeType, options, cache) {
    const { basisuPath, magickPath, maxDim, astcBlock, linear, effort } = options;
    const cacheKey = createHash("sha256")
        .update(imageBytes)
        .update(`|${maxDim}|${astcBlock}|${linear ? "lin" : "srgb"}|${effort}`)
        .digest("hex");
    if (cache.has(cacheKey)) {
        return cache.get(cacheKey);
    }

    const tempDir = mkdtempSync(join(tmpdir(), "bn-xr-astc-"));
    try {
        const ext = mimeType === "image/jpeg" ? ".jpg" : ".png";
        const srcPath = join(tempDir, `src${ext}`);
        const pngPath = join(tempDir, "input.png");
        writeFileSync(srcPath, imageBytes);

        // Resize oversized controller textures (e.g. 2048x2048 -> 512x512) and ensure RGBA PNG input for basisu.
        if (magickPath) {
            execFileSync(
                magickPath,
                [srcPath, "-resize", `${maxDim}x${maxDim}>`, `PNG32:${pngPath}`],
                { stdio: "pipe" }
            );
        } else {
            execFileSync("/usr/bin/sips", ["-Z", String(maxDim), "-s", "format", "png", srcPath, "--out", pngPath], { stdio: "pipe" });
        }

        const blockToken = `ASTC_LDR_${astcBlock.toUpperCase()}_RGBA`;
        // -y_flip compensates for Babylon.js _KTXTextureLoader setting _invertVScale = !texture.invertY
        // on glTF textures (where invertY === false), keeping glTF top-down UV coordinates pixel-exact.
        const args = [
            "-ktx2",
            "-ktx2_no_zstandard",
            `-astc_ldr_${astcBlock}`,
            "-effort",
            String(effort),
            "-mipmap",
            "-y_flip",
        ];
        if (linear) {
            args.push("-linear");
        }
        args.push("-file", pngPath, "-output_path", tempDir);
        execFileSync(basisuPath, args, { stdio: "pipe" });

        const ktx2Path = join(tempDir, "input.ktx2");
        if (!existsSync(ktx2Path)) {
            throw new Error(`basisu did not produce ${ktx2Path}`);
        }
        execFileSync(basisuPath, ["-unpack", ktx2Path, "-ktx_only"], { cwd: tempDir, stdio: "pipe" });

        const ktxFile = readdirSync(tempDir).find((f) => f.endsWith(".ktx") && f.includes(blockToken));
        if (!ktxFile) {
            throw new Error(`basisu -unpack did not produce ${blockToken} KTX file`);
        }
        const ktxBytes = readFileSync(join(tempDir, ktxFile));
        cache.set(cacheKey, ktxBytes);
        return ktxBytes;
    } finally {
        rmSync(tempDir, { recursive: true, force: true });
    }
}

async function loadGeometryTools(toolsNodeModulesDir) {
    const req = toolsNodeModulesDir
        ? createRequire(join(resolve(toolsNodeModulesDir), "package.json"))
        : createRequire(import.meta.url);
    const core = await import(req.resolve("@gltf-transform/core"));
    const fns = await import(req.resolve("@gltf-transform/functions"));
    const meshopt = await import(req.resolve("meshoptimizer"));
    let extensions = null;
    try {
        extensions = await import(req.resolve("@gltf-transform/extensions"));
    } catch {
        // Optional: only needed to retain KHR_materials_specular/ior/transmission metadata when present.
    }
    await meshopt.MeshoptSimplifier.ready;
    await meshopt.MeshoptEncoder.ready;
    return { core, fns, meshopt, extensions };
}

async function optimizeGlbGeometry(glbBytes, tier, geometryTools) {
    const { core, fns, meshopt, extensions } = geometryTools;
    const io = new core.NodeIO();
    if (extensions?.ALL_EXTENSIONS) {
        io.registerExtensions(extensions.ALL_EXTENSIONS);
    }
    const doc = await io.readBinary(new Uint8Array(glbBytes));

    const isPre2019 = tier === "pre-2019";
    // Never call flatten()/join(): preserve every named node and its exact local transform
    // so button/trigger/squeeze/thumbstick/touchpad rigging stays 100% intact.
    // Never quantize POSITION because node-scale compensation would shift minNode/maxNode/valueNode
    // animation spaces; quantize NORMAL/TANGENT/TEXCOORD_0/COLOR_0 in-place with zero node-transform drift
    // and zero runtime WASM decoder (native glTF 2.0 KHR_mesh_quantization).
    await doc.transform(
        fns.weld({ overwrite: false }),
        fns.simplify({
            simplifier: meshopt.MeshoptSimplifier,
            ratio: isPre2019 ? 0.55 : 0.85,
            error: isPre2019 ? 0.01 : 0.002,
            lockBorder: true,
        }),
        fns.reorder({
            encoder: meshopt.MeshoptEncoder,
            target: "performance",
        }),
        fns.quantize({
            pattern: /^(?!POSITION$).+/,
            quantizePosition: 14,
            quantizeNormal: isPre2019 ? 8 : 10,
            quantizeTexcoord: isPre2019 ? 10 : 12,
            quantizeTangent: 8,
            quantizeColor: 8,
            quantizeWeight: 8,
            normalize: true,
        }),
        fns.prune({
            keepNodes: true,
            keepLeaves: true,
            keepAttributes: true,
            keepIndices: false,
            keepSolidTextures: false,
        })
    );

    return Buffer.from(await io.writeBinary(doc));
}

function replaceGlbImagesWithAstcKtx1(glbBytes, tier, astcOptions, cache) {
    const { json, bin } = parseGlb(glbBytes);
    if (!Array.isArray(json.images) || json.images.length === 0) {
        return glbBytes;
    }

    const imageUsage = classifyImageColorSpace(json);
    const oldBufferViews = json.bufferViews ?? [];
    const imageBvIndices = new Set();
    for (const img of json.images) {
        if (typeof img.bufferView === "number") {
            imageBvIndices.add(img.bufferView);
        }
    }

    // Rebuild BIN chunk: keep non-image bufferViews byte-exact (4-byte aligned), replace image bufferViews with ASTC KTX1.
    const newChunks = [];
    let cursor = 0;
    const appendChunk = (bytes) => {
        const pad = (4 - (cursor % 4)) % 4;
        if (pad > 0) {
            newChunks.push(Buffer.alloc(pad));
            cursor += pad;
        }
        const offset = cursor;
        newChunks.push(bytes);
        cursor += bytes.length;
        return { byteOffset: offset, byteLength: bytes.length };
    };

    const newBufferViews = oldBufferViews.map((bv, idx) => {
        if (imageBvIndices.has(idx)) {
            return { ...bv };
        }
        const start = bv.byteOffset ?? 0;
        const slice = bin.subarray(start, start + bv.byteLength);
        const placed = appendChunk(slice);
        return { ...bv, byteOffset: placed.byteOffset, byteLength: placed.byteLength };
    });

    const isPre2019 = tier === "pre-2019";
    for (let i = 0; i < json.images.length; i++) {
        const img = json.images[i];
        if (typeof img.bufferView !== "number") {
            continue;
        }
        const oldBv = oldBufferViews[img.bufferView];
        const start = oldBv.byteOffset ?? 0;
        const rawBytes = bin.subarray(start, start + oldBv.byteLength);
        const linear = imageUsage.get(i) === "linear";
        // High visual quality on 2019+: ASTC 4x4 for linear normal/metallicRoughness maps, 6x6 for sRGB color.
        // Stronger compression on pre-2019 (2018): ASTC 6x6 across all maps.
        const astcBlock = isPre2019 ? "6x6" : linear ? "4x4" : "6x6";
        const ktxBytes = transcodeImageToAstcKtx1(
            rawBytes,
            img.mimeType || "image/png",
            {
                basisuPath: astcOptions.basisuPath,
                magickPath: astcOptions.magickPath,
                maxDim: isPre2019 ? astcOptions.pre2019MaxTexDim : astcOptions.modernMaxTexDim,
                astcBlock,
                linear,
                effort: astcOptions.effort,
            },
            cache
        );
        const placed = appendChunk(ktxBytes);
        newBufferViews[img.bufferView] = {
            buffer: 0,
            byteOffset: placed.byteOffset,
            byteLength: placed.byteLength,
        };
        img.mimeType = "image/ktx";
    }

    const newBin = Buffer.concat(newChunks);
    json.bufferViews = newBufferViews;
    json.buffers = [{ byteLength: newBin.length }];
    // Never advertise WASM-based BasisU or meshopt runtime decoder extensions.
    if (Array.isArray(json.extensionsUsed)) {
        json.extensionsUsed = json.extensionsUsed.filter(
            (e) => e !== "KHR_texture_basisu" && e !== "EXT_meshopt_compression"
        );
        if (json.extensionsUsed.length === 0) delete json.extensionsUsed;
    }
    if (Array.isArray(json.extensionsRequired)) {
        json.extensionsRequired = json.extensionsRequired.filter(
            (e) => e !== "KHR_texture_basisu" && e !== "EXT_meshopt_compression"
        );
        if (json.extensionsRequired.length === 0) delete json.extensionsRequired;
    }

    return writeGlb(json, newBin);
}

export async function stageWebXRInputProfiles(source, root, profileIds, options = {}) {
    const repository = join(source, "dist/profiles");
    const published = JSON.parse(await readFile(join(repository, "profilesList.json"), "utf8"));
    const minYear = options.minYear ?? null;
    const optimize = options.optimize === true;

    let initialIds = profileIds;
    if (options.all2018Plus === true || (!initialIds.length && minYear !== null)) {
        initialIds = select2018PlusProfileIds(published, minYear ?? 2018);
    }
    if (!initialIds.length) {
        throw new Error("Select at least one WebXR input profile to package");
    }

    const profiles = new Set();
    for (const id of initialIds) {
        if (minYear !== null && !isProfileIncludedForMinYear(id, minYear)) {
            continue;
        }
        profiles.add(id);
    }

    // Expand fallback chains while respecting minYear filter.
    for (const id of profiles) {
        if (!/^[a-z\d-]+$/.test(id)) {
            throw new Error(`Invalid WebXR input profile ID: ${id}`);
        }
        const profilePath = `${id}/profile.json`;
        if (published[id]?.path !== profilePath) {
            throw new Error(`Missing published WebXR input profile: ${id}`);
        }
        const profile = JSON.parse(await readFile(join(repository, profilePath), "utf8"));
        const layouts = Object.values(profile.layouts ?? {});
        if (profile.profileId !== id || !layouts.length) {
            throw new Error(`Invalid published WebXR input profile: ${id}`);
        }
        for (const fallback of profile.fallbackProfileIds ?? []) {
            if (!published[fallback] || published[fallback].path !== `${fallback}/profile.json`) {
                continue;
            }
            if (minYear !== null && !isProfileIncludedForMinYear(fallback, minYear)) {
                continue;
            }
            profiles.add(fallback);
        }
    }

    let geometryTools = null;
    let astcOptions = null;
    const textureCache = new Map();
    if (optimize) {
        const basisuPath = findExecutable(options.basisu, ["/opt/homebrew/bin/basisu", "/usr/local/bin/basisu", "basisu"]);
        if (!basisuPath) {
            throw new Error("basisu executable not found; pass --basisu <path> or install basisu");
        }
        const magickPath = findExecutable(options.magick, ["/opt/homebrew/bin/magick", "/usr/local/bin/magick", "magick"]);
        astcOptions = {
            basisuPath,
            magickPath,
            modernMaxTexDim: options.modernMaxTexDim ?? 512,
            pre2019MaxTexDim: options.pre2019MaxTexDim ?? 512,
            effort: options.effort ?? 2,
        };
        if (options.meshopt !== false) {
            geometryTools = await loadGeometryTools(options.toolsNodeModules);
        }
    }

    const index = Object.create(null);
    const stats = {
        profileCount: 0,
        glbCount: 0,
        inputBytes: 0,
        outputBytes: 0,
        profiles: [],
    };

    for (const id of [...profiles].sort()) {
        const profilePath = `${id}/profile.json`;
        const profile = JSON.parse(await readFile(join(repository, profilePath), "utf8"));
        const layouts = Object.values(profile.layouts ?? {});
        const tier = getOptimizationTier(id);

        // Prune any excluded pre-2018 profiles from fallbackProfileIds so chains remain closed offline.
        const stagedProfile =
            minYear !== null && Array.isArray(profile.fallbackProfileIds)
                ? { ...profile, fallbackProfileIds: profile.fallbackProfileIds.filter((fb) => profiles.has(fb)) }
                : profile;

        const destination = join(root, "profiles", id);
        await mkdir(destination, { recursive: true });

        let profileInBytes = 0;
        let profileOutBytes = 0;
        for (const asset of new Set(layouts.map(({ assetPath }) => assetPath))) {
            if (typeof asset !== "string" || !/^[\w.-]+\.glb$/.test(asset)) {
                throw new Error(`Invalid WebXR model in ${id}: ${asset}`);
            }
            const srcGlbPath = join(repository, id, asset);
            const dstGlbPath = join(destination, asset);
            const srcBytes = await readFile(srcGlbPath);
            profileInBytes += srcBytes.length;
            stats.inputBytes += srcBytes.length;

            if (optimize) {
                let outBytes = srcBytes;
                if (geometryTools) {
                    outBytes = await optimizeGlbGeometry(outBytes, tier, geometryTools);
                }
                outBytes = replaceGlbImagesWithAstcKtx1(outBytes, tier, astcOptions, textureCache);
                await writeFile(dstGlbPath, outBytes);
                profileOutBytes += outBytes.length;
                stats.outputBytes += outBytes.length;
            } else {
                await copyFile(srcGlbPath, dstGlbPath);
                profileOutBytes += srcBytes.length;
                stats.outputBytes += srcBytes.length;
            }
            stats.glbCount++;
        }

        await writeFile(join(destination, "profile.json"), JSON.stringify(stagedProfile, null, 2) + "\n");
        index[id] = published[id];
        stats.profileCount++;
        stats.profiles.push({
            id,
            year: getProfileReleaseYear(id),
            tier,
            inputBytes: profileInBytes,
            outputBytes: profileOutBytes,
        });
    }

    await copyFile(join(source, "LICENSE.md"), join(root, "LICENSE.md"));
    await writeFile(join(root, "profiles/profilesList.json"), JSON.stringify(index, null, 2) + "\n");
    return stats;
}

function parseCliArgs(argv) {
    const positional = [];
    const options = {};
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === "--2018-plus") {
            options.all2018Plus = true;
            options.minYear = 2018;
        } else if (arg === "--min-year") {
            options.minYear = Number(argv[++i]);
        } else if (arg === "--optimize" || arg === "--astc") {
            options.optimize = true;
        } else if (arg === "--no-meshopt") {
            options.meshopt = false;
        } else if (arg === "--basisu") {
            options.basisu = argv[++i];
        } else if (arg === "--magick") {
            options.magick = argv[++i];
        } else if (arg === "--tools-node-modules") {
            options.toolsNodeModules = argv[++i];
        } else if (arg === "--max-tex-dim") {
            const dim = Number(argv[++i]);
            options.modernMaxTexDim = dim;
            options.pre2019MaxTexDim = dim;
        } else if (arg === "--effort") {
            options.effort = Number(argv[++i]);
        } else if (arg.startsWith("--")) {
            throw new Error(`Unknown option: ${arg}`);
        } else {
            positional.push(arg);
        }
    }
    return { positional, options };
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]))) {
    const { positional, options } = parseCliArgs(process.argv.slice(2));
    const [source, destination, ...profiles] = positional;
    if (!source || !destination) {
        throw new Error(
            "Usage: node stageWebXRInputProfiles.mjs [--2018-plus] [--optimize] [--basisu <path>] [--tools-node-modules <dir>] <installed package> <asset root> [profile]..."
        );
    }
    const stats = await stageWebXRInputProfiles(source, destination, profiles, options);
    const ratio = stats.inputBytes > 0 ? ((1 - stats.outputBytes / stats.inputBytes) * 100).toFixed(1) : "0.0";
    console.log(
        `Staged ${stats.profileCount} profiles (${stats.glbCount} GLBs): ` +
            `${(stats.inputBytes / 1024 / 1024).toFixed(2)} MiB -> ${(stats.outputBytes / 1024 / 1024).toFixed(2)} MiB (${ratio}% smaller)`
    );
}
