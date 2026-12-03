// Opt-in two-eye portal diagnostic. Load after the cosine GT-VBAO prelude.
// Each vertical blur writes (visibility, view depth, octahedral world normal)
// directly into its own history. The existing combine samples visibility in red.
(() => {
    const store = BABYLON.ShaderStore.ShadersStoreWGSL;
    const sig = "fragmentOutputs.color = vec4f(result, result, result, 1.0);";
    const defs = "#ifdef BLUR\n";
    // Keep the four-tap reprojection separately selectable for matched device runs.
    const fourTap = globalThis.__nativeArPortalBilinearHistory === true;
    let installedKernel;
    function installKernel() {
        let kernel = store.ssao2PixelShader;
        if (kernel === installedKernel) return;
        if (kernel.split(sig).length !== 2 || kernel.split(defs).length !== 2) throw Error("Unexpected blur kernel");
        kernel = kernel
            .replace(
                defs,
                defs +
                    `
#ifndef BLUR_H
var portalPrevSamplerSampler: sampler;
var portalPrevSampler: texture_2d<f32>;
uniform portalReproject: mat4x4f;
uniform portalWorldFromView: mat4x4f;
uniform portalHistoryValid: f32;
fn octEncode(n: vec3f) -> vec2f {
    let u=n.xy / max(1e-6, abs(n.x)+abs(n.y)+abs(n.z));
    return select(u,(1.0-abs(u.yx))*select(vec2f(-1.0),vec2f(1.0),u>=vec2f(0.0)),n.z<0.0);
}
fn octDecode(u: vec2f) -> vec3f {
    let v=vec3f(u,1.0-abs(u.x)-abs(u.y));
    let t=max(-v.z,0.0);
    return normalize(vec3f(v.xy+select(vec2f(t),vec2f(-t),v.xy>=vec2f(0.0)),v.z));
}
fn portalHistory(uv: vec2f, size: vec2f, depth: f32, normal: vec3f, current: f32) -> f32 {
    ${fourTap ? `
    let pos = uv * size - 0.5;
    let base = vec2i(floor(pos));
    let f = fract(pos);
    var delta = 0.0;
    for (var i = 0; i < 4; i++) {
        let corner = vec2i(i & 1, i >> 1);
        let pixel = base + corner;
        if (all(pixel >= vec2i(0)) && all(pixel < vec2i(size))) {
            let old = textureLoad(portalPrevSampler, pixel, 0);
            if (old.y > 0.0 && abs(old.y - depth) < max(0.02, 0.007 * depth) && dot(normal, octDecode(old.zw)) > 0.94) {
                let w = mix(1.0 - f, f, vec2f(corner));
                delta += w.x * w.y * clamp(old.x - current, -0.18, 0.18);
            }
        }
    }
    // Invalid taps contribute the current pixel, not a renormalized distant survivor.
    return current + 0.8 * delta;` : `
    let old = textureLoad(portalPrevSampler, vec2i(uv * size), 0);
    if (old.y > 0.0 && abs(old.y - depth) < max(0.02, 0.007 * depth) && dot(normal, octDecode(old.zw)) > 0.94) {
        return mix(current, clamp(old.x, current - 0.18, current + 0.18), 0.8);
    }
    return current;`}
}
#endif
`,
            )
            .replace(
                sig,
                `
#ifdef BLUR_H
    ${sig}
#else
    let surf=textureLoad(depthSampler,centerPixel,0);
    let depthValue=abs(surf.a);
    var oct=vec2f(0.0);
    if (depthValue>0.0 && dot(surf.xyz,surf.xyz)>0.5) {
        let n=normalize((uniforms.portalWorldFromView*vec4f(surf.xyz,0.0)).xyz);
        oct=octEncode(n);
        let p=portalViewPosition((vec2f(centerPixel)+0.5)/size,depthValue,sign(surf.a));
        let clip=uniforms.portalReproject*vec4f(p,1.0);
        let uv=clip.xy/max(clip.w,1e-6)*0.5+0.5;
        if(uniforms.portalHistoryValid>0.5 && clip.w>0.0 && all(uv>=vec2f(0.0)) && all(uv<vec2f(1.0))) {
            result=portalHistory(uv,size,clip.w,n,result);
        }
    }
    fragmentOutputs.color=vec4f(result,depthValue,oct);
#endif`,
            );
        installedKernel = store.ssao2PixelShader = kernel;
    }
    installKernel();
    // Adapter negotiation may replace the half-precision kernel with the full-precision one.
    const configure = globalThis.__nativePlaygroundConfigureEngine;
    globalThis.__nativePlaygroundConfigureEngine = function (engine) {
        configure?.(engine);
        installKernel();
    };
    const prev = globalThis.__nativeArPortalStartProfile;
    globalThis.__nativeArPortalStartProfile = (scene, status) => {
        prev?.(scene, status);
        scene.onBeforeRenderObservable.addOnce(() => {
            if (store.ssao2PixelShader !== installedKernel) throw Error("Regenerated temporal shader");
            const e = scene.getEngine(),
                c = BABYLON.Constants,
                eyes = scene.activeCamera.rigCameras;
            const p = scene.postProcessRenderPipelineManager.supportedPipelines.find((x) => x.name === "native-xr-portal-ssao2");
            const blur = p._blurVPostProcess,
                combine = p._ssaoCombinePostProcess,
                slots = new Map();
            let state = null;
            function reset(s) {
                for (const target of s.targets) target.dispose();
            }
            blur.onActivateObservable.add((camera) => {
                if (!eyes.includes(camera)) throw Error("Temporal AO needs the actual XR eye");
                const width = blur.width,
                    height = blur.height;
                let s = slots.get(camera);
                if (!s || s.w !== width || s.h !== height) {
                    s = {
                        w: width,
                        h: height,
                        read: 0,
                        valid: false,
                        targets: [],
                        current: BABYLON.Matrix.Identity(),
                        prev: BABYLON.Matrix.Identity(),
                        inv: BABYLON.Matrix.Identity(),
                        reproject: BABYLON.Matrix.Identity(),
                    };
                    try {
                        for (let i = 0; i < 2; i++)
                            s.targets.push(
                                e.createRenderTargetTexture(
                                    { width, height },
                                    {
                                        type: c.TEXTURETYPE_HALF_FLOAT,
                                        format: c.TEXTUREFORMAT_RGBA,
                                        generateMipMaps: false,
                                        generateDepthBuffer: false,
                                        generateStencilBuffer: false,
                                        samplingMode: c.TEXTURE_NEAREST_SAMPLINGMODE,
                                        samples: 1,
                                    },
                                ),
                            );
                    } catch (error) {
                        reset(s);
                        throw error;
                    }
                    if (slots.has(camera)) reset(slots.get(camera));
                    slots.set(camera, s);
                    status("temporal-eye:" + eyes.indexOf(camera) + ":" + width + "x" + height);
                }
                combine.inputTexture = s.targets[1 - s.read];
                const view = camera.getViewMatrix();
                view.invertToRef(s.inv);
                s.inv.multiplyToRef(s.prev, s.reproject);
                view.multiplyToRef(camera.getProjectionMatrix(), s.current);
                state = s;
            });
            blur.onBeforeRenderObservable.add((effect) => {
                if (!state) throw Error("Missing temporal eye");
                e._bindTexture(0, state.targets[state.read].texture, "portalPrevSampler");
                effect.setMatrix("portalReproject", state.reproject);
                effect.setMatrix("portalWorldFromView", state.inv);
                effect.setFloat("portalHistoryValid", state.valid ? 1 : 0);
            });
            // If the blur was not ready, never use its unwritten destination as next frame's history.
            blur.onAfterRenderObservable.add(() => {
                if (state) {
                    state.read = 1 - state.read;
                    state.prev.copyFrom(state.current);
                    state.valid = true;
                }
            });
            scene.onDisposeObservable.addOnce(() => {
                combine.restoreDefaultInputTexture();
                slots.forEach(reset);
                slots.clear();
            });
        });
    };
})();
