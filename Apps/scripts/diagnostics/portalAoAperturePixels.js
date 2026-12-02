// Untimed Quest desk check: centered doorway, no controller in the outer strips.
// Load after the separate-geometry GT-VBAO preludes and before the portal scene.
(() => {
    const start = globalThis.__nativeArPortalStartProfile;
    globalThis.__nativeArPortalStartProfile = (scene, status) => {
        start(scene, status);
        const eyes = scene.activeCamera.rigCameras;
        if (eyes.length !== 2) throw new Error("Expected a stereo portal");
        const pipeline = scene.postProcessRenderPipelineManager.supportedPipelines.find(p => p.name === "native-xr-portal-ssao2");
        const apply = pipeline._ssaoPostProcess.onApplyObservable;
        const counts = [0, 0], started = [false, false], results = [];
        let finished = false;
        const onApply = apply.add(() => {
            const eye = eyes.indexOf(scene.activeCamera);
            if (eye >= 0) counts[eye]++;
        });
        const after = scene.onAfterCameraRenderObservable.add(camera => {
            const eye = eyes.indexOf(camera);
            if (eye < 0 || started[eye] || Math.min(...counts) < 5) return;
            started[eye] = true;
            const texture = pipeline._ssaoPostProcess.inputTexture.texture;
            const { width, height } = texture;
            scene.getEngine()._readTexturePixels(texture, width, height).then(data => {
                if (!(data instanceof Float32Array) || data.length !== width * height * 4) throw new Error("Missing float geometry");
                let surface = 0, outside = 0;
                for (let i = 0; i < data.length; i += 4) {
                    const x = (i / 4 % width + 0.5) / width;
                    if (!Number.isFinite(data[i] + data[i + 1] + data[i + 2] + data[i + 3])) throw new Error("Nonfinite geometry");
                    if (data[i + 3] === 0 || data[i] ** 2 + data[i + 1] ** 2 + data[i + 2] ** 2 <= 0.5) continue;
                    surface++;
                    if (x < 0.2 || x > 0.8) outside++;
                }
                results[eye] = { eye, surface, outside, pixels: width * height };
                if (results[0] && results[1]) {
                    const ok = results.every(r => r.surface > 0.01 * r.pixels && r.outside === 0);
                    finish(ok, JSON.stringify(results));
                }
            }).catch(error => finish(false, String(error)));
        });
        const deadline = setTimeout(() => finish(false, "Neither a complete stereo readback nor a failure was received"), 20000);
        function finish(ok, detail) {
            if (finished) return;
            finished = true;
            clearTimeout(deadline);
            apply.remove(onApply);
            scene.onAfterCameraRenderObservable.remove(after);
            status("portal-ao-aperture:" + (ok ? "pass:" : "fail:") + detail);
        }
    };
})();
