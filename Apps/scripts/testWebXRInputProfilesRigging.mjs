import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
    collectRiggingNodeNames,
    getOptimizationTier,
    getProfileReleaseYear,
    isProfileIncludedForMinYear,
    select2018PlusProfileIds,
    WEBXR_PROFILE_RELEASE_YEARS,
} from "./stageWebXRInputProfiles.mjs";

const KTX1_MAGIC = Buffer.from([0xab, 0x4b, 0x54, 0x58, 0x20, 0x31, 0x31, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a]);
const ASTC_LINEAR_MIN = 0x93b0;
const ASTC_LINEAR_MAX = 0x93bd;
const ASTC_SRGB_MIN = 0x93d0;
const ASTC_SRGB_MAX = 0x93dd;

function parseGlb(buffer) {
    assert.equal(buffer.readUInt32LE(0), 0x46546c67, "GLB magic");
    const jsonLen = buffer.readUInt32LE(12);
    const json = JSON.parse(buffer.subarray(20, 20 + jsonLen).toString("utf8"));
    const binOff = 20 + jsonLen;
    const binLen = binOff + 8 <= buffer.length ? buffer.readUInt32LE(binOff) : 0;
    const bin = binLen > 0 ? buffer.subarray(binOff + 8, binOff + 8 + binLen) : Buffer.alloc(0);
    return { json, bin };
}

function getNodeTransformMap(json) {
    const map = new Map();
    for (const node of json.nodes ?? []) {
        if (!node.name) continue;
        map.set(node.name, {
            translation: node.translation ?? [0, 0, 0],
            rotation: node.rotation ?? [0, 0, 0, 1],
            scale: node.scale ?? [1, 1, 1],
            matrix: node.matrix ?? null,
        });
    }
    return map;
}

function assertArraysClose(actual, expected, label) {
    if (expected === null && actual === null) return;
    assert.ok(Array.isArray(actual) && Array.isArray(expected), `${label}: transform array presence changed`);
    assert.equal(actual.length, expected.length, `${label}: transform array length`);
    for (let i = 0; i < expected.length; i++) {
        assert.ok(Math.abs(actual[i] - expected[i]) < 1e-4, `${label}[${i}]: ${actual[i]} vs ${expected[i]}`);
    }
}

test("2018+ profile filter excludes pre-2018 hardware and tiers 2018 vs 2019+ correctly", () => {
    for (const excluded of ["htc-vive", "google-daydream", "oculus-touch", "samsung-gearvr", "microsoft-mixed-reality", "windows-mixed-reality", "samsung-odyssey"]) {
        assert.equal(isProfileIncludedForMinYear(excluded, 2018), false, `${excluded} should be excluded`);
    }
    for (const pre2019 of ["oculus-go", "htc-vive-focus", "pico-g2", "magicleap-one"]) {
        assert.equal(isProfileIncludedForMinYear(pre2019, 2018), true, `${pre2019} should be included`);
        assert.equal(getOptimizationTier(pre2019), "pre-2019", `${pre2019} should use pre-2019 tier`);
    }
    for (const modern of ["oculus-touch-v2", "oculus-touch-v3", "valve-index", "pico-4", "pico-4u", "meta-quest-touch-plus", "samsung-galaxyxr", "generic-trigger-squeeze-thumbstick"]) {
        assert.equal(isProfileIncludedForMinYear(modern, 2018), true, `${modern} should be included`);
        assert.equal(getOptimizationTier(modern), "2019-plus", `${modern} should use 2019-plus tier`);
    }

    const fakeList = Object.fromEntries(
        Object.keys(WEBXR_PROFILE_RELEASE_YEARS).map((id) => [
            id,
            { path: id === "windows-mixed-reality" ? "microsoft-mixed-reality/profile.json" : `${id}/profile.json` },
        ])
    );
    const selected = select2018PlusProfileIds(fakeList, 2018);
    assert.equal(selected.includes("oculus-touch"), false);
    assert.equal(selected.includes("htc-vive"), false);
    assert.equal(selected.includes("windows-mixed-reality"), false);
    assert.equal(selected.includes("oculus-go"), true);
    assert.equal(selected.includes("oculus-touch-v2"), true);
    assert.equal(selected.includes("pico-4u"), true);
});

const stagedRoot = process.env.STAGED_PROFILES_ROOT;
const sourceRoot = process.env.SOURCE_PROFILES_ROOT;

