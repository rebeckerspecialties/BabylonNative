globalThis.__babylonUseWebGPU = true;
// WebGPUEngine filters its requested features against the selected adapter before requesting the device.
globalThis.__nativePlaygroundRequiredFeatures = Array.from(new Set([...(globalThis.__nativePlaygroundRequiredFeatures || []), "texture-compression-astc"]));

function setNativeArPortalDefault(name, value) {
    if (typeof globalThis[name] === "undefined") {
        globalThis[name] = value;
    }
}

const PortalParticleLimit = 64;
function portalParticleDefinition(definition, engine, standardBlend) {
    if (definition.texture?.name !== "native_xr_portal_particle_flare.png") return definition;
    const ext = engine.isWebGPU && engine.getCaps().astc ? "ktx" : "png";
    // Camera composition needs alpha coverage. Additive blending preserved zero destination alpha.
    const live = Math.min(definition.capacity, definition.emitRate * definition.maxLifeTime);
    // Halfway in optical density between the faint low-count effect and full compensation.
    const density = (1 + Math.max(1, live / PortalParticleLimit)) / 2;
    const coverage = ([r, g, b, a]) => [r, g, b, 1 - (1 - a) ** density];
    const stops = definition.colorGradients.map(stop => ({ ...stop, color1: coverage(stop.color1),
        ...(stop.color2 ? { color2: coverage(stop.color2) } : {}) }));
    // The authored gradients ended at full opacity and maximum size. Keep their
    // color trajectory, but fade the last third in the existing gradient LUT.
    const last = stops.pop(), prior = stops[stops.length - 1], t = 2 / 3;
    const shoulder = { gradient: prior.gradient + t * (last.gradient - prior.gradient) };
    for (const key of ["color1", "color2"]) {
        if (!last[key]) continue;
        const from = prior[key] || prior.color1;
        shoulder[key] = from.map((v, i) => v + (last[key][i] - v) * t);
        last[key][3] = 0;
    }
    stops.push(shoulder, last);
    return { ...definition, texture: { ...definition.texture, name: "native_xr_portal_particle_coverage." + ext, hasAlpha: true },
        // The lintel also serves as the tracked marker; keep live particles with its pose.
        isLocal: definition.emitterId === "pilar3" || definition.isLocal,
        colorGradients: stops,
        sizeGradients: [...definition.sizeGradients, { gradient: 1, factor1: 0, factor2: 0 }],
        blendMode: standardBlend, minEmitPower: 0.12, maxEmitPower: 0.35 };
}

setNativeArPortalDefault("__nativeArPortalDebugDisableOccluders", false);
setNativeArPortalDefault("__nativeArPortalDebugBrightHillValley", false);
setNativeArPortalDefault("__nativeArPortalUseGpuParticles", true);
setNativeArPortalDefault("__nativeArPortalUseWebGPUFastPath", false);
setNativeArPortalDefault("__nativeArPortalUseSceneStaticFastPath", false);
setNativeArPortalDefault("__nativeArPortalFreezeMaterials", true);
setNativeArPortalDefault("__nativeArPortalLogMeshDiagnostics", false);
setNativeArPortalDefault("__nativeArPortalUseOfficialCrossingTest", true);
setNativeArPortalDefault("__nativeArPortalEnablePlaneDetection", true);
setNativeArPortalDefault("__nativeArPortalAllowFallbackPlacement", false);
setNativeArPortalDefault("__nativeArPortalAllowEstimatedPointPlacement", false);
setNativeArPortalDefault("__nativeArPortalUseAnchors", true);
setNativeArPortalDefault("__nativeArPortalApplyAnchorUpdates", false);
setNativeArPortalDefault("__nativeArPortalMarkerSettleFrames", 24);
setNativeArPortalDefault("__nativeArPortalMarkerSettleDistanceMeters", 0.018);
setNativeArPortalDefault("__nativeArPortalInvertOccluderSide", false);
setNativeArPortalDefault("__nativeArPortalUseRealtimeLighting", true);
setNativeArPortalDefault("__nativeArPortalUseImportedPunctualLights", false);
setNativeArPortalDefault("__nativeArPortalUseDirectionalFillLight", false);
setNativeArPortalDefault("__nativeArPortalUseSceneReflectionProbe", true);
setNativeArPortalDefault("__nativeArPortalUseEnvironmentReflectionOverride", true);
setNativeArPortalDefault("__nativeArPortalReflectionProbeSize", globalThis.__questPortalNative2x ? 64 : 128);
setNativeArPortalDefault("__nativeArPortalReflectionProbeHz", globalThis.__questPortalNative2x ? 0.5 : 1.0);
setNativeArPortalDefault("__nativeArPortalUseSSAO2", true);
setNativeArPortalDefault("__nativeArPortalUseIblShadows", false);
setNativeArPortalDefault("__nativeArPortalForceNonXrStress", false);
setNativeArPortalDefault("__nativeArPortalSSAOScale", 0.30);
setNativeArPortalDefault("__nativeArPortalSSAOBlurScale", 0.45);
setNativeArPortalDefault("__nativeArPortalSSAOStrength", 0.42);
setNativeArPortalDefault("__nativeArPortalSSAORadius", 0.85);
// SSAO2 adds base to the final visibility factor; a base above strength cancels all AO.
setNativeArPortalDefault("__nativeArPortalSSAOBase", 0);
setNativeArPortalDefault("__nativeArPortalSSAOSamples", 8);
setNativeArPortalDefault("__nativeArPortalIblShadowScale", 0.22);
setNativeArPortalDefault("__nativeArPortalIblShadowResolutionExp", 3);
setNativeArPortalDefault("__nativeArPortalIblShadowMaxCasters", 24);
setNativeArPortalDefault("__nativeArPortalIblShadowScreenSpace", false);
setNativeArPortalDefault("__nativeArPortalExitDelayMs", 70000);

// Plane hit tests may include an infinite extension. Auto-placement must remain
// inside the observed floor polygon, with only a small edge-noise allowance.
// Intersect WebXR's -Z target ray with local-floor, then map the result to scene space.
function portalReferenceFloorPoint(aim, floor, rightHanded, useViewerHeading, out) {
    if (!aim || !floor || aim.emulatedPosition || floor.emulatedPosition) return null;
    var ray = aim.transform.matrix;
    var distance = ray[13] / ray[9];
    if (!(ray[9] > 0 && distance >= 0.35 && distance <= 6)) {
        // A level viewer has no ray/floor intersection. Use its horizontal
        // heading on the runtime's calibrated floor, never a guessed eye height.
        if (!useViewerHeading || Math.abs(ray[9]) > 0.25 || !(ray[13] > 0)) return null;
        distance = 1.8 / Math.hypot(ray[8], ray[10]);
    }
    var x = ray[12] - ray[8] * distance, z = ray[14] - ray[10] * distance;
    var m = floor.transform.matrix;
    var rx = x * m[0] + z * m[8] + m[12];
    var ry = x * m[1] + z * m[9] + m[13];
    var rz = x * m[2] + z * m[10] + m[14];
    if (!rightHanded) rz = -rz;
    if (!Number.isFinite(rx) || !Number.isFinite(ry) || !Number.isFinite(rz)) return null;
    if (out) return out.set(rx, ry, rz);
    return new BABYLON.Vector3(rx, ry, rz);
}

function portalTrackedFloorPoint(frame, ray, floor, space, rightHanded, floorSnapshot, useViewerHeading, out) {
    var origin = frame.getPose(floor, space);
    if (!origin || origin.emulatedPosition) return null;
    // Some native XR frame adapters reuse one pose for every getPose call.
    floorSnapshot.transform.matrix.set(origin.transform.matrix);
    return portalReferenceFloorPoint(frame.getPose(ray, floor), floorSnapshot, rightHanded, useViewerHeading, out);
}

// A held aim can jitter, but slow continuous motion must not count as settling.
function updatePortalFloorAim(state, source, point, now, floorId) {
    if (!point) {
        state.source = null;
        return false;
    }
    if (source !== state.source || floorId !== state.floorId || now <= state.last || now - state.last > 100 ||
        BABYLON.Vector3.DistanceSquared(point, state.origin) > 0.03 * 0.03) {
        state.source = source;
        state.floorId = floorId;
        state.origin.copyFrom(point);
        state.since = now;
    }
    state.last = now;
    return now - state.since >= 350;
}

async function preferPortalArFrameRate(session, reportStatus) {
    if (session.frameRate === 60 || !session.supportedFrameRates || !session.supportedFrameRates.includes(60) ||
        typeof session.updateTargetFrameRate !== "function") return;
    try {
        await session.updateTargetFrameRate(60);
    } catch (error) {
        reportStatus("native-xr-portal:frame-rate-request-failed:" + error);
    }
}

function portalFloorAimMode(features) {
    if (!features) return null;
    if (features.includes("plane-detection")) return features.includes("hit-test") ? null : "detected";
    return features.includes("local-floor") ? "reference" : null;
}

// The calibrated-floor reticle covers only a few pixels. Draw its soft edge
// in floor space instead of blurring and compositing two full eye targets.
function createPortalFloorHalo(marker, radius, tube, color) {
    var scene = marker.getScene();
    var mesh = new BABYLON.Mesh("floor marker halo", scene);
    var data = new BABYLON.VertexData();
    var positions = [], normals = [], colors = [], indices = [];
    var segments = 32;
    var offsets = [-3, -2, -1, 0, 1, 1.65, 2.3, 3.3];
    var opacity = [0, 0.30, 0.69, 0.93, 0.69, 0.42, 0.22, 0];
    for (var j = 0; j < offsets.length; j++) {
        var r = Math.max(0, radius + tube * offsets[j]);
        for (var i = 0; i < segments; i++) {
            var a = i * (2 * Math.PI / segments);
            positions.push(r * Math.cos(a), 0, r * Math.sin(a));
            normals.push(0, 1, 0);
            colors.push(1, 1, 1, opacity[j]);
            if (j > 0) {
                var b = (j - 1) * segments + i, c = (j - 1) * segments + (i + 1) % segments;
                indices.push(b, c, b + segments, c, c + segments, b + segments);
            }
        }
    }
    data.positions = positions;
    data.colors = colors;
    data.normals = normals;
    data.indices = indices;
    data.applyToMesh(mesh);
    var material = new BABYLON.StandardMaterial("floor marker halo", scene);
    material.emissiveColor = color;
    material.diffuseColor = BABYLON.Color3.Black();
    material.disableLighting = true;
    material.backFaceCulling = false;
    material.disableDepthWrite = true;
    mesh.material = material;
    mesh.parent = marker;
    mesh.hasVertexAlpha = true;
    mesh.isPickable = false;
    mesh.isVisible = marker.isVisible;
    return mesh;
}

function createPortalEncodedBitmapDecoder(nativeDecode, legacyDecode) {
    return async function (source, mimeType) {
        var isBlob = source && typeof source.arrayBuffer === "function";
        if (!isBlob && !(source instanceof ArrayBuffer || ArrayBuffer.isView(source))) {
            throw new TypeError("Expected encoded image bytes or a Blob.");
        }
        if (nativeDecode && (isBlob || typeof Blob === "function")) {
            return nativeDecode(isBlob ? source : new Blob([source], { type: mimeType || "" }));
        }
        return legacyDecode(isBlob ? await source.arrayBuffer() : source, isBlob ? source.type : mimeType);
    };
}

function overlapPortalStereoEyes(scene, xrCamera) {
    var engine = scene.getEngine();
    if (!engine.isWebGPU || !xrCamera.skipUnusedParentFramebufferClear) return;
    var submittedFrame = -1;
    scene.onAfterCameraRenderObservable.add(function (camera) {
        var eyes = xrCamera.rigCameras;
        if (engine.snapshotRendering || eyes.length !== 2 || camera !== eyes[0] || camera === eyes[1] ||
            !camera.outputRenderTarget || !eyes[1].outputRenderTarget) return;
        var frame = scene.getFrameId();
        if (frame === submittedFrame) return;
        submittedFrame = frame;
        // Start executing the completed eye while encoding its peer. OpenXR still releases both together.
        engine.flushFramebuffer();
    });
}

function createPortalWorldScheduler(scene, load, onError) {
    var scheduled = false;
    return function () {
        if (scheduled || scene.isDisposed) return;
        scheduled = true;
        scene.onAfterRenderObservable.addOnce(function () {
            setTimeout(function () {
                if (!scene.isDisposed) load().catch(onError);
            }, 0);
        });
    };
}

// Warm only the private town-color target. A missing variant still uses Babylon's normal draw path.
function preparePortalColorPipelines(scene, meshes, originalColor, placed, reportError) {
    var engine = scene.getEngine();
    if (!originalColor || typeof engine.createRenderPipelineAsync !== "function") return;
    var meshIndex = 0, subIndex = 0;
    var observer = scene.onAfterRenderObservable.add(function () {
        if (placed() || meshIndex === meshes.length) {
            observer.remove();
            return;
        }
        var target = originalColor.inputTexture;
        var color = target && target.texture && target.texture._hardwareTexture;
        var depth = target && target.depthStencilTexture;
        // The generic WebGPU hardware wrapper can report r32float for a depth resource.
        // Match the attachment format used by Babylon when binding the private color RTT.
        if (!color || !color.format || !depth) return;
        if (depth.format !== BABYLON.Constants.TEXTUREFORMAT_DEPTH24_STENCIL8 &&
            depth.format !== BABYLON.Constants.TEXTUREFORMAT_DEPTH24UNORM_STENCIL8) {
            observer.remove();
            return;
        }
        var start = performance.now();
        try {
            do {
                var mesh = meshes[meshIndex], sub = mesh.subMeshes && mesh.subMeshes[subIndex++];
                if (!sub) { meshIndex++; subIndex = 0; continue; }
                if (!mesh.geometry || !mesh.isVisible || mesh.hasThinInstances || mesh.hasInstances) continue;
                var mat = sub.getMaterial();
                if (!mat || !mat._storeEffectOnSubMeshes || !mat.isReadyForSubMesh(mesh, sub, false) || !sub.effect) continue;
                var blend = mat.needAlphaBlendingForMesh(mesh);
                var pending = engine.createRenderPipelineAsync({
                    mesh: mesh, subMesh: sub, effect: sub.effect, fillMode: mat.fillMode, cullEnabled: mat.backFaceCulling,
                    depthWrite: !mat.disableDepthWrite && (!blend || !!mat.forceDepthWrite),
                    depthCompare: mat.depthFunction || (engine.useReverseDepthBuffer ? BABYLON.Constants.GEQUAL : BABYLON.Constants.LEQUAL),
                    alphaMode: blend ? mat.alphaMode : BABYLON.Constants.ALPHA_DISABLE,
                    colorFormat: color.format, depthStencilFormat: "depth24plus-stencil8", sampleCount: target.samples
                });
                for (var promise of pending) promise.catch(reportError);
            } while (meshIndex < meshes.length && performance.now() - start < 2);
        } catch (error) {
            observer.remove();
            reportError(error);
        }
    });
}

function preparePortalDrawBindings(scene, root, meshes, eye) {
    var drawable = meshes.filter(m => m.isVisible && m.subMeshes && m.subMeshes.length && m.getTotalVertices());
    if (!drawable.length) return null;
    var target = new BABYLON.RenderTargetTexture("portal-binding-warmup", 16, scene, {
        generateMipMaps: false, generateDepthBuffer: true, generateStencilBuffer: true, samples: 4,
        type: BABYLON.Constants.TEXTURETYPE_UNSIGNED_BYTE
    });
    // A rig eye normally inherits its camera postprocesses. Never resize or populate eye history here.
    target.useCameraPostProcesses = false;
    target.renderParticles = false;
    target.renderSprites = false;
    target.activeCamera = eye;
    target.renderList = [drawable[0]];
    var masks = meshes.map(m => m.layerMask);
    meshes.forEach(m => { m.layerMask = 0; });
    root.setEnabled(true);
    scene.customRenderTargets.push(target);
    var index = 0, retired = false;
    target.onAfterUnbindObservable.add(() => {
        if (++index < drawable.length) target.renderList[0] = drawable[index];
        else target.renderList.length = 0;
    });
    function retire() {
        if (retired) return;
        retired = true;
        tick.remove();
        var at = scene.customRenderTargets.indexOf(target);
        if (at !== -1) scene.customRenderTargets.splice(at, 1);
        target.dispose();
        root.setEnabled(false);
        meshes.forEach((m, i) => { m.layerMask = masks[i]; });
    }
    var tick = scene.onBeforeRenderObservable.add(() => { if (index >= drawable.length) retire(); });
    var disposal = scene.onDisposeObservable.addOnce(retire);
    return () => { disposal.remove(); retire(); };
}

// Prepare emitters stopped. With no dedicated loading phase, spread the parses across frames.
function createPortalEmitterQueue(scene, load, reportError) {
    var pending = [], loads = [], previews = [], emitters, markerSystem, markerSettings, next = 0, scheduled;
    function activate(index) {
        var system = pending[index];
        if (system && emitters && !scene.isDisposed) {
            pending[index] = null;
            system.emitter = emitters[index];
            system.start();
        }
    }
    function loadOnce(index) {
        if (!loads[index]) {
            loads[index] = Promise.resolve().then(function () { return scene.isDisposed ? null : load(index); }).then(function (system) {
                if (!scene.isDisposed) {
                    pending[index] = system;
                    activate(index);
                }
            }).catch(reportError);
        }
        return loads[index];
    }
    function prepare() {
        if (scheduled || next === 3 || scene.isDisposed) return;
        scheduled = scene.onAfterRenderObservable.addOnce(function () {
            // Schedule the successor only after parsing; a live observable may visit newly added entries.
            if (next < 3) {
                loadOnce(next++).finally(function () { scheduled = null; prepare(); });
            } else {
                scheduled = null;
            }
        });
    }
    return {
        prepare: prepare,
        prepareBeforeSession: function () {
            next = 3;
            return Promise.all([loadOnce(0), loadOnce(1), loadOnce(2)]);
        },
        prepareEffects: function (origins) {
            var engine = scene.getEngine(), savedPass = engine.currentRenderPassId, ready = true;
            try {
                // The temporary target releases its draw wrappers. Retain the real gradient variant on the main pass.
                engine.currentRenderPassId = BABYLON.Constants.RENDERPASS_MAIN;
                for (var i = 0; i < pending.length; ++i) {
                    var system = pending[i];
                    if (!system) continue;
                    system.emitter = origins[i];
                    if (!system.isReady()) { ready = false; continue; }
                    if (system.getClassName() !== "GPUParticleSystem") continue;
                    if (!previews[i]) {
                        // Exercise the real particle vertex layout and blend state without advancing the visible effect.
                        var definition = system.serialize(false);
                        delete definition.textureName;
                        delete definition.texture;
                        definition.activeParticleCount = 8;
                        definition.randomTextureSize = 32;
                        var preview = previews[i] = BABYLON.GPUParticleSystem.Parse(definition, scene, "", true, 8);
                        preview.particleTexture = system.particleTexture;
                        preview.updateInAnimate = system.updateInAnimate;
                        preview.emitter = origins[i];
                        preview.start(0);
                    }
                    if (!previews[i].isReady() || !previews[i].getActiveCount()) ready = false;
                }
            } finally {
                engine.currentRenderPassId = savedPass;
            }
            return ready;
        },
        releasePreviews: function () {
            for (var preview of previews) if (preview) preview.dispose(false);
            previews.length = 0;
        },
        place: function (origins) {
            if (emitters || scene.isDisposed) return;
            emitters = origins;
            if (markerSystem) {
                if (markerSettings) {
                    Object.assign(markerSystem.particleEmitterType, markerSettings.cylinder);
                    Object.assign(markerSystem, markerSettings.sprite);
                }
                markerSystem.emitter = origins[0];
            }
            for (var i = 0; i < pending.length; i++) activate(i);
            prepare();
        },
        aim: function (marker) {
            if (emitters || scene.isDisposed) return;
            if (markerSystem) {
                if (markerSettings && markerSettings.visible !== !!marker) {
                    markerSettings.visible = !!marker;
                    markerSystem.layerMask = marker ? markerSettings.sprite.layerMask : 0;
                }
                return;
            }
            if (!marker || !pending[0]) return;
            markerSystem = pending[0];
            pending[0] = null;
            var cylinder = markerSystem.particleEmitterType;
            if (cylinder) {
                var {radius, height, radiusRange} = cylinder;
                var {minScaleX, maxScaleX, minScaleY, maxScaleY, minEmitPower, maxEmitPower, layerMask} = markerSystem;
                markerSettings = { visible: true, cylinder: {radius, height, radiusRange},
                    sprite: {minScaleX, maxScaleX, minScaleY, maxScaleY, minEmitPower, maxEmitPower, layerMask} };
                // The reticle's centerline is a 75 mm radius ring, not a 1 m lintel.
                Object.assign(cylinder, {radius: 0.075, height: 0.012, radiusRange: 0.16});
                markerSystem.minScaleX = markerSystem.maxScaleX = markerSystem.minScaleY = markerSystem.maxScaleY = 0.08;
                markerSystem.minEmitPower = 0.012;
                markerSystem.maxEmitPower = 0.035;
            }
            markerSystem.emitter = marker;
            markerSystem.start();
        }
    };
}

