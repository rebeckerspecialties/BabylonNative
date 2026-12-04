// Diagnostic prelude for the Quest portal. Load before the scene; never changes the G-buffer.
function portalAperturePlanes(corners, m, near, width, height, planes) {
    if (!corners || corners.length !== 8 || !(width > 0 && height > 0)) return false;
    var left = Infinity, right = -Infinity, bottom = Infinity, top = -Infinity;
    for (var p of corners) {
        var w = p.x * m[3] + p.y * m[7] + p.z * m[11] + m[15];
        if (!(w > Math.max(near, 0.1))) return false;
        var x = (p.x * m[0] + p.y * m[4] + p.z * m[8] + m[12]) / w;
        var y = (p.x * m[1] + p.y * m[5] + p.z * m[9] + m[13]) / w;
        left = Math.min(left, x);
        right = Math.max(right, x);
        bottom = Math.min(bottom, y);
        top = Math.max(top, y);
    }
    if (!(left < right && bottom < top)) return false;
    // A four-color-texel margin also keeps the MSAA coverage at each jamb.
    left -= 8 / width;
    right += 8 / width;
    bottom -= 8 / height;
    top += 8 / height;
    for (var j = 0; j < 4; ++j) {
        var i = j * 4, clipW = m[i + 3];
        planes[0][j] = m[i] - left * clipW;
        planes[1][j] = right * clipW - m[i];
        planes[2][j] = m[i + 1] - bottom * clipW;
        planes[3][j] = top * clipW - m[i + 1];
    }
    return true;
}

function portalBoxInAperture(box, planes) {
    var lo = box.minimumWorld, hi = box.maximumWorld;
    // Support vertex: reject only if all eight corners are outside the same plane.
    for (var p of planes) {
        var distance = p[3] + p[0] * (p[0] >= 0 ? hi.x : lo.x) +
            p[1] * (p[1] >= 0 ? hi.y : lo.y) + p[2] * (p[2] >= 0 ? hi.z : lo.z);
        if (distance < -0.0001) return false;
    }
    return true;
}

(() => {
    const previous = globalThis.__nativeArPortalStartProfile;
    globalThis.__nativeArPortalStartProfile = (scene, status) => {
        previous?.(scene, status);
        const engine = scene.getEngine(), camera = scene.activeCamera;
        const group = scene._renderingManager.getRenderingGroup(1), draw = group.render;
        const scratch = new BABYLON.SmartArray(160);
        const planes = Array.from({ length: 4 }, () => new Float64Array(4));
        let pipeline, reported = false;
        function render(...args) {
            pipeline ??= scene.postProcessRenderPipelineManager.supportedPipelines.find(p => p.name === "native-xr-portal-ssao2");
            const eye = scene.activeCamera, target = engine._currentRenderTarget;
            if (args[0] || globalThis.__portalDisableApertureCulling || !target || target !== pipeline?._originalColorPostProcess?.inputTexture ||
                !camera.rigCameras.includes(eye) || eye.viewport.x || eye.viewport.y || eye.viewport.width !== 1 || eye.viewport.height !== 1 ||
                !portalAperturePlanes(pipeline._getPortalReceiverBounds?.(), scene.getTransformMatrix().m, eye.minZ, target.width, target.height, planes)) {
                return draw.apply(this, args);
            }
            const list = group._opaqueSubMeshes;
            if (list === scratch) return draw.apply(this, args);
            scratch.reset();
            for (let i = 0; i < list.length; ++i) {
                const sub = list.data[i], mesh = sub.getMesh();
                if (mesh.hasInstances || mesh.hasThinInstances || mesh.skeleton || mesh.morphTargetManager || mesh.infiniteDistance || mesh.billboardMode ||
                    portalBoxInAperture(mesh.getBoundingInfo().boundingBox, planes)) scratch.push(sub);
            }
            if (!reported) {
                reported = true;
                status("native-xr-portal:aperture-diagnostic:opaque=" + list.length + ":visible=" + scratch.length);
            }
            group._opaqueSubMeshes = scratch;
            try {
                return draw.apply(this, args);
            } finally {
                group._opaqueSubMeshes = list;
            }
        }
        group.render = render;
        scene.onDisposeObservable.addOnce(() => {
            if (group.render === render) group.render = draw;
            scratch.dispose();
        });
    };
})();
