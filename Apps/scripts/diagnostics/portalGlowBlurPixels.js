// Untimed, centered Quest portal: compare both real blur levels with depth-enabled references.
(() => {
    const profile = globalThis.__nativeArPortalStartProfile;
    globalThis.__nativeArPortalStartProfile = (scene, status) => {
        profile(scene, status);
        const engine = scene.getEngine(), eyes = scene.activeCamera.rigCameras;
        const glow = scene.getGlowLayerByName("glow");
        const levels = [glow._blurTexture1, glow._blurTexture2];
        const passes = [glow._postProcesses1, glow._postProcesses2];
        const refs = levels.map(t => new BABYLON.RenderTargetTexture("Depth reference " + t.name, t.getSize(), scene,
            { ...t.renderTargetOptions, generateDepthBuffer: true }));
        const visits = [0, 0], rows = [];
        let done = false;
        function compare(t, expected, actual) {
            if (!(expected instanceof Float32Array) || !(actual instanceof Float32Array) || actual.length !== expected.length ||
                actual.length !== 4 * t.getSize().width * t.getSize().height) throw new Error("Missing RGBA pixels: " + t.name);
            let changed = 0, low = Infinity, high = -Infinity;
            for (let i = 0; i < actual.length; i++) {
                if (!Number.isFinite(actual[i]) || expected[i] !== actual[i]) changed++;
                if (i % 4 === 1) { low = Math.min(low, actual[i]); high = Math.max(high, actual[i]); }
            }
            if (changed || !(high - low > 0.05)) throw new Error(t.name + ": differing components=" + changed + ", green range=" + [low, high]);
            return actual.length / 4;
        }
        const observer = glow.mainTexture.onAfterUnbindObservable.add(() => {
            const eye = eyes.indexOf(scene.activeCamera);
            if (eye < 0 || ++visits[eye] !== 10) return;
            try {
                if (!glow.mainTexture.renderTarget.depthStencilTexture || levels.some(t => t.renderTarget.depthStencilTexture) ||
                    refs.some(t => !t.renderTarget.depthStencilTexture)) throw new Error("Unexpected physical depth attachments");
                for (let i = 0; i < levels.length; i++) {
                    scene.postProcessManager.directRender(passes[i], refs[i].renderTarget, true);
                }
                engine.unBindFramebuffer(refs[1].renderTarget, true);
                engine.flushFramebuffer();
                const read = t => t.readPixels(0, 0, null, false);
                Promise.all(levels.map((t, i) => Promise.all([read(refs[i]), read(t)]).then(([a,b]) => compare(t, a, b)))).then(pixels => {
                    rows[eye] = pixels;
                    if (rows[0] && rows[1]) finish(true, JSON.stringify(rows));
                }).catch(err => finish(false, String(err)));
            } catch (err) { finish(false, String(err)); }
        });
        const deadline = setTimeout(() => finish(false, "Timed out waiting for both eyes"), 20000);
        function finish(pass, detail) {
            if (done) return;
            done = true;
            clearTimeout(deadline);
            glow.mainTexture.onAfterUnbindObservable.remove(observer);
            refs.forEach(t => t.dispose());
            status("portal-glow-depth:" + (pass ? "pass:" : "fail:") + detail);
        }
    };
})();
