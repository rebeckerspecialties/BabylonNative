// Quest desk diagnostic for the static Hill Valley opaque G-buffer only. Never install as a renderer default.
// Supply after the GT-VBAO preludes; use a separate run with __portalReplayTimingOnly for scheduler timings.
function compareOpaquePortalReplay(used, stock, candidate) {
    if (stock.length !== 2 || candidate.length !== 2) throw Error("Missing depth or normals");
    const checks = stock.map((v, k) => {
        const z = candidate[k];
        if (!v || !z || v.constructor !== z.constructor || !v.length || v.length !== z.length || v.length !== stock[0].length * (k ? 4 : 1))
            throw Error("Invalid attachment layout");
        let changed = 0,
            finite = 0,
            covered = 0,
            max = 0;
        for (let j = 0; j < v.length; j++) {
            const diff = Math.abs(v[j] - z[j]);
            changed += diff !== 0;
            max = Math.max(max, diff);
            finite += Number.isFinite(diff);
            covered += v[j] !== 0;
        }
        return { changed, finite, covered, max, size: v.length };
    });
    return { used, pass: used > 0 && checks.every((q) => q.changed === 0 && q.finite === q.size && q.covered > 0), checks };
}
function compareOpaquePortalEyes(left, right, eyePasses) {
    if (!left || !right || left.length !== right.length) throw Error("Mismatched eye dimensions");
    let silhouetteDisparity = 0;
    for (let j = 0; j < left.length; j++) silhouetteDisparity += (left[j] !== 0) !== (right[j] !== 0);
    return { pass: eyePasses[0] === true && eyePasses[1] === true && silhouetteDisparity > 32, silhouetteDisparity };
}
function validateGeometryReplay(scene, target, set, hits, status) {
    const eyes = scene.activeCamera.rigCameras,
        seen = [false, false],
        G = BABYLON.GeometryBufferRenderer,
        g = scene.geometryBufferRenderer;
    const pull = () =>
        Promise.all([G.DEPTH_TEXTURE_TYPE, G.NORMAL_TEXTURE_TYPE].map((k) => target.textures[g.getTextureIndex(k)].readPixels()));
    const visits = [0, 0];
    const depths = [], passes = [];
    const observer = scene.onAfterCameraRenderObservable.add((camera) => {
        const i = eyes.indexOf(camera);
        if (i < 0 || seen[i]) return;
        try {
            const check = ++visits[i] >= 3;
            set(false);
            target.render(false, false);
            const reference = check ? pull() : null;
            set(true);
            const start = hits(i);
            target.render(false, false);
            const used = hits(i) - start;
            if (!check) return;
            seen[i] = true;
            Promise.all([reference, pull()])
                .then(([stock, candidate]) => {
                    const result = compareOpaquePortalReplay(used, stock, candidate);
                    status("opaque-replay-pixels:" + JSON.stringify({ eye: i, ...result }));
                    depths[i] = candidate[0];
                    passes[i] = result.pass;
                    if (depths[0] && depths[1]) {
                        status("opaque-replay-stereo:" + JSON.stringify(compareOpaquePortalEyes(depths[0], depths[1], passes)));
                        depths.length = 0;
                    }
                })
                .catch((e) => status("opaque-replay-pixel-error:" + e));
        } finally {
            set(true);
        }
        if (seen.every(Boolean)) scene.onAfterCameraRenderObservable.remove(observer);
    });
}
(() => {
    const start = globalThis.__nativeArPortalStartProfile;
    globalThis.__nativeArPortalStartProfile = (s, status) => {
        start(s, status);
        const eng = s.getEngine(),
            g = s.geometryBufferRenderer,
            t = g.getGBuffer(),
            orig = t.customRenderFunction;
        const eyes = s.activeCamera.rigCameras,
            town = new Set(s.getTransformNodeByName("rootScene").getChildMeshes());
        const cache = [new WeakMap(), new WeakMap()],
            eyeHits = [0, 0],
            empty = { length: 0, data: [] },
            b = eng._renderPassCommandBatching?.batcher;
        if (!b || !g._useUbo) {
            status("opaque-replay:missing prerequisites");
            return;
        }
        let active = false,
            warm = false,
            phases = 0,
            frames = 0,
            hits = 0,
            builds = 0,
            miss = 0,
            rec = 0,
            wait = false;
        const observer = s.onAfterRenderObservable.add(() => frames++);
        t.customRenderFunction = function (o, a, tr, d) {
            const i = eyes.indexOf(s.activeCamera);
            if (!warm || i < 0 || o.length < 10 || !o.data.slice(0, o.length).every((sub) => town.has(sub.getMesh())))
                return orig.call(this, o, a, tr, d);
            if (!active) return orig.call(this, o, a, tr, d);
            if (d.length) orig.call(this, empty, empty, empty, d);
            s.finalizeSceneUbo();
            const ubo = s.getSceneUniformBuffer().getBuffer(),
                old = cache[i].get(ubo);
            if (
                old &&
                old.ubo === ubo &&
                old.list.length === o.length &&
                old.list.every((sub, j) => sub === o.data[j] && old.matrices[j] === sub.getMesh().getWorldMatrix().updateFlag)
            ) {
                eng._flushRenderPassCommands();
                const pass = eng._getCurrentRenderPass();
                eng._applyRenderPassChanges(null);
                pass.executeBundles([old.bundle]);
                hits++;
                eyeHits[i]++;
            } else {
                if (old) miss++;
                const encoder = eng._device.createRenderBundleEncoder({
                    colorFormats: eng._cacheRenderPipeline.colorFormats,
                    depthStencilFormat: eng._depthTextureFormat,
                    sampleCount: eng.currentSampleCount,
                });
                const submit = b.submit;
                let n = 0,
                    supported = true;
                b.submit = function (cmd) {
                    if (!cmd.indexBuffer || cmd.indirectDrawBuffer) {
                        supported = false;
                        return submit.call(this, cmd);
                    }
                    encoder.setPipeline(cmd.pipeline);
                    encoder.setIndexBuffer(cmd.indexBuffer.underlyingResource, cmd.indexFormat, 0);
                    cmd.vertexBuffers.forEach((vb, idx) => {
                        if (vb.effectiveBuffer)
                            encoder.setVertexBuffer(idx, vb.effectiveBuffer.underlyingResource, vb._validOffsetRange ? 0 : vb.byteOffset);
                    });
                    cmd.bindGroups.forEach((bg, j) => encoder.setBindGroup(j, bg));
                    encoder.drawIndexed(cmd.count, cmd.instancesCount || 1, cmd.start, 0, 0);
                    n++;
                    return submit.call(this, cmd);
                };
                try {
                    orig.call(this, o, empty, empty, empty);
                } finally {
                    b.submit = submit;
                }
                const bundle = encoder.finish();
                if (supported && n === o.length) {
                    const list = o.data.slice(0, o.length);
                    cache[i].set(ubo, { ubo, list, matrices: list.map((sub) => sub.getMesh().getWorldMatrix().updateFlag), bundle });
                }
                rec += n;
                builds++;
            }
            if (a.length || tr.length) orig.call(this, empty, a, tr, empty);
        };
        function next() {
            status("opaque-replay-marker:" + phases);
            if (warm) status("opaque-replay-window:" + JSON.stringify({ phases, active, frames, hits, builds, miss, rec }));
            if (phases === 5) {
                s.onAfterRenderObservable.remove(observer);
                t.customRenderFunction = orig;
                return;
            }
            warm = true;
            active = phases++ % 2 === 1;
            frames = hits = builds = miss = rec = 0;
            if (phases === 4 && !globalThis.__portalReplayTimingOnly && !wait) {
                wait = true;
                validateGeometryReplay(
                    s,
                    t,
                    (v) => (active = v),
                    (eye) => eyeHits[eye],
                    status,
                );
            }
            setTimeout(next, 6000);
        }
        setTimeout(next, 5000);
    };
})();
