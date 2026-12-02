// Untimed validation prelude. The front mask is the 500 x 500 box minus a 1 x 2 hole.
// All measurements below are in the mask's local coordinates, not the portal root's.
function hiddenByPortalMask(eye, center, radius) {
    const height = Math.abs(eye.y);
    const depth = eye.y > 0 ? -center.y : center.y;
    if (!(height > 0.35 && depth - radius.y > 0.05 &&
        Math.max(Math.abs(eye.x), Math.abs(center.x) + radius.x, Math.abs(eye.z), Math.abs(center.z) + radius.z) < 249)) return false;
    // The ray crosses y=0 at (height * position + depth * eye) / (height + depth).
    // Bound the numerator relative to each edge; the denominator is positive.
    function outside(c, r, e, edge) {
        return height * (c - edge) + depth * (e - edge) >
            height * r + radius.y * Math.abs(e - edge);
    }
    return outside(center.x, radius.x, eye.x, 0.65) || outside(-center.x, radius.x, -eye.x, 0.65) ||
        outside(center.z, radius.z, eye.z, 1.15) || outside(-center.z, radius.z, -eye.z, 1.15);
}

(() => {
    const start = globalThis.__nativeArPortalStartProfile;
    globalThis.__nativeArPortalStartProfile = (scene, status) => {
        start(scene, status);
        const original = scene.getActiveMeshCandidates;
        const rig = scene.activeCamera, mask = scene.getMeshByName("occluder");
        const town = new Set(scene.getTransformNodeByName("rootScene").getChildMeshes());
        const V = BABYLON.Vector3, inverse = BABYLON.Matrix.Identity(), center = new V(), radius = new V();
        const eye = [new V(), new V()], result = { data: [], length: 0 };
        let phase = -1, frames = 0, removed = 0, draws, t;
        function filtered() {
            const src = original.call(scene), cameras = rig.rigCameras;
            if (!mask.isVisible || !mask.isEnabled() || cameras.length !== 2 || !cameras.includes(scene.activeCamera)) return src;
            const world = mask.computeWorldMatrix();
            if (!(Math.abs(world.determinant()) > 0.000001)) return src;
            world.invertToRef(inverse);
            const m = inverse.m;
            for (let i = 0; i < 2; i++) {
                cameras[i].getViewMatrix();
                V.TransformCoordinatesToRef(cameras[i].globalPosition, inverse, eye[i]);
            }
            if (!(eye[0].y * eye[1].y > 0)) return src;
            let n = 0;
            for (let i = 0; i < src.length; i++) {
                const mesh = src.data[i];
                if (town.has(mesh) && mesh.geometry && !mesh.alwaysSelectAsActiveMesh && !mesh.skeleton &&
                    !mesh.morphTargetManager && !mesh.hasInstances && !mesh.hasThinInstances && !mesh.infiniteDistance && !mesh.billboardMode) {
                    mesh.computeWorldMatrix();
                    const box = mesh.getBoundingInfo().boundingBox, r = box.extendSizeWorld;
                    V.TransformCoordinatesToRef(box.centerWorld, inverse, center);
                    radius.set(Math.abs(m[0])*r.x + Math.abs(m[4])*r.y + Math.abs(m[8])*r.z,
                        Math.abs(m[1])*r.x + Math.abs(m[5])*r.y + Math.abs(m[9])*r.z,
                        Math.abs(m[2])*r.x + Math.abs(m[6])*r.y + Math.abs(m[10])*r.z);
                    if (hiddenByPortalMask(eye[0], center, radius) && hiddenByPortalMask(eye[1], center, radius)) {
                        removed++;
                        continue;
                    }
                }
                result.data[n++] = mesh;
            }
            result.length = n;
            return result;
        }
        const observer = scene.onAfterRenderObservable.add(() => frames++);
        function next() {
            const total = navigator.gpu._backendStats().drawCallCount;
            if (phase >= 0) status("portal-stereo-cull:" + JSON.stringify({ phase, frames, removed, draws: total-draws, ms: performance.now()-t }));
            if (++phase === 5) {
                scene.getActiveMeshCandidates = original;
                scene.onAfterRenderObservable.remove(observer);
                return;
            }
            scene.getActiveMeshCandidates = phase % 2 ? filtered : original;
            frames = removed = 0;
            draws = total;
            t = performance.now();
            setTimeout(next, 8000);
        }
        setTimeout(next, 7000);
    };
})();