// Only the private, unobserved preflight draw may defer its pipeline. The visible glow merge never does.
function preparePrivatePortalGlow(scene, glow, placed, reportError) {
    var engine = scene.getEngine(), target = glow && glow.mainTexture;
    if (!target || !engine.asynchronousPipelineCreation || !("_pipelineWaitOwner" in engine) || !("_drawsMayWait" in engine)) return;
    var observer = scene.onAfterRenderObservable.add(function () {
        if (placed() || scene.isDisposed || glow.isEnabled || engine.snapshotRendering) { observer.remove(); return; }
        var passes = glow._postProcesses;
        if (!passes || !passes.length || !passes.every(p => p.isReady())) return;
        observer.remove();
        var hooks = [], owner = { _pipelinePendingFrameId: -1, _pipelineDrawnFrameId: -1 };
        var cameraEffects = target.useCameraPostProcesses, restore;
        function leaveDraw() { if (restore) { restore(); restore = null; } }
        try {
            for (var pass of passes) {
                hooks.push(pass.onBeforeRenderObservable.add(function () {
                    var mayWait = engine._drawsMayWait, previous = engine._pipelineWaitOwner;
                    restore = () => { engine._drawsMayWait = mayWait; engine._pipelineWaitOwner = previous; };
                    engine._pipelineWaitOwner = owner;
                    engine._drawsMayWait = true;
                }));
                hooks.push(pass.onAfterRenderObservable.add(leaveDraw));
            }
            target.useCameraPostProcesses = false;
            target.render(false, false);
        } catch (error) { reportError(error); }
        finally {
            leaveDraw();
            hooks.forEach(h => h.remove());
            target.useCameraPostProcesses = cameraEffects;
        }
    });
}

// The detached container belongs to this ticket until the world scheduler consumes it.
async function preparePortalTownMaterials(meshes) {
    var compilation = [];
    for (var mesh of meshes) {
        if (mesh.geometry && mesh.material && mesh.isVisible) {
            compilation.push(mesh.material.forceCompilationAsync(mesh));
        }
    }
    await Promise.all(compilation);
}

// The dedicated launcher has not published its scene or started a render loop.
// Prepare both global shader keys; the XR layer still decides the actual depth convention.
async function preparePortalDepthVariants(engine, meshes, dedicated) {
    await preparePortalTownMaterials(meshes);
    if (!dedicated || !engine.isWebGPU || engine.useReverseDepthBuffer || engine.activeRenderLoops.length) return;
    var depth = engine.getDepthFunction(), work;
    try {
        engine.useReverseDepthBuffer = true;
        work = preparePortalTownMaterials(meshes);
    } finally {
        engine.useReverseDepthBuffer = false;
        engine.depthCullingState.depthFunc = depth;
    }
    await work;
}

// A private RTT and a projection view can use opposite front faces for the same glow quad.
function preparePortalGlowWinding(engine, glow) {
    var task, failure;
    var hook = glow.onAfterComposeObservable.addOnce(function () {
        var layer = glow._thinEffectLayer;
        var effect = layer._mergeDrawWrapper[0].effect;
        var winding = engine.depthCullingState.frontFace; // Babylon WebGPU: 1 = CCW, 2 = CW.
        if (!engine.createRenderPipelineAsync || !effect || (winding !== 1 && winding !== 2)) return;
        var geometry = { getVertexBuffers: () => layer._vertexBuffers, getIndexBuffer: () => layer._indexBuffer };
        task = Promise.all(engine.createRenderPipelineAsync({
            mesh: { geometry: geometry }, effect: effect, frontFace: winding === 1 ? 2 : 1,
            alphaMode: layer._options.alphaBlendingMode, colorFormat: engine._colorFormat, depthStencilFormat: engine._depthTextureFormat,
            sampleCount: engine.currentSampleCount, depthTest: false, depthWrite: false, stencilEnabled: false, cullEnabled: false
        })).catch(error => { failure = { error: error }; });
    });
    return { finish: async function () { await task; if (failure) throw failure.error; }, dispose: () => hook.remove() };
}

// Only called by the dedicated stereo launcher, before a session or render loop exists.
// The render targets are private; the runtime supplies both projections and outputs after entry.
async function preparePortalStereoPasses(scene, camera, prepare, draw, manager, viewCount = 2) {
    var engine = scene.getEngine();
    if (!engine.isWebGPU || engine.activeRenderLoops.length || typeof camera._updateNumberOfRigCameras !== "function" ||
        camera.rigCameras.some(eye => eye.outputRenderTarget)) return false;
    var savedCamera = scene.activeCamera, reverse = engine.useReverseDepthBuffer, depth = engine.getDepthFunction();
    var clip = scene.skipFrustumClipping, targets = [], renderers = [], hook, published = false;
    var available = new Map(), cleanup = [];
    function take(eye) {
        var renderer = available.get(eye);
        available.delete(eye);
        if (renderer && globalThis.__nativePlaygroundStatus) {
            globalThis.__nativePlaygroundStatus("native-xr-portal:prepared-projection-view=" + eye + ":pass=" + renderer.renderPassId);
        }
        return renderer;
    }
    function release() {
        if (manager && manager._takePreparedProjectionRenderer === take) manager._takePreparedProjectionRenderer = undefined;
        for (var observer of cleanup.splice(0)) observer.remove();
        available.clear();
        for (var renderer of renderers.splice(0)) renderer.dispose();
    }
    try {
        camera._updateNumberOfRigCameras(viewCount);
        for (var i = 0; i < viewCount; ++i) {
            var name = viewCount === 1 ? "none" : i === 0 ? "left" : "right";
            // Material draw wrappers belong to an object renderer, not its texture.
            var renderer = manager && !manager._takePreparedProjectionRenderer
                ? new BABYLON.ObjectRenderer("portal-" + name, scene) : undefined;
            if (renderer) { renderers.push(renderer); available.set(name, renderer); }
            var target = new BABYLON.RenderTargetTexture("portal-private-" + name, 128, scene, {
                existingObjectRenderer: renderer, generateMipMaps: false, generateDepthBuffer: true, generateStencilBuffer: true
            });
            targets.push(target);
            target.renderList = [];
            camera.rigCameras[i].outputRenderTarget = target;
        }
        scene.activeCamera = camera;
        scene.skipFrustumClipping = true;
        engine.useReverseDepthBuffer = true;
        var color = await prepare();
        if (!color || scene.isDisposed) return false;
        var eyes = 0, completed = 0;
        hook = color.onAfterRenderObservable.add(function () {
            var index = camera.rigCameras.indexOf(scene.activeCamera);
            if (index >= 0) eyes |= 1 << index;
        });
        for (var i = 0; i < 16 && completed < 2; ++i) {
            await new Promise(resolve => setTimeout(resolve, 0));
            if (scene.isDisposed) return false;
            eyes = 0;
            engine.beginFrame();
            var effectsReady;
            try { effectsReady = draw() !== false; } finally { engine.endFrame(); }
            completed = effectsReady && eyes === (1 << viewCount) - 1 ? completed + 1 : 0;
        }
        await engine._device.queue.onSubmittedWorkDone();
        if (completed === 2 && renderers.length === viewCount && !scene.isDisposed) {
            cleanup.push(scene.onDisposeObservable.addOnce(release), manager.onXRSessionEnded.addOnce(release));
            manager._takePreparedProjectionRenderer = take;
            published = true;
        }
        return completed === 2;
    } finally {
        if (hook) hook.remove();
        for (var rig of camera.rigCameras) if (targets.includes(rig.outputRenderTarget)) rig.outputRenderTarget = null;
        for (var ownedTarget of targets) ownedTarget.dispose();
        if (!published) release();
        scene.activeCamera = savedCamera;
        scene.skipFrustumClipping = clip;
        engine.useReverseDepthBuffer = reverse;
        engine.depthCullingState.depthFunc = depth;
    }
}

function preloadPortalTown(scene, load) {
    var container, failure, cancelled = false, taken = false;
    function abandon() {
        cancelled = true;
        if (container) { container.dispose(); container = undefined; }
    }
    var disposal = scene.onDisposeObservable.addOnce(abandon);
    var ready = Promise.resolve().then(load).then(asset => {
        if (cancelled) asset.dispose();
        else container = asset;
    }, error => { failure = { error: error }; });
    return { ready: ready, cancel: function () { disposal.remove(); abandon(); }, take: async function () {
        await ready;
        disposal.remove();
        if (failure) throw failure.error;
        if (cancelled || taken) throw new Error("Portal world is no longer available");
        taken = true;
        var asset = container;
        container = undefined;
        return asset;
    } };
}

function includeOnlyPortalMeshes(light, meshes) {
    if (!light || !meshes || !("includedOnlyMeshes" in light)) return;
    // Babylon resynchronizes scene lighting on assignment and on every subsequent push.
    light.includedOnlyMeshes = meshes.filter(function (mesh) {
        return mesh && mesh.getTotalVertices && mesh.getTotalVertices() > 0;
    });
}

function trackedPortalHeadPosition(camera) {
    // Babylon retains camera coordinates when the pose disappears or only orientation is tracked.
    return camera && camera.trackingState === BABYLON.WebXRTrackingState.TRACKING ? camera.globalPosition || camera.position : null;
}

function createPortalCrossingTracker(halfWidth, halfHeight, hysteresis) {
    var previous = new BABYLON.Vector3();
    var stableSide = 0;
    var crossedOpening = false;
    return {
        inside: false,
        frontSign: 0,
        update: function (point) {
            if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y) || !Number.isFinite(point.z)) {
                stableSide = 0;
                crossedOpening = false;
                return this.inside;
            }
            // Record where the head crossed the plane, then wait until it leaves the jitter band.
            if (stableSide && stableSide * previous.z >= 0 && stableSide * point.z < 0) {
                var t = previous.z / (previous.z - point.z);
                var x = previous.x + (point.x - previous.x) * t;
                var y = previous.y + (point.y - previous.y) * t;
                crossedOpening = Math.abs(x) <= halfWidth && Math.abs(y) <= halfHeight;
            }
            if (Math.abs(point.z) > hysteresis) {
                var side = Math.sign(point.z);
                if (!this.frontSign) this.frontSign = side;
                if (stableSide && side !== stableSide && crossedOpening) this.inside = side !== this.frontSign;
                stableSide = side;
                crossedOpening = false;
            }
            previous.set(point.x, point.y, point.z);
            return this.inside;
        }
    };
}

function createPortalDoorway(scene, parent) {
    var left = new BABYLON.Mesh("pilar1", scene);
    var right = new BABYLON.Mesh("pilar2", scene);
    var top = new BABYLON.Mesh("pilar3", scene);
    right.position.x = 1;
    top.position.set(0.5, 1, 0);
    top.rotation.z = Math.PI / 2;

    // One opaque emissive draw. The particle systems still have three independent mesh origins.
    var side = { height: 2, width: 0.1, depth: 0.1 };
    var bars = BABYLON.VertexData.CreateBox(side);
    bars.merge([
        BABYLON.VertexData.CreateBox(side).transform(right.computeWorldMatrix(true)),
        BABYLON.VertexData.CreateBox({ height: 1.1, width: 0.1, depth: 0.1 }).transform(top.computeWorldMatrix(true))
    ]);
    bars.applyToMesh(left);
    left.parent = right.parent = top.parent = parent;
    left.isPickable = right.isPickable = top.isPickable = false;
    return { left: left, right: right, top: top };
}

function compositePortalGlowAfterStereoAo(scene, camera, glow) {
    var engine = scene.getEngine();
    if (!engine.isWebGPU || !camera.rigCameras || camera.rigCameras.length !== 2) return;
    var compose = glow.render;
    var pendingEye = null, pendingFrame = -1;
    // Keep Babylon's mesh selection and blur passes. Only move the additive
    // composite: ambient occlusion attenuates reflected light, not emission.
    glow.render = function () {
        var eye = scene.activeCamera;
        if (!eye || !eye.outputRenderTarget || eye.isIntermediate || camera.rigCameras.length !== 2 || camera.rigCameras.indexOf(eye) < 0) {
            return compose.call(this);
        }
        pendingEye = eye;
        pendingFrame = scene.getFrameId();
    };
    scene.onAfterCameraRenderObservable.add(function (eye) {
        if (pendingEye !== eye || pendingFrame !== scene.getFrameId()) return;
        pendingEye = null;
        var depth = engine.getDepthBuffer();
        engine.setDepthBuffer(false);
        try {
            compose.call(glow);
        } finally {
            engine.setDepthBuffer(depth);
        }
    }, undefined, true);
}

function routePortalMaskToGeometryDepth(target, mask, emitter) {
    var render = target.customRenderFunction;
    var opaqueSurfaces = new BABYLON.SmartArray(8);
    var transparentSurfaces = new BABYLON.SmartArray(8);
    var depth = new BABYLON.SmartArray(8);
    var moved = false;
    function moveMaterial(list, material, filtered, depthOnly) {
        if (!material) return list;
        for (var i = 0; i < list.length; i++) {
            if (list.data[i].getMaterial() !== material) continue;
            if (!moved) {
                depth.reset();
                depth.concat(depthOnly);
                moved = true;
            }
            filtered.reset();
            for (var j = 0; j < i; j++) filtered.push(list.data[j]);
            for (var j = i; j < list.length; j++) {
                var sub = list.data[j];
                if (sub.getMaterial() !== material) filtered.push(sub);
                else if (depth.indexOf(sub) < 0) depth.push(sub);
            }
            return filtered;
        }
        return list;
    }
    // The invisible aperture and the opaque unlit frame both hide farther
    // geometry. Neither should publish a surface that receives ambient shadow.
    target.customRenderFunction = function (opaque, cutouts, transparent, depthOnly) {
        moved = false;
        opaque = moveMaterial(opaque, emitter, opaqueSurfaces, depthOnly);
        if (mask.disableColorWrite && mask.forceDepthWrite) transparent = moveMaterial(transparent, mask, transparentSurfaces, depthOnly);
        return render.call(this, opaque, cutouts, transparent, moved ? depth : depthOnly);
    };
}

function createPortalAoGeometryRenderer(scene, camera, aoRatio) {
    if (scene.geometryBufferRenderer) return scene.geometryBufferRenderer;
    if (typeof scene.enableGeometryBufferRenderer !== "function") return null;

    // The stereo cameras share AO storage, not the Android spectator window.
    var size = { width: 0, height: 0 };
    function updateSize() {
        var width = 0, height = 0;
        var eyes = camera && camera.rigCameras;
        var multiviewTarget = camera && camera.outputRenderTarget && camera.outputRenderTarget.isMultiview ? camera.outputRenderTarget : null;
        if (eyes && eyes.length) {
            for (var i = 0; i < eyes.length; i++) {
                var target = eyes[i].outputRenderTarget || multiviewTarget;
                if (!target) return false;
                var w = target.getRenderWidth(), h = target.getRenderHeight();
                if (!(w > 0 && h > 0)) return false;
                width = Math.max(width, w);
                height = Math.max(height, h);
            }
        } else if (camera && camera.outputRenderTarget) {
            var cw = camera.outputRenderTarget.getRenderWidth(), ch = camera.outputRenderTarget.getRenderHeight();
            if (!(cw > 0 && ch > 0)) return false;
            width = cw;
            height = ch;
        } else {
            return false;
        }
        if (eyes && eyes.length === 2 && aoRatio > 0 && aoRatio < 0.5) {
            // The GT-VBAO reduction samples the four quadrants of an AO texel.
            // Keep them distinct without rendering a full eye of auxiliary geometry.
            width = Math.min(width, 2 * Math.max(1, Math.floor(width * aoRatio)));
            height = Math.min(height, 2 * Math.max(1, Math.floor(height * aoRatio)));
        }
        if (size.width === width && size.height === height) return false;
        size.width = width;
        size.height = height;
        return true;
    }
    var initialSizeFound = updateSize();
    if (!initialSizeFound) {
        size.width = 64;
        size.height = 64;
    }

    // Preserve GeometryBufferRenderer's floating-point depth precision while using
    // R32F/R16F for scalar linear depth and RGBA16F for unit normals (saving 50-75% bandwidth).
    var engine = scene.getEngine && scene.getEngine();
    var caps = engine && engine.getCaps ? engine.getCaps() : null;
    var type = caps && caps.textureFloat && caps.textureFloatLinearFiltering ? BABYLON.Constants.TEXTURETYPE_FLOAT :
        caps && caps.textureHalfFloat && caps.textureHalfFloatLinearFiltering ? BABYLON.Constants.TEXTURETYPE_HALF_FLOAT : null;
    var halfType = caps && caps.textureHalfFloat && caps.textureHalfFloatLinearFiltering ? BABYLON.Constants.TEXTURETYPE_HALF_FLOAT : type;
    var formats;
    if (engine && engine.isWebGPU && type !== null) {
        formats = {};
        formats[BABYLON.GeometryBufferRenderer.DEPTH_TEXTURE_TYPE] = { textureFormat: BABYLON.Constants.TEXTUREFORMAT_R, textureType: type };
        if (BABYLON.GeometryBufferRenderer.NORMAL_TEXTURE_TYPE !== undefined && BABYLON.Constants.TEXTUREFORMAT_RGBA !== undefined && halfType !== null) {
            formats[BABYLON.GeometryBufferRenderer.NORMAL_TEXTURE_TYPE] = { textureFormat: BABYLON.Constants.TEXTUREFORMAT_RGBA, textureType: halfType };
        }
    }
    var renderer = scene.enableGeometryBufferRenderer(size, undefined, formats);
    if (renderer) {
        var isStereoCamera = !!(camera && (camera._renderingMultiview || (camera.outputRenderTarget && camera.outputRenderTarget.isMultiview) || (camera.rigCameras && camera.rigCameras.length === 2)));
        if ("enableMultiview" in renderer && isStereoCamera && engine && engine.isWebGPU && caps && caps.multiview && caps.multiviewMSAA &&
            globalThis.__nativeArPortalSupportsMultiviewGbuffer === true &&
            globalThis.__nativeArPortalUseMultiview !== false &&
            globalThis.__nativeArPortalMultiviewGeometryBuffer !== false) {
            renderer.enableMultiview = true;
        }
        // Blended glass and foliage do not supply an opaque depth surface.
        // Cutouts and the portal's explicit depth-only mask are separate lists.
        if ((camera.rigCameras && camera.rigCameras.length === 2 || !initialSizeFound) && aoRatio > 0) renderer.renderTransparentMeshes = false;
        if (scene.onBeforeRenderObservable) {
            var observer = scene.onBeforeRenderObservable.add(function () {
                if (scene.geometryBufferRenderer !== renderer) scene.onBeforeRenderObservable.remove(observer);
                else if (updateSize()) renderer.getGBuffer().resize(size);
            });
        }
    }
    return renderer;
}

function updatePortalFloorFootprint(points, transform, footprint) {
    if (!points || points.length < 3 || !transform) return null;
    footprint = footprint || { polygon: [], slopeX: 0, slopeZ: 0 };
    var polygon = footprint.polygon;
    polygon.length = points.length;
    var nx = 0, ny = 0, nz = 0;
    for (var i = 0; i < points.length; ++i) {
        if (!points[i]) return null;
        var p = polygon[i] || (polygon[i] = new BABYLON.Vector3());
        BABYLON.Vector3.TransformCoordinatesToRef(points[i], transform, p);
        if (!Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.z)) return null;
        if (i >= 2) {
            // Sum signed triangles relative to the first vertex; concavities and either winding are valid.
            var a = polygon[i - 1], origin = polygon[0];
            var ax = a.x - origin.x, ay = a.y - origin.y, az = a.z - origin.z;
            var bx = p.x - origin.x, by = p.y - origin.y, bz = p.z - origin.z;
            nx += ay * bz - az * by;
            ny += az * bx - ax * bz;
            nz += ax * by - ay * bx;
        }
    }
    if (Math.abs(ny) <= 1e-8) return null;
    footprint.slopeX = -nx / ny;
    footprint.slopeZ = -nz / ny;
    footprint.located = true;
    return footprint;
}

// A polygon update describes shape, not tracking. Locate once per plane for the entire hit list.
function refreshPortalHitFootprints(floors, frame, referenceSpace, rightHanded, scratch) {
    for (var id in floors) {
        if (!Object.prototype.hasOwnProperty.call(floors, id)) continue;
        var floor = floors[id];
        var pose = floor.space && frame && referenceSpace && frame.getPose(floor.space, referenceSpace);
        if (!pose || pose.emulatedPosition) {
            floor.located = false;
            continue;
        }
        BABYLON.Matrix.FromArrayToRef(pose.transform.matrix, 0, scratch);
        if (!rightHanded) scratch.toggleModelMatrixHandInPlace();
        if (!floor.located || !scratch.equals(floor.hitMatrix)) {
            floor.located = !!updatePortalFloorFootprint(floor.localPolygon, scratch, floor);
            floor.hitMatrix.copyFrom(scratch);
        }
    }
}

function updatePortalMarkerDwell(state, floorId, position, radius) {
    if (floorId === null || floorId !== state.floorId ||
        BABYLON.Vector3.DistanceSquared(position, state.origin) > radius * radius) {
        state.floorId = floorId;
        state.frames = 0;
        if (floorId !== null) state.origin.copyFrom(position);
    } else {
        ++state.frames;
    }
}

function portalFloorEdgeDistanceSquared(polygon, x, z) {
    var inside = false;
    var closest = Infinity;
    for (var i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
        var a = polygon[j], b = polygon[i];
        var dx = b.x - a.x, dz = b.z - a.z;
        if ((a.z > z) !== (b.z > z) && x < dx * (z - a.z) / dz + a.x) inside = !inside;
        var lengthSquared = dx * dx + dz * dz;
        var t = lengthSquared > 0 ? Math.max(0, Math.min(1, ((x - a.x) * dx + (z - a.z) * dz) / lengthSquared)) : 0;
        var ex = x - (a.x + t * dx), ez = z - (a.z + t * dz);
        closest = Math.min(closest, ex * ex + ez * ez);
    }
    return inside ? 0 : closest;
}