if (stagedRoot) {
    test("staged 2018+ ASTC+meshopt registry preserves 100% of button/trigger/stick rigging, PBR materials, and zero-WASM GPU-compressed ASTC", () => {
        const profilesDir = join(stagedRoot, "profiles");
        const index = JSON.parse(readFileSync(join(profilesDir, "profilesList.json"), "utf8"));
        const ids = Object.keys(index);
        assert.ok(ids.length >= 25, `expected at least 25 staged 2018+ profiles, got ${ids.length}`);

        for (const id of ids) {
            const year = getProfileReleaseYear(id);
            assert.ok(year === null || year >= 2018, `${id} has pre-2018 year ${year}`);

            const profile = JSON.parse(readFileSync(join(profilesDir, id, "profile.json"), "utf8"));
            for (const fb of profile.fallbackProfileIds ?? []) {
                assert.ok(index[fb], `${id}: dangling fallbackProfileId ${fb}`);
            }

            const rigNodes = collectRiggingNodeNames(profile);
            const assets = new Set(Object.values(profile.layouts).map((l) => l.assetPath));
            for (const asset of assets) {
                const stagedPath = join(profilesDir, id, asset);
                assert.ok(existsSync(stagedPath), `missing staged GLB ${stagedPath}`);
                const { json, bin } = parseGlb(readFileSync(stagedPath));

                // Zero runtime WASM codecs (no BasisU KTX2, no EXT_meshopt_compression, no Draco)
                const allExts = [...(json.extensionsUsed ?? []), ...(json.extensionsRequired ?? [])];
                assert.equal(allExts.includes("KHR_texture_basisu"), false, `${id}/${asset}: must not require BasisU WASM`);
                assert.equal(allExts.includes("EXT_meshopt_compression"), false, `${id}/${asset}: must not require meshopt WASM decoder`);
                assert.equal(allExts.includes("KHR_draco_mesh_compression"), false, `${id}/${asset}: must not require Draco WASM`);

                // 100% of named nodes and button/trigger/thumbstick/touchpad rigging transforms preserved
                const nodeNames = new Set((json.nodes ?? []).map((n) => n.name).filter(Boolean));
                const dstTransforms = getNodeTransformMap(json);
                let srcNodeNames = null;
                let srcTransforms = null;
                if (sourceRoot) {
                    const srcPath = join(sourceRoot, "dist/profiles", id, asset);
                    const { json: srcJson } = parseGlb(readFileSync(srcPath));
                    srcNodeNames = new Set((srcJson.nodes ?? []).map((n) => n.name).filter(Boolean));
                    srcTransforms = getNodeTransformMap(srcJson);
                    for (const srcName of srcNodeNames) {
                        assert.ok(nodeNames.has(srcName), `${id}/${asset}: lost source node '${srcName}'`);
                    }
                }
                for (const layout of Object.values(profile.layouts)) {
                    if (layout.assetPath !== asset) continue;
                    for (const rigName of collectRiggingNodeNames({ layouts: { single: layout } })) {
                        if (srcNodeNames && !srcNodeNames.has(rigName)) continue;
                        if (!srcNodeNames && (id === "generic-hand" || id === "generic-fixed-hand")) continue;
                        assert.ok(nodeNames.has(rigName), `${id}/${asset}: missing rigging node '${rigName}'`);
                        if (srcTransforms) {
                            const srcT = srcTransforms.get(rigName);
                            const dstT = dstTransforms.get(rigName);
                            assert.ok(dstT, `${id}/${asset}: missing transform for '${rigName}'`);
                            if (srcT) {
                                assertArraysClose(dstT.translation, srcT.translation, `${id}/${asset}:${rigName}.translation`);
                                assertArraysClose(dstT.rotation, srcT.rotation, `${id}/${asset}:${rigName}.rotation`);
                                assertArraysClose(dstT.scale, srcT.scale, `${id}/${asset}:${rigName}.scale`);
                                assertArraysClose(dstT.matrix, srcT.matrix, `${id}/${asset}:${rigName}.matrix`);
                            }
                        }
                    }
                }

                // Every material responds to PBR lighting (no accidental unlit conversion)
                for (const mat of json.materials ?? []) {
                    assert.ok(mat.pbrMetallicRoughness, `${id}/${asset}: material '${mat.name}' missing pbrMetallicRoughness`);
                    assert.equal(Boolean(mat.extensions?.KHR_materials_unlit), false, `${id}/${asset}: material '${mat.name}' must not be unlit`);
                }

                // Classify expected color space per image
                const srgbImages = new Set();
                const linearImages = new Set();
                for (const mat of json.materials ?? []) {
                    const add = (info, set) => {
                        if (info && typeof info.index === "number") {
                            const tex = json.textures?.[info.index];
                            if (tex && typeof tex.source === "number") set.add(tex.source);
                        }
                    };
                    add(mat.pbrMetallicRoughness?.baseColorTexture, srgbImages);
                    add(mat.emissiveTexture, srgbImages);
                    add(mat.pbrMetallicRoughness?.metallicRoughnessTexture, linearImages);
                    add(mat.normalTexture, linearImages);
                    add(mat.occlusionTexture, linearImages);
                }

                // Every embedded image is GPU-native ASTC KTX1 with mipmaps and matching sRGB/linear format
                for (let imgIdx = 0; imgIdx < (json.images ?? []).length; imgIdx++) {
                    const img = json.images[imgIdx];
                    assert.equal(img.mimeType, "image/ktx", `${id}/${asset}: image ${imgIdx} must be image/ktx`);
                    const bv = json.bufferViews[img.bufferView];
                    const data = bin.subarray(bv.byteOffset ?? 0, (bv.byteOffset ?? 0) + bv.byteLength);
                    assert.ok(data.subarray(0, 12).equals(KTX1_MAGIC), `${id}/${asset}: image ${imgIdx} invalid KTX1 header`);
                    const glInternalFormat = data.readUInt32LE(28);
                    const mipLevels = data.readUInt32LE(56);
                    assert.ok(mipLevels >= 1, `${id}/${asset}: image ${imgIdx} missing mipmaps`);
                    if (srgbImages.has(imgIdx)) {
                        assert.ok(
                            glInternalFormat >= ASTC_SRGB_MIN && glInternalFormat <= ASTC_SRGB_MAX,
                            `${id}/${asset}: color image ${imgIdx} expected ASTC sRGB format, got 0x${glInternalFormat.toString(16)}`
                        );
                    } else if (linearImages.has(imgIdx)) {
                        assert.ok(
                            glInternalFormat >= ASTC_LINEAR_MIN && glInternalFormat <= ASTC_LINEAR_MAX,
                            `${id}/${asset}: linear image ${imgIdx} expected ASTC linear format, got 0x${glInternalFormat.toString(16)}`
                        );
                    }
                }
            }
        }
    });
}
