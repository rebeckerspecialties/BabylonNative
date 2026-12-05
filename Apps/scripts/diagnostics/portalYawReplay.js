// Qualification only. Rotate the tracked view about its original position,
// leaving the scene, projection, and production shader untouched.
(() => {
    const previous = globalThis.__nativeArPortalStartProfile;
    globalThis.__nativeArPortalStartProfile = (scene, status) => {
        previous?.(scene, status);
        scene.onBeforeRenderObservable.addOnce(() => {
            const manager = scene.activeCamera._xrSessionManager;
            const frames = manager.onXRFrameObservable;
            let base, pivot, start = 0;
            const observer = frames.add(frame => {
                if (!manager.referenceSpace) return;
                base ??= manager.referenceSpace;
                const pose = frame.getViewerPose(base);
                if (!pose || !scene.getMeshByName("pilar2")) return;
                if (!pivot) {
                    const { x, y, z } = pose.transform.position;
                    pivot = new BABYLON.Vector3(x, y, z);
                    start = manager.currentTimestamp + 2500;
                }
                const elapsed = manager.currentTimestamp - start;
                if (elapsed < 0) return;
                if (elapsed > 25_000) {
                    manager.referenceSpace = base;
                    frames.remove(observer);
                    status("portal-yaw-replay:complete");
                    return;
                }
                const halfYaw = (2.5 * Math.PI / 360) * Math.sin(elapsed * Math.PI / 2500);
                const rotation = { x: 0, y: Math.sin(halfYaw), z: 0, w: Math.cos(halfYaw) };
                const rotated = pivot.clone();
                pivot.rotateByQuaternionToRef(new BABYLON.Quaternion(0, rotation.y, 0, rotation.w), rotated);
                const offset = pivot.subtract(rotated);
                manager.referenceSpace = base.getOffsetReferenceSpace(new XRRigidTransform(
                    { x: offset.x, y: offset.y, z: offset.z }, rotation,
                ));
            });
        });
    };
})();