// WebXR defines a detected polygon on the XZ plane of its own planeSpace.
// Locate each candidate this frame: a cached pose is not proof it is still tracked.
function portalDetectedFloorPoint(frame, raySpace, referenceSpace, floors, rightHanded, out) {
    out.floorPlaneId = null;
    var aim = frame.getPose(raySpace, referenceSpace);
    if (!aim || aim.emulatedPosition) return null;
    var m = aim.transform.matrix;
    // Some adapters reuse one pose object; preserve the ray before the next getPose.
    var x = m[12], y = m[13], z = m[14], dx = -m[8], dy = -m[9], dz = -m[10];
    var sign = rightHanded ? 1 : -1;
    var nearest = Infinity;
    for (var id in floors) {
        if (!Object.prototype.hasOwnProperty.call(floors, id)) continue;
        var floor = floors[id];
        if (!floor.space) continue;
        var floorPose = frame.getPose(floor.space, referenceSpace);
        if (!floorPose || floorPose.emulatedPosition) continue;
        var r = floorPose.transform.matrix;
        var ox = x - r[12], oy = y - r[13], oz = z - r[14];
        // The columns of the rigid pose are the local polygon axes in reference space.
        var up = Math.sign(r[5]);
        var down = -up * (dx * r[4] + dy * r[5] + dz * r[6]);
        if (!(down > 1e-6)) continue;
        var t = up * (ox * r[4] + oy * r[5] + oz * r[6]) / down;
        if (!(t >= 0.35 && t <= 6 && t < nearest)) continue;
        var hx = ox + dx * t, hy = oy + dy * t, hz = oz + dz * t;
        var px = hx * r[0] + hy * r[1] + hz * r[2];
        var pz = (hx * r[8] + hy * r[9] + hz * r[10]) * sign;
        if (!(portalFloorEdgeDistanceSquared(floor.localPolygon, px, pz) <= 1e-12)) continue;
        nearest = t;
        out.floorPlaneId = id;
    }
    if (out.floorPlaneId === null) return null;
    out.position.set(x + nearest * dx, y + nearest * dy, (z + nearest * dz) * sign);
    return out.position;
}

function findNativeArPortalFloorForPosition(position, floorPlanes) {
    if (!position || !Number.isFinite(position.x) || !Number.isFinite(position.y) || !Number.isFinite(position.z)) {
        return null;
    }
    var bestFloor = null;
    var bestScore = Number.POSITIVE_INFINITY;
    var edgeTolerance = 0.05;
    var verticalTolerance = 0.12;
    for (var key in floorPlanes) {
        if (!Object.prototype.hasOwnProperty.call(floorPlanes, key)) {
            continue;
        }
        var plane = floorPlanes[key];
        if (!plane || !plane.located) continue;
        var polygon = plane.polygon;
        var origin = polygon[0];
        var floorY = origin.y + plane.slopeX * (position.x - origin.x) + plane.slopeZ * (position.z - origin.z);
        var verticalDistance = Math.abs(position.y - floorY);
        if (!(verticalDistance <= verticalTolerance)) continue;
        var horizontalDistance = Math.sqrt(portalFloorEdgeDistanceSquared(polygon, position.x, position.z));
        var score = verticalDistance + horizontalDistance * 0.01;
        if (horizontalDistance <= edgeTolerance && score < bestScore) {
            bestFloor = { id: key, verticalDistance: verticalDistance, horizontalDistance: horizontalDistance };
            bestScore = score;
        }
    }
    return bestFloor;
}

function selectPortalFloorHit(results, floors, frame, referenceSpace, rightHanded, matrix, position) {
    if (!results || !results.length) return null;
    refreshPortalHitFootprints(floors, frame, referenceSpace, rightHanded, matrix);
    for (var i = 0; i < results.length; ++i) {
        var result = results[i];
        if (!result || !result.transformationMatrix) continue;
        result.transformationMatrix.getTranslationToRef(position);
        var floor = findNativeArPortalFloorForPosition(position, floors);
        if (floor) {
            result.__nativeFloorPlaneId = floor.id;
            result.__nativeFloorPlaneDistance = floor.verticalDistance;
            result.__nativeFloorHorizontalDistance = floor.horizontalDistance;
            return result;
        }
    }
    return null;
}

