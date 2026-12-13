// Validation only: cosine-weighted GT-VBAO evaluated on AO-resolution geometry,
// with an ordered sampling pattern, a filter matched to that pattern, and a
// surface-aware upsample. Measurements: Documentation/NativeXrPortalAoStability.md.
// Load after the projection validation prelude, before the R8 and color-reuse
// preludes and before the scene is created.
(function () {
    var store = BABYLON.ShaderStore.ShadersStoreWGSL;
    var original = store.ssao2PixelShader;
    if (typeof original !== "string" || !original.includes("#ifdef SSAO") || !original.includes("#ifdef BLUR")) {
        throw new Error("Portal AO requires the published SSAO2 shader layout.");
    }
    // Alpha cutouts and blended alpha textures (foliage, grilles, wires) are
    // lacework far finer than an AO texel. Estimated like other surfaces they
    // alias into a speckle that changes with every sub-texel of motion. They
    // stay in the pre-pass with a zero normal instead, blended by their own
    // alpha: the normal that remains is shortened by exactly their coverage.
    // The combine pass gives the covered share of a pixel one fixed visibility,
    // and the AO passes ignore texels whose depth belongs to a cutout.
    var includes = BABYLON.ShaderStore.IncludesShadersStoreWGSL;
    var prePassBlock = includes && includes.pbrBlockPrePass;
    // The world-space and view-space normal outputs; the store may hold them with or without spaces.
    var normalWrites = [
        /fragData\[PREPASS_NORMAL_INDEX\]\s*=\s*vec4f\(normalW,\s*writeGeometryInfo\);/,
        /fragData\[PREPASS_NORMAL_INDEX\]\s*=\s*vec4f\(normalize\(\(scene\.view\s*\*\s*vec4f\(normalW,\s*0\.0\)\)\.rgb\),\s*writeGeometryInfo\);/
    ];
    if (typeof prePassBlock !== "string" || normalWrites.some(function (write) {
        return (prePassBlock.match(new RegExp(write.source, "g")) || []).length !== 1;
    })) {
        throw new Error("Portal AO requires the published PBR pre-pass normal output.");
    }
    var cutoutVisibility = Number(globalThis.__nativeArPortalCutoutAoVisibility ?? 0.85);
    if (!(cutoutVisibility > 0 && cutoutVisibility <= 1)) {
        throw new Error("Portal AO cutout visibility must be within (0, 1].");
    }
    // Slices x distance steps. "paired" reads both sides of the receiver at every
    // step; "alternating" reads one side per step and swaps sides between
    // steps, slices and neighbouring texels.
    var sampleLayouts = {
        "2x2-paired": { slices: 2, steps: 2, paired: true },
        "2x3-paired": { slices: 2, steps: 3, paired: true },
        "3x2-paired": { slices: 3, steps: 2, paired: true },
        "2x5-alternating": { slices: 2, steps: 5, paired: false },
        "8x4-paired": { slices: 8, steps: 4, paired: true }
    };
    var sampleLayoutName = String(globalThis.__nativeArPortalAoSampleLayout ?? "3x2-paired");
    var sampleLayout = sampleLayouts[sampleLayoutName];
    if (!sampleLayout) {
        throw new Error("Unknown portal AO sample layout: " + sampleLayoutName);
    }
    var sideLoop = sampleLayout.paired
        ? "for (var side = -1.0; side <= 1.0; side += 2.0) {"
        : "for (var sideIndex = 0u; sideIndex < 1u; sideIndex++) {\n" +
          "                let side = select(-1.0, 1.0, ((stepIndex + slice + cell.x + cell.y) & 1u) == 0u);";
    // "half" evaluates each sample's slab and slice angles in 16-bit floats, in
    // units of the AO radius. Reconstruction, depth and the plane tests stay f32.
    var automaticPrecision = globalThis.__nativeArPortalAoPrecision === undefined;
    var precision = globalThis.__nativeArPortalAoPrecision ?? "half";
    if (precision !== "full" && precision !== "half") {
        throw new Error("Unknown portal AO precision: " + precision);
    }
    var halfPrecision = precision === "half";
    function slabSample(half) {
        return half ? `let offset = vec3h(delta * inverseRadius);
                let rayH = vec3h(ray);
                let b = dot(offset, rayH);
                let discriminant = b * b - dot(offset, offset) + 1.0h;
                if (discriminant <= 0.0h) { continue; }
                let extent = sqrt(discriminant);
                let near = max(0.0h, -b - extent);
                let far = min(f16(thickness * inverseRadius), extent - b);
                if (far <= near) { continue; }
                let start = vec2h(dot(offset, viewH), dot(offset, tangentH));
                let along = vec2h(dot(rayH, viewH), dot(rayH, tangentH));
                mask |= portalIntervalMask(
                    f32(portalSliceCdfHalf(start + along * near, sliceH)),
                    f32(portalSliceCdfHalf(start + along * far, sliceH)), jitter);` : `let interval = portalClipSlab(delta, ray, thickness, radiusSquared);
                if (interval.y <= interval.x) { continue; }
                // The slab's two ends, as components along the view vector and the tangent.
                let start = vec2f(dot(delta, view), dot(delta, tangent));
                let along = vec2f(dot(ray, view), dot(ray, tangent));
                let front = start + along * interval.x;
                let back = start + along * interval.y;
                mask |= portalIntervalMask(
                    portalSliceCdf(front.x, front.y, sinGamma, cosGamma, lower, inverseTotal),
                    portalSliceCdf(back.x, back.y, sinGamma, cosGamma, lower, inverseTotal), jitter);`;
    }
    var halfFunctions = `
// portalSliceCdf for a point given by its view and tangent components, in
// 16-bit floats. slice is (sinGamma, cosGamma, lower, inverseTotal).
fn portalSliceCdfHalf(point: vec2h, slice: vec4h) -> f16 {
    // Slab endpoints are clipped to the unit radius. A uniform power-of-two
    // scale keeps contact distances normal without overflowing the squared length.
    let p = point * 64.0h;
    if (p.x * slice.y + p.y * slice.x <= 0.0h) {
        return select(0.0h, 1.0h, p.y >= 0.0h);
    }
    let inverseLength = inverseSqrt(max(dot(p, p), 0.0001h));
    let c = clamp(p.x * inverseLength, -1.0h, 1.0h);
    let s = abs(p.y) * inverseLength;
    let a = abs(c);
    let r = (1.5707963h - 0.156583h * a) * sqrt(1.0h - a);
    let angle = select(3.14159265h - r, r, c >= 0.0h);
    let cos2 = 2.0h * c * c - 1.0h;
    let sin2 = 2.0h * c * s;
    let towards = slice.z + 0.5h * slice.y - 0.25h * (cos2 * slice.y + sin2 * slice.x) + 0.5h * angle * slice.x;
    let away = slice.z + 0.25h * (cos2 * slice.y - sin2 * slice.x) + 0.5h * angle * slice.x;
    return clamp(select(away, towards, p.y >= 0.0h) * slice.w, 0.0h, 1.0h);
}
`;
    var halfSlice = `
        let viewH = vec3h(view);
        let tangentH = vec3h(tangent);
        let sliceH = vec4h(vec4f(sinGamma, cosGamma, lower, inverseTotal));`;
    // Slices are a fixed angle apart, so each is the previous one rotated by constants.
    var sliceAngle = Math.PI / sampleLayout.slices;
    var sliceCos = Math.cos(sliceAngle).toFixed(9);
    var sliceSin = Math.sin(sliceAngle).toFixed(9);
    var combine = store.ssaoCombinePixelShader;
    var aoRead = /var ssaoColor:\s*vec4f\s*=\s*textureSample\(textureSampler,\s*textureSamplerSampler,\s*uv\);/;
    if (typeof combine !== "string" || (combine.match(new RegExp(aoRead.source, "g")) || []).length !== 1) {
        throw new Error("Portal AO requires the unchanged SSAO combine AO read.");
    }

    var planeTolerance = "0.04";
    var reconstruction = `
fn portalViewPosition(uv: vec2f, depth: f32, depthSign: f32) -> vec3f {
    let xy = (uv * 2.0 - 1.0 - uniforms.projection[2].xy * depthSign) *
        vec2f(uniforms.xViewport, uniforms.yViewport) * depth;
    return vec3f(xy, depth * depthSign);
}
`;

    var fragmentEntry = /@fragment/;
    if ((combine.match(new RegExp(fragmentEntry.source, "g")) || []).length !== 1) {
        throw new Error("Portal AO requires a single SSAO combine entry point.");
    }
    // Opaque surfaces leave a unit normal with alpha one. Cutouts blend a zero
    // normal over it, and add their alpha where nothing lies behind them.
    var cutoutTest = `
var normalSamplerSampler: sampler;
var normalSampler: texture_2d<f32>;
fn portalCutoutCoverage(uv: vec2f) -> f32 {
    let dimensions = vec2i(textureDimensions(normalSampler));
    let normal = textureLoad(normalSampler, clamp(vec2i(uv * vec2f(dimensions)), vec2i(0), dimensions - 1), 0);
    return clamp((min(normal.a, 1.0) - length(normal.xyz) - 0.02) / 0.98, 0.0, 1.0);
}
`;
    var cutoutLiteral = cutoutVisibility.toFixed(4);
    // The private RGBA8 town-color pass contains the PBR shader's display
    // values unless a later image-processing pass owns the transfer function.
    // Visibility attenuates light, not encoded display values.
    var combineWrite = /fragmentOutputs\.color\s*=\s*sceneColor\s*\*\s*ssaoColor;/;
    if (combine.split(combineWrite).length !== 2) throw new Error("Missing portal AO combine output.");
    combine = combine.replace(fragmentEntry, `
uniform portalSourceInGammaSpace: f32;
#if USE_EXACT_SRGB_CONVERSIONS
#include<helperFunctions>
#endif
@fragment`).replace(combineWrite, `
if (uniforms.portalSourceInGammaSpace > 0.5 && ssaoColor.r > 0.0 && ssaoColor.r < 1.0) {
#if USE_EXACT_SRGB_CONVERSIONS
    sceneColor = vec4f(toGammaSpaceExact(toLinearSpaceExact(sceneColor.rgb) * ssaoColor.r), sceneColor.a);
    ssaoColor = vec4f(vec3f(1.0), ssaoColor.a);
#else
    ssaoColor = vec4f(vec3f(pow(ssaoColor.r, 1.0 / 2.2)), ssaoColor.a);
#endif
}
$&`);
    // Plain bilinear magnification spreads AO across silhouettes. Each pixel
    // instead blends only the AO texels whose surface contains it. That costs
    // ten texture loads per screen pixel; "bilinear" keeps the published read.
    var surfaceAwareUpsample = globalThis.__nativeArPortalAoUpsample !== "bilinear";
    var combineReads = new RegExp(aoRead.source + "\\s*(var sceneColor:\\s*vec4f\\s*=\\s*textureSample\\(originalColor,\\s*originalColorSampler,\\s*uv\\);)");
    if (surfaceAwareUpsample && !combineReads.test(combine)) {
        throw new Error("Portal AO requires adjacent AO and scene-color reads.");
    }
    if (!surfaceAwareUpsample) {
        store.ssaoCombinePixelShader = combine.replace(fragmentEntry, cutoutTest + "@fragment")
            .replace(aoRead, "$&\nssaoColor = vec4f(mix(ssaoColor.r, " + cutoutLiteral + ", portalCutoutCoverage(uv)));");
    } else store.ssaoCombinePixelShader = combine.replace(fragmentEntry, `
var geometrySamplerSampler: sampler;
var geometrySampler: texture_2d<f32>;
var depthSamplerSampler: sampler;
var depthSampler: texture_2d<f32>;
uniform maxZ: f32;
uniform projection: mat4x4f;
uniform xViewport: f32;
uniform yViewport: f32;
${reconstruction}
${cutoutTest}
// Gather at the center of the footprint, not at the original subpixel UV.
// This keeps the hardware footprint aligned with the plane tests even near
// a texel boundary. Preserve clamped integer loads at the texture edges.
fn portalAoTaps(base: vec2i, dimensions: vec2i) -> vec4f {
    if (all(base >= vec2i(0)) && all(base + 1 < dimensions)) {
        return textureGather(0, textureSampler, textureSamplerSampler, (vec2f(base) + 1.0) / vec2f(dimensions)).wzxy;
    }
    let hi = dimensions - 1;
    return vec4f(textureLoad(textureSampler, clamp(base, vec2i(0), hi), 0).r,
        textureLoad(textureSampler, clamp(base + vec2i(1, 0), vec2i(0), hi), 0).r,
        textureLoad(textureSampler, clamp(base + vec2i(0, 1), vec2i(0), hi), 0).r,
        textureLoad(textureSampler, clamp(base + 1, vec2i(0), hi), 0).r);
}
fn portalSurfaceAo(uv: vec2f) -> f32 {
    let dimensions = vec2i(textureDimensions(textureSampler));
    let size = vec2f(dimensions);
    let coordinate = uv * size - 0.5;
    let base = vec2i(floor(coordinate));
    let ao = portalAoTaps(base, dimensions);
    // Every accepted subset, including the empty fallback, is unoccluded.
    if (all(ao == vec4f(1.0))) { return 1.0; }
    let depthDimensions = vec2i(textureDimensions(depthSampler));
    let depthPixel = clamp(vec2i(uv * vec2f(depthDimensions)), vec2i(0), depthDimensions - 1);
    let signedDepth = textureLoad(depthSampler, depthPixel, 0).r;
    let depth = abs(signedDepth);
    if (depth == 0.0 || depth >= uniforms.maxZ) { return 1.0; }
    let depthSign = sign(signedDepth);
    let position = portalViewPosition((vec2f(depthPixel) + 0.5) / vec2f(depthDimensions), depth, depthSign);
    let fraction = coordinate - floor(coordinate);
    let tolerance = ${planeTolerance} + 0.004 * depth;
    var occlusion = 0.0;
    for (var i = 0; i < 4; i++) {
        let corner = vec2i(i & 1, i >> 1);
        let pixel = clamp(base + corner, vec2i(0), dimensions - 1);
        let geometry = textureLoad(geometrySampler, pixel, 0);
        let tapDepth = abs(geometry.a);
        if (tapDepth == 0.0 || dot(geometry.xyz, geometry.xyz) < 0.5) { continue; }
        let tapPosition = portalViewPosition((vec2f(pixel) + 0.5) / size, tapDepth, depthSign);
        let bilinear = mix(vec2f(1.0) - fraction, fraction, vec2f(corner));
        if (abs(dot(geometry.xyz, position - tapPosition)) > tolerance) { continue; }
        occlusion += bilinear.x * bilinear.y * (1.0 - ao[i]);
    }
    // Missing support means no known occluder. Renormalizing a lone surviving
    // tap lets even a zero-area neighbor darken the entire receiver.
    return 1.0 - occlusion;
}
fn portalUpsampleAo(uv: vec2f) -> f32 {
    let coverage = portalCutoutCoverage(uv);
    if (coverage > 0.999) { return ${cutoutLiteral}; }
    return mix(portalSurfaceAo(uv), ${cutoutLiteral}, coverage);
}
@fragment`).replace(combineReads, `$1
var ssaoColor = vec4f(1.0);
// Transparent pixels outside the portal remain zero for any finite AO factor.
if (any(sceneColor != vec4f(0.0))) {
    ssaoColor = vec4f(portalUpsampleAo(uv));
}`);
    var colorCombine = store.ssaoCombinePixelShader;
    var r8ColorCombine = colorCombine.replace(combineWrite, "fragmentOutputs.color = vec4f(sceneColor.rgb * ssaoColor.r, sceneColor.a);");

    // One AO texel covers several pre-pass texels. Point sampling one of them
    // aliases fine detail into the AO grid, so each AO texel stores the surface
    // shared by the farthest tap and every tap on its tangent plane.
    function buildPortalAoGeometryShader(arrayGbuffer) {
        var texType = arrayGbuffer ? "texture_2d_array<f32>" : "texture_2d<f32>";
        var eyeUniform = arrayGbuffer ? "\nuniform eyeLayer: f32;" : "";
        var loadSuffix = arrayGbuffer ? ", i32(uniforms.eyeLayer), 0" : ", 0";
        return `
varying vUV: vec2f;
var depthSamplerSampler: sampler;
var depthSampler: ${texType};
var normalSamplerSampler: sampler;
var normalSampler: ${texType};
uniform maxZ: f32;
uniform projection: mat4x4f;
uniform xViewport: f32;
uniform yViewport: f32;
uniform normalToView: mat3x3f;${eyeUniform}
${reconstruction}
@fragment
fn main(input: FragmentInputs) -> FragmentOutputs {
    let dimensions = vec2i(textureDimensions(depthSampler));
    let size = vec2f(dimensions);
    let center = input.vUV * size;
    let quarter = 0.25 * size * vec2f(abs(dpdx(input.vUV.x)), abs(dpdy(input.vUV.y)));
    var positions: array<vec3f, 4>;
    var normals: array<vec3f, 4>;
    var depths: array<f32, 4>;
    var farIndex = -1;
    var farDepth = 0.0;
    var depthSign = 1.0;
    for (var i = 0; i < 4; i++) {
        let offset = vec2f(select(-1.0, 1.0, (i & 1) == 1), select(-1.0, 1.0, i >= 2)) * quarter;
        let pixel = clamp(vec2i(center + offset), vec2i(0), dimensions - 1);
        let signedDepth = textureLoad(depthSampler, pixel${loadSuffix}).r;
        var depth = abs(signedDepth);
        if (depth >= uniforms.maxZ) { depth = 0.0; }
        depths[i] = depth;
        // An empty or clipped tap cannot select the plane or contribute to its normal.
        if (depth == 0.0) { continue; }
        let tapSign = select(1.0, -1.0, signedDepth < 0.0);
        positions[i] = portalViewPosition((vec2f(pixel) + 0.5) / size, depth, tapSign);
        normals[i] = uniforms.normalToView * textureLoad(normalSampler, pixel${loadSuffix}).xyz;
        if (depth > farDepth) {
            farDepth = depth;
            farIndex = i;
            depthSign = tapSign;
        }
    }
    if (farIndex < 0) {
        fragmentOutputs.color = vec4f(0.0);
        return fragmentOutputs;
    }
    let farNormal = normals[farIndex];
    let farLength = length(farNormal);
    // Depth is written where a cutout's alpha exceeds the pre-pass threshold of
    // 0.4, which leaves less than 0.6 of the normal behind it.
    if (farLength < 0.6) {
        fragmentOutputs.color = vec4f(0.0, 0.0, 0.0, depthSign * farDepth);
        return fragmentOutputs;
    }
    let plane = farNormal / farLength;
    let tolerance = ${planeTolerance} + 0.002 * farDepth;
    var reciprocal = 0.0;
    var normal = vec3f(0.0);
    var point = vec3f(0.0);
    var count = 0.0;
    for (var i = 0; i < 4; i++) {
        if (depths[i] > 0.0 && abs(dot(plane, positions[i] - positions[farIndex])) <= tolerance) {
            reciprocal += 1.0 / depths[i];
            normal += normals[i];
            point += positions[i];
            count += 1.0;
        }
    }
    // Opposing coplanar surfaces can cancel. Keep the selected plane rather
    // than publishing an undefined normal to the AO filter and upsampler.
    let lengthSquared = dot(normal, normal);
    normal = select(plane, normal * inverseSqrt(max(lengthSquared, 1e-8)), lengthSquared > 1e-8);
    // Place the texel on the accepted taps' plane along its own center ray, so a
    // partly covered texel does not take the depth of the taps' centroid.
    let ray = portalViewPosition(input.vUV, 1.0, depthSign);
    let slope = dot(normal, ray);
    var depth = count / reciprocal;
    if (abs(slope) > 0.05) {
        depth = clamp(dot(normal, point) / (count * slope), 0.5 * depth, 2.0 * depth);
    }
    fragmentOutputs.color = vec4f(normal, depthSign * depth);
    return fragmentOutputs;
}
`;
    }
    function buildPortalAoGeometryMvShader() {
        return `
varying vUV: vec2f;
flat varying vEyeLayer: u32;
var depthSamplerSampler: sampler;
var depthSampler: texture_2d_array<f32>;
var normalSamplerSampler: sampler;
var normalSampler: texture_2d_array<f32>;
uniform maxZ: f32;
uniform projection0: mat4x4f;
uniform projection1: mat4x4f;
uniform viewportScale0: vec2f;
uniform viewportScale1: vec2f;
uniform normalToView0: mat3x3f;
uniform normalToView1: mat3x3f;

fn portalViewPositionMv(uv: vec2f, depth: f32, depthSign: f32, proj2: vec2f, vpScale: vec2f) -> vec3f {
    let xy = (uv * 2.0 - 1.0 - proj2 * depthSign) * vpScale * depth;
    return vec3f(xy, depth * depthSign);
}

@fragment
fn main(input: FragmentInputs) -> FragmentOutputs {
    let eyeLayer = i32(input.vEyeLayer);
    let proj2 = select(uniforms.projection1[2].xy, uniforms.projection0[2].xy, input.vEyeLayer == 0u);
    let vpScale = select(uniforms.viewportScale1, uniforms.viewportScale0, input.vEyeLayer == 0u);
    var nToV = uniforms.normalToView0;
    if (input.vEyeLayer != 0u) { nToV = uniforms.normalToView1; }
    let dimensions = vec2i(textureDimensions(depthSampler));
    let size = vec2f(dimensions);
    let center = input.vUV * size;
    let quarter = 0.25 * size * vec2f(abs(dpdx(input.vUV.x)), abs(dpdy(input.vUV.y)));
    var positions: array<vec3f, 4>;
    var normals: array<vec3f, 4>;
    var depths: array<f32, 4>;
    var farIndex = -1;
    var farDepth = 0.0;
    var depthSign = 1.0;
    for (var i = 0; i < 4; i++) {
        let offset = vec2f(select(-1.0, 1.0, (i & 1) == 1), select(-1.0, 1.0, i >= 2)) * quarter;
        let pixel = clamp(vec2i(center + offset), vec2i(0), dimensions - 1);
        let signedDepth = textureLoad(depthSampler, pixel, eyeLayer, 0).r;
        var depth = abs(signedDepth);
        if (depth >= uniforms.maxZ) { depth = 0.0; }
        depths[i] = depth;
        if (depth == 0.0) { continue; }
        let tapSign = select(1.0, -1.0, signedDepth < 0.0);
        positions[i] = portalViewPositionMv((vec2f(pixel) + 0.5) / size, depth, tapSign, proj2, vpScale);
        normals[i] = nToV * textureLoad(normalSampler, pixel, eyeLayer, 0).xyz;
        if (depth > farDepth) {
            farDepth = depth;
            farIndex = i;
            depthSign = tapSign;
        }
    }
    if (farIndex < 0) {
        fragmentOutputs.color = vec4f(0.0);
        return fragmentOutputs;
    }
    let farNormal = normals[farIndex];
    let farLength = length(farNormal);
    if (farLength < 0.6) {
        fragmentOutputs.color = vec4f(0.0, 0.0, 0.0, depthSign * farDepth);
        return fragmentOutputs;
    }
    let plane = farNormal / farLength;
    let tolerance = ${planeTolerance} + 0.002 * farDepth;
    var reciprocal = 0.0;
    var normal = vec3f(0.0);
    var point = vec3f(0.0);
    var count = 0.0;
    for (var i = 0; i < 4; i++) {
        if (depths[i] > 0.0 && abs(dot(plane, positions[i] - positions[farIndex])) <= tolerance) {
            reciprocal += 1.0 / depths[i];
            normal += normals[i];
            point += positions[i];
            count += 1.0;
        }
    }
    let lengthSquared = dot(normal, normal);
    normal = select(plane, normal * inverseSqrt(max(lengthSquared, 1e-8)), lengthSquared > 1e-8);
    let ray = portalViewPositionMv(input.vUV, 1.0, depthSign, proj2, vpScale);
    let slope = dot(normal, ray);
    var depth = count / reciprocal;
    if (abs(slope) > 0.05) {
        depth = clamp(dot(normal, point) / (count * slope), 0.5 * depth, 2.0 * depth);
    }
    fragmentOutputs.color = vec4f(normal, depthSign * depth);
    return fragmentOutputs;
}
`;
    }
    store.portalAoGeometryPixelShader = buildPortalAoGeometryShader(false);
    store.portalAoGeometryArrayPixelShader = buildPortalAoGeometryShader(true);
    store.portalAoGeometryMvPixelShader = buildPortalAoGeometryMvShader();

    if (halfPrecision) {
        // Babylon's finalizer prepends structs, so an enable directive inside the
        // shader would come too late; it is added to the finished AO shader.
        var configureEngine = globalThis.__nativePlaygroundConfigureEngine;
        globalThis.__nativePlaygroundConfigureEngine = function (engine) {
            if (configureEngine) configureEngine(engine);
            if (!engine.enabledExtensions.includes("shader-f16")) {
                if (automaticPrecision) {
                    precision = "full";
                    store.ssao2PixelShader = occlusionShader(false);
                    return;
                }
                throw new Error("Half-precision portal AO requires shader-f16 on the device.");
            }
            var processor = engine._getShaderProcessor(BABYLON.ShaderLanguage.WGSL);
            var finalize = processor && processor.finalizeShaders;
            if (typeof finalize !== "function") throw new Error("Half-precision portal AO requires the WebGPU WGSL finalizer.");
            processor.finalizeShaders = function (vertex, fragment) {
                var result = finalize.call(this, vertex, fragment);
                if (result.fragmentCode.includes("portalSliceCdfHalf(") && !result.fragmentCode.startsWith("enable f16;")) {
                    result.fragmentCode = "enable f16;\n" + result.fragmentCode;
                }
                return result;
            };
        };
        globalThis.__nativePlaygroundRequiredFeatures = Array.from(new Set((globalThis.__nativePlaygroundRequiredFeatures || []).concat(["shader-f16"])));
    }
    function occlusionShader(half) {
        return `
varying vUV: vec2f;
var textureSamplerSampler: sampler;
var textureSampler: texture_2d<f32>;
#ifdef SSAO
uniform radius: f32;
uniform totalStrength: f32;
uniform base: f32;
uniform maxZ: f32;
uniform projection: mat4x4f;
uniform xViewport: f32;
uniform yViewport: f32;
const PORTAL_SLICE_COUNT: u32 = ${sampleLayout.slices}u;
const PORTAL_STEPS_PER_SIDE: u32 = ${sampleLayout.steps}u;
${reconstruction}
fn portalAcos(x: f32) -> f32 {
    // Inverse-square-root normalization can overshoot a grazing endpoint by one ULP.
    let a = min(abs(x), 1.0);
    let r = (1.5707963 - 0.156583 * a) * sqrt(1.0 - a);
    return select(3.14159265 - r, r, x >= 0.0);
}

// Cumulative share of cos(theta - gamma) * |sin(theta)| over a hemisphere slice,
// with theta measured from the view vector and gamma the projected normal's angle.
// Equal steps of this value carry equal cosine-weighted solid angle.
// x and y are the direction's components along the view vector and the slice tangent.
fn portalSliceCdf(x: f32, y: f32, sinGamma: f32, cosGamma: f32, lower: f32, inverseTotal: f32) -> f32 {
    if (x * cosGamma + y * sinGamma <= 0.0) {
        return select(0.0, 1.0, y >= 0.0);
    }
    let inverseLength = inverseSqrt(max(x * x + y * y, 1e-12));
    let c = clamp(x * inverseLength, -1.0, 1.0);
    let s = abs(y) * inverseLength;
    let angle = portalAcos(c);
    let cos2 = 2.0 * c * c - 1.0;
    let sin2 = 2.0 * c * s;
    let towards = lower + 0.5 * cosGamma - 0.25 * (cos2 * cosGamma + sin2 * sinGamma) + 0.5 * angle * sinGamma;
    let away = lower + 0.25 * (cos2 * cosGamma - sin2 * sinGamma) + 0.5 * angle * sinGamma;
    return clamp(select(away, towards, y >= 0.0) * inverseTotal, 0.0, 1.0);
}

// Bits represent jittered point samples, not touched angular sectors.
fn portalIntervalMask(a: f32, b: f32, jitter: f32) -> u32 {
    let lo = u32(clamp(ceil(min(a, b) * 32.0 - jitter), 0.0, 32.0));
    let hi = u32(clamp(ceil(max(a, b) * 32.0 - jitter), 0.0, 32.0));
    return insertBits(0u, 0xffffffffu, lo, hi - lo);
}

fn portalThickness(height: f32, rayNormal: f32, footprint: f32, radius: f32) -> f32 {
    // Infer an occluder slab towards the receiving tangent plane, bounded to
    // the AO diameter. A minimum ray slope avoids unbounded grazing slabs.
    return min(radius * 2.0, max(2.0 * footprint, height / max(-rayNormal, 0.125)));
}

fn portalClipSlab(delta: vec3f, ray: vec3f, thickness: f32, radiusSquared: f32) -> vec2f {
    let b = dot(delta, ray);
    let discriminant = b * b - dot(delta, delta) + radiusSquared;
    if (discriminant <= 0.0) { return vec2f(0.0); }
    let extent = sqrt(discriminant);
    return vec2f(max(0.0, -b - extent), min(thickness, -b + extent));
}

${half ? halfFunctions : ""}
// Position of a cell in the 4x4 ordered-dither sequence. Every 4x4 block of
// AO texels holds each of the 16 phases once. A static random field would
// instead show through moving shadows as a pattern fixed to the screen.
fn portalOrdered(cell: vec2u) -> f32 {
    let q = cell.x ^ cell.y;
    return (f32(((q & 1u) << 3u) | ((cell.y & 1u) << 2u) | (q & 2u) | ((cell.y & 2u) >> 1u)) + 0.5) / 16.0;
}

@fragment
fn main(input: FragmentInputs) -> FragmentOutputs {
    let dimensions = vec2i(textureDimensions(textureSampler));
    let size = vec2f(dimensions);
    let inverseSize = 1.0 / size;
    let centerPixel = clamp(vec2i(input.vUV * size), vec2i(0), dimensions - 1);
    let geometry = textureLoad(textureSampler, centerPixel, 0);
    let depth = abs(geometry.a);
    let normal = geometry.xyz;
    if (depth == 0.0 || dot(normal, normal) < 0.5) {
        fragmentOutputs.color = vec4f(1.0);
        return fragmentOutputs;
    }
    let depthSign = sign(geometry.a);
    let position = portalViewPosition((vec2f(centerPixel) + 0.5) * inverseSize, depth, depthSign);
    let view = normalize(-position);
    let normalView = dot(normal, view);
    if (normalView <= 1e-5) {
        fragmentOutputs.color = vec4f(1.0);
        return fragmentOutputs;
    }
    let cell = vec2u(centerPixel) & vec2u(3u);
    let noise = vec2f(portalOrdered(cell), portalOrdered(vec2u(3u - cell.y, cell.x)));
    let helper = select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(view.y) > 0.9);
    let basisX = normalize(cross(helper, view));
    let basisY = cross(view, basisX);
    let centerClip = uniforms.projection * vec4f(position, 1.0);
    let safeRadius = max(uniforms.radius, 1e-4);
    let radiusSquared = safeRadius * safeRadius;
    let inverseRadius = 1.0 / safeRadius;
    // Every sample is reconstructed as depth times this ray through its texel.
    let rayScale = 2.0 * inverseSize * vec2f(uniforms.xViewport, uniforms.yViewport);
    let rayOffset = (inverseSize - 1.0 - uniforms.projection[2].xy * depthSign) * vec2f(uniforms.xViewport, uniforms.yViewport);
    let phase = noise.x * (3.14159265359 / f32(PORTAL_SLICE_COUNT));
    var tangent = basisX * cos(phase) + basisY * sin(phase);
    var crossTangent = basisY * cos(phase) - basisX * sin(phase);
    let texelFootprint = 2.0 * max(abs(uniforms.xViewport) / size.x, abs(uniforms.yViewport) / size.y);
    var occlusion = 0.0;
    for (var slice = 0u; slice < PORTAL_SLICE_COUNT; slice++) {
        let normalTangent = dot(normal, tangent);
        let projectedSquared = normalTangent * normalTangent + normalView * normalView;
        let inverseProjected = inverseSqrt(projectedSquared);
        let sinGamma = normalTangent * inverseProjected;
        let cosGamma = normalView * inverseProjected;
        let gamma = sign(sinGamma) * (1.5707963 - portalAcos(abs(sinGamma)));
        let total = cosGamma + gamma * sinGamma;
        let lower = 0.25 * cosGamma + 0.5 * (gamma - 1.5707963) * sinGamma;
        let inverseTotal = 1.0 / total;
        let clipDirection = uniforms.projection * vec4f(tangent * safeRadius, 0.0);
        let jitter = fract(noise.y + f32(slice) * 0.61803398875);${half ? halfSlice : ""}
        var mask = 0u;
        for (var stepIndex = 0u; stepIndex < PORTAL_STEPS_PER_SIDE; stepIndex++) {
            let sampleNoise = fract(noise.y + f32(slice + stepIndex * PORTAL_STEPS_PER_SIDE) * 0.61803398875);
            let sampleDistance = (f32(stepIndex) + 0.5 + sampleNoise * 0.5) / f32(PORTAL_STEPS_PER_SIDE);
            ${sideLoop}
                let clip = centerClip + clipDirection * (side * sampleDistance * sampleDistance);
                if (clip.w <= 1e-6) { continue; }
                let uv = clip.xy * (0.5 / clip.w) + 0.5;
                if (any(uv < vec2f(0.0)) || any(uv >= vec2f(1.0))) { continue; }
                // Reconstruct at the actual nearest texel center, not the unsnapped ray.
                let pixel = vec2i(uv * size);
                let sampleGeometry = textureLoad(textureSampler, pixel, 0);
                let sampleDepth = abs(sampleGeometry.a);
                // Cutouts do not occlude: their coverage flips with sub-texel motion.
                if (sampleDepth == 0.0 || dot(sampleGeometry.xyz, sampleGeometry.xyz) < 0.5) { continue; }
                let sampleRay = vec3f(vec2f(pixel) * rayScale + rayOffset, depthSign);
                let delta = sampleRay * sampleDepth - position;
                let footprint = sampleDepth * texelFootprint;
                let height = dot(delta, normal);
                if (height <= max(footprint * 0.25, 1e-4)) { continue; }
                // Thickness follows this sample's camera ray, not the center pixel's ray.
                let ray = normalize(sampleRay);
                let thickness = portalThickness(height, dot(ray, normal), footprint, safeRadius);
${slabSample(half)}
            }
        }
        // Each slice carries the projected normal's length times its unoccluded integral.
        occlusion += projectedSquared * inverseProjected * total * f32(countOneBits(mask));
        let nextTangent = tangent * ${sliceCos} + crossTangent * ${sliceSin};
        crossTangent = crossTangent * ${sliceCos} - tangent * ${sliceSin};
        tangent = nextTangent;
    }
    // The inner stratum of the two-step search starts at 1/16 radius. When it
    // no longer spans a texel, head motion changes which surface represents it.
    let fade = (1.0 - smoothstep(uniforms.maxZ * 0.75, uniforms.maxZ, depth))${globalThis.__nativeArPortalFilterSubpixelContact === true && sampleLayout.steps === 2 ?
            " * mix(0.2, 1.0, smoothstep(6.0, 16.0, safeRadius / (depth * texelFootprint)))" : ""};
    let ao = clamp(1.0 - uniforms.totalStrength * fade * occlusion / (32.0 * f32(PORTAL_SLICE_COUNT)) + uniforms.base, 0.0, 1.0);
    fragmentOutputs.color = vec4f(vec3f(ao), 1.0);
    return fragmentOutputs;
}
#else
#ifdef BLUR
var depthSamplerSampler: sampler;
var depthSampler: texture_2d<f32>;
uniform projection: mat4x4f;
uniform xViewport: f32;
uniform yViewport: f32;
${reconstruction}
// One axis of the filter that averages the ordered phases: a 4-texel box
// convolved with a 2-texel box, so every phase keeps an equal share and the
// result stays centered on the texel. depthSampler is the AO-resolution
// geometry; taps off the center's tangent plane are skipped.
@fragment
fn main(input: FragmentInputs) -> FragmentOutputs {
    let dimensions = vec2i(textureDimensions(textureSampler));
    let size = vec2f(dimensions);
    let centerPixel = clamp(vec2i(input.vUV * size), vec2i(0), dimensions - 1);
    var result = textureLoad(textureSampler, centerPixel, 0).r;
#ifndef BLUR_BYPASS
    let geometry = textureLoad(depthSampler, centerPixel, 0);
    let depth = abs(geometry.a);
    let normal = geometry.xyz;
    if (depth > 0.0 && dot(normal, normal) > 0.5) {
        let depthSign = sign(geometry.a);
        let position = portalViewPosition((vec2f(centerPixel) + 0.5) / size, depth, depthSign);
        let tolerance = ${planeTolerance} + 0.004 * depth;
        var sum = 0.0;
        var weight = 0.0;
        for (var i = -2; i <= 2; i++) {
#ifdef BLUR_H
            let pixel = centerPixel + vec2i(i, 0);
#else
            let pixel = centerPixel + vec2i(0, i);
#endif
            if (any(pixel < vec2i(0)) || any(pixel >= dimensions)) { continue; }
            let tapGeometry = textureLoad(depthSampler, pixel, 0);
            let tapDepth = abs(tapGeometry.a);
            if (tapDepth == 0.0 || dot(tapGeometry.xyz, tapGeometry.xyz) < 0.5) { continue; }
            let tapPosition = portalViewPosition((vec2f(pixel) + 0.5) / size, tapDepth, depthSign);
            if (abs(dot(normal, tapPosition - position)) > tolerance) { continue; }
            let tapWeight = select(2.0, 1.0, abs(i) == 2);
            sum += tapWeight * textureLoad(textureSampler, pixel, 0).r;
            weight += tapWeight;
        }
        result = sum / weight;
    }
#endif
    fragmentOutputs.color = vec4f(result, result, result, 1.0);
    return fragmentOutputs;
}
#endif
#endif
`;
    }
    function occlusionMvShader(half) {
        return `
varying vUV: vec2f;
flat varying vEyeLayer: u32;
var textureSamplerSampler: sampler;
var textureSampler: texture_2d_array<f32>;
#ifdef SSAO
uniform radius: f32;
uniform totalStrength: f32;
uniform base: f32;
uniform maxZ: f32;
uniform projection0: mat4x4f;
uniform projection1: mat4x4f;
uniform viewportScale0: vec2f;
uniform viewportScale1: vec2f;
const PORTAL_SLICE_COUNT: u32 = ${sampleLayout.slices}u;
const PORTAL_STEPS_PER_SIDE: u32 = ${sampleLayout.steps}u;
fn portalViewPositionMv(uv: vec2f, depth: f32, depthSign: f32, proj2: vec2f, vpScale: vec2f) -> vec3f {
    let xy = (uv * 2.0 - 1.0 - proj2 * depthSign) * vpScale * depth;
    return vec3f(xy, depth * depthSign);
}
fn portalAcos(x: f32) -> f32 {
    let a = min(abs(x), 1.0);
    let r = (1.5707963 - 0.156583 * a) * sqrt(1.0 - a);
    return select(3.14159265 - r, r, x >= 0.0);
}
fn portalSliceCdf(x: f32, y: f32, sinGamma: f32, cosGamma: f32, lower: f32, inverseTotal: f32) -> f32 {
    if (x * cosGamma + y * sinGamma <= 0.0) {
        return select(0.0, 1.0, y >= 0.0);
    }
    let inverseLength = inverseSqrt(max(x * x + y * y, 1e-12));
    let c = clamp(x * inverseLength, -1.0, 1.0);
    let s = abs(y) * inverseLength;
    let angle = portalAcos(c);
    let cos2 = 2.0 * c * c - 1.0;
    let sin2 = 2.0 * c * s;
    let towards = lower + 0.5 * cosGamma - 0.25 * (cos2 * cosGamma + sin2 * sinGamma) + 0.5 * angle * sinGamma;
    let away = lower + 0.25 * (cos2 * cosGamma - sin2 * sinGamma) + 0.5 * angle * sinGamma;
    return clamp(select(away, towards, y >= 0.0) * inverseTotal, 0.0, 1.0);
}
fn portalIntervalMask(a: f32, b: f32, jitter: f32) -> u32 {
    let lo = u32(clamp(ceil(min(a, b) * 32.0 - jitter), 0.0, 32.0));
    let hi = u32(clamp(ceil(max(a, b) * 32.0 - jitter), 0.0, 32.0));
    return insertBits(0u, 0xffffffffu, lo, hi - lo);
}
fn portalThickness(height: f32, rayNormal: f32, footprint: f32, radius: f32) -> f32 {
    return min(radius * 2.0, max(2.0 * footprint, height / max(-rayNormal, 0.125)));
}
fn portalClipSlab(delta: vec3f, ray: vec3f, thickness: f32, radiusSquared: f32) -> vec2f {
    let b = dot(delta, ray);
    let discriminant = b * b - dot(delta, delta) + radiusSquared;
    if (discriminant <= 0.0) { return vec2f(0.0); }
    let extent = sqrt(discriminant);
    return vec2f(max(0.0, -b - extent), min(thickness, -b + extent));
}
${half ? halfFunctions : ""}
fn portalOrdered(cell: vec2u) -> f32 {
    let q = cell.x ^ cell.y;
    return (f32(((q & 1u) << 3u) | ((cell.y & 1u) << 2u) | (q & 2u) | ((cell.y & 2u) >> 1u)) + 0.5) / 16.0;
}
@fragment
fn main(input: FragmentInputs) -> FragmentOutputs {
    let eyeLayer = i32(input.vEyeLayer);
    var proj = uniforms.projection0;
    if (input.vEyeLayer != 0u) { proj = uniforms.projection1; }
    let vpScale = select(uniforms.viewportScale1, uniforms.viewportScale0, input.vEyeLayer == 0u);
    let dimensions = vec2i(textureDimensions(textureSampler));
    let size = vec2f(dimensions);
    let inverseSize = 1.0 / size;
    let centerPixel = clamp(vec2i(input.vUV * size), vec2i(0), dimensions - 1);
    let geometry = textureLoad(textureSampler, centerPixel, eyeLayer, 0);
    let depth = abs(geometry.a);
    let normal = geometry.xyz;
    if (depth == 0.0 || dot(normal, normal) < 0.5) {
        fragmentOutputs.color = vec4f(1.0);
        return fragmentOutputs;
    }
    let depthSign = sign(geometry.a);
    let position = portalViewPositionMv((vec2f(centerPixel) + 0.5) * inverseSize, depth, depthSign, proj[2].xy, vpScale);
    let view = normalize(-position);
    let normalView = dot(normal, view);
    if (normalView <= 1e-5) {
        fragmentOutputs.color = vec4f(1.0);
        return fragmentOutputs;
    }
    let cell = vec2u(centerPixel) & vec2u(3u);
    let noise = vec2f(portalOrdered(cell), portalOrdered(vec2u(3u - cell.y, cell.x)));
    let helper = select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(view.y) > 0.9);
    let basisX = normalize(cross(helper, view));
    let basisY = cross(view, basisX);
    let centerClip = proj * vec4f(position, 1.0);
    let safeRadius = max(uniforms.radius, 1e-4);
    let radiusSquared = safeRadius * safeRadius;
    let inverseRadius = 1.0 / safeRadius;
    let rayScale = 2.0 * inverseSize * vpScale;
    let rayOffset = (inverseSize - 1.0 - proj[2].xy * depthSign) * vpScale;
    let phase = noise.x * (3.14159265359 / f32(PORTAL_SLICE_COUNT));
    var tangent = basisX * cos(phase) + basisY * sin(phase);
    var crossTangent = basisY * cos(phase) - basisX * sin(phase);
    let texelFootprint = 2.0 * max(abs(vpScale.x) / size.x, abs(vpScale.y) / size.y);
    var occlusion = 0.0;
    for (var slice = 0u; slice < PORTAL_SLICE_COUNT; slice++) {
        let normalTangent = dot(normal, tangent);
        let projectedSquared = normalTangent * normalTangent + normalView * normalView;
        let inverseProjected = inverseSqrt(projectedSquared);
        let sinGamma = normalTangent * inverseProjected;
        let cosGamma = normalView * inverseProjected;
        let gamma = sign(sinGamma) * (1.5707963 - portalAcos(abs(sinGamma)));
        let total = cosGamma + gamma * sinGamma;
        let lower = 0.25 * cosGamma + 0.5 * (gamma - 1.5707963) * sinGamma;
        let inverseTotal = 1.0 / total;
        let clipDirection = proj * vec4f(tangent * safeRadius, 0.0);
        let jitter = fract(noise.y + f32(slice) * 0.61803398875);${half ? halfSlice : ""}
        var mask = 0u;
        for (var stepIndex = 0u; stepIndex < PORTAL_STEPS_PER_SIDE; stepIndex++) {
            let sampleNoise = fract(noise.y + f32(slice + stepIndex * PORTAL_STEPS_PER_SIDE) * 0.61803398875);
            let sampleDistance = (f32(stepIndex) + 0.5 + sampleNoise * 0.5) / f32(PORTAL_STEPS_PER_SIDE);
            ${sideLoop}
                let clip = centerClip + clipDirection * (side * sampleDistance * sampleDistance);
                if (clip.w <= 1e-6) { continue; }
                let uv = clip.xy * (0.5 / clip.w) + 0.5;
                if (any(uv < vec2f(0.0)) || any(uv >= vec2f(1.0))) { continue; }
                let pixel = vec2i(uv * size);
                let sampleGeometry = textureLoad(textureSampler, pixel, eyeLayer, 0);
                let sampleDepth = abs(sampleGeometry.a);
                if (sampleDepth == 0.0 || dot(sampleGeometry.xyz, sampleGeometry.xyz) < 0.5) { continue; }
                let sampleRay = vec3f(vec2f(pixel) * rayScale + rayOffset, depthSign);
                let delta = sampleRay * sampleDepth - position;
                let footprint = sampleDepth * texelFootprint;
                let height = dot(delta, normal);
                if (height <= max(footprint * 0.25, 1e-4)) { continue; }
                let ray = normalize(sampleRay);
                let thickness = portalThickness(height, dot(ray, normal), footprint, safeRadius);
${slabSample(half)}
            }
        }
        occlusion += projectedSquared * inverseProjected * total * f32(countOneBits(mask));
        let nextTangent = tangent * ${sliceCos} + crossTangent * ${sliceSin};
        crossTangent = crossTangent * ${sliceCos} - tangent * ${sliceSin};
        tangent = nextTangent;
    }
    let fade = (1.0 - smoothstep(uniforms.maxZ * 0.75, uniforms.maxZ, depth))${globalThis.__nativeArPortalFilterSubpixelContact === true && sampleLayout.steps === 2 ?
            " * mix(0.2, 1.0, smoothstep(6.0, 16.0, safeRadius / (depth * texelFootprint)))" : ""};
    let ao = clamp(1.0 - uniforms.totalStrength * fade * occlusion / (32.0 * f32(PORTAL_SLICE_COUNT)) + uniforms.base, 0.0, 1.0);
    fragmentOutputs.color = vec4f(vec3f(ao), 1.0);
    return fragmentOutputs;
}
#else
#ifdef BLUR
var depthSamplerSampler: sampler;
var depthSampler: texture_2d_array<f32>;
uniform projection0: mat4x4f;
uniform projection1: mat4x4f;
uniform viewportScale0: vec2f;
uniform viewportScale1: vec2f;
fn portalViewPositionMv(uv: vec2f, depth: f32, depthSign: f32, proj2: vec2f, vpScale: vec2f) -> vec3f {
    let xy = (uv * 2.0 - 1.0 - proj2 * depthSign) * vpScale * depth;
    return vec3f(xy, depth * depthSign);
}
@fragment
fn main(input: FragmentInputs) -> FragmentOutputs {
    let eyeLayer = i32(input.vEyeLayer);
    let proj2 = select(uniforms.projection1[2].xy, uniforms.projection0[2].xy, input.vEyeLayer == 0u);
    let vpScale = select(uniforms.viewportScale1, uniforms.viewportScale0, input.vEyeLayer == 0u);
    let dimensions = vec2i(textureDimensions(textureSampler));
    let size = vec2f(dimensions);
    let centerPixel = clamp(vec2i(input.vUV * size), vec2i(0), dimensions - 1);
    var result = textureLoad(textureSampler, centerPixel, eyeLayer, 0).r;
#ifndef BLUR_BYPASS
    let geometry = textureLoad(depthSampler, centerPixel, eyeLayer, 0);
    let depth = abs(geometry.a);
    let normal = geometry.xyz;
    if (depth > 0.0 && dot(normal, normal) > 0.5) {
        let depthSign = sign(geometry.a);
        let position = portalViewPositionMv((vec2f(centerPixel) + 0.5) / size, depth, depthSign, proj2, vpScale);
        let tolerance = ${planeTolerance} + 0.004 * depth;
        var sum = 0.0;
        var weight = 0.0;
        for (var i = -2; i <= 2; i++) {
#ifdef BLUR_H
            let pixel = centerPixel + vec2i(i, 0);
#else
            let pixel = centerPixel + vec2i(0, i);
#endif
            if (any(pixel < vec2i(0)) || any(pixel >= dimensions)) { continue; }
            let tapGeometry = textureLoad(depthSampler, pixel, eyeLayer, 0);
            let tapDepth = abs(tapGeometry.a);
            if (tapDepth == 0.0 || dot(tapGeometry.xyz, tapGeometry.xyz) < 0.5) { continue; }
            let tapPosition = portalViewPositionMv((vec2f(pixel) + 0.5) / size, tapDepth, depthSign, proj2, vpScale);
            if (abs(dot(normal, tapPosition - position)) > tolerance) { continue; }
            let tapWeight = select(2.0, 1.0, abs(i) == 2);
            sum += tapWeight * textureLoad(textureSampler, pixel, eyeLayer, 0).r;
            weight += tapWeight;
        }
        result = sum / weight;
    }
#endif
    fragmentOutputs.color = vec4f(result, result, result, 1.0);
    return fragmentOutputs;
}
#endif
#endif
`;
    }
    store.ssao2PixelShader = occlusionShader(halfPrecision);
    includes.pbrBlockPrePass = normalWrites.reduce(function (block, write) {
        return block.replace(write, "\n#if defined(ALPHABLEND) || defined(ALPHATEST)\nfragData[PREPASS_NORMAL_INDEX] = vec4f(vec3f(0.0), finalColor.a);\n#else\n$&\n#endif\n");
    }, prePassBlock);

    globalThis.__nativeArPortalBenchmarkLabel = "gtvbao-cosine-v5";
    globalThis.__nativeArPortalTwoByTwoAoGeometry = true;
    globalThis.__nativeArPortalSupportsMultiviewGbuffer = !!(surfaceAwareUpsample && globalThis.__nativeArPortalOpaqueFirstAo !== false);
    // The occluders within the radius count as unlit. Past contact range that
    // shades a wall from the pavement it stands on, so the radius stays short.
    if (globalThis.__nativeArPortalSSAORadius === undefined) {
        globalThis.__nativeArPortalSSAORadius = 0.5;
    }
    var previousStart = globalThis.__nativeArPortalStartProfile;
    globalThis.__nativeArPortalStartProfile = function (scene, status) {
        if (previousStart) previousStart(scene, status);
        // Later preludes inspect the published pipeline, so reshape it once they have run.
        scene.onBeforeRenderObservable.addOnce(function () { install(scene, status); });
    };
    function install(scene, status) {
        var camera = scene.activeCamera;
        if (camera.mode !== BABYLON.Camera.PERSPECTIVE_CAMERA) {
            throw new Error("Portal AO currently requires a perspective camera.");
        }
        var engine = scene.getEngine();
        var pipeline = scene.postProcessRenderPipelineManager.supportedPipelines.find(function (candidate) {
            return candidate.name === "native-xr-portal-ssao2";
        });
        var prepass = pipeline && pipeline._prePassRenderer;
        var gbuffer = pipeline && pipeline._geometryBufferRenderer;
        var ssao = pipeline && pipeline._ssaoPostProcess;
        var blurs = pipeline && [pipeline._blurHPostProcess, pipeline._blurVPostProcess];
        var combinePass = pipeline && pipeline._ssaoCombinePostProcess;
        if ((!prepass && !gbuffer) || !ssao || [ssao, blurs[0], blurs[1], combinePass].some(function (pass) { return pass._textures.length !== 0; })) {
            throw new Error("Portal AO requires an unallocated SSAO2 pipeline with depth and normal textures.");
        }
        if (gbuffer && gbuffer.normalsAreUnsigned) {
            throw new Error("Portal AO requires signed geometry-buffer normals.");
        }
        // Pre-pass layouts can change between cameras. Resolve both attachments
        // from the current layout when the pass is applied, not at installation.
        function bindGeometryInputs(effect, depth) {
            var textures = prepass ? prepass.getRenderTarget().textures : gbuffer.getGBuffer().textures;
            effect.setTexture("normalSampler", textures[prepass ? prepass.getIndex(BABYLON.Constants.PREPASS_NORMAL_TEXTURE_TYPE) :
                gbuffer.getTextureIndex(BABYLON.GeometryBufferRenderer.NORMAL_TEXTURE_TYPE)]);
            if (depth) {
                effect.setTexture("depthSampler", textures[prepass ? prepass.getIndex(BABYLON.Constants.PREPASS_DEPTH_TEXTURE_TYPE) :
                    gbuffer.getTextureIndex(BABYLON.GeometryBufferRenderer.DEPTH_TEXTURE_TYPE)]);
            }
        }
        // A pass owns its input target. The AO pass now receives the AO-resolution
        // geometry, and the filter is defined on the AO texel grid, so the geometry,
        // AO and both filter targets share the AO size.
        var aoScale = blurs[0]._options;
        ssao._options = blurs[1]._options = combinePass._options = aoScale;
        ssao._textureType = BABYLON.Constants.TEXTURETYPE_FLOAT;
        ssao._textureFormat = BABYLON.Constants.TEXTUREFORMAT_RGBA;
        ssao._samplingMode = BABYLON.Constants.TEXTURE_NEAREST_SAMPLINGMODE;
        var normalToView = new Float32Array(9);
        var normalMatrix = new BABYLON.Matrix();
        function bindReconstruction(effect) {
            var projection = scene.activeCamera.getProjectionMatrix();
            effect.setMatrix("projection", projection);
            effect.setFloat("xViewport", 1 / projection.m[0]);
            effect.setFloat("yViewport", 1 / projection.m[5]);
        }
        var original = pipeline._originalColorPostProcess;
        var retainEyeColor = !prepass && original && camera.rigCameras && camera.rigCameras.length === 2 &&
            camera._postProcesses[0] === original && original.samples === 1 && original._options === 1 &&
            original._textureType === BABYLON.Constants.TEXTURETYPE_UNSIGNED_BYTE && original._textureFormat === BABYLON.Constants.TEXTUREFORMAT_RGBA;
        var uniforms = ["maxZ", "projection", "xViewport", "yViewport", "normalToView"];
        var samplers = ["depthSampler", "normalSampler"];
        var receiverBounds = pipeline._getPortalReceiverBounds;
        var hasStereoRigs = !!(camera.rigCameras && camera.rigCameras.length === 2);
        var isMultiviewCamera = hasStereoRigs && !!(camera._renderingMultiview || (camera.outputRenderTarget && camera.outputRenderTarget.isMultiview) || (engine.isWebGPU && engine.getCaps && engine.getCaps().multiview && globalThis.__nativeArPortalUseMultiview !== false));
        var eyeChain = retainEyeColor && camera._postProcesses.filter(Boolean);
        var ordinaryCombine = store.ssaoCombinePixelShader === colorCombine || store.ssaoCombinePixelShader === r8ColorCombine;
        var opaqueFirst = !isMultiviewCamera && retainEyeColor && surfaceAwareUpsample && !engine.useExactSrgbConversions &&
            ordinaryCombine && (globalThis.__nativeArPortalOpaqueFirstAo ?? !!receiverBounds) && !original.adaptScaleToCurrentViewport &&
            eyeChain.length === 5 && eyeChain[1] === ssao && eyeChain[2] === blurs[0] && eyeChain[3] === blurs[1] && eyeChain[4] === combinePass;
        var multiviewOpaqueFirst = isMultiviewCamera && retainEyeColor && surfaceAwareUpsample && !engine.useExactSrgbConversions &&
            ordinaryCombine && (globalThis.__nativeArPortalOpaqueFirstAo ?? !!receiverBounds) && !original.adaptScaleToCurrentViewport &&
            eyeChain.length === 5 && eyeChain[1] === ssao && eyeChain[2] === blurs[0] && eyeChain[3] === blurs[1] && eyeChain[4] === combinePass &&
            !!gbuffer && !!(engine.getCaps && engine.getCaps().multiviewMSAA);
        var multiviewGbuffer = !!(multiviewOpaqueFirst && gbuffer.getGBuffer && gbuffer.getGBuffer() && gbuffer.getGBuffer().isMultiview);
        var currentEyeLayer = 0;
        var geometryUniforms = multiviewGbuffer ? uniforms.concat(["eyeLayer"]) : uniforms;
        var geometryShaderName = multiviewGbuffer ? "portalAoGeometryArray" : "portalAoGeometry";
        var geometry = retainEyeColor && !opaqueFirst && !multiviewOpaqueFirst ? original : new BABYLON.PostProcess("portalAoGeometry", geometryShaderName, {
            uniforms: geometryUniforms,
            samplers: samplers,
            size: 1,
            samplingMode: BABYLON.Constants.TEXTURE_NEAREST_SAMPLINGMODE,
            engine: engine,
            reusable: false,
            shaderLanguage: BABYLON.ShaderLanguage.WGSL
        });
        if (retainEyeColor) {
            // When combining straight back into the eye at 1:1, preserve the exact
            // scene-color texel (including its passthrough coverage at the silhouette).
            // Leave filtering alone when another pass consumes the combine output.
            if (eyeChain[eyeChain.length - 1] === combinePass && !original.adaptScaleToCurrentViewport) {
                if (globalThis.__nativeArPortalSupersampleTownColor === true && !multiviewOpaqueFirst) {
                    original._options = 1.25;
                    original.renderTargetSamplingMode = BABYLON.Constants.TEXTURE_BILINEAR_SAMPLINGMODE;
                    // Small eyes benefit from a filtered town image; a supersampled projection
                    // already supplies that image. Use the real eye, including after a resize.
                    var supersampleObs = scene.onBeforeCameraRenderObservable.add(function (cam) {
                        if (cam !== camera && camera.rigCameras.indexOf(cam) < 0) return;
                        var target = cam.outputRenderTarget || camera.outputRenderTarget;
                        var width = target && target.getRenderWidth();
                        if (width > 0) original._options = Math.min(1.25, Math.max(1, 2032 / width));
                    });
                    if (scene._observersDrawingIntoCameraTarget) {
                        scene._observersDrawingIntoCameraTarget.set(supersampleObs, function () { return false; });
                    }
                } else {
                    original.renderTargetSamplingMode = BABYLON.Constants.TEXTURE_NEAREST_SAMPLINGMODE;
                }
                // Resolve geometry coverage before either 1:1 or scaled color sampling.
                // The AO textures and projection layer stay single-sampled.
                if (engine.getCaps().maxMSAASamples >= 4 && globalThis.__nativeArPortalTownColorMSAA !== false) {
                    original.samples = 4;
                }
            }
            // This pass already owns the current eye's scene color. Reduce its separate
            // G-buffer directly into the AO input instead of copying color first.
            if (!opaqueFirst && !multiviewOpaqueFirst) {
                geometry.updateEffect(null, ["scale"].concat(uniforms), ["textureSampler"].concat(samplers), undefined, undefined, undefined, undefined, "portalAoGeometry");
            }
            combinePass.onApply = function (effect) {
                pipeline._thinSSAORenderingPipeline._ssaoCombinePostProcess.camera = scene.activeCamera;
                if (!opaqueFirst && !multiviewOpaqueFirst) effect.setTextureFromPostProcess("originalColor", original);
            };
        } else {
            geometry.autoClear = false;
        }
        geometry.onApply = function (effect) {
            bindGeometryInputs(effect, true);
            bindReconstruction(effect);
            effect.setFloat("maxZ", pipeline.maxZ);
            if ((prepass || gbuffer).generateNormalsInWorldSpace) {
                scene.activeCamera.getViewMatrix().toNormalMatrix(normalMatrix);
                var m = normalMatrix.m;
                normalToView.set([m[0], m[1], m[2], m[4], m[5], m[6], m[8], m[9], m[10]]);
            } else {
                normalToView.set([1, 0, 0, 0, 1, 0, 0, 0, 1]);
            }
            effect.setMatrix3x3("normalToView", normalToView);
            if (multiviewGbuffer) {
                effect.setFloat("eyeLayer", currentEyeLayer);
            }
        };
        ssao.onApply = function () {};
        // ThinSSAO2PostProcess.bind runs after onApply and derives ray scales
        // from the canvas aspect and camera.fov, not the current XR eye.
        ssao.onBeforeRenderObservable.add(bindReconstruction);
        combinePass.onApplyObservable.add(function (effect) {
            var config = scene.imageProcessingConfiguration;
            effect.setFloat("portalSourceInGammaSpace", retainEyeColor && !(config.isEnabled && config.applyByPostProcess) ? 1 : 0);
            bindGeometryInputs(effect, surfaceAwareUpsample);
            if (!surfaceAwareUpsample) return;
            // The published combine effect declares no such sampler, and the engine
            // only binds post-process inputs to declared channels.
            engine._bindTexture(0, ssao.inputTexture.texture, "geometrySampler");
            effect.setFloat("maxZ", pipeline.maxZ);
            bindReconstruction(effect);
        });
        blurs.forEach(function (blur) {
            blur.onApply = function (effect) {
                if (ssao._forcedOutputTexture && ssao._forcedOutputTexture.texture) {
                    engine._bindTexture(0, ssao._forcedOutputTexture.texture, "depthSampler");
                } else {
                    effect.setTextureFromPostProcess("depthSampler", ssao);
                }
                bindReconstruction(effect);
            };
        });
        // Panes blended without an alpha texture draw color alone. They are drawn
        // back to front without depth writes, so one that overwrote the geometry
        // would leave whatever is drawn after it standing in a pit behind it.
        var cutouts = 0;
        var panes = scene.materials.filter(function (material) {
            var texture = material.albedoTexture || material.diffuseTexture;
            var alphaTextured = !!(texture && texture.hasAlpha);
            if (alphaTextured && (material.needAlphaBlending() || material.needAlphaTesting())) cutouts++;
            return prepass && material.needAlphaBlending() && !alphaTextured && prepass.excludedMaterials.indexOf(material) === -1;
        });
        panes.forEach(function (material) { prepass.excludedMaterials.push(material); });
        // Geometry produces normals/depth for AO, never the scene color used by
        // the combine. The optional non-XR color-reuse path has no color copy.
        var aoIndex = camera._postProcesses.indexOf(ssao);
        if (aoIndex < 0) throw new Error("Portal AO camera has no attached AO pass.");
        if (opaqueFirst) {
            // The ordinary pass remains the MSAA scene-color input and resolves to the eye.
            // Visibility comes from this eye's G-buffer, not from its scene-color target.
            geometry.externalTextureSamplerBinding = true;
            var source = store.ssaoCombinePixelShader;
            store.portalOpaqueAoPixelShader = source.slice(0, source.indexOf("@fragment"))
                .replace(/var originalColor(?:Sampler)?:\s*(?:sampler|texture_2d<f32>);/g, "") + `
@fragment fn main(input: FragmentInputs) -> FragmentOutputs {
    let uv = uniforms.viewport.xy + input.vUV * uniforms.viewport.zw;
    var factor = portalUpsampleAo(uv);
    if (uniforms.portalSourceInGammaSpace > 0.5) { factor = pow(factor, 1.0 / 2.2); }
    // ALPHA_MULTIPLY uses source + destination alpha. Preserve passthrough coverage.
    fragmentOutputs.color = vec4f(vec3f(factor), 0.0);
}`;
            combinePass.updateEffect(null, ["scale", "viewport", "maxZ", "projection", "xViewport", "yViewport", "portalSourceInGammaSpace"],
                ["textureSampler", "geometrySampler", "depthSampler", "normalSampler"], undefined, undefined, undefined, undefined, "portalOpaqueAo");
            var chain = [geometry, ssao, blurs[0], blurs[1], combinePass];
            for (var j = 1; j < chain.length; ++j) camera.detachPostProcess(chain[j]);
            installPortalOpaqueAo(scene, camera, original, chain, receiverBounds);
            scene.onDisposeObservable.addOnce(function () { geometry.dispose(); });
            status("native-xr-portal:ao-order=opaque-before-transparency");
        } else if (multiviewOpaqueFirst) {
            geometry.externalTextureSamplerBinding = true;
            store.portalMultiviewQuadVertexShader = `
attribute position: vec2f;
varying vUV: vec2f;
flat varying vEyeLayer: u32;
const madd = vec2f(0.5, 0.5);
@vertex
fn main(input: VertexInputs) -> FragmentInputs {
    vertexOutputs.vEyeLayer = vertexInputs.viewIndex;
    vertexOutputs.vUV = vertexInputs.position * madd + madd;
    vertexOutputs.position = vec4f(vertexInputs.position, 0.0, 1.0);
}`;
            store.portalMultiviewOpaqueAoVertexShader = `
attribute position: vec2f;
varying vUV: vec2f;
flat varying vEyeLayer: u32;
uniform quadZ: f32;
const madd = vec2f(0.5, 0.5);
@vertex
fn main(input: VertexInputs) -> FragmentInputs {
    vertexOutputs.vEyeLayer = vertexInputs.viewIndex;
    vertexOutputs.vUV = vertexInputs.position * madd + madd;
    vertexOutputs.position = vec4f(vertexInputs.position, uniforms.quadZ, 1.0);
}`;
            if (multiviewGbuffer) {
                store.portalSsaoMvPixelShader = occlusionMvShader(precision === "half");
                store.portalMultiviewOpaqueAoPixelShader = `
varying vUV: vec2f;
flat varying vEyeLayer: u32;
var aoSamplerSampler: sampler;
var aoSampler: texture_2d_array<f32>;
var geometrySamplerSampler: sampler;
var geometrySampler: texture_2d_array<f32>;
var depthSamplerSampler: sampler;
var depthSampler: texture_2d_array<f32>;
var normalSamplerSampler: sampler;
var normalSampler: texture_2d_array<f32>;
uniform maxZ: f32;
uniform portalSourceInGammaSpace: f32;
uniform projection0: mat4x4f;
uniform projection1: mat4x4f;
uniform viewportScale0: vec2f;
uniform viewportScale1: vec2f;
uniform aoReproject0: mat4x4f;
uniform aoReproject1: mat4x4f;
uniform aoReprojectValid: f32;
uniform gbufReproject0: mat4x4f;
uniform gbufReproject1: mat4x4f;
uniform gbufReprojectValid: f32;
uniform aoDepthSign: f32;

fn portalViewPositionMv(uv: vec2f, depth: f32, depthSign: f32, proj2: vec2f, vpScale: vec2f) -> vec3f {
    let xy = (uv * 2.0 - 1.0 - proj2 * depthSign) * vpScale * depth;
    return vec3f(xy, depth * depthSign);
}

fn portalReprojectUvMv(uv: vec2f, proj2: vec2f, vpScale: vec2f, reproj: mat4x4f, eyeLayer: i32, useParallax: bool) -> vec2f {
    let depthSign = uniforms.aoDepthSign;
    let rayDir = vec3f((uv * 2.0 - 1.0 - proj2 * depthSign) * vpScale, depthSign);
    let rotClip = reproj * vec4f(rayDir, 0.0);
    if (rotClip.w <= 1e-4) { return vec2f(-1.0); }
    var ruv = rotClip.xy / rotClip.w * 0.5 + 0.5;
    if (any(ruv < vec2f(0.0)) || any(ruv >= vec2f(1.0))) { return vec2f(-1.0); }
    if (useParallax) {
        let gDim = vec2i(textureDimensions(geometrySampler));
        let gPix = clamp(vec2i(ruv * vec2f(gDim)), vec2i(0), gDim - 1);
        let gDepth = abs(textureLoad(geometrySampler, gPix, eyeLayer, 0).a);
        if (gDepth > 0.0 && gDepth < uniforms.maxZ) {
            let pClip = reproj * vec4f(rayDir * gDepth, 1.0);
            if (pClip.w > 1e-4) {
                let puv = pClip.xy / pClip.w * 0.5 + 0.5;
                if (all(puv >= vec2f(0.0)) && all(puv < vec2f(1.0))) {
                    ruv = puv;
                }
            }
        }
    }
    return ruv;
}

@fragment
fn main(input: FragmentInputs) -> FragmentOutputs {
    let uv = input.vUV;
    let eyeLayer = i32(input.vEyeLayer);
    let proj2 = select(uniforms.projection1[2].xy, uniforms.projection0[2].xy, input.vEyeLayer == 0u);
    let vpScale = select(uniforms.viewportScale1, uniforms.viewportScale0, input.vEyeLayer == 0u);
    var gbufUv = uv;
    let aoCached = uniforms.aoReprojectValid > 0.5;
    let gbufCached = uniforms.gbufReprojectValid > 0.5;
    if (gbufCached) {
        var gbReproj = uniforms.gbufReproject1;
        if (input.vEyeLayer == 0u) { gbReproj = uniforms.gbufReproject0; }
        gbufUv = portalReprojectUvMv(uv, proj2, vpScale, gbReproj, eyeLayer, false);
        if (gbufUv.x < 0.0) { discard; }
    }
    let normalDimensions = vec2i(textureDimensions(normalSampler));
    let normalCoord = clamp(vec2i(gbufUv * vec2f(normalDimensions)), vec2i(0), normalDimensions - 1);
    let normal = textureLoad(normalSampler, normalCoord, eyeLayer, 0);
    // Empty passthrough / sky pixel: zero normal and zero alpha, no AO or cutout.
    if (dot(normal, normal) < 1e-4) { discard; }
    var aoUv = uv;
    if (aoCached) {
        var aoReproj = uniforms.aoReproject1;
        if (input.vEyeLayer == 0u) { aoReproj = uniforms.aoReproject0; }
        aoUv = portalReprojectUvMv(uv, proj2, vpScale, aoReproj, eyeLayer, true);
        if (aoUv.x < 0.0) { discard; }
    }
    let coverage = clamp((min(normal.a, 1.0) - length(normal.xyz) - 0.02) / 0.98, 0.0, 1.0);
    var factor = ${cutoutLiteral};
    if (coverage <= 0.999) {
        let dimensions = vec2i(textureDimensions(aoSampler));
        let size = vec2f(dimensions);
        let coordinate = aoUv * size - 0.5;
        let base = vec2i(floor(coordinate));
        let hi = dimensions - 1;
        var ao: vec4f;
        if (all(base >= vec2i(0)) && all(base + 1 < dimensions)) {
            ao = textureGather(0, aoSampler, aoSamplerSampler, (vec2f(base) + 1.0) / size, eyeLayer).wzxy;
        } else {
            ao = vec4f(
                textureLoad(aoSampler, clamp(base, vec2i(0), hi), eyeLayer, 0).r,
                textureLoad(aoSampler, clamp(base + vec2i(1, 0), vec2i(0), hi), eyeLayer, 0).r,
                textureLoad(aoSampler, clamp(base + vec2i(0, 1), vec2i(0), hi), eyeLayer, 0).r,
                textureLoad(aoSampler, clamp(base + 1, vec2i(0), hi), eyeLayer, 0).r);
        }
        let aoMin = min(min(ao.x, ao.y), min(ao.z, ao.w));
        let aoMax = max(max(ao.x, ao.y), max(ao.z, ao.w));
        var surfaceAo = 1.0;
        if (aoMin < 0.996) {
            let fraction = coordinate - floor(coordinate);
            if (aoMax - aoMin < (select(0.04, 0.06, aoCached))) {
                // Smooth AO region (~80% of pixels): bilinear mix matches plane-aware upsample within <1/255
                // while skipping depthSampler and 4x geometrySampler loads.
                surfaceAo = mix(mix(ao.x, ao.y, fraction.x), mix(ao.z, ao.w, fraction.x), fraction.y);
            } else {
                var signedDepth: f32;
                var depthCenterUv: vec2f;
                if (aoCached) {
                    let gPix = clamp(vec2i(aoUv * size), vec2i(0), hi);
                    signedDepth = textureLoad(geometrySampler, gPix, eyeLayer, 0).a;
                    depthCenterUv = (vec2f(gPix) + 0.5) / size;
                } else {
                    let depthDimensions = vec2i(textureDimensions(depthSampler));
                    let depthPixel = clamp(vec2i(uv * vec2f(depthDimensions)), vec2i(0), depthDimensions - 1);
                    signedDepth = textureLoad(depthSampler, depthPixel, eyeLayer, 0).r;
                    depthCenterUv = (vec2f(depthPixel) + 0.5) / vec2f(depthDimensions);
                }
                let depth = abs(signedDepth);
                if (depth > 0.0 && depth < uniforms.maxZ) {
                    let depthSign = sign(signedDepth);
                    let position = portalViewPositionMv(depthCenterUv, depth, depthSign, proj2, vpScale);
                    let tolerance = ${planeTolerance} + 0.004 * depth;
                    var occlusion = 0.0;
                    for (var i = 0; i < 4; i++) {
                        let corner = vec2i(i & 1, i >> 1);
                        let pixel = clamp(base + corner, vec2i(0), hi);
                        let geometry = textureLoad(geometrySampler, pixel, eyeLayer, 0);
                        let tapDepth = abs(geometry.a);
                        if (tapDepth == 0.0 || dot(geometry.xyz, geometry.xyz) < 0.5) { continue; }
                        let tapPosition = portalViewPositionMv((vec2f(pixel) + 0.5) / size, tapDepth, depthSign, proj2, vpScale);
                        let bilinear = mix(vec2f(1.0) - fraction, fraction, vec2f(corner));
                        if (abs(dot(geometry.xyz, position - tapPosition)) > tolerance) { continue; }
                        occlusion += bilinear.x * bilinear.y * (1.0 - ao[i]);
                    }
                    surfaceAo = 1.0 - occlusion;
                }
            }
        }
        factor = mix(surfaceAo, ${cutoutLiteral}, coverage);
    }
    if (factor >= 0.999) {
        discard;
    }
    if (uniforms.portalSourceInGammaSpace > 0.5 && factor > 0.0) {
        factor = pow(factor, 1.0 / 2.2);
    }
    // ALPHA_MULTIPLY uses source + destination alpha. Preserve passthrough coverage.
    fragmentOutputs.color = vec4f(vec3f(factor), 0.0);
    return fragmentOutputs;
}`;
            } else {
                store.portalMultiviewOpaqueAoPixelShader = `
varying vUV: vec2f;
flat varying vEyeLayer: u32;
var aoSampler0Sampler: sampler;
var aoSampler0: texture_2d<f32>;
var aoSampler1Sampler: sampler;
var aoSampler1: texture_2d<f32>;
var geometrySampler0Sampler: sampler;
var geometrySampler0: texture_2d<f32>;
var geometrySampler1Sampler: sampler;
var geometrySampler1: texture_2d<f32>;
var depthSampler0Sampler: sampler;
var depthSampler0: texture_2d<f32>;
var depthSampler1Sampler: sampler;
var depthSampler1: texture_2d<f32>;
var normalSampler0Sampler: sampler;
var normalSampler0: texture_2d<f32>;
var normalSampler1Sampler: sampler;
var normalSampler1: texture_2d<f32>;
uniform maxZ: f32;
uniform portalSourceInGammaSpace: f32;
uniform projection0: mat4x4f;
uniform projection1: mat4x4f;
uniform viewportScale0: vec2f;
uniform viewportScale1: vec2f;

fn portalViewPositionMv(uv: vec2f, depth: f32, depthSign: f32, proj2: vec2f, vpScale: vec2f) -> vec3f {
    let xy = (uv * 2.0 - 1.0 - proj2 * depthSign) * vpScale * depth;
    return vec3f(xy, depth * depthSign);
}

fn portalEvalEyeMv(
    uv: vec2f,
    aoTex: texture_2d<f32>,
    aoSamp: sampler,
    geomTex: texture_2d<f32>,
    depthTex: texture_2d<f32>,
    normalTex: texture_2d<f32>,
    proj2: vec2f,
    vpScale: vec2f
) -> f32 {
    let normalDimensions = vec2i(textureDimensions(normalTex));
    let normalCoord = clamp(vec2i(uv * vec2f(normalDimensions)), vec2i(0), normalDimensions - 1);
    let normal = textureLoad(normalTex, normalCoord, 0);
    // Empty passthrough / sky pixel: zero normal and zero alpha, no AO or cutout.
    if (dot(normal, normal) < 1e-4) { return 1.0; }
    let coverage = clamp((min(normal.a, 1.0) - length(normal.xyz) - 0.02) / 0.98, 0.0, 1.0);
    if (coverage > 0.999) { return ${cutoutLiteral}; }
    let dimensions = vec2i(textureDimensions(aoTex));
    let size = vec2f(dimensions);
    let coordinate = uv * size - 0.5;
    let base = vec2i(floor(coordinate));
    let hi = dimensions - 1;
    var ao: vec4f;
    if (all(base >= vec2i(0)) && all(base + 1 < dimensions)) {
        ao = textureGather(0, aoTex, aoSamp, (vec2f(base) + 1.0) / size).wzxy;
    } else {
        ao = vec4f(
            textureLoad(aoTex, clamp(base, vec2i(0), hi), 0).r,
            textureLoad(aoTex, clamp(base + vec2i(1, 0), vec2i(0), hi), 0).r,
            textureLoad(aoTex, clamp(base + vec2i(0, 1), vec2i(0), hi), 0).r,
            textureLoad(aoTex, clamp(base + 1, vec2i(0), hi), 0).r);
    }
    var surfaceAo = 1.0;
    if (!all(ao == vec4f(1.0))) {
        let depthDimensions = vec2i(textureDimensions(depthTex));
        let depthPixel = clamp(vec2i(uv * vec2f(depthDimensions)), vec2i(0), depthDimensions - 1);
        let signedDepth = textureLoad(depthTex, depthPixel, 0).r;
        let depth = abs(signedDepth);
        if (depth > 0.0 && depth < uniforms.maxZ) {
            let depthSign = sign(signedDepth);
            let position = portalViewPositionMv((vec2f(depthPixel) + 0.5) / vec2f(depthDimensions), depth, depthSign, proj2, vpScale);
            let fraction = coordinate - floor(coordinate);
            let tolerance = ${planeTolerance} + 0.004 * depth;
            var occlusion = 0.0;
            for (var i = 0; i < 4; i++) {
                let corner = vec2i(i & 1, i >> 1);
                let pixel = clamp(base + corner, vec2i(0), hi);
                let geometry = textureLoad(geomTex, pixel, 0);
                let tapDepth = abs(geometry.a);
                if (tapDepth == 0.0 || dot(geometry.xyz, geometry.xyz) < 0.5) { continue; }
                let tapPosition = portalViewPositionMv((vec2f(pixel) + 0.5) / size, tapDepth, depthSign, proj2, vpScale);
                let bilinear = mix(vec2f(1.0) - fraction, fraction, vec2f(corner));
                if (abs(dot(geometry.xyz, position - tapPosition)) > tolerance) { continue; }
                occlusion += bilinear.x * bilinear.y * (1.0 - ao[i]);
            }
            surfaceAo = 1.0 - occlusion;
        }
    }
    return mix(surfaceAo, ${cutoutLiteral}, coverage);
}

@fragment
fn main(input: FragmentInputs) -> FragmentOutputs {
    var factor: f32;
    if (input.vEyeLayer == 0u) {
        factor = portalEvalEyeMv(input.vUV, aoSampler0, aoSampler0Sampler, geometrySampler0, depthSampler0, normalSampler0, uniforms.projection0[2].xy, uniforms.viewportScale0);
    } else {
        factor = portalEvalEyeMv(input.vUV, aoSampler1, aoSampler1Sampler, geometrySampler1, depthSampler1, normalSampler1, uniforms.projection1[2].xy, uniforms.viewportScale1);
    }
    if (factor >= 0.999) {
        discard;
    }
    if (uniforms.portalSourceInGammaSpace > 0.5 && factor > 0.0) {
        factor = pow(factor, 1.0 / 2.2);
    }
    // ALPHA_MULTIPLY uses source + destination alpha. Preserve passthrough coverage.
    fragmentOutputs.color = vec4f(vec3f(factor), 0.0);
    return fragmentOutputs;
}`;
            }
            var mvChain = [geometry, ssao, blurs[0], blurs[1], combinePass];
            for (var k = 1; k < mvChain.length; ++k) {
                camera.detachPostProcess(mvChain[k]);
                if (camera.rigCameras) {
                    for (var rk = 0; rk < camera.rigCameras.length; ++rk) {
                        if (typeof camera.rigCameras[rk].detachPostProcess === "function") {
                            camera.rigCameras[rk].detachPostProcess(mvChain[k]);
                        }
                    }
                }
            }
            installPortalMultiviewOpaqueAo(scene, camera, original, mvChain, gbuffer, pipeline, aoScale, receiverBounds, status, multiviewGbuffer, function (layer) { currentEyeLayer = layer; });
            scene.onDisposeObservable.addOnce(function () { geometry.dispose(); });
            status("native-xr-portal:ao-order=multiview-opaque-before-transparency");
        } else if (!retainEyeColor) {
            camera.attachPostProcess(geometry, aoIndex);
            scene.onDisposeObservable.add(function () { geometry.dispose(camera); });
        }
        status("native-xr-portal:gtvbao=cosine-weighted:slices=" + sampleLayout.slices + ":stepsPerSide=" + sampleLayout.steps +
            ":samples=" + sampleLayout.slices * sampleLayout.steps * (sampleLayout.paired ? 2 : 1) + ":bits=32:precision=" + precision + ":noise=ordered-4x4:filter=box4*box2" +
            ":source=" + (prepass ? "pre-pass" : "geometry-buffer") + ":geometry=ao-resolution-plane-filtered:upsample=" + (surfaceAwareUpsample ? "surface-aware" : "bilinear") +
            ":subpixel-contact=" + (globalThis.__nativeArPortalFilterSubpixelContact === true && sampleLayout.steps === 2 ? "filtered" : "unfiltered") +
            ":scene-color=" + (retainEyeColor ? "eye-input" : "existing-chain") +
            ":color-samples=" + (original ? original.samples : 1) +
            ":color-only-panes=" + panes.length + ":cutouts=" + cutouts + ":cutout-visibility=" + cutoutLiteral);
    }

    function isEngineScissorActive(engine) {
        if ("_scissorEnabled" in engine) return !!engine._scissorEnabled;
        var sc = engine._scissorCached;
        return !sc || !!(sc.x || sc.y || sc.z !== -1 || sc.w);
    }

    function scissorPortalReceiver(engine, target, eye, scene, bounds) {
        var view = eye.viewport;
        if (!bounds || !view || view.x || view.y || view.width !== 1 || view.height !== 1 ||
            isEngineScissorActive(engine)) return false;
        var m = scene.getTransformMatrix().m, lo = 1, hi = -1, loY = 1, hiY = -1;
        // All eight box corners must be in front of the near plane.
        for (var i = 0; i < bounds.length; i++) {
            var p = bounds[i];
            var w = p.x * m[3] + p.y * m[7] + p.z * m[11] + m[15];
            if (!(w > Math.max(0.1, eye.minZ))) return false;
            var x = (p.x * m[0] + p.y * m[4] + p.z * m[8] + m[12]) / w;
            var y = (p.x * m[1] + p.y * m[5] + p.z * m[9] + m[13]) / w;
            lo = Math.min(lo, x);
            hi = Math.max(hi, x);
            loY = Math.min(loY, y);
            hiY = Math.max(hiY, y);
        }
        var left = Math.max(0, Math.floor((lo * 0.5 + 0.5) * target.width) - 3);
        var end = Math.min(target.width, Math.ceil((hi * 0.5 + 0.5) * target.width) + 3);
        var top = 0, bottom = target.height;
        if (engine.isWebGPU) {
            if (target._disableEngineYFlip) {
                top = Math.max(0, Math.floor((0.5 - hiY * 0.5) * target.height) - 3);
                bottom = Math.min(target.height, Math.ceil((0.5 - loY * 0.5) * target.height) + 3);
            } else {
                top = Math.max(0, Math.floor((loY * 0.5 + 0.5) * target.height) - 3);
                bottom = Math.min(target.height, Math.ceil((hiY * 0.5 + 0.5) * target.height) + 3);
            }
        }
        if (!(left < end && top < bottom) || (end - left >= target.width && bottom - top >= target.height)) return false;
        engine.enableScissor(left, top, end - left, bottom - top);
        return true;
    }

    function installPortalOpaqueAo(scene, camera, original, chain, receiverBounds) {
        var manager = scene.postProcessManager;
        var engine = scene.getEngine();
        if (globalThis.__questPortalNative2x && typeof engine._renderEncoder?._discardResolvedMSAA === "function") {
            original.onBeforeRenderObservable.add(function () {
                var eye = scene.activeCamera, target = original.inputTexture;
                if (!eye || camera.rigCameras.indexOf(eye) < 0 || !eye.outputRenderTarget ||
                    engine._currentRenderTarget !== eye.outputRenderTarget.renderTarget || !target || target.samples <= 1 ||
                    !original.autoClear || !scene._allowPostProcessClearColor ||
                    (original.alphaMode !== BABYLON.Constants.ALPHA_DISABLE && !original.forceAutoClearInAlphaMode)) return;
                // The eye now samples only the resolve. The next eye clears these private
                // attachments. An earlier pass interrupted by an upload must keep its stores.
                var color = target.texture?._hardwareTexture, depth = target._depthStencilTexture?._hardwareTexture;
                var msaa = color?.getMSAATexture(target.samples), z = depth?.getMSAATexture(target.samples);
                if (msaa && z) engine._renderEncoder._discardResolvedMSAA(msaa, z, color.underlyingResource);
            });
        }
        var group = scene._renderingManager.getRenderingGroup(1);
        var before = group.onBeforeTransparentRendering;
        var composite = [chain[chain.length - 1]];
        composite[0].alphaMode = BABYLON.Constants.ALPHA_MULTIPLY;
        var preparedEye = null, preparedFrame = -1;
        var requested = false;
        function prepareComposite() {
            if (requested || !engine.createRenderPipelineAsync) return;
            var target = original.inputTexture, visibility = chain[1].inputTexture;
            if (!target || !target.texture || !target.texture._hardwareTexture || !visibility || !visibility.texture ||
                !manager._vertexBuffers || !manager._indexBuffer || !composite[0].isReady()) return;
            requested = true;
            // Use the actual post-process quad and eye color target. A different
            // layout, blend mode or sample count would warm an unused pipeline.
            var geometry = { getVertexBuffers: function () { return manager._vertexBuffers; },
                getIndexBuffer: function () { return manager._indexBuffer; } };
            var warn = function (error) { console.warn("Portal AO composite prewarm failed:", error); };
            try {
                Promise.all(engine.createRenderPipelineAsync({
                    mesh: { geometry: geometry }, effect: composite[0].getEffect(),
                    colorFormat: target.texture._hardwareTexture.format, depthStencilFormat: "depth24plus-stencil8",
                    sampleCount: target.samples, frontFace: 2, cullEnabled: false, depthTest: false, depthWrite: false,
                    alphaMode: composite[0].alphaMode, textures: { geometrySampler: visibility.texture }
                })).catch(warn);
            } catch (error) { warn(error); }
        }
        scene.onAfterRenderTargetsRenderObservable.add(function () {
            var eye = scene.activeCamera;
            preparedEye = null;
            if (!scene.postProcessesEnabled || scene._intermediateRendering || camera.rigCameras.indexOf(eye) < 0 ||
                !eye.outputRenderTarget || eye._postProcesses[0] !== original) return;
            // Stop after writing the filtered visibility to the combine's input.
            // The scene has not started drawing to its multisampled depth attachment.
            manager.directRender(chain, eye.outputRenderTarget.renderTarget, true, 0, 0, false, chain.length - 1);
            prepareComposite();
            preparedEye = eye;
            preparedFrame = scene.getFrameId();
        });
        var apply = function () {
            if (before) before.call(this);
            if (!preparedEye || scene.activeCamera !== preparedEye || scene.getFrameId() !== preparedFrame || engine._currentRenderTarget !== original.inputTexture) return;
            preparedEye = null;
            var depth = engine.getDepthBuffer(), write = engine.getDepthWrite(), alpha = engine.getAlphaMode();
            var bounded = receiverBounds && scissorPortalReceiver(engine, original.inputTexture, scene.activeCamera, scene, receiverBounds());
            try {
                // Draw in the open color/depth pass. Rebinding even the same target can
                // discard MSAA depth and allow transparent meshes through the aperture.
                manager.directRender(composite, null, false, 0, 0, true);
            } finally {
                if (bounded) engine.disableScissor();
                engine.setAlphaMode(alpha, true);
                engine.setDepthBuffer(depth);
                engine.setDepthWrite(write);
            }
        };
        group.onBeforeTransparentRendering = apply;
        scene.onDisposeObservable.addOnce(function () {
            if (group.onBeforeTransparentRendering === apply) group.onBeforeTransparentRendering = before;
        });
    }

    function computeMultiviewReceiverNdcBounds(camera, bounds) {
        var view = camera.viewport;
        var eyes = camera.rigCameras;
        if (!bounds || !bounds.length || !eyes || eyes.length !== 2 || !view || view.x || view.y || view.width !== 1 || view.height !== 1) return null;
        var loX = 1, hiX = -1, loY = 1, hiY = -1;
        for (var e = 0; e < 2; e++) {
            var eye = eyes[e];
            var m = eye.getViewMatrix().multiply(eye.getProjectionMatrix()).m;
            var minZ = Math.max(0.1, eye.minZ || 0.05);
            for (var i = 0; i < bounds.length; i++) {
                var p = bounds[i];
                var w = p.x * m[3] + p.y * m[7] + p.z * m[11] + m[15];
                if (!(w > minZ)) return null;
                var x = (p.x * m[0] + p.y * m[4] + p.z * m[8] + m[12]) / w;
                var y = (p.x * m[1] + p.y * m[5] + p.z * m[9] + m[13]) / w;
                loX = Math.min(loX, x);
                hiX = Math.max(hiX, x);
                loY = Math.min(loY, y);
                hiY = Math.max(hiY, y);
            }
        }
        return { loX: loX, hiX: hiX, loY: loY, hiY: hiY };
    }

    function applyMultiviewReceiverScissor(engine, target, ndc, pad) {
        if (!ndc || !target || isEngineScissorActive(engine)) return false;
        var left = Math.max(0, Math.floor((ndc.loX * 0.5 + 0.5) * target.width) - pad);
        var end = Math.min(target.width, Math.ceil((ndc.hiX * 0.5 + 0.5) * target.width) + pad);
        var top = 0, bottom = target.height;
        if (engine.isWebGPU) {
            if (target._disableEngineYFlip) {
                top = Math.max(0, Math.floor((0.5 - ndc.hiY * 0.5) * target.height) - pad);
                bottom = Math.min(target.height, Math.ceil((0.5 - ndc.loY * 0.5) * target.height) + pad);
            } else {
                top = Math.max(0, Math.floor((ndc.loY * 0.5 + 0.5) * target.height) - pad);
                bottom = Math.min(target.height, Math.ceil((ndc.hiY * 0.5 + 0.5) * target.height) + pad);
            }
        }
        if (!(left < end && top < bottom) || (end - left >= target.width && bottom - top >= target.height)) return false;
        engine.enableScissor(left, top, end - left, bottom - top);
        return true;
    }

    function installPortalMultiviewOpaqueAo(scene, camera, original, chain, gbuffer, pipeline, aoScale, receiverBounds, status, multiviewGbuffer, setCurrentEyeLayer) {
        var manager = scene.postProcessManager;
        var engine = scene.getEngine();
        var ssao = chain[1], combinePass = chain[4];
        var multiviewAo = !!multiviewGbuffer;
        var samplers = multiviewAo
            ? ["aoSampler", "geometrySampler", "depthSampler", "normalSampler"]
            : ["aoSampler0", "aoSampler1", "geometrySampler0", "geometrySampler1", "depthSampler0", "depthSampler1", "normalSampler0", "normalSampler1"];
        var effectUniforms = multiviewAo
            ? ["quadZ", "maxZ", "portalSourceInGammaSpace", "projection0", "projection1", "viewportScale0", "viewportScale1",
               "aoReproject0", "aoReproject1", "aoReprojectValid", "gbufReproject0", "gbufReproject1", "gbufReprojectValid", "aoDepthSign"]
            : ["quadZ", "maxZ", "portalSourceInGammaSpace", "projection0", "projection1", "viewportScale0", "viewportScale1"];
        var effect = engine.createEffect(
            { vertex: "portalMultiviewOpaqueAo", fragment: "portalMultiviewOpaqueAo" },
            {
                attributes: ["position"],
                uniformsNames: effectUniforms,
                samplers: samplers,
                defines: "#define MULTIVIEW",
                shaderLanguage: BABYLON.ShaderLanguage.WGSL
            },
            engine
        );
        var makeDrawWrapper = function (fx) {
            var dw = typeof BABYLON.DrawWrapper === "function" ? new BABYLON.DrawWrapper(engine) : { effect: fx };
            dw.effect = fx;
            return dw;
        };
        var drawWrapper = makeDrawWrapper(effect);
        var mvGeomEffect = null, mvSsaoEffect = null, mvBlurHEffect = null, mvBlurVEffect = null;
        var mvGeomDraw = null, mvSsaoDraw = null, mvBlurHDraw = null, mvBlurVDraw = null;
        if (multiviewAo) {
            mvGeomEffect = engine.createEffect(
                { vertex: "portalMultiviewQuad", fragment: "portalAoGeometryMv" },
                {
                    attributes: ["position"],
                    uniformsNames: ["maxZ", "projection0", "projection1", "viewportScale0", "viewportScale1", "normalToView0", "normalToView1"],
                    samplers: ["depthSampler", "normalSampler"],
                    defines: "#define MULTIVIEW",
                    shaderLanguage: BABYLON.ShaderLanguage.WGSL
                },
                engine
            );
            mvSsaoEffect = engine.createEffect(
                { vertex: "portalMultiviewQuad", fragment: "portalSsaoMv" },
                {
                    attributes: ["position"],
                    uniformsNames: ["radius", "totalStrength", "base", "maxZ", "projection0", "projection1", "viewportScale0", "viewportScale1"],
                    samplers: ["textureSampler"],
                    defines: "#define MULTIVIEW\n#define SSAO",
                    shaderLanguage: BABYLON.ShaderLanguage.WGSL
                },
                engine
            );
            mvBlurHEffect = engine.createEffect(
                { vertex: "portalMultiviewQuad", fragment: "portalSsaoMv" },
                {
                    attributes: ["position"],
                    uniformsNames: ["projection0", "projection1", "viewportScale0", "viewportScale1"],
                    samplers: ["textureSampler", "depthSampler"],
                    defines: "#define MULTIVIEW\n#define BLUR\n#define BLUR_H",
                    shaderLanguage: BABYLON.ShaderLanguage.WGSL
                },
                engine
            );
            mvBlurVEffect = engine.createEffect(
                { vertex: "portalMultiviewQuad", fragment: "portalSsaoMv" },
                {
                    attributes: ["position"],
                    uniformsNames: ["projection0", "projection1", "viewportScale0", "viewportScale1"],
                    samplers: ["textureSampler", "depthSampler"],
                    defines: "#define MULTIVIEW\n#define BLUR",
                    shaderLanguage: BABYLON.ShaderLanguage.WGSL
                },
                engine
            );
            mvGeomDraw = makeDrawWrapper(mvGeomEffect);
            mvSsaoDraw = makeDrawWrapper(mvSsaoEffect);
            mvBlurHDraw = makeDrawWrapper(mvBlurHEffect);
            mvBlurVDraw = makeDrawWrapper(mvBlurVEffect);
        }
        var eyeGeomTargets = [null, null];
        var eyeAoTargets = [null, null];
        var mvGeomTargets = [null, null];
        var activeGeomIdx = 0;
        var writeGeomIdx = 0;
        var mvSsaoTarget = null, mvBlurHTarget = null, mvAoTarget = null;
        var eyeDepthTextures = [null, null];
        var eyeNormalTextures = [null, null];
        var eyeProjections = [new BABYLON.Matrix(), new BABYLON.Matrix()];
        var eyeViewportScales = [new Float32Array(2), new Float32Array(2)];
        var eyeNormalToView = [new Float32Array(9), new Float32Array(9)];
        var eyeNormalMatrix = new BABYLON.Matrix();
        var gbufCaptureView = [new BABYLON.Matrix(), new BABYLON.Matrix()];
        var gbufCaptureViewProj = [new BABYLON.Matrix(), new BABYLON.Matrix()];
        var gbufCaptureProj = [new BABYLON.Matrix(), new BABYLON.Matrix()];
        var gbufCaptureViewportScales = [new Float32Array(2), new Float32Array(2)];
        var gbufCaptureNormalToView = [new Float32Array(9), new Float32Array(9)];
        var gbufCaptureNdc = null;
        var gbufHasCapture = false;
        var gbufRefreshedThisFrame = true;
        var aoCaptureView = [new BABYLON.Matrix(), new BABYLON.Matrix()];
        var aoCaptureViewProj = [new BABYLON.Matrix(), new BABYLON.Matrix()];
        function viewMatrixChanged(a, b) {
            var am = a.m, bm = b.m;
            for (var k = 0; k < 16; k++) {
                if (Math.abs(am[k] - bm[k]) > 0.0005) return true;
            }
            return false;
        }
        var aoCaptureForward = new Float32Array([0, 0, -1]);
        var aoHasCapture = false;
        var aoRefreshedThisFrame = false;
        var currViewInv = new BABYLON.Matrix();
        var aoReprojectMatrices = [BABYLON.Matrix.Identity(), BABYLON.Matrix.Identity()];
        var gbufReprojectMatrices = [BABYLON.Matrix.Identity(), BABYLON.Matrix.Identity()];
        var schedEmaGpuMs = 0;
        var schedEmaFrameMs = 0;
        var schedLastFrameTime = 0;
        var schedLastGpuCount = -1;
        var schedTier = 0;
        var schedCycleStep = 0;
        var schedWasOffscreen = true;
        var schedOffscreenThisFrame = false;
        var schedNeedImmediateRefresh = false;
        var clearZero = { r: 0, g: 0, b: 0, a: 0 };
        var clearOne = { r: 1, g: 1, b: 1, a: 1 };
        var targetWidth = 0, targetHeight = 0;
        var detachedOriginal = false;
        var preparedFrame = -1;
        var aoAppliedFrame = -1;
        var preparedOutput = null;
        var preparedNdc = null;
        var preparedClearDeferred = false;
        var directDiagLogged = false;
        var gbufMarked = false;
        var gbufWrapped = null, origGbufRender = null;

        function makeSmartArray(cap) {
            if (typeof BABYLON.SmartArray === "function") return new BABYLON.SmartArray(cap);
            return { data: new Array(cap), length: 0, push: function (v) { this.data[this.length++] = v; }, reset: function () { this.length = 0; } };
        }
        var emptySmartArray = makeSmartArray(0);

        // Static multiview GPURenderBundle replay for frozen Hill Valley opaque meshes.
        function createStaticTownBundleReplayer(passLabel) {
            var townMeshes = null;
            var townStaticOpaqueList = null;
            var townRootScene = null;
            var dynamicOpaqueScratch = makeSmartArray(16);
            var bundlesByKey = new Map();
            var readyFrames = 0;
            var hits = 0, builds = 0;
            var loggedFirstHit = false;
            var batching = engine._renderPassCommandBatching;
            var batcher = batching && batching.batcher;
            var enabled = !!(multiviewAo && batcher && engine._device && typeof engine._device.createRenderBundleEncoder === "function" && globalThis.__nativeArPortalDisableRenderBundles !== true);

            function collectStaticTown() {
                var rootScene = typeof scene.getTransformNodeByName === "function" ? scene.getTransformNodeByName("rootScene") : null;
                if (!rootScene || !rootScene.isEnabled()) return null;
                var children = rootScene.getChildMeshes(false);
                if (!children || children.length < 10) return null;
                var meshSet = new Set();
                var subList = makeSmartArray(children.length);
                var frozenCount = 0;
                for (var i = 0; i < children.length; i++) {
                    var m = children[i];
                    if (!m || !m.isEnabled() || !m.isVisible || m.visibility <= 0 || !m.subMeshes || !m.subMeshes.length) continue;
                    if (!m._isWorldMatrixFrozen) continue;
                    var mat = m.material;
                    if (!mat || (typeof mat.needAlphaTesting === "function" && mat.needAlphaTesting(m)) || (typeof mat.needAlphaBlendingForMesh === "function" && mat.needAlphaBlendingForMesh(m))) continue;
                    frozenCount++;
                    meshSet.add(m);
                    for (var s = 0; s < m.subMeshes.length; s++) {
                        subList.push(m.subMeshes[s]);
                    }
                }
                if (frozenCount < 10 || subList.length < 10) return null;
                return { rootScene: rootScene, meshSet: meshSet, subList: subList };
            }

            return {
                renderOpaque: function (subMeshes, origFn, ctx, extraArgs) {
                    if (!enabled || !camera._renderingMultiview || !subMeshes || subMeshes.length < 10) {
                        return origFn.apply(ctx, extraArgs);
                    }
                    if (!globalThis.__nativeArPortalMaterialsFrozen) {
                        readyFrames = 0;
                        return origFn.apply(ctx, extraArgs);
                    }
                    if (readyFrames < 6) {
                        if (scene.isReady()) readyFrames++;
                        return origFn.apply(ctx, extraArgs);
                    }
                    if (!townMeshes) {
                        var collected = collectStaticTown();
                        if (!collected) return origFn.apply(ctx, extraArgs);
                        townRootScene = collected.rootScene;
                        townMeshes = collected.meshSet;
                        townStaticOpaqueList = collected.subList;
                    }
                    var hasTown = false;
                    dynamicOpaqueScratch.reset();
                    for (var i = 0; i < subMeshes.length; i++) {
                        var sm = subMeshes.data[i];
                        if (sm && townMeshes.has(sm.getMesh())) {
                            hasTown = true;
                        } else if (sm) {
                            dynamicOpaqueScratch.push(sm);
                        }
                    }
                    if (!hasTown) {
                        return origFn.apply(ctx, extraArgs);
                    }
                    // Render any non-town opaque meshes (e.g. controllers, doorway, occluders) normally.
                    if (dynamicOpaqueScratch.length > 0) {
                        var dynArgs = extraArgs.slice();
                        dynArgs[0] = dynamicOpaqueScratch;
                        origFn.apply(ctx, dynArgs);
                    }
                    scene.finalizeSceneUbo();
                    engine.applyStates();
                    engine._flushRenderPassCommands();
                    var activePass = engine._getCurrentRenderPass();
                    var ubo = scene.getSceneUniformBuffer().getBuffer();
                    var colorFormats = engine._cacheRenderPipeline && engine._cacheRenderPipeline.colorFormats;
                    var depthFormat = engine._depthTextureFormat;
                    var sampleCount = engine.currentSampleCount || 1;
                    var viewCount = (engine._cacheRenderPipeline && engine._cacheRenderPipeline.viewCount) || 2;
                    if (!activePass || !ubo || !colorFormats || !colorFormats.length || viewCount < 2) {
                        var fullArgs = extraArgs.slice();
                        fullArgs[0] = townStaticOpaqueList;
                        return origFn.apply(ctx, fullArgs);
                    }
                    var rp = townRootScene && townRootScene.absolutePosition;
                    var stencilOn = typeof engine.getStencilBuffer === "function" && engine.getStencilBuffer() ? 1 : 0;
                    var stencilFn = typeof engine.getStencilFunction === "function" ? engine.getStencilFunction() : 0;
                    var key = colorFormats.join(",") + "|" + (depthFormat || "") + "|" + sampleCount + "|" + viewCount + "|" +
                        (engine.useReverseDepthBuffer ? 1 : 0) + "|" + stencilOn + "|" + stencilFn + "|" +
                        (globalThis.__nativeArPortalMaterialGeneration || 0) + "|" + townStaticOpaqueList.length + "|" +
                        (rp ? (Math.round(rp.x * 100) + "," + Math.round(rp.y * 100) + "," + Math.round(rp.z * 100)) : "");
                    var uboCache = bundlesByKey.get(key);
                    if (!uboCache) {
                        if (bundlesByKey.size >= 8) bundlesByKey.clear();
                        uboCache = new WeakMap();
                        bundlesByKey.set(key, uboCache);
                    }
                    var cachedBundle = uboCache.get(ubo);
                    if (cachedBundle) {
                        engine._applyRenderPassChanges(null);
                        activePass.executeBundles([cachedBundle]);
                        if (typeof batcher.reset === "function") batcher.reset();
                        hits++;
                        if (!loggedFirstHit && typeof status === "function") {
                            loggedFirstHit = true;
                            status("native-xr-portal:render-bundle-hit:" + passLabel + ":submeshes=" + townStaticOpaqueList.length + ":samples=" + sampleCount + ":stencil=" + stencilOn);
                        }
                        return;
                    }
                    // Record a multiview GPURenderBundle covering all frozen static opaque town submeshes.
                    var encoder = engine._device.createRenderBundleEncoder({
                        colorFormats: colorFormats.slice(),
                        depthStencilFormat: depthFormat,
                        sampleCount: sampleCount,
                        viewCount: viewCount
                    });
                    var origSubmit = batcher.submit;
                    var recorded = 0;
                    var supported = true;
                    batcher.submit = function (cmd) {
                        if (!cmd.indexBuffer || cmd.indirectDrawBuffer || !cmd.pipeline) {
                            supported = false;
                            return origSubmit.call(this, cmd);
                        }
                        encoder.setPipeline(cmd.pipeline);
                        encoder.setIndexBuffer(cmd.indexBuffer.underlyingResource, cmd.indexFormat, 0);
                        for (var vi = 0; vi < cmd.vertexBuffers.length; vi++) {
                            var vb = cmd.vertexBuffers[vi];
                            if (vb && vb.effectiveBuffer) {
                                encoder.setVertexBuffer(vi, vb.effectiveBuffer.underlyingResource, vb._validOffsetRange ? 0 : vb.byteOffset);
                            }
                        }
                        for (var bi = 0; bi < cmd.bindGroups.length; bi++) {
                            encoder.setBindGroup(bi, cmd.bindGroups[bi]);
                        }
                        encoder.drawIndexed(cmd.count, cmd.instancesCount || 1, cmd.start, 0, 0);
                        recorded++;
                        return origSubmit.call(this, cmd);
                    };
                    try {
                        var recArgs = extraArgs.slice();
                        recArgs[0] = townStaticOpaqueList;
                        origFn.apply(ctx, recArgs);
                    } finally {
                        batcher.submit = origSubmit;
                    }
                    var bundle = encoder.finish();
                    if (supported && recorded >= 10) {
                        uboCache.set(ubo, bundle);
                        builds++;
                    }
                },
                invalidate: function () {
                    bundlesByKey.clear();
                }
            };
        }
        var gbufBundleReplayer = createStaticTownBundleReplayer("gbuffer");
        var colorBundleReplayer = createStaticTownBundleReplayer("color");

        function markNonDrawingRtObservers(rt) {
            if (!rt || !scene._observersDrawingIntoCameraTarget) return;
            var lists = [rt.onBeforeBindObservable, rt.onClearObservable, rt.onAfterUnbindObservable];
            for (var li = 0; li < lists.length; li++) {
                var obs = lists[li] && lists[li].observers;
                if (!obs) continue;
                for (var oi = 0; oi < obs.length; oi++) {
                    if (!scene._observersDrawingIntoCameraTarget.has(obs[oi])) {
                        scene._observersDrawingIntoCameraTarget.set(obs[oi], function () { return false; });
                    }
                }
            }
        }

        function disposeTargets() {
            for (var i = 0; i < 2; i++) {
                if (eyeGeomTargets[i]) { eyeGeomTargets[i].dispose(); eyeGeomTargets[i] = null; }
                if (eyeAoTargets[i]) { eyeAoTargets[i].dispose(); eyeAoTargets[i] = null; }
                if (mvGeomTargets[i]) { mvGeomTargets[i].dispose(); mvGeomTargets[i] = null; }
            }
            if (mvSsaoTarget) { mvSsaoTarget.dispose(); mvSsaoTarget = null; }
            if (mvBlurHTarget) { mvBlurHTarget.dispose(); mvBlurHTarget = null; }
            if (mvAoTarget) { mvAoTarget.dispose(); mvAoTarget = null; }
            targetWidth = targetHeight = 0;
            gbufHasCapture = false;
            aoHasCapture = false;
            activeGeomIdx = writeGeomIdx = 0;
        }

        function createMultiviewAoTarget(w, h, type, format, label) {
            var rt = engine.createRenderTargetTexture({ width: w, height: h, layers: 2 }, {
                type: type,
                format: format,
                generateMipMaps: false,
                generateDepthBuffer: false,
                generateStencilBuffer: false,
                samplingMode: BABYLON.Constants.TEXTURE_NEAREST_SAMPLINGMODE,
                label: label
            });
            if (rt && rt.texture) {
                rt.texture.isMultiview = true;
                rt.texture.is2DArray = true;
                rt.texture.depth = 2;
            }
            return rt;
        }

        function ensureEyeTargets(output) {
            var w = Math.max(1, Math.floor(output.width * aoScale));
            var h = Math.max(1, Math.floor(output.height * aoScale));
            if ((multiviewAo ? mvGeomTargets[0] : eyeGeomTargets[0]) && targetWidth === w && targetHeight === h) return;
            disposeTargets();
            targetWidth = w;
            targetHeight = h;
            var aoFormat = combinePass._textureFormat || BABYLON.Constants.TEXTUREFORMAT_RED;
            if (multiviewAo) {
                var geomType = (engine.getCaps && engine.getCaps().textureHalfFloat)
                    ? BABYLON.Constants.TEXTURETYPE_HALF_FLOAT : BABYLON.Constants.TEXTURETYPE_FLOAT;
                mvGeomTargets[0] = createMultiviewAoTarget(w, h, geomType, BABYLON.Constants.TEXTUREFORMAT_RGBA, "portalMultiviewAoGeom");
                mvGeomTargets[1] = createMultiviewAoTarget(w, h, geomType, BABYLON.Constants.TEXTUREFORMAT_RGBA, "portalMultiviewAoGeom1");
                mvSsaoTarget = createMultiviewAoTarget(w, h, BABYLON.Constants.TEXTURETYPE_UNSIGNED_BYTE, aoFormat, "portalMultiviewAoRaw");
                mvBlurHTarget = createMultiviewAoTarget(w, h, BABYLON.Constants.TEXTURETYPE_UNSIGNED_BYTE, aoFormat, "portalMultiviewAoBlurH");
                mvAoTarget = createMultiviewAoTarget(w, h, BABYLON.Constants.TEXTURETYPE_UNSIGNED_BYTE, aoFormat, "portalMultiviewAo");
                return;
            }
            for (var i = 0; i < 2; i++) {
                eyeGeomTargets[i] = engine.createRenderTargetTexture({ width: w, height: h }, {
                    type: BABYLON.Constants.TEXTURETYPE_FLOAT,
                    format: BABYLON.Constants.TEXTUREFORMAT_RGBA,
                    generateMipMaps: false,
                    generateDepthBuffer: false,
                    generateStencilBuffer: false,
                    samplingMode: BABYLON.Constants.TEXTURE_NEAREST_SAMPLINGMODE,
                    label: "portalMultiviewAoGeom_" + i
                });
                eyeAoTargets[i] = engine.createRenderTargetTexture({ width: w, height: h }, {
                    type: BABYLON.Constants.TEXTURETYPE_UNSIGNED_BYTE,
                    format: aoFormat,
                    generateMipMaps: false,
                    generateDepthBuffer: false,
                    generateStencilBuffer: false,
                    samplingMode: BABYLON.Constants.TEXTURE_NEAREST_SAMPLINGMODE,
                    label: "portalMultiviewAo_" + i
                });
            }
        }

        function runMultiviewAoPass(rt, clearColor, drawW, bindInputs, ndc, pad) {
            engine.bindFramebuffer(rt, undefined, undefined, undefined, true);
            engine.clear(clearColor, true, false, false);
            var scissored = ndc ? applyMultiviewReceiverScissor(engine, rt, ndc, pad) : false;
            try {
                engine.enableEffect(drawW);
                engine.setState(false);
                engine.setDepthBuffer(false);
                engine.setDepthWrite(false);
                engine.setAlphaMode(BABYLON.Constants.ALPHA_DISABLE);
                bindInputs(drawW.effect);
                manager._prepareBuffers();
                engine.bindBuffers(manager._vertexBuffers, manager._indexBuffer, drawW.effect);
                engine.drawElementsType(BABYLON.Constants.MATERIAL_TriangleFillMode, 0, 6);
            } finally {
                if (scissored) engine.disableScissor();
                engine.unBindFramebuffer(rt, true);
            }
        }

        function detachOriginalForDirectMultiview() {
            if (detachedOriginal) return;
            detachedOriginal = true;
            camera.detachPostProcess(original);
            if (camera.rigCameras) {
                for (var i = 0; i < camera.rigCameras.length; i++) {
                    if (typeof camera.rigCameras[i].detachPostProcess === "function") {
                        camera.rigCameras[i].detachPostProcess(original);
                    }
                }
            }
        }

        // Dynamic budget-driven effect scheduler: keep every frame below Quest 1's 100 ms
        // compositor fence window without adding +1 frame of input-to-photon latency.
        function updateDynamicSchedule(gb) {
            var nowMs = (typeof performance !== "undefined" && typeof performance.now === "function") ? performance.now() : 0;
            if (nowMs > 0) {
                if (schedLastFrameTime > 0) {
                    var frameDt = nowMs - schedLastFrameTime;
                    if (frameDt >= 8 && frameDt <= 250) {
                        if (schedEmaFrameMs <= 0) {
                            schedEmaFrameMs = frameDt;
                        } else {
                            var fAlpha = frameDt > schedEmaFrameMs ? 0.30 : 0.15;
                            schedEmaFrameMs = schedEmaFrameMs * (1 - fAlpha) + frameDt * fAlpha;
                        }
                    }
                }
                schedLastFrameTime = nowMs;
            }
            var counter = typeof engine.getGPUFrameTimeCounter === "function" ? engine.getGPUFrameTimeCounter() : null;
            if (counter && counter.count !== schedLastGpuCount && Number.isFinite(counter.current) && counter.current > 0) {
                schedLastGpuCount = counter.count;
                var gpuMs = counter.current / 1e6;
                if (gpuMs > 1 && gpuMs < 400) {
                    if (schedEmaGpuMs <= 0) {
                        schedEmaGpuMs = gpuMs;
                    } else {
                        var alpha = gpuMs > schedEmaGpuMs ? 0.35 : 0.15;
                        schedEmaGpuMs = schedEmaGpuMs * (1 - alpha) + gpuMs * alpha;
                    }
                }
            }
            var loadMs = Math.max(schedEmaGpuMs, schedEmaFrameMs * 0.78);
            var forcedTier = globalThis.__nativeArPortalAoScheduleTier;
            if (typeof forcedTier === "number" && forcedTier >= 0 && forcedTier <= 3) {
                schedTier = forcedTier | 0;
            } else if (!aoHasCapture || !gbufHasCapture) {
                schedTier = 0;
            } else {
                // Hysteresis bands around 46 / 54 / 62 ms effective load (dt ~59 / 69 / 79 ms)
                // so Pico 4 Ultra (~14-28 ms) stays at Tier 0 while Quest 1 holds 12-15+ FPS
                // both outside in full view and stepped inside the portal.
                if (schedTier === 0 && loadMs >= 46) schedTier = 1;
                else if (schedTier === 1 && loadMs < 38) schedTier = 0;
                else if (schedTier === 1 && loadMs >= 54) schedTier = 2;
                else if (schedTier === 2 && loadMs < 46) schedTier = 1;
                else if (schedTier === 2 && loadMs >= 62) schedTier = 3;
                else if (schedTier === 3 && loadMs < 54) schedTier = 2;
            }
            var cycleLen = schedTier === 0 ? 1 : (schedTier === 1 ? 2 : (schedTier === 2 ? 3 : 4));
            // Force immediate AO refresh when returning from looking away or rotating rapidly (>15 deg).
            var boundsNow = receiverBounds ? receiverBounds() : null;
            var ndcNow = boundsNow ? computeMultiviewReceiverNdcBounds(camera, boundsNow) : null;
            var offscreenNow = boundsNow !== null && ndcNow === null;
            var needImmediateRefresh = false;
            if (schedWasOffscreen && !offscreenNow) {
                needImmediateRefresh = true;
            }
            schedWasOffscreen = offscreenNow;
            schedOffscreenThisFrame = offscreenNow;
            if (!offscreenNow && !needImmediateRefresh && aoHasCapture && camera.rigCameras && camera.rigCameras.length === 2) {
                var vm = camera.rigCameras[0].getViewMatrix().m;
                var fx = vm[2], fy = vm[6], fz = vm[10];
                var flen = Math.hypot(fx, fy, fz);
                if (flen > 1e-6) {
                    var dot = (fx * aoCaptureForward[0] + fy * aoCaptureForward[1] + fz * aoCaptureForward[2]) / flen;
                    if (dot < 0.966) {
                        needImmediateRefresh = true;
                    }
                }
            }
            schedNeedImmediateRefresh = needImmediateRefresh;
            if (needImmediateRefresh && schedCycleStep !== 0) {
                schedCycleStep = 0;
            }
            var runGbufThisFrame = !offscreenNow && (!multiviewAo || schedTier === 0 || schedCycleStep === 0 || needImmediateRefresh);
            gbufRefreshedThisFrame = runGbufThisFrame;
            if (multiviewAo && gb) {
                var rttEveryFrame = BABYLON.RenderTargetTexture && BABYLON.RenderTargetTexture.REFRESHRATE_RENDER_ONEVERYFRAME !== undefined
                    ? BABYLON.RenderTargetTexture.REFRESHRATE_RENDER_ONEVERYFRAME : 1;
                var rttOnce = BABYLON.RenderTargetTexture && BABYLON.RenderTargetTexture.REFRESHRATE_RENDER_ONCE !== undefined
                    ? BABYLON.RenderTargetTexture.REFRESHRATE_RENDER_ONCE : 0;
                if (offscreenNow) {
                    gb.refreshRate = rttOnce;
                } else if (schedTier === 0) {
                    gb.refreshRate = rttEveryFrame;
                } else {
                    gb.refreshRate = rttOnce;
                    if (runGbufThisFrame && typeof gb.resetRefreshCounter === "function") {
                        gb.resetRefreshCounter();
                    }
                }
            }
            globalThis.__nativeArPortalBudget = {
                emaGpuMs: schedEmaGpuMs,
                emaFrameMs: schedEmaFrameMs,
                tier: schedTier,
                step: schedCycleStep,
                cycleLen: cycleLen,
                heavyPassThisFrame: runGbufThisFrame || (schedTier >= 1 && schedCycleStep <= 1)
            };
        }

        // Run in onBeforeRenderObservable (before _renderForCamera calls _prepareMultiviewPostProcessing
        // and without disabling Scene's deferred camera clear via onBeforeCameraRenderObservable).
        var beforeRenderObs = scene.onBeforeRenderObservable.add(function () {
            var gb = gbuffer ? gbuffer.getGBuffer() : null;
            if (!gbufMarked && gb) {
                markNonDrawingRtObservers(gb);
                if (multiviewAo && typeof gb.customRenderFunction === "function" && gbufWrapped !== gb) {
                    gbufWrapped = gb;
                    origGbufRender = gb.customRenderFunction;
                    gb.customRenderFunction = function (opaque, alphaTest, transparent, depthOnly) {
                        var rt = gb.renderTarget;
                        var scissored = false;
                        if (camera._renderingMultiview && rt && engine._currentRenderTarget === rt && receiverBounds) {
                            var gNdc = computeMultiviewReceiverNdcBounds(camera, receiverBounds());
                            scissored = applyMultiviewReceiverScissor(engine, rt, gNdc, schedTier > 0 ? 24 : 8);
                        }
                        try {
                            if (camera._renderingMultiview && rt && engine._currentRenderTarget === rt) {
                                if (depthOnly && depthOnly.length) {
                                    origGbufRender.call(this, emptySmartArray, emptySmartArray, emptySmartArray, depthOnly);
                                }
                                gbufBundleReplayer.renderOpaque(opaque, origGbufRender, this, [opaque, emptySmartArray, emptySmartArray, emptySmartArray]);
                                if ((alphaTest && alphaTest.length) || (transparent && transparent.length)) {
                                    origGbufRender.call(this, emptySmartArray, alphaTest, transparent, emptySmartArray);
                                }
                                return;
                            }
                            return origGbufRender.call(this, opaque, alphaTest, transparent, depthOnly);
                        } finally {
                            if (scissored) engine.disableScissor();
                        }
                    };
                }
                gbufMarked = true;
            }
            if (!camera._renderingMultiview) return;
            var outRtt = camera.outputRenderTarget;
            var outWrapper = outRtt && outRtt.renderTarget;
            if (!outRtt || !outRtt.isMultiview || !outWrapper) return;
            detachOriginalForDirectMultiview();
            if (globalThis.__nativeArPortalTownColorMSAA !== false && engine.getCaps().maxMSAASamples >= 4) {
                if (outWrapper._samples !== 4) {
                    outWrapper._samples = 4;
                }
            }
            updateDynamicSchedule(gb);
        });

        var rttObservable = scene._onRenderTargetsRenderedObservable || scene.onAfterRenderTargetsRenderObservable;
        var afterRttObs = rttObservable.add(function () {
            // _onRenderTargetsRenderedObservable fires both at scene-level custom RTs (where
            // _settledOutputCamera is null) and inside _renderForCamera right after camera RTs
            // (gbuffer + glow) and right before _issueRecordedCameraClear. Only run inside
            // _renderForCamera so AO runs once on fresh gbuffer data without breaking deferred clear.
            if ("_settledOutputCamera" in scene && scene._settledOutputCamera !== camera) return;
            preparedFrame = -1;
            preparedOutput = null;
            preparedNdc = null;
            preparedClearDeferred = false;
            if (scene.activeCamera !== camera || !camera._renderingMultiview || !scene.postProcessesEnabled || scene._intermediateRendering) return;
            var outRtt = camera.outputRenderTarget;
            var outWrapper = outRtt && outRtt.renderTarget;
            if (!outRtt || !outRtt.isMultiview || !outWrapper || !camera.rigCameras || camera.rigCameras.length !== 2) return;
            detachOriginalForDirectMultiview();
            if (globalThis.__nativeArPortalTownColorMSAA !== false && engine.getCaps().maxMSAASamples >= 4 && outWrapper._samples !== 4) {
                outWrapper._samples = 4;
            }
            var gbuf = gbuffer.getGBuffer();
            if (!gbuf || (!multiviewGbuffer && typeof gbuf._useEyeTarget !== "function")) return;
            preparedClearDeferred = !!scene._clearDeferred;
            ensureEyeTargets(outWrapper);
            var depthIdx = gbuffer.getTextureIndex(BABYLON.GeometryBufferRenderer.DEPTH_TEXTURE_TYPE);
            var normalIdx = gbuffer.getTextureIndex(BABYLON.GeometryBufferRenderer.NORMAL_TEXTURE_TYPE);
            var ndc = receiverBounds ? computeMultiviewReceiverNdcBounds(camera, receiverBounds()) : null;
            var savedCamera = scene._activeCamera;
            var savedDepth = engine.getDepthBuffer(), savedWrite = engine.getDepthWrite(), savedAlpha = engine.getAlphaMode();
            try {
                if (multiviewAo) {
                    if (schedOffscreenThisFrame && aoHasCapture) {
                        return;
                    }
                    eyeDepthTextures[0] = eyeDepthTextures[1] = gbuf.textures[depthIdx] && gbuf.textures[depthIdx].getInternalTexture();
                    eyeNormalTextures[0] = eyeNormalTextures[1] = gbuf.textures[normalIdx] && gbuf.textures[normalIdx].getInternalTexture();
                    if (!eyeDepthTextures[0] || !eyeNormalTextures[0] || !mvGeomTargets[0] || !mvGeomTargets[1] || !mvSsaoTarget || !mvBlurHTarget || !mvAoTarget ||
                        !mvGeomEffect.isReady() || !mvSsaoEffect.isReady() || !mvBlurHEffect.isReady() || !mvBlurVEffect.isReady()) return;
                    for (var e = 0; e < 2; e++) {
                        var rigCam = camera.rigCameras[e];
                        var p = rigCam.getProjectionMatrix();
                        eyeProjections[e].copyFrom(p);
                        eyeViewportScales[e][0] = 1 / p.m[0];
                        eyeViewportScales[e][1] = 1 / p.m[5];
                        if (gbuffer.generateNormalsInWorldSpace) {
                            rigCam.getViewMatrix().toNormalMatrix(eyeNormalMatrix);
                            var nm = eyeNormalMatrix.m;
                            eyeNormalToView[e].set([nm[0], nm[1], nm[2], nm[4], nm[5], nm[6], nm[8], nm[9], nm[10]]);
                        } else {
                            eyeNormalToView[e].set([1, 0, 0, 0, 1, 0, 0, 0, 1]);
                        }
                    }
                    if (gbufRefreshedThisFrame || !gbufHasCapture) {
                        for (var ge = 0; ge < 2; ge++) {
                            var gRig = camera.rigCameras[ge];
                            var gView = gRig.getViewMatrix();
                            gbufCaptureView[ge].copyFrom(gView);
                            gView.multiplyToRef(gRig.getProjectionMatrix(), gbufCaptureViewProj[ge]);
                            gbufCaptureProj[ge].copyFrom(eyeProjections[ge]);
                            gbufCaptureViewportScales[ge].set(eyeViewportScales[ge]);
                            gbufCaptureNormalToView[ge].set(eyeNormalToView[ge]);
                        }
                        gbufCaptureNdc = ndc;
                        gbufHasCapture = true;
                        gbufRefreshedThisFrame = true;
                    }
                    var aoPad = schedTier > 0 ? 24 : 8;
                    var aoNdc = gbufCaptureNdc || ndc;
                    var runGeomAndSsao = schedTier === 0 || schedNeedImmediateRefresh || (schedTier === 1 && schedCycleStep === 1) || (schedTier >= 2 && schedCycleStep === 1);
                    var runBlurAndCommit = schedTier === 0 || schedNeedImmediateRefresh || (schedTier === 1 && schedCycleStep === 1) || (schedTier >= 2 && schedCycleStep === 2);
                    aoRefreshedThisFrame = false;
                    if (runGeomAndSsao && gbufHasCapture) {
                        writeGeomIdx = schedTier === 0 ? activeGeomIdx : (1 - activeGeomIdx);
                        runMultiviewAoPass(mvGeomTargets[writeGeomIdx], clearZero, mvGeomDraw, function (fx) {
                            fx._bindTexture("depthSampler", eyeDepthTextures[0]);
                            fx._bindTexture("normalSampler", eyeNormalTextures[0]);
                            fx.setFloat("maxZ", pipeline.maxZ);
                            fx.setMatrix("projection0", gbufCaptureProj[0]);
                            fx.setMatrix("projection1", gbufCaptureProj[1]);
                            fx.setFloat2("viewportScale0", gbufCaptureViewportScales[0][0], gbufCaptureViewportScales[0][1]);
                            fx.setFloat2("viewportScale1", gbufCaptureViewportScales[1][0], gbufCaptureViewportScales[1][1]);
                            fx.setMatrix3x3("normalToView0", gbufCaptureNormalToView[0]);
                            fx.setMatrix3x3("normalToView1", gbufCaptureNormalToView[1]);
                        }, aoNdc, aoPad);
                        runMultiviewAoPass(mvSsaoTarget, clearOne, mvSsaoDraw, function (fx) {
                            fx._bindTexture("textureSampler", mvGeomTargets[writeGeomIdx].texture);
                            fx.setFloat("radius", pipeline.radius);
                            fx.setFloat("totalStrength", pipeline.totalStrength);
                            fx.setFloat("base", pipeline.base);
                            fx.setFloat("maxZ", pipeline.maxZ);
                            fx.setMatrix("projection0", gbufCaptureProj[0]);
                            fx.setMatrix("projection1", gbufCaptureProj[1]);
                            fx.setFloat2("viewportScale0", gbufCaptureViewportScales[0][0], gbufCaptureViewportScales[0][1]);
                            fx.setFloat2("viewportScale1", gbufCaptureViewportScales[1][0], gbufCaptureViewportScales[1][1]);
                        }, aoNdc, aoPad);
                    }
                    if (runBlurAndCommit && gbufHasCapture) {
                        runMultiviewAoPass(mvBlurHTarget, clearOne, mvBlurHDraw, function (fx) {
                            fx._bindTexture("textureSampler", mvSsaoTarget.texture);
                            fx._bindTexture("depthSampler", mvGeomTargets[writeGeomIdx].texture);
                            fx.setMatrix("projection0", gbufCaptureProj[0]);
                            fx.setMatrix("projection1", gbufCaptureProj[1]);
                            fx.setFloat2("viewportScale0", gbufCaptureViewportScales[0][0], gbufCaptureViewportScales[0][1]);
                            fx.setFloat2("viewportScale1", gbufCaptureViewportScales[1][0], gbufCaptureViewportScales[1][1]);
                        }, aoNdc, aoPad);
                        runMultiviewAoPass(mvAoTarget, clearOne, mvBlurVDraw, function (fx) {
                            fx._bindTexture("textureSampler", mvBlurHTarget.texture);
                            fx._bindTexture("depthSampler", mvGeomTargets[writeGeomIdx].texture);
                            fx.setMatrix("projection0", gbufCaptureProj[0]);
                            fx.setMatrix("projection1", gbufCaptureProj[1]);
                            fx.setFloat2("viewportScale0", gbufCaptureViewportScales[0][0], gbufCaptureViewportScales[0][1]);
                            fx.setFloat2("viewportScale1", gbufCaptureViewportScales[1][0], gbufCaptureViewportScales[1][1]);
                        }, aoNdc, aoPad);
                        activeGeomIdx = writeGeomIdx;
                        aoCaptureView[0].copyFrom(gbufCaptureView[0]);
                        aoCaptureView[1].copyFrom(gbufCaptureView[1]);
                        aoCaptureViewProj[0].copyFrom(gbufCaptureViewProj[0]);
                        aoCaptureViewProj[1].copyFrom(gbufCaptureViewProj[1]);
                        var fvm = camera.rigCameras[0].getViewMatrix().m;
                        var fLen = Math.hypot(fvm[2], fvm[6], fvm[10]) || 1;
                        aoCaptureForward[0] = fvm[2] / fLen;
                        aoCaptureForward[1] = fvm[6] / fLen;
                        aoCaptureForward[2] = fvm[10] / fLen;
                        aoHasCapture = true;
                        aoRefreshedThisFrame = gbufRefreshedThisFrame;
                    }
                    // Advance dynamic stagger step after completing this frame's AO slice.
                    var cycleLenNow = schedTier === 0 ? 1 : (schedTier === 1 ? 2 : (schedTier === 2 ? 3 : 4));
                    schedCycleStep = (schedCycleStep + 1) % cycleLenNow;
                } else {
                    for (var eye = 0; eye < 2; eye++) {
                        var eyeCam = camera.rigCameras[eye];
                        scene._activeCamera = eyeCam;
                        scene.updateTransformMatrix();
                        gbuf._useEyeTarget(eye);
                        var eyeRt = typeof gbuf._getEyeTarget === "function" ? gbuf._getEyeTarget(eye) : null;
                        eyeDepthTextures[eye] = (eyeRt && eyeRt.textures && eyeRt.textures[depthIdx]) || (gbuf.textures[depthIdx] && gbuf.textures[depthIdx].getInternalTexture());
                        eyeNormalTextures[eye] = (eyeRt && eyeRt.textures && eyeRt.textures[normalIdx]) || (gbuf.textures[normalIdx] && gbuf.textures[normalIdx].getInternalTexture());
                        var proj = eyeCam.getProjectionMatrix();
                        eyeProjections[eye].copyFrom(proj);
                        eyeViewportScales[eye][0] = 1 / proj.m[0];
                        eyeViewportScales[eye][1] = 1 / proj.m[5];
                        ssao._forcedOutputTexture = eyeGeomTargets[eye];
                        combinePass._forcedOutputTexture = eyeAoTargets[eye];
                        manager.directRender(chain, outWrapper, true, 0, 0, false, chain.length - 1);
                    }
                }
                preparedFrame = scene.getFrameId();
                preparedOutput = outWrapper;
                preparedNdc = ndc;
            } finally {
                ssao._forcedOutputTexture = null;
                combinePass._forcedOutputTexture = null;
                if (multiviewGbuffer) {
                    if (setCurrentEyeLayer) setCurrentEyeLayer(0);
                } else {
                    gbuf._useEyeTarget(0);
                    scene._activeCamera = savedCamera;
                    scene.updateTransformMatrix();
                }
                engine.setAlphaMode(savedAlpha, true);
                engine.setDepthBuffer(savedDepth);
                engine.setDepthWrite(savedWrite);
                // Rebind camera's multiview output target (before deferred clear issues) so the main scene pass opens with LoadOp.Clear.
                scene._bindFrameBuffer(camera, false);
            }
        });

        var group = scene._renderingManager.getRenderingGroup(1);
        var before = group.onBeforeTransparentRendering;
        var wrapGroupSubMeshes = function (prop) {
            var orig = group && typeof group[prop] === "function" ? group[prop] : null;
            if (!orig) return null;
            var isOpaque = prop === "_renderOpaque";
            var wrapped = function (subMeshes) {
                var bounded = false;
                var inMainPass = preparedFrame === scene.getFrameId() && scene.activeCamera === camera && preparedOutput && engine._currentRenderTarget === preparedOutput;
                if (inMainPass && preparedNdc) {
                    bounded = applyMultiviewReceiverScissor(engine, preparedOutput, preparedNdc, 4);
                }
                try {
                    if (isOpaque && inMainPass && multiviewAo) {
                        return colorBundleReplayer.renderOpaque(subMeshes, orig, this, [subMeshes]);
                    }
                    return orig.call(this, subMeshes);
                } finally {
                    if (bounded) engine.disableScissor();
                }
            };
            group[prop] = wrapped;
            return { prop: prop, orig: orig, wrapped: wrapped };
        };
        var wrappedGroupFns = [wrapGroupSubMeshes("_renderOpaque"), wrapGroupSubMeshes("_renderAlphaTest"), wrapGroupSubMeshes("_renderTransparent")].filter(Boolean);
        var apply = function () {
            if (before) before.call(this);
            var frameId = scene.getFrameId();
            if (preparedFrame !== frameId || aoAppliedFrame === frameId || scene.activeCamera !== camera || !preparedOutput || engine._currentRenderTarget !== preparedOutput) return;
            aoAppliedFrame = frameId;
            if (!effect || !effect.isReady() || !eyeDepthTextures[0] || !eyeNormalTextures[0]) return;
            if (multiviewAo) {
                if (!aoHasCapture || !mvAoTarget || !mvGeomTargets[activeGeomIdx]) return;
            } else if (!eyeAoTargets[0] || !eyeAoTargets[1] || !eyeGeomTargets[0] || !eyeGeomTargets[1] || !eyeDepthTextures[1] || !eyeNormalTextures[1]) {
                return;
            }
            var depth = engine.getDepthBuffer(), write = engine.getDepthWrite(), alpha = engine.getAlphaMode();
            var depthFunc = typeof engine.getDepthFunction === "function" ? engine.getDepthFunction() : null;
            var useEarlyZ = depthFunc !== null && typeof engine.setDepthFunction === "function";
            var reverseDepth = !!engine.useReverseDepthBuffer;
            var bounded = applyMultiviewReceiverScissor(engine, preparedOutput, preparedNdc, 4);
            try {
                engine.enableEffect(drawWrapper);
                engine.setState(false);
                if (useEarlyZ) {
                    engine.setDepthBuffer(true);
                    engine.setDepthWrite(false);
                    engine.setDepthFunction(reverseDepth ? BABYLON.Constants.LESS : BABYLON.Constants.GREATER);
                    effect.setFloat("quadZ", reverseDepth ? 0.0 : 1.0);
                } else {
                    engine.setDepthBuffer(false);
                    engine.setDepthWrite(false);
                    effect.setFloat("quadZ", 0.0);
                }
                engine.setAlphaMode(BABYLON.Constants.ALPHA_MULTIPLY);
                if (multiviewAo) {
                    effect._bindTexture("aoSampler", mvAoTarget.texture);
                    effect._bindTexture("geometrySampler", mvGeomTargets[activeGeomIdx].texture);
                    effect._bindTexture("depthSampler", eyeDepthTextures[0]);
                    effect._bindTexture("normalSampler", eyeNormalTextures[0]);
                    var needAoReproj = !aoRefreshedThisFrame && (
                        viewMatrixChanged(camera.rigCameras[0].getViewMatrix(), aoCaptureView[0]) ||
                        viewMatrixChanged(camera.rigCameras[1].getViewMatrix(), aoCaptureView[1]));
                    var needGbufReproj = !gbufRefreshedThisFrame && (
                        viewMatrixChanged(camera.rigCameras[0].getViewMatrix(), gbufCaptureView[0]) ||
                        viewMatrixChanged(camera.rigCameras[1].getViewMatrix(), gbufCaptureView[1]));
                    if (needAoReproj || needGbufReproj) {
                        for (var re = 0; re < 2; re++) {
                            camera.rigCameras[re].getViewMatrix().invertToRef(currViewInv);
                            if (needAoReproj) currViewInv.multiplyToRef(aoCaptureViewProj[re], aoReprojectMatrices[re]);
                            if (needGbufReproj) currViewInv.multiplyToRef(gbufCaptureViewProj[re], gbufReprojectMatrices[re]);
                        }
                    }
                    effect.setMatrix("aoReproject0", aoReprojectMatrices[0]);
                    effect.setMatrix("aoReproject1", aoReprojectMatrices[1]);
                    effect.setFloat("aoReprojectValid", needAoReproj ? 1.0 : 0.0);
                    effect.setMatrix("gbufReproject0", gbufReprojectMatrices[0]);
                    effect.setMatrix("gbufReproject1", gbufReprojectMatrices[1]);
                    effect.setFloat("gbufReprojectValid", needGbufReproj ? 1.0 : 0.0);
                    effect.setFloat("aoDepthSign", scene.useRightHandedSystem ? -1.0 : 1.0);
                } else {
                    effect._bindTexture("aoSampler0", eyeAoTargets[0].texture);
                    effect._bindTexture("aoSampler1", eyeAoTargets[1].texture);
                    effect._bindTexture("geometrySampler0", eyeGeomTargets[0].texture);
                    effect._bindTexture("geometrySampler1", eyeGeomTargets[1].texture);
                    effect._bindTexture("depthSampler0", eyeDepthTextures[0]);
                    effect._bindTexture("depthSampler1", eyeDepthTextures[1]);
                    effect._bindTexture("normalSampler0", eyeNormalTextures[0]);
                    effect._bindTexture("normalSampler1", eyeNormalTextures[1]);
                }
                effect.setFloat("maxZ", pipeline.maxZ);
                var config = scene.imageProcessingConfiguration;
                effect.setFloat("portalSourceInGammaSpace", !(config && config.isEnabled && config.applyByPostProcess) ? 1 : 0);
                effect.setMatrix("projection0", eyeProjections[0]);
                effect.setMatrix("projection1", eyeProjections[1]);
                effect.setFloat2("viewportScale0", eyeViewportScales[0][0], eyeViewportScales[0][1]);
                effect.setFloat2("viewportScale1", eyeViewportScales[1][0], eyeViewportScales[1][1]);
                manager._prepareBuffers();
                engine.bindBuffers(manager._vertexBuffers, manager._indexBuffer, effect);
                engine.drawElementsType(BABYLON.Constants.MATERIAL_TriangleFillMode, 0, 6);
            } finally {
                if (bounded) engine.disableScissor();
                if (useEarlyZ) engine.setDepthFunction(depthFunc);
                engine.setAlphaMode(alpha, true);
                engine.setDepthBuffer(depth);
                engine.setDepthWrite(write);
            }
        };
        group.onBeforeTransparentRendering = apply;

        var afterCameraObs = scene.onAfterCameraRenderObservable.add(function (cam) {
            if (cam !== camera || !preparedOutput || preparedOutput.samples <= 1) return;
            var target = preparedOutput;
            preparedOutput = null;
            if (engine._currentRenderTarget === target) {
                engine.unBindFramebuffer(target, true);
            }
            var discarded = false;
            if (typeof engine._renderEncoder?._discardResolvedMSAA === "function") {
                var colorHw = target.texture && target.texture._hardwareTexture;
                var depthHw = target._depthStencilTexture && target._depthStencilTexture._hardwareTexture;
                var msaa = colorHw && (typeof colorHw._getExistingMSAATexture === "function" ? colorHw._getExistingMSAATexture(0) : colorHw.getMSAATexture(target.samples, 0, 2));
                var z = depthHw && (typeof depthHw._getExistingMSAATexture === "function" ? depthHw._getExistingMSAATexture(0) : depthHw.getMSAATexture(target.samples, 0, 2));
                if (msaa && z && colorHw.underlyingResource) {
                    discarded = !!engine._renderEncoder._discardResolvedMSAA(msaa, z, colorHw.underlyingResource);
                }
            }
            if (!directDiagLogged && typeof status === "function") {
                directDiagLogged = true;
                var countPPs = function (c) { return c && c._postProcesses ? c._postProcesses.filter(Boolean).length : 0; };
                var rig = camera.rigCameras || [];
                var reason = "";
                if (!preparedClearDeferred) {
                    var mayDraw = function (o) { return typeof scene._mayDrawIntoCameraTarget === "function" && o ? scene._mayDrawIntoCameraTarget(o) : "?"; };
                    var gb = gbuffer && gbuffer.getGBuffer();
                    reason = ":why=" +
                        "snap=" + !!engine.snapshotRendering +
                        ",rtEn=" + !!scene.renderTargetsEnabled +
                        ",curFb=" + !!scene._useCurrentFrameBuffer +
                        ",mayWait=" + (typeof scene._cameraClearMayWait === "function" ? scene._cameraClearMayWait(camera) : "?") +
                        ",xform=" + (typeof scene._transformObserversMayDrawIntoCameraTarget === "function" ? scene._transformObserversMayDrawIntoCameraTarget(camera) : "?") +
                        ",bCam=" + mayDraw(scene.onBeforeCameraRenderObservable) +
                        ",bAct=" + mayDraw(scene.onBeforeActiveMeshesEvaluationObservable) +
                        ",aAct=" + mayDraw(scene.onAfterActiveMeshesEvaluationObservable) +
                        ",part=" + (typeof scene._particlesObserversMayDraw === "function" ? scene._particlesObserversMayDraw() : "?") +
                        ",bRtt=" + mayDraw(scene.onBeforeRenderTargetsRenderObservable) +
                        ",node=" + (typeof scene._nodeObserversMayDraw === "function" ? scene._nodeObserversMayDraw() : "?") +
                        ",gb=" + (gb && typeof scene._renderTargetMayDrawIntoCameraTarget === "function" ? scene._renderTargetMayDrawIntoCameraTarget(camera, gb) : "?") +
                        ",rec=" + !!scene._cameraClearRecorded;
                }
                status("native-xr-portal:multiview-direct=1:clearDeferred=" + preparedClearDeferred +
                    ":samples=" + target.samples +
                    ":eyePPs=" + countPPs(camera) + "/" + countPPs(rig[0]) + "/" + countPPs(rig[1]) +
                    ":discard=" + discarded + ":gbufMv=" + (multiviewGbuffer ? "1" : "0") +
                    ":aoMv=" + (multiviewAo ? "1" : "0") + reason);
            }
        });

        scene.onDisposeObservable.addOnce(function () {
            scene.onBeforeRenderObservable.remove(beforeRenderObs);
            rttObservable.remove(afterRttObs);
            scene.onAfterCameraRenderObservable.remove(afterCameraObs);
            if (group.onBeforeTransparentRendering === apply) group.onBeforeTransparentRendering = before;
            for (var wi = 0; wi < wrappedGroupFns.length; wi++) {
                var wEntry = wrappedGroupFns[wi];
                if (group[wEntry.prop] === wEntry.wrapped) group[wEntry.prop] = wEntry.orig;
            }
            if (gbufWrapped && origGbufRender) gbufWrapped.customRenderFunction = origGbufRender;
            disposeTargets();
            if (effect && typeof effect.dispose === "function") effect.dispose();
            if (mvGeomEffect && typeof mvGeomEffect.dispose === "function") mvGeomEffect.dispose();
            if (mvSsaoEffect && typeof mvSsaoEffect.dispose === "function") mvSsaoEffect.dispose();
            if (mvBlurHEffect && typeof mvBlurHEffect.dispose === "function") mvBlurHEffect.dispose();
            if (mvBlurVEffect && typeof mvBlurVEffect.dispose === "function") mvBlurVEffect.dispose();
        });
    }
})();
