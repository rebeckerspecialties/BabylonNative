// Load immediately before the portal scene; no changes to layer order or rendered pixels.
(() => {
    const previous = globalThis.__nativeArPortalStartProfile;
    globalThis.__nativeArPortalStartProfile = (scene, status) => {
        previous?.(scene, status);
        const manager = scene.activeCamera._xrSessionManager;
        const session = manager.session;
        let firstTime, firstFrame, firstMeshes;
        let callbacks = 0;
        function check(condition, message) {
            if (!condition) throw new Error(message);
        }
        const result = new Promise((resolve, reject) => {
            const observe = (test) => session.requestAnimationFrame((time, frame) => {
                try {
                    check(frame.getViewerPose(manager.referenceSpace), "No pose during rAF");
                    test(time, frame);
                } catch (error) { reject(error); }
            });
            observe((time, frame) => {
                firstTime = time;
                firstFrame = frame;
                // Legacy NativeXR exposes the lazily constructed mesh set for the frame.
                firstMeshes = frame.worldInformation.detectedMeshes;
                check(firstMeshes instanceof Set, "Missing mesh snapshot");
                callbacks++;
                observe(nextTime => {
                    check(nextTime > firstTime && callbacks === 3, "Nested rAF must run on the next frame");
                    resolve();
                });
            });
            for (let i = 0; i < 2; ++i) {
                observe((time, frame) => {
                    check(time === firstTime && frame === firstFrame, "Not the same XR animation frame");
                    check(frame.worldInformation.detectedMeshes === firstMeshes, "Tracking was republished between callbacks");
                    callbacks++;
                });
            }
        });
        result.then(() => status("xr-frame-snapshot:PASS"), error => status("xr-frame-snapshot:FAIL:" + error.message));
    };
})();