(function () {
    var EXIT_DELAY_MS = Math.max(0, Math.min(600000, Number(globalThis.__nativeArPortalExitDelayMs || 70000)));
    var ASSET_ROOT_URL = "app:///Scripts/";
    var HILL_VALLEY_FILE = "native_xr_portal_hillvalley.astc.glb";
    var ENVIRONMENT_CUBE_FILE = "native_xr_portal_environment.ktx";
    var BLUE_NOISE_FILE = "native_xr_portal_blue_noise_rgb.png";
    var PARTICLE_TOP_FILE = "app:///Scripts/native_xr_portal_particle_488.json";
    var PARTICLE_SIDE_FILE = "app:///Scripts/native_xr_portal_particle_489.json";
    var lastStats = null;
    var lastFpsLogTime = 0;

    function reportStatus(message) {
        try {
            if (typeof globalThis.__nativePlaygroundStatus === "function") {
                globalThis.__nativePlaygroundStatus(String(message));
            }
        } catch (error) {
            void error;
        }
    }

    function getStatsSnapshot() {
        if (typeof navigator === "undefined" || !navigator.gpu || typeof navigator.gpu._backendStats !== "function") {
            return null;
        }

        try {
            return navigator.gpu._backendStats();
        } catch (error) {
            reportStatus("native-xr-portal:stats-error:" + String(error && error.message ? error.message : error));
            return null;
        }
    }

    function logStatsDelta(prefix) {
        var stats = getStatsSnapshot();
        if (!stats) {
            return;
        }

        var gpuMiB = Number(stats.estimatedGpuMemoryMiB);
        if (!isFinite(gpuMiB)) {
            gpuMiB = Number(stats.estimatedGpuMemoryBytes || 0) / (1024 * 1024);
        }

        if (lastStats) {
            var frames = Number(stats.nativeRenderFrameCount || stats.renderFrames || 0) - Number(lastStats.nativeRenderFrameCount || lastStats.renderFrames || 0);
            var submit = Number(stats.queueSubmitCount || 0) - Number(lastStats.queueSubmitCount || 0);
            var encoders = Number(stats.commandEncoderCreateCount || 0) - Number(lastStats.commandEncoderCreateCount || 0);
            var passes = Number(stats.renderPassBeginCount || 0) - Number(lastStats.renderPassBeginCount || 0);
            var draws = Number(stats.drawCallCount || 0) - Number(lastStats.drawCallCount || 0);
            var commandStreams = Number(stats.renderPassCommandStreamCount || 0) - Number(lastStats.renderPassCommandStreamCount || 0);
            var commandWords = Number(stats.renderPassCommandStreamWordCount || 0) - Number(lastStats.renderPassCommandStreamWordCount || 0);
            var multiDrawCalls = Number(stats.multiDrawIndirectCallCount || 0) - Number(lastStats.multiDrawIndirectCallCount || 0);
            var multiDraws = Number(stats.multiDrawIndirectDrawCount || 0) - Number(lastStats.multiDrawIndirectDrawCount || 0);
            var pipelines = Number(stats.renderPipelineCreateCount || 0) - Number(lastStats.renderPipelineCreateCount || 0);
            var bindGroups = Number(stats.bindGroupCreateCount || 0) - Number(lastStats.bindGroupCreateCount || 0);
            var textures = Number(stats.textureCreateCount || 0) - Number(lastStats.textureCreateCount || 0);
            var textureViews = Number(stats.textureViewCreateCount || 0) - Number(lastStats.textureViewCreateCount || 0);
            var buffers = Number(stats.bufferCreateCount || 0) - Number(lastStats.bufferCreateCount || 0);
            var uploadOwned = Number(stats.externalImageUploadOwnedCount || 0) - Number(lastStats.externalImageUploadOwnedCount || 0);
            var uploadBorrowed = Number(stats.externalImageUploadBorrowedCount || 0) - Number(lastStats.externalImageUploadBorrowedCount || 0);
            reportStatus(prefix + ":frames=" + frames +
                ":submit=" + submit +
                ":encoders=" + encoders +
                ":passes=" + passes +
                ":draws=" + draws +
                ":cmdStreams=" + commandStreams + "/" + commandWords +
                ":cmdDis=" + Number(stats.renderPassCommandStreamDisabledCount || 0) +
                ":multiDraw=" + multiDrawCalls + "/" + multiDraws +
                ":pipelines=" + pipelines +
                ":bindGroups=" + bindGroups +
                ":textures=" + textures +
                ":views=" + textureViews +
                ":buffers=" + buffers +
                ":uploads=" + uploadOwned + "/" + uploadBorrowed +
                ":gpuMiB=" + gpuMiB.toFixed(2) +
                ":drawPath=" + (stats.drawPathActive ? "1" : "0"));
        } else {
            reportStatus(prefix + ":gpuMiB=" + gpuMiB.toFixed(2) +
                ":backend=" + String(stats.backendMode || "unknown") +
                ":presentation=" + String(stats.presentationPath || "unknown") +
                ":drawPath=" + (stats.drawPathActive ? "1" : "0"));
        }

        lastStats = stats;
    }

    function enableWebGPUFastPath(engine) {
        if (!engine || globalThis.__nativeArPortalUseWebGPUFastPath === false) {
            return;
        }

        try {
            if ("compatibilityMode" in engine) {
                engine.compatibilityMode = false;
                reportStatus("native-xr-portal:webgpu-fast-path=render-bundles");
            }
            if ("dbgSanityChecks" in engine) {
                engine.dbgSanityChecks = false;
            }
            if ("dbgLogIfNotDrawWrapper" in engine) {
                engine.dbgLogIfNotDrawWrapper = false;
            }
            if ("dbgShowEmptyEnableEffectCalls" in engine) {
                engine.dbgShowEmptyEnableEffectCalls = false;
            }
        } catch (error) {
            reportStatus("native-xr-portal:webgpu-fast-path-error:" + String(error && error.message ? error.message : error));
        }
    }

    function enableSceneStaticFastPath(scene) {
        try {
            if (BABYLON.ScenePerformancePriority && BABYLON.ScenePerformancePriority.Aggressive !== undefined) {
                scene.performancePriority = BABYLON.ScenePerformancePriority.Aggressive;
            } else {
                scene.skipFrustumClipping = true;
                scene.skipPointerMovePicking = true;
            }
            scene.autoClear = true;
            scene.skipFrustumClipping = true;
            reportStatus("native-xr-portal:scene-fast-path=static");
        } catch (error) {
            reportStatus("native-xr-portal:scene-fast-path-error:" + String(error && error.message ? error.message : error));
        }
    }

    function prepareStaticMeshForFastPath(mesh) {
        if (!mesh) {
            return;
        }

        mesh.isPickable = false;
    }

    function loadTextAsync(url) {
        return new Promise(function (resolve, reject) {
            BABYLON.Tools.LoadFile(
                url,
                function (responseText) {
                    resolve(String(responseText));
                },
                undefined,
                undefined,
                false,
                function (request, exception) {
                    var status = request ? (String(request.status) + " " + String(request.statusText || "")) : "no response";
                    reject(new Error("Failed to load " + url + ": " + status + (exception ? ": " + String(exception) : "")));
                });
        });
    }

    async function loadLocalParticleSystemAsync(url, scene) {
        var responseText = await loadTextAsync(url);
        if (scene.isDisposed) return null;
        var serializationObject = portalParticleDefinition(JSON.parse(responseText), scene.getEngine(), BABYLON.ParticleSystem.BLENDMODE_STANDARD);
        var rootUrl = url.slice(0, url.lastIndexOf("/") + 1);
        var capacity = Math.max(256, Number(globalThis.__nativeArPortalParticleCapacity || serializationObject.capacity || 2048));
        var system = null;
        if (globalThis.__nativeArPortalUseGpuParticles !== false && BABYLON.GPUParticleSystem && BABYLON.GPUParticleSystem.IsSupported) {
            try {
                serializationObject.emitRateControl = true;
                system = BABYLON.GPUParticleSystem.Parse(serializationObject, scene, rootUrl, true, capacity);
                system.activeParticleCount = Math.min(capacity, PortalParticleLimit);
                // Dispatch compute before drawing so particle updates do not split the eye color pass.
                system.updateInAnimate = true;
                reportStatus("native-xr-portal:particle-mode:gpu:capacity=" + capacity + ":activeLimit=" + system.activeParticleCount);
            } catch (error) {
                reportStatus("native-xr-portal:particle-gpu-fallback:" + String(error && error.message ? error.message : error));
                system = null;
            }
        }
        if (!system) {
            var cpuCapacity = Math.min(capacity, PortalParticleLimit);
            system = BABYLON.ParticleSystem.Parse(serializationObject, scene, rootUrl, true, cpuCapacity);
            reportStatus("native-xr-portal:particle-mode:cpu:capacity=" + String(cpuCapacity));
        }
        reportStatus("native-xr-portal:particle-loaded:" + url);
        system.renderingGroupId = 1;
        return system;
    }

    function formatVector3(value) {
        if (!value) {
            return "none";
        }

        return Number(value.x || 0).toFixed(3) + "," + Number(value.y || 0).toFixed(3) + "," + Number(value.z || 0).toFixed(3);
    }

    function vectorDistance(a, b) {
        if (!a || !b) {
            return Number.MAX_VALUE;
        }

        var dx = Number(a.x || 0) - Number(b.x || 0);
        var dy = Number(a.y || 0) - Number(b.y || 0);
        var dz = Number(a.z || 0) - Number(b.z || 0);
        return Math.sqrt((dx * dx) + (dy * dy) + (dz * dz));
    }

    function compactResourceName(value) {
        var text = String(value || "unnamed");
        if (text.length <= 96) {
            return text;
        }

        return text.slice(0, 92) + "...";
    }

    function ensureBrowserLocationForLoaders() {
        try {
            if (typeof window !== "undefined") {
                if (!window.location) {
                    window.location = { href: "app:///Scripts/native_xr_babylon_portal_demo.js" };
                } else if (typeof window.location.href !== "string") {
                    window.location.href = "app:///Scripts/native_xr_babylon_portal_demo.js";
                }
            }
        } catch (error) {
            reportStatus("native-xr-portal:location-polyfill-error:" + String(error && error.message ? error.message : error));
        }
    }

    function augmentNativePortalElement(element, type, width, height) {
        var tagName = String(type || "div").toUpperCase();
        element.nodeType = element.nodeType || 1;
        element.nodeName = element.nodeName || tagName;
        element.tagName = element.tagName || tagName;
        element.style = element.style || {};
        element.attributes = element.attributes || {};
        element.children = element.children || [];
        element.childNodes = element.childNodes || element.children;
        element.clientWidth = element.clientWidth || width || 1;
        element.clientHeight = element.clientHeight || height || 1;
        element.width = element.width || element.clientWidth;
        element.height = element.height || element.clientHeight;
        element.addEventListener = element.addEventListener || function () { };
        element.removeEventListener = element.removeEventListener || function () { };
        element.setAttribute = element.setAttribute || function (name, value) {
            element.attributes[String(name)] = String(value);
            element[String(name)] = String(value);
        };
        element.getAttribute = element.getAttribute || function (name) {
            var key = String(name);
            return Object.prototype.hasOwnProperty.call(element.attributes, key) ? element.attributes[key] : null;
        };
        element.appendChild = element.appendChild || function (child) {
            if (child) {
                child.parentNode = element;
                element.children.push(child);
            }
            return child;
        };
        element.removeChild = element.removeChild || function (child) {
            var index = element.children.indexOf(child);
            if (index !== -1) {
                element.children.splice(index, 1);
                child.parentNode = null;
            }
            return child;
        };
        return element;
    }

    function createNativePortalCanvas(width, height) {
        var canvas = typeof _native !== "undefined" && _native.Canvas ? new _native.Canvas() : {};
        canvas.width = width || canvas.width || 64;
        canvas.height = height || canvas.height || 64;
        return augmentNativePortalElement(canvas, "canvas", canvas.width, canvas.height);
    }

    function createNativePortalDocumentElement(type) {
        var tagName = String(type || "div").toLowerCase();
        if (tagName === "canvas") {
            return createNativePortalCanvas(64, 64);
        }
        return augmentNativePortalElement({}, tagName, 1, 1);
    }

    function installNativePortalDocumentShim() {
        if (typeof document !== "undefined") {
            return;
        }

        try {
            var nativeDocument = {
                createElement: function (type) {
                    var element = createNativePortalDocumentElement(type);
                    element.ownerDocument = nativeDocument;
                    return element;
                },
                createElementNS: function (namespace, type) {
                    var element = createNativePortalDocumentElement(type);
                    element.namespaceURI = namespace;
                    element.ownerDocument = nativeDocument;
                    return element;
                },
                createTextNode: function (text) {
                    return {
                        nodeType: 3,
                        nodeName: "#text",
                        textContent: String(text),
                        parentNode: null
                    };
                },
                getElementsByTagName: function (tagName) {
                    switch (String(tagName).toLowerCase()) {
                        case "head":
                            return [nativeDocument.head];
                        case "body":
                            return [nativeDocument.body];
                        case "html":
                            return [nativeDocument.documentElement];
                        default:
                            return [];
                    }
                },
                getElementById: function () {
                    return null;
                },
                querySelector: function () {
                    return null;
                },
                querySelectorAll: function () {
                    return [];
                },
                addEventListener: function () { },
                removeEventListener: function () { },
                dispatchEvent: function () { return true; }
            };
            nativeDocument.body = augmentNativePortalElement({}, "body", 1, 1);
            nativeDocument.head = augmentNativePortalElement({}, "head", 1, 1);
            nativeDocument.documentElement = augmentNativePortalElement({}, "html", 1, 1);
            nativeDocument.body.ownerDocument = nativeDocument;
            nativeDocument.head.ownerDocument = nativeDocument;
            nativeDocument.documentElement.ownerDocument = nativeDocument;
            globalThis.document = nativeDocument;
            globalThis.OffscreenCanvas = globalThis.OffscreenCanvas || createNativePortalCanvas;
            globalThis.HTMLCanvasElement = globalThis.HTMLCanvasElement || function HTMLCanvasElement() { };
            if (typeof window !== "undefined") {
                window.document = nativeDocument;
            }
            reportStatus("native-xr-portal:document-shim=1");
        } catch (error) {
            reportStatus("native-xr-portal:document-shim-error:" + String(error && error.message ? error.message : error));
        }
    }

    var base64Characters = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    var maxNativeImageLoads = 4;
    var activeNativeImageLoads = 0;
    var pendingNativeImageLoads = [];

    function toUint8Array(buffer) {
        if (buffer instanceof Uint8Array) {
            return buffer;
        }
        if (buffer instanceof ArrayBuffer) {
            return new Uint8Array(buffer);
        }
        if (ArrayBuffer.isView(buffer)) {
            return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
        }
        if (typeof buffer === "string") {
            var textBytes = new Uint8Array(buffer.length);
            for (var textIndex = 0; textIndex < buffer.length; textIndex++) {
                textBytes[textIndex] = buffer.charCodeAt(textIndex) & 0xff;
            }
            return textBytes;
        }
        return new Uint8Array(0);
    }

    function bytesToBase64(bytes) {
        var output = "";
        var index = 0;
        for (; index + 2 < bytes.length; index += 3) {
            var triplet = (bytes[index] << 16) | (bytes[index + 1] << 8) | bytes[index + 2];
            output += base64Characters[(triplet >> 18) & 63];
            output += base64Characters[(triplet >> 12) & 63];
            output += base64Characters[(triplet >> 6) & 63];
            output += base64Characters[triplet & 63];
        }
        if (index < bytes.length) {
            var remaining = bytes.length - index;
            var tail = bytes[index] << 16;
            if (remaining === 2) {
                tail |= bytes[index + 1] << 8;
            }
            output += base64Characters[(tail >> 18) & 63];
            output += base64Characters[(tail >> 12) & 63];
            output += remaining === 2 ? base64Characters[(tail >> 6) & 63] : "=";
            output += "=";
        }
        return output;
    }

    function markNativeImageAsBitmap(image) {
        if (image && typeof image.close !== "function") {
            image.close = function () {
                if (typeof image.dispose === "function") {
                    image.dispose();
                }
            };
        }
        return image;
    }

    function releaseNativeImageAfterUpload(image) {
        if (!image || typeof image.close !== "function") {
            return;
        }
        setTimeout(function () {
            try {
                image.close();
            } catch (error) {
                void error;
            }
        }, 0);
    }

    function pumpNativeImageLoadQueue() {
        while (activeNativeImageLoads < maxNativeImageLoads && pendingNativeImageLoads.length) {
            var task = pendingNativeImageLoads.shift();
            activeNativeImageLoads++;
            task(function () {
                activeNativeImageLoads--;
                pumpNativeImageLoadQueue();
            });
        }
    }

    function enqueueNativeImageLoad(task) {
        pendingNativeImageLoads.push(task);
        pumpNativeImageLoadQueue();
    }

    function imageFromNativeImageSource(source) {
        return new Promise(function (resolve, reject) {
            if (typeof _native === "undefined" || !_native.Image) {
                reject(new Error("Native image support is unavailable."));
                return;
            }

            var image = new _native.Image();
            image.onload = function () {
                resolve(markNativeImageAsBitmap(image));
            };
            image.onerror = function (error) {
                reject(error instanceof Error ? error : new Error("Native image decode failed."));
            };
            image.src = source;
        });
    }

    function imageFromDataUrl(dataUrl) {
        return imageFromNativeImageSource(dataUrl);
    }

    function imageFromArrayBuffer(buffer, mimeType) {
        var bytes = toUint8Array(buffer);
        if (!bytes.length) {
            return Promise.reject(new Error("Image buffer is empty."));
        }
        var dataUrl = "data:" + (mimeType || "application/octet-stream") + ";base64," + bytesToBase64(bytes);
        return imageFromDataUrl(dataUrl);
    }

    function installNativeWebGPUImageLoadingShim() {
        if (globalThis.__nativeArPortalImageLoadingShimInstalled) {
            return;
        }
        if (!BABYLON || !BABYLON.Tools || typeof BABYLON.Tools.LoadFile !== "function") {
            return;
        }
        if (typeof _native === "undefined" || !_native.Image) {
            reportStatus("native-xr-portal:image-shim-unavailable");
            return;
        }

        globalThis.__nativeArPortalImageLoadingShimInstalled = true;

        function reportImageError(onError, message, error) {
            reportStatus("native-xr-portal:image-error:" + message + (error && error.message ? ":" + error.message : ""));
            if (onError) {
                onError(message, error);
            }
        }

        var nativeBitmap = globalThis.createImageBitmap;
        var decodeBitmap = createPortalEncodedBitmapDecoder(
            typeof nativeBitmap === "function" ? nativeBitmap.bind(globalThis) : null, imageFromArrayBuffer);
        function decodeBuffer(buffer, mimeType, onLoad, onError) {
            enqueueNativeImageLoad(function (done) {
                decodeBitmap(buffer, mimeType).then(function (image) {
                    onLoad(image);
                    releaseNativeImageAfterUpload(image);
                    done();
                }).catch(function (error) {
                    reportImageError(onError, "decode", error);
                    done();
                });
            });
        }

        function loadImageWithNativeCanvas(source, onLoad, onError, offlineProvider, mimeType) {
            void offlineProvider;

            if (source && typeof source._getNativeImageData === "function") {
                onLoad(markNativeImageAsBitmap(source));
                return source;
            }

            if (source instanceof ArrayBuffer || ArrayBuffer.isView(source) || (source && typeof source.arrayBuffer === "function")) {
                decodeBuffer(source, mimeType, onLoad, onError);
                return null;
            }

            if (typeof source === "string") {
                enqueueNativeImageLoad(function (done) {
                    imageFromNativeImageSource(source).then(function (image) {
                        onLoad(image);
                        releaseNativeImageAfterUpload(image);
                        done();
                    }).catch(function (error) {
                        reportImageError(onError, source, error);
                        done();
                    });
                });
                return null;
            }

            reportImageError(onError, "unsupported-source", source);
            return null;
        }

        if (typeof nativeBitmap !== "function") {
            globalThis.createImageBitmap = function (source) {
                return source && typeof source._getNativeImageData === "function" ?
                    Promise.resolve(markNativeImageAsBitmap(source)) : decodeBitmap(source);
            };
        }

        BABYLON.Tools.LoadImage = loadImageWithNativeCanvas;
        if (BABYLON.FileTools) {
            BABYLON.FileTools.LoadImage = loadImageWithNativeCanvas;
        }
        if (BABYLON.Engine) {
            BABYLON.Engine._FileToolsLoadImage = loadImageWithNativeCanvas;
        }
        if (BABYLON.ThinEngine) {
            BABYLON.ThinEngine._FileToolsLoadImage = loadImageWithNativeCanvas;
        }
        if (BABYLON.AbstractEngine) {
            BABYLON.AbstractEngine._FileToolsLoadImage = loadImageWithNativeCanvas;
        }

        reportStatus("native-xr-portal:image-shim=1");
    }

    function installNativePortalAssetUrlShim() {
        if (!BABYLON || !BABYLON.Tools || globalThis.__nativeArPortalAssetUrlShimInstalled) {
            return;
        }

        globalThis.__nativeArPortalAssetUrlShimInstalled = true;
        var originalGetAssetUrl = BABYLON.Tools.GetAssetUrl;
        BABYLON.Tools.GetAssetUrl = function (url) {
            if (String(url || "") === "https://assets.babylonjs.com/core/blue_noise/blue_noise_rgb.png") {
                return ASSET_ROOT_URL + BLUE_NOISE_FILE;
            }
            return originalGetAssetUrl ? originalGetAssetUrl.call(BABYLON.Tools, url) : url;
        };
        reportStatus("native-xr-portal:asset-url-shim=1");
    }

    function logTextureReadiness(scene, totalTextureCount, label) {
        var readyTextures = 0;
        var pendingSamples = [];
        for (var textureIndex = 0; textureIndex < (scene.textures || []).length; textureIndex++) {
            var texture = scene.textures[textureIndex];
            try {
                if (!texture || typeof texture.isReady !== "function" || texture.isReady()) {
                    readyTextures++;
                } else if (pendingSamples.length < 3) {
                    pendingSamples.push(compactResourceName(texture.url || texture.name || "unnamed"));
                }
            } catch (error) {
                if (pendingSamples.length < 3) {
                    pendingSamples.push("error:" + String(error && error.message ? error.message : error));
                }
            }
        }
        reportStatus("native-xr-portal:textures-ready:" + label + "=" + String(readyTextures) + "/" + String(totalTextureCount) +
            (pendingSamples.length ? ":pending=" + pendingSamples.join("|") : ""));
    }

    function materialNameMatches(material, expression) {
        return expression.test(String(material && material.name ? material.name : "").toLowerCase());
    }

    function isPortalBackdropMaterial(material) {
        return materialNameMatches(material, /pano|fond|mountain|sky|ciel|background|welcome/);
    }

    function applyRealtimeMaterialOverrides(scene) {
        if (globalThis.__nativeArPortalUseRealtimeLighting === false) {
            return;
        }

        var pbrCount = 0;
        var emissiveCount = 0;
        var sharedAmbientTextureCount = 0;
        var environmentReflectionCount = 0;
        for (var materialIndex = 0; materialIndex < scene.materials.length; materialIndex++) {
            var material = scene.materials[materialIndex];
            if (!material) {
                continue;
            }

            if ("unlit" in material) {
                material.unlit = false;
            }
            if ("disableLighting" in material) {
                material.disableLighting = false;
            }
            if ("environmentIntensity" in material) {
                material.environmentIntensity = 1.08;
            }
            if ("directIntensity" in material) {
                material.directIntensity = 0.65;
            }

            if (isPortalBackdropMaterial(material)) {
                if ("unlit" in material) {
                    material.unlit = true;
                }
                if ("disableLighting" in material) {
                    material.disableLighting = true;
                }
                if ("emissiveTexture" in material && !material.emissiveTexture && material.albedoTexture) {
                    material.emissiveTexture = material.albedoTexture;
                }
                if ("emissiveColor" in material) {
                    material.emissiveColor = new BABYLON.Color3(1, 1, 1);
                }
                if ("emissiveIntensity" in material) {
                    material.emissiveIntensity = 1.0;
                }
                if ("metallic" in material) {
                    material.metallic = 0;
                }
                if ("roughness" in material) {
                    material.roughness = 1;
                }
                emissiveCount++;
                continue;
            }

            // Mirror the GLB tuner without including painted markings, grass, or car materials.
            var isGroundMaterial = material.name === "New road" || material.name === "Trottoir" || material.name === "Trottoir3";
            if ("metallic" in material && "roughness" in material) {
                pbrCount++;
                if (isGroundMaterial) {
                    material.metallic = 0;
                    material.roughness = material.name === "New road" ? 0.95 : 0.9;
                    if (material.albedoTexture && "anisotropicFilteringLevel" in material.albedoTexture) {
                        material.albedoTexture.anisotropicFilteringLevel = Math.max(4, Number(material.albedoTexture.anisotropicFilteringLevel || 1));
                    }
                } else if (materialNameMatches(material, /metal|carrosserie|chrome|wheel|wheels|reactor|plate|vents|delorean/)) {
                    material.metallic = materialNameMatches(material, /seat|volant|convecteur/) ? 0.25 : 0.8;
                    material.roughness = materialNameMatches(material, /carrosserie|chrome|plate/) ? 0.2 : 0.34;
                } else if (materialNameMatches(material, /cable|grid/)) {
                    material.metallic = 0.35;
                    material.roughness = 0.36;
                } else if (material.roughness === undefined || material.roughness > 0.85) {
                    material.roughness = 0.72;
                }

                if (materialNameMatches(material, /glass|vitre|window/)) {
                    material.metallic = 0;
                    material.roughness = 0.08;
                    material.alpha = Math.min(Number(material.alpha || 1), materialNameMatches(material, /delorean/) ? 0.42 : 0.62);
                }
            }

            if (globalThis.__nativeArPortalUseEnvironmentReflectionOverride === true && scene.environmentTexture && isPortalReflectiveMaterial(material)) {
                if ("reflectionTexture" in material) {
                    material.reflectionTexture = scene.environmentTexture;
                }
                if ("environmentIntensity" in material) {
                    material.environmentIntensity = materialNameMatches(material, /carrosserie|chrome|plate/) ? 1.42 : 1.22;
                }
                environmentReflectionCount++;
            }

            if (isGroundMaterial) {
                if ("emissiveTexture" in material) {
                    material.emissiveTexture = null;
                }
                if ("emissiveColor" in material) {
                    material.emissiveColor = new BABYLON.Color3(0, 0, 0);
                }
            } else if (materialNameMatches(material, /neon|feux|flare|convecteur_light/)) {
                if ("emissiveTexture" in material && !material.emissiveTexture && material.albedoTexture) {
                    material.emissiveTexture = material.albedoTexture;
                }
                if ("emissiveColor" in material) {
                    material.emissiveColor = new BABYLON.Color3(0.82, 0.82, 0.82);
                }
                if ("emissiveIntensity" in material) {
                    material.emissiveIntensity = 1.15;
                }
                emissiveCount++;
            } else if (materialNameMatches(material, /lampe|lamp/)) {
                if ("emissiveTexture" in material && !material.emissiveTexture && material.albedoTexture) {
                    material.emissiveTexture = material.albedoTexture;
                }
                if ("emissiveColor" in material) {
                    material.emissiveColor = new BABYLON.Color3(0.34, 0.34, 0.34);
                }
                if ("emissiveIntensity" in material) {
                    material.emissiveIntensity = 0.35;
                }
                emissiveCount++;
            } else if (material.albedoTexture && "emissiveTexture" in material && "emissiveColor" in material && !materialNameMatches(material, /sky|glass|vitre|window|metal|chrome|carrosserie/)) {
                material.emissiveTexture = material.albedoTexture;
                material.emissiveColor = new BABYLON.Color3(0.16, 0.16, 0.16);
                sharedAmbientTextureCount++;
            }
        }

        reportStatus("native-xr-portal:realtime-materials:pbr=" + String(pbrCount) +
            ":emissive=" + String(emissiveCount) +
            ":sharedAmbient=" + String(sharedAmbientTextureCount) +
            ":envReflections=" + String(environmentReflectionCount));
    }

    function logPortalMaterialParity(scene) {
        var backdropCount = 0;
        var unlitBackdropCount = 0;
        var emissiveBackdropCount = 0;
        var reflectiveCount = 0;
        var environmentReflectionCount = 0;
        var lampCount = 0;
        var emissiveLampCount = 0;
        var issueSamples = [];

        for (var materialIndex = 0; materialIndex < scene.materials.length; materialIndex++) {
            var material = scene.materials[materialIndex];
            if (!material) {
                continue;
            }

            var materialName = compactResourceName(material.name || "unnamed");
            if (isPortalBackdropMaterial(material)) {
                backdropCount++;
                if (material.unlit === true || material.disableLighting === true) {
                    unlitBackdropCount++;
                } else if (issueSamples.length < 4) {
                    issueSamples.push(materialName + ":lit-backdrop");
                }
                if (material.emissiveTexture || material.emissiveColor) {
                    emissiveBackdropCount++;
                } else if (issueSamples.length < 4) {
                    issueSamples.push(materialName + ":no-emissive");
                }
            }

            if (isPortalReflectiveMaterial(material)) {
                reflectiveCount++;
                if (material.reflectionTexture === scene.environmentTexture || (!material.reflectionTexture && scene.environmentTexture)) {
                    environmentReflectionCount++;
                } else if (issueSamples.length < 4) {
                    issueSamples.push(materialName + ":no-env-reflection");
                }
            }

            if (materialNameMatches(material, /lampe|lamp|poteau|post/)) {
                lampCount++;
                if (material.emissiveTexture || material.emissiveColor) {
                    emissiveLampCount++;
                } else if (issueSamples.length < 4) {
                    issueSamples.push(materialName + ":lamp-not-emissive");
                }
            }
        }

        reportStatus("native-xr-portal:material-parity:backdrops=" + String(unlitBackdropCount) + "/" + String(backdropCount) +
            ":backdropEmissive=" + String(emissiveBackdropCount) + "/" + String(backdropCount) +
            ":reflectiveEnv=" + String(environmentReflectionCount) + "/" + String(reflectiveCount) +
            ":lampEmissive=" + String(emissiveLampCount) + "/" + String(lampCount) +
            ":issues=" + String(issueSamples.length));
        if (issueSamples.length) {
            reportStatus("native-xr-portal:material-parity-issues:" + issueSamples.join("|"));
        }
    }

    function configurePortalRealtimeLights(scene, meshes) {
        if (globalThis.__nativeArPortalUseRealtimeLighting === false) {
            return;
        }

        var importedLightCount = 0;
        for (var lightIndex = scene.lights.length - 1; lightIndex >= 0; lightIndex--) {
            var light = scene.lights[lightIndex];
            if (!light || /^native-xr-portal-/.test(String(light.name || ""))) {
                continue;
            }
            if (globalThis.__nativeArPortalUseImportedPunctualLights === true) {
                importedLightCount++;
                if ("intensity" in light) {
                    light.intensity = Math.max(Number(light.intensity || 0), 0.55);
                }
                includeOnlyPortalMeshes(light, meshes);
            } else if (typeof light.dispose === "function") {
                light.dispose();
            }
        }

        if (globalThis.__nativeArPortalUseDirectionalFillLight === true) {
            var key = new BABYLON.DirectionalLight("native-xr-portal-key-light", new BABYLON.Vector3(0.35, -0.82, 0.42), scene);
            key.intensity = 0.55;
            key.diffuse = new BABYLON.Color3(1.0, 0.96, 0.9);
            key.specular = new BABYLON.Color3(0.55, 0.58, 0.62);
            includeOnlyPortalMeshes(key, meshes);
        }

        var fill = new BABYLON.HemisphericLight("native-xr-portal-fill-light", new BABYLON.Vector3(-0.25, 1.0, 0.35), scene);
        fill.intensity = 0.48;
        fill.diffuse = new BABYLON.Color3(0.78, 0.88, 1.0);
        fill.groundColor = new BABYLON.Color3(0.28, 0.22, 0.18);
        includeOnlyPortalMeshes(fill, meshes);

        reportStatus("native-xr-portal:lights=runtime-fill:imported=" + String(importedLightCount));
    }

    function isPortalReflectiveMaterial(material) {
        return materialNameMatches(material, /carrosserie|chrome|delorean|reactor|plate|wheel|wheels|metal_01|convecteur/);
    }

    function isPortalProbeRenderMesh(mesh) {
        if (!mesh || !mesh.getTotalVertices || mesh.getTotalVertices() <= 0 || !mesh.isEnabled()) {
            return false;
        }
        var name = String(mesh.name || "").toLowerCase();
        if (/d1_|delorean/.test(name)) {
            return false;
        }
        if (mesh.material && isPortalReflectiveMaterial(mesh.material)) {
            return false;
        }
        if (Array.isArray(mesh.subMeshes)) {
            for (var i = 0; i < mesh.subMeshes.length; i++) {
                var sub = mesh.subMeshes[i];
                var mat = sub && typeof sub.getMaterial === "function" ? sub.getMaterial() : null;
                if (mat && isPortalReflectiveMaterial(mat)) {
                    return false;
                }
            }
        }
        return true;
    }

    function computePortalReflectionProbePosition(meshes, fallback) {
        var center = new BABYLON.Vector3();
        var count = 0;
        for (var meshIndex = 0; meshIndex < meshes.length; meshIndex++) {
            var mesh = meshes[meshIndex];
            if (!mesh || !/d1_|delorean/i.test(String(mesh.name || "")) || !mesh.getBoundingInfo) {
                continue;
            }
            mesh.computeWorldMatrix(true);
            center.addInPlace(mesh.getBoundingInfo().boundingBox.centerWorld);
            count++;
        }

        if (count > 0) {
            center.scaleInPlace(1 / count);
            center.y += 0.45;
            return center;
        }

        return fallback ? fallback.clone() : BABYLON.Vector3.Zero();
    }

    function createPlayspaceFloorReflectionProxy(scene, rootPortal) {
        if (!BABYLON.MeshBuilder || typeof BABYLON.MeshBuilder.CreateGround !== "function") {
            return null;
        }
        var floor = BABYLON.MeshBuilder.CreateGround("native-xr-portal-playspace-floor-reflection", {
            width: 6,
            height: 6,
            subdivisions: 1
        }, scene);
        if (rootPortal) {
            floor.parent = rootPortal;
        }
        // Local -Z of rootPortal extends outside the doorway into the user's physical playspace.
        floor.position.set(0, 0.002, -3.0);
        floor.isPickable = false;
        floor.receiveShadows = false;
        floor.isVisible = false;
        var mat = new BABYLON.StandardMaterial("native-xr-portal-playspace-floor-reflection-mat", scene);
        mat.diffuseColor = new BABYLON.Color3(0.46, 0.44, 0.41);
        mat.emissiveColor = new BABYLON.Color3(0.16, 0.16, 0.15);
        mat.specularColor = new BABYLON.Color3(0.12, 0.12, 0.12);
        mat.backFaceCulling = false;
        floor.material = mat;
        return floor;
    }

    function collectDoorwayProbeMeshes(doorway) {
        var result = [];
        if (!doorway) return result;
        var candidates = [doorway.left, doorway.right, doorway.top];
        for (var i = 0; i < candidates.length; i++) {
            var mesh = candidates[i];
            if (mesh && typeof mesh.getTotalVertices === "function" && mesh.getTotalVertices() > 0 && result.indexOf(mesh) < 0) {
                result.push(mesh);
            }
        }
        return result;
    }

    function collectControllerProbeMeshes(xr) {
        var result = [];
        var controllers = xr && xr.input && Array.isArray(xr.input.controllers) ? xr.input.controllers : [];
        function addMeshTree(root) {
            if (!root) return;
            if (typeof root.getTotalVertices === "function" && root.getTotalVertices() > 0 &&
                (typeof root.isEnabled !== "function" || root.isEnabled()) && result.indexOf(root) < 0) {
                result.push(root);
            }
            if (typeof root.getChildMeshes === "function") {
                var children = root.getChildMeshes(false);
                for (var c = 0; c < children.length; c++) {
                    var child = children[c];
                    if (child && typeof child.getTotalVertices === "function" && child.getTotalVertices() > 0 &&
                        (typeof child.isEnabled !== "function" || child.isEnabled()) && result.indexOf(child) < 0) {
                        result.push(child);
                    }
                }
            }
        }
        for (var i = 0; i < controllers.length; i++) {
            var controller = controllers[i];
            if (!controller) continue;
            if (controller.motionController && controller.motionController.rootMesh) {
                addMeshTree(controller.motionController.rootMesh);
            }
            if (controller.grip) {
                addMeshTree(controller.grip);
            }
        }
        return result;
    }

    function createSceneReflectionProbeForPortal(scene, meshes, fallbackPosition, extras) {
        if (globalThis.__nativeArPortalUseSceneReflectionProbe === false || !BABYLON.ReflectionProbe) {
            reportStatus("native-xr-portal:reflection-probe=disabled");
            return null;
        }

        try {
            var size = Math.max(64, Math.min(256, Number(globalThis.__nativeArPortalReflectionProbeSize || (globalThis.__questPortalNative2x ? 64 : 128))));
            var hz = Number(globalThis.__nativeArPortalReflectionProbeHz);
            if (!Number.isFinite(hz) || hz < 0) hz = 1.0;
            var liveIntervalMs = hz > 0 ? Math.round(1000 / Math.max(0.5, Math.min(4, hz))) : 0;
            var probe = new BABYLON.ReflectionProbe("native-xr-portal-scene-probe", size, scene, true);
            probe.samples = 1;
            probe.refreshRate = BABYLON.RenderTargetTexture && BABYLON.RenderTargetTexture.REFRESHRATE_RENDER_ONCE !== undefined ? BABYLON.RenderTargetTexture.REFRESHRATE_RENDER_ONCE : 1;
            probe.position.copyFrom(computePortalReflectionProbePosition(meshes, fallbackPosition));
            if (probe.cubeTexture) {
                probe.cubeTexture.renderParticles = false;
                probe.cubeTexture.renderSprites = false;
                // Avoid triggering async GPU readback (_sphericalPolynomialPromise) that stalls PBRMaterial readiness.
                var envTex = scene.environmentTexture;
                if (envTex && envTex.irradianceTexture) {
                    probe.cubeTexture.irradianceTexture = envTex.irradianceTexture;
                }
                if (envTex && envTex.sphericalPolynomial) {
                    probe.cubeTexture.sphericalPolynomial = envTex.sphericalPolynomial;
                } else if (BABYLON.SphericalPolynomial) {
                    probe.cubeTexture.sphericalPolynomial = new BABYLON.SphericalPolynomial();
                }
                // Stagger initial 6 faces 1-per-frame so placement never stalls on 6 faces + 72 mip passes.
                probe.cubeTexture._singleCubeFaceIndex = 0;
            }

            var worldRenderMeshes = [];
            for (var meshIndex = 0; meshIndex < meshes.length; meshIndex++) {
                if (isPortalProbeRenderMesh(meshes[meshIndex])) {
                    worldRenderMeshes.push(meshes[meshIndex]);
                }
            }

            var playspaceFloor = extras && extras.rootPortal ? createPlayspaceFloorReflectionProxy(scene, extras.rootPortal) : null;
            var doorFrameCount = 0;
            var controllerMeshCount = 0;
            var probeRenderListDirty = false;

            function syncProbeRenderList() {
                var list = worldRenderMeshes.slice();
                var doorMeshes = collectDoorwayProbeMeshes(extras && extras.doorway);
                doorFrameCount = doorMeshes.length;
                for (var d = 0; d < doorMeshes.length; d++) {
                    if (list.indexOf(doorMeshes[d]) < 0) list.push(doorMeshes[d]);
                }
                if (playspaceFloor && list.indexOf(playspaceFloor) < 0) {
                    list.push(playspaceFloor);
                }
                var ctrlMeshes = collectControllerProbeMeshes(extras && extras.xr);
                controllerMeshCount = ctrlMeshes.length;
                for (var c = 0; c < ctrlMeshes.length; c++) {
                    if (list.indexOf(ctrlMeshes[c]) < 0) list.push(ctrlMeshes[c]);
                }
                probe.renderList = list;
                probeRenderListDirty = false;
                return list;
            }

            // Reveal the exterior playspace floor proxy only while capturing probe faces so it never
            // occludes AR passthrough or writes into main eye depth/AO passes.
            if (playspaceFloor && probe.cubeTexture && probe.cubeTexture.onBeforeRenderObservable && probe.cubeTexture.onAfterRenderObservable) {
                var probeBeforeObs = probe.cubeTexture.onBeforeRenderObservable.add(function () {
                    if (playspaceFloor && !playspaceFloor.isDisposed()) playspaceFloor.isVisible = true;
                });
                var probeAfterObs = probe.cubeTexture.onAfterRenderObservable.add(function () {
                    if (playspaceFloor && !playspaceFloor.isDisposed()) playspaceFloor.isVisible = false;
                });
                if (scene._observersDrawingIntoCameraTarget) {
                    scene._observersDrawingIntoCameraTarget.set(probeBeforeObs, function () { return false; });
                    scene._observersDrawingIntoCameraTarget.set(probeAfterObs, function () { return false; });
                }
            }

            var initialList = syncProbeRenderList();

            var reflectiveMaterials = [];
            for (var materialIndex = 0; materialIndex < scene.materials.length; materialIndex++) {
                var material = scene.materials[materialIndex];
                if (material && isPortalReflectiveMaterial(material) && "reflectionTexture" in material) {
                    reflectiveMaterials.push(material);
                }
            }
            var materialCount = reflectiveMaterials.length;
            var probeAttached = false;
            var probeInCustomTargets = false;
            function removeProbeFromCustomTargets() {
                if (!probeInCustomTargets || !Array.isArray(scene.customRenderTargets) || !probe.cubeTexture) return;
                var idx = scene.customRenderTargets.indexOf(probe.cubeTexture);
                if (idx >= 0) scene.customRenderTargets.splice(idx, 1);
                probeInCustomTargets = false;
            }
            function attachProbeToReflectiveMaterials() {
                if (probeAttached) return;
                probeAttached = true;
                removeProbeFromCustomTargets();
                for (var mi = 0; mi < reflectiveMaterials.length; mi++) {
                    var mat = reflectiveMaterials[mi];
                    if (!mat) continue;
                    var wasFrozen = !!mat.isFrozen;
                    if (wasFrozen && typeof mat.unfreeze === "function") mat.unfreeze();
                    mat.reflectionTexture = probe.cubeTexture;
                    if ("environmentIntensity" in mat) {
                        mat.environmentIntensity = 1.15;
                    }
                    if (wasFrozen && typeof mat.freeze === "function") mat.freeze();
                }
                globalThis.__nativeArPortalMaterialGeneration = (globalThis.__nativeArPortalMaterialGeneration || 0) + 1;
            }

            var xrInput = extras && extras.xr && extras.xr.input;
            var controllerObservers = [];
            function watchController(controller) {
                if (!controller || !controller.onMotionControllerInitObservable) return;
                var initObs = controller.onMotionControllerInitObservable.add(function (motionController) {
                    syncProbeRenderList();
                    if (motionController && motionController.onModelLoadedObservable) {
                        motionController.onModelLoadedObservable.addOnce(function () {
                            syncProbeRenderList();
                        });
                    }
                });
                controllerObservers.push({ observable: controller.onMotionControllerInitObservable, observer: initObs });
            }
            if (xrInput) {
                if (Array.isArray(xrInput.controllers)) {
                    for (var ci = 0; ci < xrInput.controllers.length; ci++) watchController(xrInput.controllers[ci]);
                }
                if (xrInput.onControllerAddedObservable) {
                    var addObs = xrInput.onControllerAddedObservable.add(function (controller) {
                        watchController(controller);
                        syncProbeRenderList();
                    });
                    controllerObservers.push({ observable: xrInput.onControllerAddedObservable, observer: addObs });
                }
                if (xrInput.onControllerRemovedObservable) {
                    var remObs = xrInput.onControllerRemovedObservable.add(function () {
                        syncProbeRenderList();
                    });
                    controllerObservers.push({ observable: xrInput.onControllerRemovedObservable, observer: remObs });
                }
            }

            // Mark all internal ReflectionProbe observers as non-drawing so cubemap face updates
            // never cancel Scene's deferred camera clear or split the multiview MSAA swapchain pass.
            if (probe.cubeTexture && scene._observersDrawingIntoCameraTarget) {
                var probeObservables = [
                    probe.cubeTexture.onBeforeBindObservable,
                    probe.cubeTexture.onBeforeRenderObservable,
                    probe.cubeTexture.onAfterRenderObservable,
                    probe.cubeTexture.onClearObservable,
                    probe.cubeTexture.onAfterUnbindObservable
                ];
                for (var poi = 0; poi < probeObservables.length; poi++) {
                    var pObsList = probeObservables[poi] && probeObservables[poi].observers;
                    if (!pObsList) continue;
                    for (var pj = 0; pj < pObsList.length; pj++) {
                        if (!scene._observersDrawingIntoCameraTarget.has(pObsList[pj])) {
                            scene._observersDrawingIntoCameraTarget.set(pObsList[pj], function () { return false; });
                        }
                    }
                }
            }

            if (probe.cubeTexture && typeof probe.cubeTexture.resetRefreshCounter === "function") {
                probe.cubeTexture.resetRefreshCounter();
            }

            var refreshObserver = null;
            if (scene.onBeforeRenderObservable && probe.cubeTexture && typeof probe.cubeTexture.resetRefreshCounter === "function") {
                var clock = typeof globalThis.__nativeArPortalNowMs === "function"
                    ? globalThis.__nativeArPortalNowMs
                    : (typeof performance !== "undefined" && typeof performance.now === "function" ? function () { return performance.now(); } : Date.now);
                var hasUnbindObservable = !!probe.cubeTexture.onAfterUnbindObservable;
                var baseFaceIntervalMs = liveIntervalMs > 0 ? Math.max(250, Math.round(liveIntervalMs / 4)) : 0;
                var initialFacesCaptured = 0;
                var nextFace = 1;
                var initialCaptureDone = false;
                var lastRefreshMs = clock();
                var facePending = hasUnbindObservable;
                if (hasUnbindObservable) {
                    // Schedule the probe in customRenderTargets until all 6 initial faces finish and
                    // attachProbeToReflectiveMaterials wires it to reflective materials (which then
                    // drive subsequent refreshes via Material.getRenderTargetTextures).
                    if (Array.isArray(scene.customRenderTargets) && scene.customRenderTargets.indexOf(probe.cubeTexture) < 0) {
                        scene.customRenderTargets.push(probe.cubeTexture);
                        probeInCustomTargets = true;
                    }
                    var probeUnbindObs = probe.cubeTexture.onAfterUnbindObservable.add(function () {
                        facePending = false;
                        lastRefreshMs = clock();
                        if (!initialCaptureDone) {
                            initialFacesCaptured++;
                            if (initialFacesCaptured >= 6) {
                                initialCaptureDone = true;
                                nextFace = 0;
                                attachProbeToReflectiveMaterials();
                            }
                        }
                    });
                    if (scene._observersDrawingIntoCameraTarget) {
                        scene._observersDrawingIntoCameraTarget.set(probeUnbindObs, function () { return false; });
                    }
                } else {
                    attachProbeToReflectiveMaterials();
                    initialCaptureDone = true;
                }
                refreshObserver = scene.onBeforeRenderObservable.add(function () {
                    if (scene.isDisposed || !probe.cubeTexture || facePending) return;
                    var budget = globalThis.__nativeArPortalBudget;
                    if (!initialCaptureDone) {
                        // Fill faces 1..5 one per frame while skipping heavy AO/GBuf frames after face 0.
                        if (budget && budget.heavyPassThisFrame && initialFacesCaptured > 0) return;
                        probe.cubeTexture._singleCubeFaceIndex = initialFacesCaptured;
                        if (hasUnbindObservable) facePending = true;
                        probe.cubeTexture.resetRefreshCounter();
                        return;
                    }
                    if (liveIntervalMs <= 0) return;
                    var now = clock();
                    var elapsed = now - lastRefreshMs;
                    var emaGpu = budget && Number.isFinite(budget.emaGpuMs) ? budget.emaGpuMs : 0;
                    var emaFrame = budget && Number.isFinite(budget.emaFrameMs) ? budget.emaFrameMs : 0;
                    var loadMs = Math.max(emaGpu, emaFrame * 0.72);
                    // Cache reflections like an irradiance cache under load: refresh quickly when GPU has
                    // headroom (<45 ms, e.g. Pico 4 Ultra), or at a low non-stalling cadence on Quest 1.
                    var unloadedIntervalMs = hasUnbindObservable ? baseFaceIntervalMs : liveIntervalMs;
                    var dynamicIntervalMs = loadMs >= 54 ? Math.max(liveIntervalMs, 3500) : (loadMs >= 44 ? Math.max(liveIntervalMs, 2200) : unloadedIntervalMs);
                    if (elapsed < dynamicIntervalMs) return;
                    // Never stack a cubemap face render onto the same frame as a G-buffer or AO compute pass
                    // unless the cache is older than 8 s.
                    if (budget && budget.heavyPassThisFrame && elapsed < 8000) return;
                    lastRefreshMs = now;
                    if (probeRenderListDirty || (extras && extras.doorway && doorFrameCount === 0)) {
                        syncProbeRenderList();
                    }
                    probe.cubeTexture._singleCubeFaceIndex = nextFace;
                    nextFace = (nextFace + 1) % 6;
                    if (hasUnbindObservable) facePending = true;
                    probe.cubeTexture.resetRefreshCounter();
                });
            } else {
                attachProbeToReflectiveMaterials();
            }

            if (scene.onDisposeObservable) {
                scene.onDisposeObservable.addOnce(function () {
                    removeProbeFromCustomTargets();
                    if (refreshObserver && scene.onBeforeRenderObservable) {
                        scene.onBeforeRenderObservable.remove(refreshObserver);
                    }
                    for (var oi = 0; oi < controllerObservers.length; oi++) {
                        controllerObservers[oi].observable.remove(controllerObservers[oi].observer);
                    }
                    if (playspaceFloor && !playspaceFloor.isDisposed()) {
                        playspaceFloor.dispose(false, true);
                    }
                });
            }

            probe._syncPortalRenderList = syncProbeRenderList;
            probe._playspaceFloorProxy = playspaceFloor;
            probe._liveIntervalMs = liveIntervalMs;

            reportStatus("native-xr-portal:reflection-probe=scene:size=" + String(size) +
                ":hz=" + String(hz > 0 ? (1000 / liveIntervalMs).toFixed(2) : "0") +
                ":meshes=" + String(initialList.length) +
                ":doorFrame=" + String(doorFrameCount) +
                ":playspaceFloor=" + String(playspaceFloor ? 1 : 0) +
                ":controllerMeshes=" + String(controllerMeshCount) +
                ":materials=" + String(materialCount) +
                ":position=" + formatVector3(probe.position));
            return probe;
        } catch (error) {
            reportStatus("native-xr-portal:reflection-probe-error:" + String(error && error.message ? error.message : error));
            return null;
        }
    }

    async function createPortalEnvironmentTexture(scene) {
        if (globalThis.__nativeArPortalUseRealtimeLighting === false || !BABYLON.CubeTexture) {
            return null;
        }

        try {
            var environmentUrl = ASSET_ROOT_URL + ENVIRONMENT_CUBE_FILE;
            var irradiance = JSON.parse(await BABYLON.Tools.LoadFileAsync(environmentUrl + ".json", false));
            if (scene.isDisposed) return null;
            if (!Array.isArray(irradiance.coefficients) || irradiance.coefficients.length !== 9 ||
                !irradiance.coefficients.every(function (row) { return Array.isArray(row) && row.length === 3 && row.every(Number.isFinite); })) {
                throw new Error("Invalid diffuse irradiance in " + environmentUrl + ".json");
            }
            var signalReady;
            var ready = new Promise(function (resolve) { signalReady = resolve; });
            var cancelled = scene.onDisposeObservable.addOnce(signalReady);
            var environmentTexture = new BABYLON.CubeTexture(
                environmentUrl,
                scene,
                {
                    // Passing an explicit empty file list keeps Babylon from expanding
                    // a single compressed cubemap into six cascade URLs.
                    files: [],
                    noMipmap: false,
                    forcedExtension: ".ktx",
                    createPolynomials: false,
                    lodScale: 0.8,
                    lodOffset: 0,
                    useSRGBBuffer: true,
                    onLoad: function () {
                        cancelled.remove();
                        signalReady();
                        reportStatus("native-xr-portal:environment-ready");
                    },
                    onError: function (message, exception) {
                        cancelled.remove();
                        signalReady();
                        reportStatus("native-xr-portal:environment-error:" + String(message || "") +
                            (exception && exception.message ? ":" + exception.message : ""));
                    }
                });
            environmentTexture.name = "native-xr-portal-environment";
            environmentTexture.sphericalPolynomial = BABYLON.SphericalPolynomial.FromArray(irradiance.coefficients);
            environmentTexture.coordinatesMode = BABYLON.Texture.CUBIC_MODE;
            environmentTexture.level = 1.0;
            scene.environmentTexture = environmentTexture;
            scene.environmentIntensity = 1.0;
            reportStatus("native-xr-portal:environment=ktx-cube");
            return { texture: environmentTexture, ready: ready };
        } catch (error) {
            if (cancelled) cancelled.remove();
            reportStatus("native-xr-portal:environment-error:" + String(error && error.message ? error.message : error));
            return null;
        }
    }

    function enablePortalSSAO2(scene, camera, mask, emitter) {
        if (globalThis.__nativeArPortalUseSSAO2 === false || !BABYLON.SSAO2RenderingPipeline) {
            reportStatus("native-xr-portal:ssao2=disabled");
            return null;
        }

        try {
            var ratio = {
                ssaoRatio: Math.max(0.25, Math.min(1, Number(globalThis.__nativeArPortalSSAOScale || 0.45))),
                blurRatio: Math.max(0.25, Math.min(1, Number(globalThis.__nativeArPortalSSAOBlurScale || 0.5)))
            };
            var usePrePass = globalThis.__nativeArPortalSSAOUsePrePass === true;
            var renderer = usePrePass
                ? (scene.prePassRenderer || (typeof scene.enablePrePassRenderer === "function" ? scene.enablePrePassRenderer() : null))
                : createPortalAoGeometryRenderer(scene, camera, globalThis.__nativeArPortalTwoByTwoAoGeometry ? ratio.ssaoRatio : undefined);
            if (!renderer) {
                reportStatus("native-xr-portal:ssao2=disabled:" + (usePrePass ? "no-pre-pass" : "no-geometry-buffer"));
                return null;
            }
            if (globalThis.__nativeArPortalWorldNormals === true) {
                renderer.generateNormalsInWorldSpace = true;
            }
            var pipeline = new BABYLON.SSAO2RenderingPipeline("native-xr-portal-ssao2", scene, ratio, [camera], usePrePass ? false : renderer);
            if (!usePrePass && mask) routePortalMaskToGeometryDepth(renderer.getGBuffer(), mask, emitter);
            pipeline.samples = Math.max(4, Math.min(16, Number(globalThis.__nativeArPortalSSAOSamples || 8)));
            pipeline.textureSamples = 1;
            pipeline.radius = Math.max(0.05, Number(globalThis.__nativeArPortalSSAORadius || 0.85));
            pipeline.totalStrength = Math.max(0, Number(globalThis.__nativeArPortalSSAOStrength ?? 0.42));
            pipeline.base = Math.max(0, Math.min(1, Number(globalThis.__nativeArPortalSSAOBase ?? 0)));
            pipeline.maxZ = 48;
            pipeline.expensiveBlur = false;
            pipeline.bilateralSamples = 8;
            if ("epsilon" in pipeline) {
                pipeline.epsilon = 0.04;
            }
            if ("bilateralSoften" in pipeline) {
                pipeline.bilateralSoften = 0.45;
            }
            if ("bilateralTolerance" in pipeline) {
                pipeline.bilateralTolerance = 0.25;
            }
            reportStatus("native-xr-portal:ssao2=enabled:ratio=" + ratio.ssaoRatio.toFixed(2) +
                ":blur=" + ratio.blurRatio.toFixed(2) +
                ":samples=" + String(pipeline.samples) +
                ":radius=" + pipeline.radius.toFixed(2) +
                ":strength=" + pipeline.totalStrength.toFixed(2) +
                ":base=" + pipeline.base.toFixed(2));
            reportStatus("native-xr-portal:ssao2-renderer=" + (usePrePass ? "pre-pass" : "geometry-buffer"));
            return pipeline;
        } catch (error) {
            reportStatus("native-xr-portal:ssao2-error:" + String(error && error.message ? error.message : error));
            return null;
        }
    }

    function selectIblShadowCasters(meshes) {
        var maxCasters = Math.max(0, Number(globalThis.__nativeArPortalIblShadowMaxCasters || 96));
        var candidates = [];
        for (var meshIndex = 0; meshIndex < meshes.length; meshIndex++) {
            var mesh = meshes[meshIndex];
            if (!mesh || !mesh.getTotalVertices || mesh.getTotalVertices() <= 0 || !mesh.isEnabled()) {
                continue;
            }
            if (materialNameMatches(mesh.material, /sky|glass|vitre|neon|light|lampe|lamp|flare/)) {
                continue;
            }
            var vertexCount = Number(mesh.getTotalVertices() || 0);
            candidates.push({ mesh: mesh, score: vertexCount });
        }
        candidates.sort(function (a, b) {
            return b.score - a.score;
        });
        var selected = [];
        for (var index = 0; index < candidates.length && selected.length < maxCasters; index++) {
            selected.push(candidates[index].mesh);
        }
        return selected;
    }

    function enablePortalIblShadows(scene, camera, meshes) {
        if (globalThis.__nativeArPortalUseIblShadows === false || !BABYLON.IblShadowsRenderPipeline || !scene.environmentTexture) {
            reportStatus("native-xr-portal:ibl-shadows=disabled");
            return null;
        }

        try {
            var pipeline = new BABYLON.IblShadowsRenderPipeline("native-xr-portal-ibl-shadows", scene, {
                resolutionExp: Math.max(3, Math.min(6, Number(globalThis.__nativeArPortalIblShadowResolutionExp || 5))),
                shadowRenderSizeFactor: Math.max(0.2, Math.min(1, Number(globalThis.__nativeArPortalIblShadowScale || 0.35))),
                shadowOpacity: 0.28,
                voxelShadowOpacity: 0.32,
                ssShadowsEnabled: globalThis.__nativeArPortalIblShadowScreenSpace === true,
                ssShadowSampleCount: 4,
                ssShadowStride: 12,
                ssShadowDistanceScale: 0.95,
                ssShadowThicknessScale: 1.2,
                shadowRemanence: 0.88,
                sampleDirections: 1,
                triPlanarVoxelization: false
            }, [camera]);
            pipeline.coloredShadows = false;
            pipeline.addShadowReceivingMaterial();
            var casters = selectIblShadowCasters(meshes);
            pipeline.addShadowCastingMesh(casters);
            pipeline.toggleShadow(false);
            reportStatus("native-xr-portal:ibl-shadows=prepared:casters=" + String(casters.length));
            return pipeline;
        } catch (error) {
            reportStatus("native-xr-portal:ibl-shadows-error:" + String(error && error.message ? error.message : error));
            return null;
        }
    }

    function updatePortalIblShadowsAfterPlacement(pipeline) {
        if (!pipeline) {
            return;
        }

        try {
            pipeline.toggleShadow(true);
            pipeline.updateSceneBounds();
            pipeline.updateVoxelization();
            reportStatus("native-xr-portal:ibl-shadows=voxelizing");
        } catch (error) {
            reportStatus("native-xr-portal:ibl-shadows-update-error:" + String(error && error.message ? error.message : error));
        }
    }

    // Babylon copies XRView's forward-depth projection into each rig camera.
    // Reverse only the application's depth row: z' = w - z for WebGPU's [0,1].
    // Read the immutable per-eye source; never toggle an already-reversed matrix.
    function setPortalReversedProjection(matrix, projection, rightHanded) {
        var m = matrix.m;
        m[2] = projection[3] - projection[2];
        m[6] = projection[7] - projection[6];
        m[10] = (projection[11] - projection[10]) * (rightHanded ? 1 : -1);
        m[14] = projection[15] - projection[14];
        matrix.markAsUpdated();
    }

    function configurePortalXrDepth(engine, scene, experience) {
        if (!engine.isWebGPU || engine.useReverseDepthBuffer) return;
        var manager = experience.sessionManager;
        var camera = experience.camera;
        var enabled = false;
        var appliedFoveation = null;
        manager.onXRFrameObservable.add(function (frame) {
            var layers = frame.session.renderState.layers;
            if (layers && layers.length === 1 && typeof layers[0].fixedFoveation === "number") {
                var desiredFoveation = globalThis.__nativeArPortalFixedFoveation !== undefined
                    ? Number(globalThis.__nativeArPortalFixedFoveation)
                    : (globalThis.__questPortalNative2x ? 1.0 : 0.0);
                if (Number.isFinite(desiredFoveation) && desiredFoveation >= 0 && appliedFoveation !== desiredFoveation) {
                    layers[0].fixedFoveation = Math.min(1, desiredFoveation);
                    appliedFoveation = desiredFoveation;
                    reportStatus("native-xr-portal:xr-fixed-foveation=" + layers[0].fixedFoveation);
                }
            }
            // A compositor consuming depth needs its own depth-range contract.
            var available = !!layers && layers.length === 1 && layers[0].ignoreDepthValues === true;
            if (available !== enabled) {
                engine.useReverseDepthBuffer = enabled = available;
                reportStatus("native-xr-portal:xr-reversed-depth=" + enabled);
            }
            var pose = camera._lastXRViewerPose;
            if (!enabled || !pose) return;
            for (var i = 0; i < pose.views.length; i++) {
                var projection = pose.views[i].projectionMatrix;
                setPortalReversedProjection(camera.rigCameras[i].getProjectionMatrix(), projection, scene.useRightHandedSystem);
                if (i === 0) setPortalReversedProjection(camera.getProjectionMatrix(), projection, scene.useRightHandedSystem);
            }
        });
        manager.onXRSessionEnded.add(function () {
            if (enabled) engine.useReverseDepthBuffer = enabled = false;
        });
    }

    async function createPortalScene(engine) {
        reportStatus("native-xr-portal:local-createScene");
        ensureBrowserLocationForLoaders();
        installNativePortalDocumentShim();
        installNativeWebGPUImageLoadingShim();
        installNativePortalAssetUrlShim();
        engine.enableOfflineSupport = false;

        var canvas = typeof engine.getRenderingCanvas === "function" ? engine.getRenderingCanvas() : globalThis.canvas;
        var scene = new BABYLON.Scene(engine);
        scene.clearColor = new BABYLON.Color4(0, 0, 0, 0);
        if (globalThis.__nativeArPortalUseSceneStaticFastPath === true) {
            enableSceneStaticFastPath(scene);
        }

        var camera = new BABYLON.FreeCamera("camera1", new BABYLON.Vector3(0, 1, -5), scene);
        camera.setTarget(BABYLON.Vector3.Zero());
        if (canvas) {
            camera.attachControl(canvas, true);
        }

        var arAvailable = await BABYLON.WebXRSessionManager.IsSessionSupportedAsync("immersive-ar");
        var rectangle = { isVisible: false };
        if (!arAvailable) {
            reportStatus("native-xr-portal:ar-not-available");
            return scene;
        }

        function loadTownContainer() {
            return BABYLON.SceneLoader.LoadAssetContainerAsync(ASSET_ROOT_URL, HILL_VALLEY_FILE, scene);
        }
        var preloadTown = globalThis.__nativeArPortalPreloadTown;
        var dedicatedLaunch = globalThis.__nativeArPortalDedicatedLaunch === true || !!globalThis._playgroundOptions?.xrOnly;
        var prewarmBeforeXr = globalThis.__nativeArPortalPrewarmBeforeXr === true;
        var townTicket = (preloadTown === true || (preloadTown !== false && dedicatedLaunch && engine.isWebGPU)) ? preloadPortalTown(scene, loadTownContainer) : null;
        var xr;
        try {
            xr = await scene.createDefaultXRExperienceAsync({
                disableDefaultUI: true,
                // Placement uses a target ray or floor hit; the scene has no touch/grab targets.
                disableNearInteraction: true,
                disableTeleportation: true,
                inputOptions: globalThis.__babylonNativeControllerProfileRoot
                    ? { customControllersRepositoryURL: globalThis.__babylonNativeControllerProfileRoot }
                    : undefined,
                optionalFeatures: true
            });
            if (townTicket && prewarmBeforeXr) await townTicket.ready;
        } catch (error) {
            if (townTicket) townTicket.cancel();
            throw error;
        }

        globalThis.__nativeArPortalAttachControllerTiming?.(scene, xr);
        var fm = xr.baseExperience.featuresManager;
        if (engine.isWebGPU && BABYLON.WebXRLayers) {
            var useMultiview = Boolean(engine.getCaps && engine.getCaps().multiview);
            fm.enableFeature(BABYLON.WebXRLayers.Name, "latest", {
                preferMultiviewOnInit: useMultiview
            });
            configurePortalXrDepth(engine, scene, xr.baseExperience);
            reportStatus("native-xr-portal:webgpu-layers=enabled:multiview=" + useMultiview);
        }
        var nativeHitTestEntityTypes = globalThis.__nativeArPortalAllowEstimatedPointPlacement === true ? ["plane", "point"] : ["plane"];
        var xrTest = fm.enableFeature(BABYLON.WebXRHitTest.Name, "latest", {
            entityTypes: nativeHitTestEntityTypes
        }, true, false);
        var xrCamera = xr.baseExperience.camera;
        if (globalThis._playgroundOptions && globalThis._playgroundOptions.xrOnly === true) {
            xrCamera.skipUnusedParentFramebufferClear = true;
        }
        var environment = await createPortalEnvironmentTexture(scene);
        var nativePlaneDetector = null;
        var nativeAnchorSystem = null;
        var nativePortalAnchor = null;
        var nativePlaneUpdateLogTime = 0;
        var nativeFloorPlanes = Object.create(null);
        var nativeFloorPlaneCount = 0;
        var nativeFloorHitWaitLogTime = 0;
        var nativeHitPositionScratch = new BABYLON.Vector3();
        var hitFloorMatrix = new BABYLON.Matrix();

        function getPlaneSemanticType(plane) {
            try {
                if (plane && plane.xrPlane && plane.xrPlane.semanticLabel) return plane.xrPlane.semanticLabel;
                var sceneObject = plane && plane.xrPlane ? plane.xrPlane.parentSceneObject : null;
                return String(sceneObject && sceneObject.type ? sceneObject.type : "none");
            } catch (error) {
                return "none";
            }
        }

        function trackSemanticFloorPlane(plane) {
            if (portalAppearded || !plane || plane.id === undefined || plane.id === null) {
                return;
            }

            var key = String(plane.id);
            var isSemanticFloor = getPlaneSemanticType(plane) === "floor";
            var footprint = isSemanticFloor && updatePortalFloorFootprint(plane.polygonDefinition, BABYLON.Matrix.IdentityReadOnly, nativeFloorPlanes[key]);
            if (footprint) {
                footprint.space = plane.xrPlane && plane.xrPlane.planeSpace;
                footprint.localPolygon = plane.polygonDefinition;
                footprint.hitMatrix = footprint.hitMatrix || new BABYLON.Matrix();
                footprint.located = false;
                if (!nativeFloorPlanes[key]) {
                    nativeFloorPlaneCount++;
                }
                nativeFloorPlanes[key] = footprint;
            } else if (nativeFloorPlanes[key]) {
                delete nativeFloorPlanes[key];
                nativeFloorPlaneCount = Math.max(0, nativeFloorPlaneCount - 1);
            }
        }

        function untrackSemanticFloorPlane(plane) {
            if (!plane || plane.id === undefined || plane.id === null) {
                return;
            }

            var key = String(plane.id);
            if (nativeFloorPlanes[key]) {
                delete nativeFloorPlanes[key];
                nativeFloorPlaneCount = Math.max(0, nativeFloorPlaneCount - 1);
            }
        }

        function logFloorHitWaiting(results) {
            var now = performance.now();
            if (now - nativeFloorHitWaitLogTime < 1000) {
                return;
            }

            nativeFloorHitWaitLogTime = now;
            reportStatus("native-xr-portal:floor-hit-waiting:floorPlanes=" + String(nativeFloorPlaneCount) +
                ":results=" + String(results ? results.length : 0));
        }

        function requestNativePlaneDetection(reason) {
            try {
                var session = xr.baseExperience.sessionManager.session;
                if (session && typeof session.updateWorldTrackingState === "function") {
                    session.updateWorldTrackingState({
                        planeDetectionState: {
                            enabled: true
                        }
                    });
                    reportStatus("native-xr-portal:plane-detection-request:" + String(reason || "manual"));
                }
            } catch (error) {
                reportStatus("native-xr-portal:plane-detection-request-error:" + String(error && error.message ? error.message : error));
            }
        }

        if (globalThis.__nativeArPortalEnablePlaneDetection !== false && BABYLON.WebXRPlaneDetector) {
            try {
                nativePlaneDetector = fm.enableFeature(BABYLON.WebXRPlaneDetector.Name, "latest", {}, true, false);
                reportStatus("native-xr-portal:plane-detection=enabled");
                nativePlaneDetector.onPlaneAddedObservable.add(function (plane) {
                    trackSemanticFloorPlane(plane);
                    reportStatus("native-xr-portal:plane-added:id=" + String(plane && plane.id !== undefined ? plane.id : "none") +
                        ":type=" + getPlaneSemanticType(plane) +
                        ":points=" + String(plane && plane.polygonDefinition ? plane.polygonDefinition.length : 0) +
                        ":floorPlanes=" + String(nativeFloorPlaneCount));
                });
                nativePlaneDetector.onPlaneUpdatedObservable.add(function (plane) {
                    trackSemanticFloorPlane(plane);
                    var now = performance.now();
                    if (now - nativePlaneUpdateLogTime < 1000) {
                        return;
                    }
                    nativePlaneUpdateLogTime = now;
                    reportStatus("native-xr-portal:plane-updated:id=" + String(plane && plane.id !== undefined ? plane.id : "none") +
                        ":type=" + getPlaneSemanticType(plane) +
                        ":points=" + String(plane && plane.polygonDefinition ? plane.polygonDefinition.length : 0) +
                        ":floorPlanes=" + String(nativeFloorPlaneCount));
                });
                nativePlaneDetector.onPlaneRemovedObservable.add(function (plane) {
                    untrackSemanticFloorPlane(plane);
                    reportStatus("native-xr-portal:plane-removed:id=" + String(plane && plane.id !== undefined ? plane.id : "none") +
                        ":floorPlanes=" + String(nativeFloorPlaneCount));
                });
            } catch (error) {
                reportStatus("native-xr-portal:plane-detection-error:" + String(error && error.message ? error.message : error));
            }
        }
        if (globalThis.__nativeArPortalUseAnchors !== false && BABYLON.WebXRAnchorSystem) {
            try {
                nativeAnchorSystem = fm.enableFeature(BABYLON.WebXRAnchorSystem.Name, "latest", {
                    doNotRemoveAnchorsOnSessionEnded: false,
                    clearAnchorsOnSessionInit: true
                }, true, false);
                reportStatus("native-xr-portal:anchors=enabled");
            } catch (error) {
                reportStatus("native-xr-portal:anchors-error:" + String(error && error.message ? error.message : error));
            }
        }

        var gl = new BABYLON.GlowLayer("glow", scene, {
            mainTextureSamples: 1,
            mainTextureFixedSize: 64,
            blurKernelSize: 20
        });
        gl.neutralColor = new BABYLON.Color4(0, 0, 0, 0);
        gl.isEnabled = false;
        gl.intensity = 2.2;
        var glowTint = new BABYLON.Color3(0.04, 0.65, 1.0);
        var glowMeshIntensity = 2.35;
        gl.customEmissiveColorSelector = function (_mesh, _subMesh, _material, result) {
            result.set(glowTint.r, glowTint.g, glowTint.b, 1.0);
        };

        function registerGlowMesh(mesh) {
            gl.addIncludedOnlyMesh(mesh);
            if (typeof gl.setEffectIntensity === "function") {
                gl.setEffectIntensity(mesh, glowMeshIntensity);
            }
        }

        var neonColor = new BABYLON.Color3(0.04, 0.55, 1.0);
        var neonMaterial = new BABYLON.StandardMaterial("neonMaterial", scene);
        neonMaterial.disableLighting = true;
        neonMaterial.diffuseColor = neonColor;
        neonMaterial.emissiveColor = neonColor;
        neonMaterial.specularColor = BABYLON.Color3.Black();

        var marker = BABYLON.MeshBuilder.CreateTorus("marker", { diameter: 0.15, thickness: 0.05, tessellation: 32 }, scene);
        marker.isVisible = false;
        marker.isPickable = false;
        marker.rotationQuaternion = new BABYLON.Quaternion();
        registerGlowMesh(marker);
        marker.material = neonMaterial;
        var floorHalo = null;
        var floorMarkerMaterial = null;

        var hitTest;
        var markerDwell = { origin: new BABYLON.Vector3(), frames: 0, floorId: null };
        var markerHit = {
            position: new BABYLON.Vector3(), rotationQuaternion: new BABYLON.Quaternion(),
            transformationMatrix: BABYLON.Matrix.Identity(), xrHitResult: null, floorPlaneId: null
        };
        var markerSettleLogged = false;
        var nativeHitTestLogged = false;
        var nativeNearHitSkipLogged = false;
        xrTest.onHitTestResultObservable.add(function (results) {
            if (portalAppearded) {
                applyMarkerVisibility(false);
                return;
            }

            var manager = xr.baseExperience.sessionManager;
            var floorHit = nativeFloorPlaneCount && selectPortalFloorHit(results, nativeFloorPlanes, manager.currentFrame,
                manager.referenceSpace, scene.useRightHandedSystem, hitFloorMatrix, nativeHitPositionScratch);
            if (floorHit) {
                applyMarkerVisibility(true);
                updateMarkerPlacementCandidate(floorHit);
                if (!nativeHitTestLogged) {
                    nativeHitTestLogged = true;
                    reportStatus("native-xr-portal:hit-test=" + String(results.length) +
                        ":floorPlane=" + String(floorHit.__nativeFloorPlaneId) +
                        ":floorDistance=" + Number(floorHit.__nativeFloorPlaneDistance || 0).toFixed(3) +
                        ":horizontalDistance=" + Number(floorHit.__nativeFloorHorizontalDistance || 0).toFixed(3));
                }
                if (isMarkerPlacementSettled()) {
                    nativeAutoPlacePortal("settled-hit-test");
                }
            } else {
                applyMarkerVisibility(false);
                updatePortalMarkerDwell(markerDwell, null, null, markerSettleDistanceMeters);
                markerHit.xrHitResult = null;
                hitTest = undefined;
                logFloorHitWaiting(results);
            }
        });

        var rootPortal = new BABYLON.TransformNode("rootPortal", scene);
        rootPortal.rotationQuaternion = new BABYLON.Quaternion();
        var rootOccluder = new BABYLON.TransformNode("rootOccluder", scene);
        rootOccluder.rotationQuaternion = new BABYLON.Quaternion();
        var rootScene = new BABYLON.TransformNode("rootScene", scene);
        rootScene.rotationQuaternion = new BABYLON.Quaternion();
        var rootPilar = new BABYLON.TransformNode("rootPilar", scene);
        rootPilar.rotationQuaternion = new BABYLON.Quaternion();
        rootOccluder.parent = rootPortal;
        rootScene.parent = rootPortal;
        rootPilar.parent = rootPortal;

        var oclVisibility = 0.001;
        var ground = BABYLON.MeshBuilder.CreateBox("ground", { width: 500, depth: 500, height: 0.001 }, scene);
        var hole = BABYLON.MeshBuilder.CreateBox("hole", { size: 2, width: 1, height: 0.01 }, scene);

        var groundCSG = BABYLON.CSG.FromMesh(ground);
        var holeCSG = BABYLON.CSG.FromMesh(hole);
        var booleanCSG = groundCSG.subtract(holeCSG);
        var booleanRCSG = holeCSG.subtract(groundCSG);
        var occluder = booleanCSG.toMesh("occluder", null, scene);
        var occluderR = booleanRCSG.toMesh("occluderR", null, scene);
        var occluderFloor = BABYLON.MeshBuilder.CreateBox("ground", { width: 7, depth: 7, height: 0.001 }, scene);
        var occluderTop = BABYLON.MeshBuilder.CreateBox("occluderTop", { width: 7, depth: 7, height: 0.001 }, scene);
        var occluderRight = BABYLON.MeshBuilder.CreateBox("occluderRight", { width: 7, depth: 7, height: 0.001 }, scene);
        var occluderLeft = BABYLON.MeshBuilder.CreateBox("occluderLeft", { width: 7, depth: 7, height: 0.001 }, scene);
        var occluderback = BABYLON.MeshBuilder.CreateBox("occluderback", { width: 7, depth: 7, height: 0.001 }, scene);
        var occluderMaterial = new BABYLON.StandardMaterial("om", scene);
        occluderMaterial.disableLighting = true;
        occluderMaterial.forceDepthWrite = true;
        occluderMaterial.disableColorWrite = true;
        occluder.material = occluderMaterial;
        occluderR.material = occluderMaterial;
        occluderFloor.material = occluderMaterial;
        occluderTop.material = occluderMaterial;
        occluderRight.material = occluderMaterial;
        occluderLeft.material = occluderMaterial;
        occluderback.material = occluderMaterial;
        ground.dispose();
        hole.dispose();
        prepareStaticMeshForFastPath(occluder);
        prepareStaticMeshForFastPath(occluderR);
        prepareStaticMeshForFastPath(occluderFloor);
        prepareStaticMeshForFastPath(occluderTop);
        prepareStaticMeshForFastPath(occluderRight);
        prepareStaticMeshForFastPath(occluderLeft);
        prepareStaticMeshForFastPath(occluderback);

        var world = null;
        var placedWorldVisible = false;
        var nativePortalIblShadows = null;
        var schedulePortalWorld = createPortalWorldScheduler(scene, loadPortalWorld, function (error) {
            reportStatus("native-xr-portal:world-load-error:" + String(error && error.stack || error));
        });
        var emitters = createPortalEmitterQueue(scene, function (i) {
            return loadLocalParticleSystemAsync(i === 0 ? PARTICLE_TOP_FILE : PARTICLE_SIDE_FILE, scene);
        }, function (error) { reportStatus("native-xr-portal:particle-error:" + String(error && error.message ? error.message : error)); });
        var preparedEffects = false, placementPipeline, retireBindingWarmup, doorwayMesh;
        function preparePortalEffects() {
            if (preparedEffects) return;
            preparedEffects = true;
            overlapPortalStereoEyes(scene, xrCamera);
            var stereoAo = scene.getEngine().isWebGPU && (xrCamera.rigCameras.length === 2 || !globalThis.__nativeArPortalDedicatedLaunch) && globalThis.__nativeArPortalSSAOUsePrePass !== true;
            // Recurring mesh draws may wait for a pipeline; Babylon handles both eyes and keeps one-shot passes synchronous.
            if (stereoAo && (referenceFloor || detectedFloorAim) && "asynchronousPipelineCreation" in scene.getEngine()) {
                scene.getEngine().asynchronousPipelineCreation = true;
            }
            placementPipeline = enablePortalSSAO2(scene, xrCamera, occluderMaterial, stereoAo ? neonMaterial : null);
            if (placementPipeline && stereoAo) {
                placementPipeline._getPortalReceiverBounds = function () {
                    return placedWorldVisible && nativeOccluderMode === "outside" && doorwayMesh ?
                        doorwayMesh.getBoundingInfo().boundingBox.vectorsWorld : null;
                };
                compositePortalGlowAfterStereoAo(scene, xrCamera, gl);
            }
            // The GT-VBAO prelude installs its matching samplers before the first AO draw.
            if (typeof globalThis.__nativeArPortalStartProfile === "function") {
                globalThis.__nativeArPortalStartProfile(scene, reportStatus);
            }
        }
        function showPlacedWorld() {
            if (!world || !portalAppearded || placedWorldVisible) return;
            placedWorldVisible = true;
            if (retireBindingWarmup) retireBindingWarmup();
            rootScene.setEnabled(true);
            preparePortalEffects();
            showPlacedDoorway();
            createSceneReflectionProbeForPortal(scene, world.meshes, rootPortal.position, {
                rootPortal: rootPortal,
                doorway: doorway,
                xr: xr
            });
            updatePortalIblShadowsAfterPlacement(nativePortalIblShadows);
            freezeStaticPortalMeshes();
        }

        async function loadPortalWorld() {
            if (world) {
                warmTrackedWorld();
                showPlacedWorld();
                return;
            }
            var container = townTicket ? await townTicket.take() : await loadTownContainer();
            if (scene.isDisposed) {
                container.dispose();
                return;
            }
            container.addAllToScene();
            configurePortalRealtimeLights(scene, container.meshes);
            applyRealtimeMaterialOverrides(scene);
            logPortalMaterialParity(scene);
            nativePortalIblShadows = enablePortalIblShadows(scene, xrCamera, container.meshes);
            // The world is disabled until placement; AO has no visible geometry to shade yet.
            reportStatus("native-xr-portal:ssao2=deferred-until-placement");

            var nativeHillDebugMaterial = new BABYLON.StandardMaterial("nativeHillDebugMaterial", scene);
            nativeHillDebugMaterial.disableLighting = true;
            nativeHillDebugMaterial.diffuseColor = new BABYLON.Color3(0.1, 1, 0.25);
            nativeHillDebugMaterial.emissiveColor = new BABYLON.Color3(0.1, 1, 0.25);

            var importedNodes = [];
            for (var importedMeshIndex = 0; importedMeshIndex < container.meshes.length; importedMeshIndex++) {
                importedNodes.push(container.meshes[importedMeshIndex]);
            }
            if (container.transformNodes) {
                for (var importedTransformIndex = 0; importedTransformIndex < container.transformNodes.length; importedTransformIndex++) {
                    importedNodes.push(container.transformNodes[importedTransformIndex]);
                }
            }

            function isImportedNode(node) {
                for (var importedNodeIndex = 0; importedNodeIndex < importedNodes.length; importedNodeIndex++) {
                    if (importedNodes[importedNodeIndex] === node) {
                        return true;
                    }
                }
                return false;
            }

            for (var childIndex = 0; childIndex < container.meshes.length; childIndex++) {
                var child = container.meshes[childIndex];
                child.renderingGroupId = 1;
                if (globalThis.__nativeArPortalDebugBrightHillValley === true && child.getTotalVertices && child.getTotalVertices() > 0) {
                    child.material = nativeHillDebugMaterial;
                }
                prepareStaticMeshForFastPath(child);
                if (!isImportedNode(child.parent)) {
                    child.parent = rootScene;
                }
            }
            for (var nodeIndex = 0; nodeIndex < importedNodes.length; nodeIndex++) {
                var importedNode = importedNodes[nodeIndex];
                if (importedNode && !isImportedNode(importedNode.parent)) {
                    importedNode.parent = rootScene;
                }
            }

            var nativeTextureCount = scene.textures ? scene.textures.length : 0;
            reportStatus("native-xr-portal:virtual-world:meshes=" + String(container.meshes.length) +
                ":sceneMaterials=" + String(scene.materials.length) +
                ":textures=" + String(nativeTextureCount));
            setTimeout(function () {
                logTextureReadiness(scene, nativeTextureCount, "4s");
            }, 4000);
            setTimeout(function () {
                logTextureReadiness(scene, nativeTextureCount, "12s");
            }, 12000);
            world = container;
            warmTrackedWorld();
            showPlacedWorld();
        }

        function warmTrackedWorld() {
            if (!portalAppearded && scene.getEngine().isWebGPU && xrCamera.rigCameras.length === 2 && (referenceFloor || detectedFloorAim)) {
                preparePortalEffects();
                emitters.prepare();
                preparePrivatePortalGlow(scene, gl, () => portalAppearded, error => reportStatus("native-xr-portal:prepare-glow-error:" + error));
                retireBindingWarmup = preparePortalDrawBindings(scene, rootScene, world.meshes, xrCamera.rigCameras[0]);
                preparePortalColorPipelines(scene, world.meshes, placementPipeline && placementPipeline._originalColorPostProcess,
                    function () { return portalAppearded; }, function (error) { reportStatus("native-xr-portal:prepare-color-error:" + String(error)); });
            }
        }

        occluder.renderingGroupId = 0;
        occluderR.renderingGroupId = 0;
        occluderFloor.renderingGroupId = 0;
        occluderTop.renderingGroupId = 0;
        occluderRight.renderingGroupId = 0;
        occluderLeft.renderingGroupId = 0;
        occluderback.renderingGroupId = 0;

        occluder.parent = rootOccluder;
        occluderR.parent = rootOccluder;
        occluderFloor.parent = rootOccluder;
        occluderTop.parent = rootOccluder;
        occluderRight.parent = rootOccluder;
        occluderLeft.parent = rootOccluder;
        occluderback.parent = rootOccluder;

        occluder.isVisible = true;
        occluderR.isVisible = false;
        occluderFloor.isVisible = true;
        occluderTop.isVisible = true;
        occluderRight.isVisible = true;
        occluderLeft.isVisible = true;
        occluderback.isVisible = true;

        occluder.visibility = oclVisibility;
        occluderR.visibility = oclVisibility;
        occluderFloor.visibility = oclVisibility;
        occluderTop.visibility = oclVisibility;
        occluderRight.visibility = oclVisibility;
        occluderLeft.visibility = oclVisibility;
        occluderback.visibility = oclVisibility;

        scene.setRenderingAutoClearDepthStencil(1, false, false, false);
        scene.setRenderingAutoClearDepthStencil(0, true, true, true);
        scene.autoClear = true;

        rootScene.setEnabled(false);
        rootOccluder.setEnabled(false);

        var portalAppearded = false;
        var portalPosition = new BABYLON.Vector3();
        var nativePoseLogTime = 0;
        var nativeOccluderMode = "";
        var nativeMarkerVisible = false;
        var portalLastLocalCoordinates = new BABYLON.Vector3();
        var portalMeshDiagnosticLogged = false;
        var portalMeshDiagnosticFrames = 0;
        var portalPlaneCenter = new BABYLON.Vector3();
        var portalRight = new BABYLON.Vector3(1, 0, 0);
        var portalUp = new BABYLON.Vector3(0, 1, 0);
        var portalNormal = new BABYLON.Vector3(0, 0, 1);
        var portalRotationQuaternion = new BABYLON.Quaternion();
        var portalAnchorPosition = new BABYLON.Vector3();
        var portalAnchorRotation = new BABYLON.Quaternion();
        var portalAnchorUpdateIgnoredLogged = false;
        var portalYaw = 0;
        var portalHalfWidth = 0.62;
        var portalHalfHeight = 1.08;
        var crossing = createPortalCrossingTracker(portalHalfWidth, portalHalfHeight, 0.05);
        var markerSettleFrameTarget = Number(globalThis.__nativeArPortalMarkerSettleFrames || 24);
        var markerSettleDistanceMeters = Number(globalThis.__nativeArPortalMarkerSettleDistanceMeters || 0.018);
        var nativeInvertOccluderSide = globalThis.__nativeArPortalInvertOccluderSide !== false;

        function applyMarkerVisibility(visible) {
            emitters.aim(visible ? marker : null);
            if (portalAppearded) {
                gl.isEnabled = !!(doorway && doorway.left && doorway.left.isVisible && isDoorwayInCameraView(scene.activeCamera || xrCamera));
            } else {
                gl.isEnabled = visible && !(referenceFloor && floorHalo);
            }
            if (floorHalo) floorHalo.isVisible = !!referenceFloor && visible;
            if (nativeMarkerVisible === visible) {
                return;
            }
            nativeMarkerVisible = visible;
            marker.isVisible = visible;
        }

        function applyOccluderMode(mode) {
            if (nativeOccluderMode === mode) {
                return;
            }
            nativeOccluderMode = mode;
            var inside = mode === "inside";
            occluder.isVisible = !inside;
            occluderR.isVisible = inside;
            occluderFloor.isVisible = !inside;
            occluderTop.isVisible = !inside;
            occluderRight.isVisible = !inside;
            occluderLeft.isVisible = !inside;
            occluderback.isVisible = !inside;
            reportStatus("native-xr-portal:occluder-mode=" + mode);
        }

        function applyPortalOcclusionForInsideState(logicalInside) {
            var renderInside = nativeInvertOccluderSide ? !logicalInside : logicalInside;
            applyOccluderMode(renderInside ? "inside" : "outside");
        }

        function currentCameraPosition() {
            return xrCamera ? (xrCamera.globalPosition || xrCamera.position) : null;
        }

        function updatePortalBasisFromYaw() {
            var sinYaw = Math.sin(portalYaw);
            var cosYaw = Math.cos(portalYaw);
            portalRight.set(cosYaw, 0, -sinYaw);
            portalUp.set(0, 1, 0);
            portalNormal.set(sinYaw, 0, cosYaw);
        }

        function facePortalTowardCamera(cameraPosition) {
            if (!cameraPosition) {
                portalYaw = 0;
            } else {
                var dx = Number(cameraPosition.x || 0) - portalPosition.x;
                var dz = Number(cameraPosition.z || 0) - portalPosition.z;
                if (Math.sqrt((dx * dx) + (dz * dz)) > 0.001) {
                    portalYaw = Math.atan2(dx, dz) + Math.PI;
                }
            }

            portalRotationQuaternion = BABYLON.Quaternion.RotationAxis(BABYLON.Axis.Y, portalYaw);
            rootPortal.rotationQuaternion.copyFrom(portalRotationQuaternion);
            updatePortalBasisFromYaw();
        }

        function updatePortalPlaneFrame() {
            portalPlaneCenter.copyFrom(portalPosition);
            portalPlaneCenter.x += (portalUp.x * 1.0) + (portalNormal.x * 0.05);
            portalPlaneCenter.y += (portalUp.y * 1.0) + (portalNormal.y * 0.05);
            portalPlaneCenter.z += (portalUp.z * 1.0) + (portalNormal.z * 0.05);
        }

        function updatePortalInsideState(position) {
            if (!position) return crossing.update(null);
            updatePortalPlaneFrame();
            var dx = position.x - portalPlaneCenter.x, dz = position.z - portalPlaneCenter.z;
            // Portal orientation is yaw-only, so its up axis remains world +Y.
            portalLastLocalCoordinates.set(dx * portalRight.x + dz * portalRight.z, position.y - portalPlaneCenter.y,
                dx * portalNormal.x + dz * portalNormal.z);
            return crossing.update(portalLastLocalCoordinates);
        }

        function tryCreatePortalAnchor(hitResult) {
            if (!nativeAnchorSystem || !hitResult || !hitResult.xrHitResult || typeof hitResult.xrHitResult.createAnchor !== "function") {
                return;
            }

            nativeAnchorSystem.addAnchorPointUsingHitTestResultAsync(hitResult).then(function (anchor) {
                nativePortalAnchor = anchor;
                reportStatus("native-xr-portal:anchor-created:id=" + String(anchor.id));
            }).catch(function (error) {
                reportStatus("native-xr-portal:anchor-error:" + String(error && error.message ? error.message : error));
            });
        }

        if (nativeAnchorSystem) {
            nativeAnchorSystem.onAnchorUpdatedObservable.add(function (anchor) {
                if (anchor !== nativePortalAnchor || !portalAppearded || !anchor.transformationMatrix) {
                    return;
                }

                anchor.transformationMatrix.decompose(undefined, portalAnchorRotation, portalAnchorPosition);
                if (globalThis.__nativeArPortalApplyAnchorUpdates !== true) {
                    if (!portalAnchorUpdateIgnoredLogged) {
                        portalAnchorUpdateIgnoredLogged = true;
                        reportStatus("native-xr-portal:anchor-update-ignored:delta=" + vectorDistance(portalAnchorPosition, portalPosition).toFixed(3) +
                            ":anchor=" + formatVector3(portalAnchorPosition) +
                            ":portal=" + formatVector3(portalPosition));
                    }
                    return;
                }

                if (vectorDistance(portalAnchorPosition, portalPosition) > 0.35) {
                    reportStatus("native-xr-portal:anchor-update-rejected:delta=" + vectorDistance(portalAnchorPosition, portalPosition).toFixed(3) +
                        ":anchor=" + formatVector3(portalAnchorPosition) +
                        ":portal=" + formatVector3(portalPosition));
                    return;
                }
                rootPortal.position.copyFrom(portalAnchorPosition);
                portalPosition.copyFrom(portalAnchorPosition);
            });
        }

        function freezeStaticPortalMeshes() {
            scene.skipPointerMovePicking = true;
            var staticRoots = [rootScene, rootOccluder, rootPilar];
            var frozenMatrixCount = 0;
            var staticMaterials = new Set();
            for (var rootIndex = 0; rootIndex < staticRoots.length; rootIndex++) {
                var root = staticRoots[rootIndex];
                var meshes = root && typeof root.getChildMeshes === "function" ? root.getChildMeshes(false) : [];
                for (var meshIndex = 0; meshIndex < meshes.length; meshIndex++) {
                    var m = meshes[meshIndex];
                    prepareStaticMeshForFastPath(m);
                    if (root === rootScene && globalThis.__nativeArPortalApplyAnchorUpdates !== true &&
                        !m.skeleton && !m.morphTargetManager && (!m.animations || m.animations.length === 0)) {
                        if (typeof m.computeWorldMatrix === "function") m.computeWorldMatrix(true);
                        if (typeof m.freezeWorldMatrix === "function") {
                            m.freezeWorldMatrix();
                            frozenMatrixCount++;
                        }
                        m.doNotSyncBoundingInfo = true;
                        if (m.material && m.material !== neonMaterial) {
                            staticMaterials.add(m.material);
                        }
                    }
                }
            }

            if (globalThis.__nativeArPortalFreezeMaterials !== false && staticMaterials.size > 0) {
                var settledReadyFrames = 0;
                var freezeObs = scene.onAfterRenderObservable.add(function () {
                    if (scene.isDisposed) {
                        scene.onAfterRenderObservable.remove(freezeObs);
                        return;
                    }
                    // Wait until the staggered reflection probe has attached before freezing reflective materials.
                    if (globalThis.__nativeArPortalUseSceneReflectionProbe !== false && !(globalThis.__nativeArPortalMaterialGeneration > 0)) {
                        settledReadyFrames = 0;
                        return;
                    }
                    settledReadyFrames = scene.isReady() ? settledReadyFrames + 1 : 0;
                    if (settledReadyFrames < 10) return;
                    scene.onAfterRenderObservable.remove(freezeObs);
                    var frozenMaterialCount = 0;
                    staticMaterials.forEach(function (mat) {
                        if (mat && typeof mat.freeze === "function" && !mat.isFrozen) {
                            mat.freeze();
                            frozenMaterialCount++;
                        }
                    });
                    globalThis.__nativeArPortalMaterialsFrozen = true;
                    reportStatus("native-xr-portal:static-materials-frozen=" + String(frozenMaterialCount));
                });
            }

            reportStatus("native-xr-portal:static-meshes-frozen:matrices=" + String(frozenMatrixCount) + ":candidateMaterials=" + String(staticMaterials.size));
        }

        function logPortalMeshDiagnostics(label) {
            if (globalThis.__nativeArPortalLogMeshDiagnostics !== true) {
                return;
            }
            if (portalMeshDiagnosticLogged) {
                return;
            }
            portalMeshDiagnosticLogged = true;

            var rootMeshes = rootScene && typeof rootScene.getChildMeshes === "function" ? rootScene.getChildMeshes(false) : [];
            var activeMeshes = scene._activeMeshes && scene._activeMeshes.data ? scene._activeMeshes.data : [];
            var activeMeshCount = scene._activeMeshes && scene._activeMeshes.length !== undefined ? scene._activeMeshes.length : activeMeshes.length;
            var activeRootMeshes = 0;
            var activeDeloreanMeshes = 0;
            var activeNonDeloreanMeshes = 0;
            var enabledRootMeshes = 0;
            var visibleRootMeshes = 0;

            var rootMeshSet = new Set();
            for (var rootMeshIndex = 0; rootMeshIndex < rootMeshes.length; rootMeshIndex++) {
                var rootMesh = rootMeshes[rootMeshIndex];
                rootMeshSet.add(rootMesh);
                if (rootMesh && rootMesh.isEnabled && rootMesh.isEnabled()) {
                    enabledRootMeshes++;
                }
                if (rootMesh && rootMesh.isVisible !== false && rootMesh.visibility !== 0) {
                    visibleRootMeshes++;
                }
            }

            for (var activeMeshIndex = 0; activeMeshIndex < activeMeshCount; activeMeshIndex++) {
                var activeMesh = activeMeshes[activeMeshIndex];
                if (!rootMeshSet.has(activeMesh)) {
                    continue;
                }

                activeRootMeshes++;
                if (/d1_|delorean/i.test(String(activeMesh.name || ""))) {
                    activeDeloreanMeshes++;
                } else {
                    activeNonDeloreanMeshes++;
                }
            }

            reportStatus("native-xr-portal:mesh-diagnostics:" + String(label || "post-place") +
                ":root=" + String(rootMeshes.length) +
                ":enabled=" + String(enabledRootMeshes) +
                ":visible=" + String(visibleRootMeshes) +
                ":activeRoot=" + String(activeRootMeshes) +
                ":activeDelorean=" + String(activeDeloreanMeshes) +
                ":activeNonDelorean=" + String(activeNonDeloreanMeshes));
        }

        function updateMarkerPlacementCandidate(result) {
            markerHit.transformationMatrix.copyFrom(result.transformationMatrix);
            markerHit.transformationMatrix.decompose(undefined, markerHit.rotationQuaternion, markerHit.position);
            markerHit.xrHitResult = result.xrHitResult;
            markerHit.floorPlaneId = result.__nativeFloorPlaneId;
            marker.position.copyFrom(markerHit.position);
            marker.rotationQuaternion.copyFrom(markerHit.rotationQuaternion);
            updatePortalMarkerDwell(markerDwell, markerHit.floorPlaneId, markerHit.position, markerSettleDistanceMeters);
            if (markerDwell.frames === 0) markerSettleLogged = false;
            hitTest = markerHit;
        }

        function isMarkerPlacementSettled() {
            if (markerDwell.floorId === null || markerDwell.frames < markerSettleFrameTarget) {
                return false;
            }

            if (!markerSettleLogged) {
                markerSettleLogged = true;
                reportStatus("native-xr-portal:marker-settled:frames=" + String(markerDwell.frames) +
                    ":position=" + formatVector3(markerHit.position) +
                    ":floorPlane=" + String(markerDwell.floorId));
            }
            return true;
        }

        function nativeAutoPlacePortal(reason) {
            if (portalAppearded || !hitTest || xr.baseExperience.state !== BABYLON.WebXRState.IN_XR) {
                return false;
            }
            if (!hitTest.floorPlaneId && globalThis.__nativeArPortalAllowFallbackPlacement !== true) {
                reportStatus("native-xr-portal:auto-place-skip:no-floor-plane");
                return false;
            }

            var candidatePosition = new BABYLON.Vector3();
            hitTest.transformationMatrix.decompose(undefined, undefined, candidatePosition);
            var cameraPosition = xrCamera ? (xrCamera.globalPosition || xrCamera.position) : null;
            var hitDistance = vectorDistance(candidatePosition, cameraPosition);
            if (hitDistance < 0.35) {
                if (!nativeNearHitSkipLogged) {
                    nativeNearHitSkipLogged = true;
                    reportStatus("native-xr-portal:auto-place-skip:near-hit:" + hitDistance.toFixed(3) +
                        ":candidate=" + formatVector3(candidatePosition) +
                        ":camera=" + formatVector3(cameraPosition));
                }
                return false;
            }

            reportStatus("native-xr-portal:auto-place:" + String(reason || "hit-test"));
            scene.onPointerDown({ type: "native-auto-pointerdown" }, null);
            reportStatus("native-xr-portal:auto-place-result:" + String(portalAppearded));
            return portalAppearded;
        }

        function nativeFallbackHitTestFromCamera() {
            if (!xrCamera || typeof xrCamera.getForwardRay !== "function") {
                return false;
            }

            var ray = xrCamera.getForwardRay(1.8);
            var direction = ray.direction.normalize();
            var origin = xrCamera.globalPosition || xrCamera.position;
            var position = origin.add(direction.scale(1.8));
            position.y = Number(origin.y || 0) - 1.25;
            hitTest = {
                transformationMatrix: BABYLON.Matrix.Compose(BABYLON.Vector3.One(), BABYLON.Quaternion.Identity(), position),
                floorPlaneId: null
            };
            marker.position.copyFrom(position);
            reportStatus("native-xr-portal:fallback-hit:camera=" + formatVector3(origin) +
                ":portal=" + formatVector3(position) +
                ":forward=" + formatVector3(direction));
            return true;
        }

        var doorway;
        var glowCullMatrix = new BABYLON.Matrix();
        var glowCullSingleRig = [null];
        var glowCullCachedRenderId = -1;
        var glowCullCachedCamera = null;
        var glowCullCachedResult = false;
        function isDoorwayInCameraView(cam) {
            if (!doorway || !doorway.left || !doorway.left.isVisible || !cam) return false;
            var renderId = typeof scene.getRenderId === "function" ? scene.getRenderId() : -1;
            if (renderId >= 0 && renderId === glowCullCachedRenderId && cam === glowCullCachedCamera) {
                return glowCullCachedResult;
            }
            var corners = doorway.left.getBoundingInfo().boundingBox.vectorsWorld;
            var result = false;
            if (!corners || !corners.length) {
                result = true;
            } else {
                var rigs;
                if (cam.rigCameras && cam.rigCameras.length === 2) {
                    rigs = cam.rigCameras;
                } else {
                    glowCullSingleRig[0] = cam;
                    rigs = glowCullSingleRig;
                }
                for (var r = 0; r < rigs.length; r++) {
                    var rc = rigs[r];
                    rc.getViewMatrix().multiplyToRef(rc.getProjectionMatrix(), glowCullMatrix);
                    var m = glowCullMatrix.m;
                    var minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, inFront = false, behind = false;
                    for (var i = 0; i < corners.length; i++) {
                        var p = corners[i];
                        var w = p.x * m[3] + p.y * m[7] + p.z * m[11] + m[15];
                        if (w > 0.05) {
                            inFront = true;
                            var x = (p.x * m[0] + p.y * m[4] + p.z * m[8] + m[12]) / w;
                            var y = (p.x * m[1] + p.y * m[5] + p.z * m[9] + m[13]) / w;
                            if (x < minX) minX = x;
                            if (x > maxX) maxX = x;
                            if (y < minY) minY = y;
                            if (y > maxY) maxY = y;
                        } else {
                            behind = true;
                        }
                    }
                    if (inFront && (behind || (maxX >= -1.35 && minX <= 1.35 && maxY >= -1.35 && minY <= 1.35))) {
                        result = true;
                        break;
                    }
                }
            }
            if (renderId >= 0) {
                glowCullCachedRenderId = renderId;
                glowCullCachedCamera = cam;
                glowCullCachedResult = result;
            }
            return result;
        }
        function prepareDoorway() {
            if (doorway) return;
            doorway = createPortalDoorway(scene, rootPilar);
            doorwayMesh = doorway.left;
            // Keep the single 3-bar doorway mesh always active so looking down then up
            // never pops the portal frame in after a frustum-cull delay.
            doorway.left.alwaysSelectAsActiveMesh = true;
            registerGlowMesh(doorway.left);
            doorway.left.material = neonMaterial;
        }
        function showPlacedDoorway() {
            prepareDoorway();
            doorway.left.isVisible = true;
            emitters.place([doorway.top, doorway.left, doorway.right]);
        }
        scene.onBeforeRenderObservable.add(function () {
            if (!portalAppearded || !doorway || !doorway.left || !doorway.left.isVisible) return;
            var cam = scene.activeCamera || xrCamera;
            var wantGlow = isDoorwayInCameraView(cam);
            if (gl.isEnabled !== wantGlow) {
                gl.isEnabled = wantGlow;
            }
        });

        scene.onPointerDown = function () {
            if (hitTest && xr.baseExperience.state === BABYLON.WebXRState.IN_XR && !portalAppearded) {
                portalAppearded = true;

                rootOccluder.setEnabled(true);
                applyMarkerVisibility(false);
                if (xrTest) {
                    xrTest.paused = true;
                }

                if (hitTest.position) {
                    portalPosition.copyFrom(hitTest.position);
                } else {
                    hitTest.transformationMatrix.decompose(undefined, undefined, portalPosition);
                }
                facePortalTowardCamera(currentCameraPosition());
                reportStatus("native-xr-portal:placed:portal=" + formatVector3(portalPosition) +
                    ":camera=" + formatVector3(xrCamera.position) +
                    ":yaw=" + portalYaw.toFixed(3) +
                    ":floorPlane=" + String(hitTest.floorPlaneId || "none"));

                rootPortal.position.copyFrom(portalPosition);
                rootOccluder.position.set(0, 0, 0);
                rootScene.position.set(0, 0, 0);
                rootPilar.position.set(0, 0, 0);

                rootScene.translate(BABYLON.Axis.Y, -1);
                rootScene.translate(BABYLON.Axis.X, 29);
                rootScene.translate(BABYLON.Axis.Z, -11);

                rootOccluder.translate(BABYLON.Axis.Y, 3);
                rootOccluder.rotationQuaternion = BABYLON.Quaternion.RotationAxis(new BABYLON.Vector3(-1, 0, 0), Math.PI / 2);
                rootOccluder.translate(BABYLON.Axis.Z, -2);
                occluderFloor.rotationQuaternion = BABYLON.Quaternion.RotationAxis(new BABYLON.Vector3(-1, 0, 0), Math.PI / 2);
                occluderFloor.translate(BABYLON.Axis.Y, 1);
                occluderFloor.translate(BABYLON.Axis.Z, 3.5);
                occluderTop.rotationQuaternion = BABYLON.Quaternion.RotationAxis(new BABYLON.Vector3(-1, 0, 0), Math.PI / 2);
                occluderTop.translate(BABYLON.Axis.Y, -2);
                occluderTop.translate(BABYLON.Axis.Z, 3.5);
                occluderback.translate(BABYLON.Axis.Y, 7);
                occluderback.translate(BABYLON.Axis.Z, 2);
                occluderRight.rotationQuaternion = BABYLON.Quaternion.RotationAxis(BABYLON.Axis.Z, Math.PI / 2);
                occluderRight.translate(BABYLON.Axis.Y, -3.4);
                occluderRight.translate(BABYLON.Axis.X, 3.5);
                occluderLeft.rotationQuaternion = BABYLON.Quaternion.RotationAxis(BABYLON.Axis.Z, Math.PI / 2);
                occluderLeft.translate(BABYLON.Axis.Y, 3.4);
                occluderLeft.translate(BABYLON.Axis.X, 3.5);

                rootPilar.translate(BABYLON.Axis.Y, 1);
                rootPilar.translate(BABYLON.Axis.X, -0.5);
                rootPilar.translate(BABYLON.Axis.Z, 0.05);
                updatePortalInsideState(trackedPortalHeadPosition(xrCamera));
                reportStatus("native-xr-portal:crossing-reset:local=" + formatVector3(portalLastLocalCoordinates) +
                    ":frontSign=" + String(crossing.frontSign) + ":invertOccluder=" + String(nativeInvertOccluderSide));
                tryCreatePortalAnchor(hitTest);

                if (globalThis.__nativeArPortalDebugDisableOccluders === true) {
                    reportStatus("native-xr-portal:debug-disable-occluders");
                    rootOccluder.setEnabled(false);
                }

                applyMarkerVisibility(false);
                applyPortalOcclusionForInsideState(crossing.inside);
                showPlacedWorld();
                schedulePortalWorld();
            }
        };

        var referenceFloor = null;
        var detectedFloorAim = false;
        var boundedHit = { position: new BABYLON.Vector3(), floorPlaneId: null };
        var floorAim = { source: null, origin: new BABYLON.Vector3(), last: 0, since: 0 };
        var floorSnapshot = { transform: { matrix: new Float32Array(16) } };
        var trackedFloorPointScratch = new BABYLON.Vector3();
        var sessionManager = xr.baseExperience.sessionManager;
        function aimFloorPoint(frame, raySpace, useViewerHeading) {
            if (!raySpace || !sessionManager.referenceSpace) return null;
            if (detectedFloorAim) {
                return nativeFloorPlaneCount ? portalDetectedFloorPoint(frame, raySpace, sessionManager.referenceSpace,
                    nativeFloorPlanes, scene.useRightHandedSystem, boundedHit) : null;
            }
            return referenceFloor ? portalTrackedFloorPoint(frame, raySpace, referenceFloor, sessionManager.referenceSpace,
                scene.useRightHandedSystem, floorSnapshot, useViewerHeading, trackedFloorPointScratch) : null;
        }
        function controllerFloorPoint(frame, source) {
            return source && source.targetRayMode === "tracked-pointer" ? aimFloorPoint(frame, source.targetRaySpace, false) : null;
        }
        function prepareFloorHalo() {
            if (floorHalo) return;
            var coreColor = neonColor.add(glowTint.scale(gl.intensity * glowMeshIntensity));
            coreColor.clampToRef(0, 1, coreColor);
            floorMarkerMaterial = neonMaterial.clone("floor marker core");
            floorMarkerMaterial.emissiveColor = coreColor;
            floorMarkerMaterial.diffuseColor = coreColor;
            floorHalo = createPortalFloorHalo(marker, 0.075, 0.025, coreColor);
        }
        function selectTrackedFloor(event) {
            if (portalAppearded) return;
            var point = controllerFloorPoint(event.frame, event.inputSource);
            if (!point) return;
            hitTest = detectedFloorAim ? boundedHit : { position: point };
            reportStatus(detectedFloorAim ? "native-xr-portal:user-selected-detected-floor" : "native-xr-portal:user-selected-reference-floor");
            scene.onPointerDown();
        }
        xr.baseExperience.sessionManager.onXRSessionInit.add(function () {
            rectangle.isVisible = false;
            requestNativePlaneDetection("session-init");
            var session = sessionManager.session;
            preferPortalArFrameRate(session, reportStatus);
            var aimMode = portalFloorAimMode(session.enabledFeatures);
            detectedFloorAim = aimMode === "detected";
            if (preparedEffects && placementPipeline && (detectedFloorAim || aimMode === "reference") &&
                "asynchronousPipelineCreation" in engine) engine.asynchronousPipelineCreation = true;
            if (detectedFloorAim) {
                session.addEventListener("select", selectTrackedFloor);
                reportStatus("native-xr-portal:aim-at-detected-floor");
            } else if (aimMode === "reference") {
                session.requestReferenceSpace("local-floor").then(function (floor) {
                    if (sessionManager.session !== session) return;
                    referenceFloor = floor;
                    prepareFloorHalo();
                    marker.material = floorMarkerMaterial;
                    session.addEventListener("select", selectTrackedFloor);
                    reportStatus("native-xr-portal:aim-at-reference-floor");
                }).catch(function (error) {
                    if (sessionManager.session !== session) return;
                    reportStatus("native-xr-portal:reference-floor-error:" + error);
                    schedulePortalWorld();
                });
            }
        });
        xr.baseExperience.sessionManager.onXRSessionEnded.add(function () {
            rectangle.isVisible = true;
            crossing.update(null);
            referenceFloor = null;
            detectedFloorAim = false;
            nativeFloorPlanes = Object.create(null);
            nativeFloorPlaneCount = 0;
            marker.material = neonMaterial;
            if (floorHalo) {
                floorHalo.material.dispose();
                floorHalo.dispose();
                floorHalo = null;
                floorMarkerMaterial.dispose();
                floorMarkerMaterial = null;
            }
            floorAim.source = null;
        });
        xr.baseExperience.onStateChangedObservable.add(function (state) {
            reportStatus("native-xr-portal:xr-state=" + String(state));
        });

        // Pre-XR warmup is opt-in only so default launches enter live AR passthrough
        // immediately (~2 s) while the preloaded town finishes in the background.
        if (townTicket && prewarmBeforeXr) {
            await loadPortalWorld();
            if (scene.isDisposed) return scene;
            await Promise.all([Promise.resolve(environment && environment.ready).then(function () {
                if (!scene.isDisposed) return preparePortalDepthVariants(engine, world.meshes, dedicatedLaunch);
            }), emitters.prepareBeforeSession()]);
            if (scene.isDisposed) return scene;
            if (dedicatedLaunch && (globalThis.__nativeArPortalPrepareStereoPasses === true || globalThis.__nativeArPortalDedicatedLaunch === true)) {
                var previousGlow = gl.isEnabled;
                var glowWinding = preparePortalGlowWinding(engine, gl);
                try {
                    var warm = await preparePortalStereoPasses(scene, xrCamera, async function () {
                        preparePortalEffects();
                        rootScene.setEnabled(true);
                        rootOccluder.setEnabled(true);
                        prepareFloorHalo();
                        marker.material = floorMarkerMaterial;
                        marker.isVisible = floorHalo.isVisible = gl.isEnabled = true;
                        prepareDoorway();
                        await preparePortalTownMaterials([marker, floorHalo, doorway.left]);
                        return placementPipeline && placementPipeline._originalColorPostProcess;
                    }, function () {
                        var ready = emitters.prepareEffects([doorway.top, doorway.left, doorway.right]);
                        scene.render(false);
                        return ready;
                    }, sessionManager, globalThis.__nativeArPortalDedicatedLaunch === true ? 1 : 2);
                    await glowWinding.finish();
                    reportStatus("native-xr-portal:private-stereo-prepared=" + warm);
                } finally {
                    glowWinding.dispose();
                    emitters.releasePreviews();
                    rootScene.setEnabled(false);
                    rootOccluder.setEnabled(false);
                    marker.material = neonMaterial;
                    marker.isVisible = false;
                    if (floorHalo) floorHalo.isVisible = false;
                    if (doorway) doorway.left.isVisible = false;
                    gl.isEnabled = previousGlow;
                }
                if (scene.isDisposed) return scene;
            }
        }
        setTimeout(function () {
            reportStatus("native-xr-portal:enter-request");
            xr.baseExperience.enterXRAsync("immersive-ar", "local", xr.renderTarget, {
                optionalFeatures: ["hit-test", "plane-detection", "anchors", "local-floor"]
            }).then(function () {
                reportStatus("native-xr-portal:xr-entered");
                // Preserve time to the first tracked reticle. On a reference floor,
                // its first rendered pose schedules loading while the user aims.
                if (portalFloorAimMode(sessionManager.session.enabledFeatures) !== "reference") schedulePortalWorld();
                requestNativePlaneDetection("xr-entered");
            }).catch(function (error) {
                reportStatus("native-xr-portal:xr-error:" + String(error && error.message ? error.message : error));
                if (typeof console !== "undefined" && typeof console.error === "function") {
                    console.error(error);
                }
            });
        }, 0);

        setTimeout(function () {
            if (globalThis.__nativeArPortalAllowFallbackPlacement === true && !portalAppearded && xr.baseExperience.state === BABYLON.WebXRState.IN_XR && nativeFallbackHitTestFromCamera()) {
                nativeAutoPlacePortal("fallback");
            } else if (!portalAppearded && xr.baseExperience.state === BABYLON.WebXRState.IN_XR) {
                reportStatus("native-xr-portal:auto-place-waiting-for-real-plane");
            }
        }, 6500);

        scene.onBeforeRenderObservable.add(function () {
            var showMarker = !portalAppearded && markerDwell.floorId !== null;
            if (!portalAppearded && (detectedFloorAim || referenceFloor) && sessionManager.currentFrame) {
                var aimSpace = null;
                var aimPoint = null;
                for (var source of sessionManager.session.inputSources) {
                    aimPoint = controllerFloorPoint(sessionManager.currentFrame, source);
                    if (aimPoint) {
                        aimSpace = source.targetRaySpace;
                        break;
                    }
                }
                if (!aimPoint && sessionManager.viewerReferenceSpace && sessionManager.referenceSpace) {
                    aimSpace = sessionManager.viewerReferenceSpace;
                    aimPoint = aimFloorPoint(sessionManager.currentFrame, aimSpace, true);
                }
                showMarker = !!aimPoint;
                if (aimPoint) {
                    marker.position.copyFrom(aimPoint);
                    // The scheduler waits for this tracked marker frame to finish.
                    if (!preparedEffects) schedulePortalWorld();
                }
                if (updatePortalFloorAim(floorAim, aimSpace, aimPoint, performance.now(), detectedFloorAim ? boundedHit.floorPlaneId : null)) {
                    hitTest = detectedFloorAim ? boundedHit : { position: aimPoint };
                    reportStatus(detectedFloorAim ? "native-xr-portal:auto-place:bounded-floor-ray" : "native-xr-portal:auto-place:tracked-reference-floor");
                    scene.onPointerDown();
                    showMarker = false;
                }
            }
            applyMarkerVisibility(showMarker || (portalAppearded && !placedWorldVisible));

            if (portalPosition && portalAppearded) {
                var now = performance.now();
                if (now - nativePoseLogTime >= 1000) {
                    nativePoseLogTime = now;
                    var nativeViewerPosePosition = null;
                    try {
                        var frame = xr.baseExperience.sessionManager.currentFrame;
                        var referenceSpace = xr.baseExperience.sessionManager.referenceSpace;
                        var viewerPose = frame && referenceSpace ? frame.getViewerPose(referenceSpace) : null;
                        nativeViewerPosePosition = viewerPose && viewerPose.transform ? viewerPose.transform.position : null;
                    } catch (error) {
                        nativeViewerPosePosition = null;
                    }
                    reportStatus("native-xr-portal:pose:camera=" + formatVector3(xrCamera.position) +
                        ":viewer=" + formatVector3(nativeViewerPosePosition) +
                        ":portal=" + formatVector3(portalPosition) +
                        ":portalLocal=" + formatVector3(portalLastLocalCoordinates) +
                        ":inAperture=" + String(Math.abs(portalLastLocalCoordinates.x) <= portalHalfWidth && Math.abs(portalLastLocalCoordinates.y) <= portalHalfHeight) +
                        ":portalInside=" + String(crossing.inside));
                }
            }

            if (xrCamera !== undefined && portalPosition !== undefined) {
                if (portalAppearded && globalThis.__nativeArPortalUseOfficialCrossingTest === true) {
                    applyPortalOcclusionForInsideState(updatePortalInsideState(trackedPortalHeadPosition(xrCamera)));
                }
            }

        });

        if (globalThis.__nativeArPortalLogMeshDiagnostics === true) {
            scene.onAfterRenderObservable.add(function () {
                if (portalAppearded && !portalMeshDiagnosticLogged) {
                    portalMeshDiagnosticFrames++;
                    if (portalMeshDiagnosticFrames >= 8) {
                        logPortalMeshDiagnostics("post-place");
                    }
                }
            });
        }

        return scene;
    }

    async function createPortalStressScene(engine) {
        reportStatus("native-xr-portal:stress-createScene");
        // Float reversed depth keeps distant windows stable without clipping
        // nearby geometry or the sky. Do not change the XR projection path.
        if (engine.isWebGPU) {
            engine.useReverseDepthBuffer = true;
        }
        ensureBrowserLocationForLoaders();
        installNativePortalDocumentShim();
        installNativeWebGPUImageLoadingShim();
        installNativePortalAssetUrlShim();

        var scene = new BABYLON.Scene(engine);
        scene.clearColor = new BABYLON.Color4(0.02, 0.024, 0.03, 1);

        var canvas = typeof engine.getRenderingCanvas === "function" ? engine.getRenderingCanvas() : null;
        var camera = new BABYLON.ArcRotateCamera(
            "native-xr-portal-stress-camera",
            -Math.PI * 0.56,
            Math.PI * 0.42,
            36,
            new BABYLON.Vector3(18, 3.5, -8),
            scene);
        camera.minZ = 0.05;
        // The authored sky dome extends over 500 meters from the scene center.
        camera.maxZ = 1000;
        camera.fov = 0.74;
        if (canvas && typeof camera.attachControl === "function") {
            camera.attachControl(canvas, true);
        }
        scene.activeCamera = camera;

        await createPortalEnvironmentTexture(scene);
        var virtualWorldResult = await BABYLON.SceneLoader.ImportMeshAsync("", ASSET_ROOT_URL, HILL_VALLEY_FILE, scene);
        configurePortalRealtimeLights(scene, virtualWorldResult.meshes);
        applyRealtimeMaterialOverrides(scene);
        logPortalMaterialParity(scene);

        var importedRoot = new BABYLON.TransformNode("native-xr-portal-stress-root", scene);
        importedRoot.rotationQuaternion = BABYLON.Quaternion.Identity();
        importedRoot.position.set(0, 0, 0);
        importedRoot.translate(BABYLON.Axis.Y, -1);
        importedRoot.translate(BABYLON.Axis.X, 29);
        importedRoot.translate(BABYLON.Axis.Z, -11);

        var importedNodes = [];
        for (var meshIndex = 0; meshIndex < virtualWorldResult.meshes.length; meshIndex++) {
            importedNodes.push(virtualWorldResult.meshes[meshIndex]);
        }
        if (virtualWorldResult.transformNodes) {
            for (var transformIndex = 0; transformIndex < virtualWorldResult.transformNodes.length; transformIndex++) {
                importedNodes.push(virtualWorldResult.transformNodes[transformIndex]);
            }
        }

        function isImportedNode(node) {
            for (var importedNodeIndex = 0; importedNodeIndex < importedNodes.length; importedNodeIndex++) {
                if (importedNodes[importedNodeIndex] === node) {
                    return true;
                }
            }
            return false;
        }

        var vertexMeshCount = 0;
        var deloreanMeshCount = 0;
        for (var importedMeshIndex = 0; importedMeshIndex < virtualWorldResult.meshes.length; importedMeshIndex++) {
            var importedMesh = virtualWorldResult.meshes[importedMeshIndex];
            prepareStaticMeshForFastPath(importedMesh);
            importedMesh.renderingGroupId = 1;
            if (importedMesh.getTotalVertices && importedMesh.getTotalVertices() > 0) {
                vertexMeshCount++;
            }
            if (/d1_|delorean/i.test(String(importedMesh.name || ""))) {
                deloreanMeshCount++;
            }
            if (!isImportedNode(importedMesh.parent)) {
                importedMesh.parent = importedRoot;
            }
        }
        for (var nodeIndex = 0; nodeIndex < importedNodes.length; nodeIndex++) {
            var importedNode = importedNodes[nodeIndex];
            if (importedNode && !isImportedNode(importedNode.parent)) {
                importedNode.parent = importedRoot;
            }
        }

        var nativeTextureCount = scene.textures ? scene.textures.length : 0;
        reportStatus("native-xr-portal:stress-world:meshes=" + String(virtualWorldResult.meshes.length) +
            ":vertexMeshes=" + String(vertexMeshCount) +
            ":deloreanMeshes=" + String(deloreanMeshCount) +
            ":sceneMaterials=" + String(scene.materials.length) +
            ":textures=" + String(nativeTextureCount));
        setTimeout(function () {
            logTextureReadiness(scene, nativeTextureCount, "stress-4s");
        }, 4000);
        setTimeout(function () {
            logTextureReadiness(scene, nativeTextureCount, "stress-12s");
        }, 12000);

        createSceneReflectionProbeForPortal(scene, virtualWorldResult.meshes, importedRoot.position);
        var nativePortalSSAO2 = enablePortalSSAO2(scene, camera);
        void nativePortalSSAO2;

        if (globalThis.__nativeArPortalUseSceneStaticFastPath === true) {
            enableSceneStaticFastPath(scene);
        }

        return scene;
    }

    globalThis.__nativeArPortalReport = reportStatus;
    globalThis.__nativeArPortalPlaygroundUrl = "app:///Scripts/native_xr_babylon_portal_demo.js";

    globalThis.createScene = async function (engineArg) {
        reportStatus("native-xr-portal:createScene");
        logStatsDelta("native-xr-portal:stats-start");
        globalThis.engine = engineArg;
        enableWebGPUFastPath(engineArg);

        var canvas = typeof engineArg.getRenderingCanvas === "function" ? engineArg.getRenderingCanvas() : null;
        if (canvas) {
            globalThis.canvas = canvas;
        }

        try {
            if (typeof engineArg.captureGPUFrameTime === "function") {
                engineArg.captureGPUFrameTime(true);
            }
        } catch (error) {
            reportStatus("native-xr-portal:gpu-frame-time-unavailable");
        }

        var scene = globalThis.__nativeArPortalForceNonXrStress === true ?
            await createPortalStressScene(engineArg) :
            await createPortalScene(engineArg);
        if (globalThis.__nativeArPortalForceNonXrStress === true && typeof globalThis.__nativeArPortalStartProfile === "function") {
            globalThis.__nativeArPortalStartProfile(scene, reportStatus);
        }
        scene.onAfterRenderObservable.add(function () {
            var now = performance.now();
            if (now - lastFpsLogTime >= 2000) {
                lastFpsLogTime = now;
                reportStatus("native-xr-portal:fps=" + Math.round(engineArg.getFps()));
                logStatsDelta("native-xr-portal:stats");
            }
        });

        setTimeout(function () {
            reportStatus("native-xr-portal:exit");
            if (typeof TestUtils !== "undefined" && TestUtils.exit) {
                TestUtils.exit(0);
            }
        }, EXIT_DELAY_MS);

        return scene;
    };
})();
