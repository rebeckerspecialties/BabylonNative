// Untimed Quest prelude. Count actual instance-batch requests in the glow pass
// of the installed bundle, not a reimplementation of its filtering logic.
(() => {
    const start = globalThis.__nativeArPortalStartProfile;
    globalThis.__nativeArPortalStartProfile = (scene, status) => {
        start(scene, status);
        const layer = scene.effectLayers.find(effect => effect.name === "glow")._thinEffectLayer;
        const proto = BABYLON.Mesh.prototype;
        const render = layer._renderSubMesh, batch = proto._getInstancesRenderList;
        let current = null, included = false, frames = 0;
        let accepted = 0, rejected = 0, acceptedBatches = 0, rejectedBatches = 0;
        const hadOwnRender = Object.hasOwn(layer, "_renderSubMesh");
        const observer = scene.onAfterRenderObservable.add(() => {
            if (++frames !== 6) return;
            restore();
            status("portal-glow-batches:" + JSON.stringify({
                pass: accepted > 0 && rejected > 0 && acceptedBatches > 0 && rejectedBatches === 0,
                frames, accepted, rejected, acceptedBatches, rejectedBatches
            }));
        });
        function restore() {
            if (hadOwnRender) layer._renderSubMesh = render;
            else delete layer._renderSubMesh;
            proto._getInstancesRenderList = batch;
            scene.onAfterRenderObservable.remove(observer);
            scene.onDisposeObservable.remove(dispose);
        }
        const dispose = scene.onDisposeObservable.addOnce(restore);
        layer._renderSubMesh = function (subMesh, ...args) {
            current = subMesh.getRenderingMesh();
            included = this._shouldRenderMesh(current);
            if (included) accepted++; else rejected++;
            try { return render.call(this, subMesh, ...args); }
            finally { current = null; }
        };
        proto._getInstancesRenderList = function (...args) {
            if (this === current) {
                if (included) acceptedBatches++; else rejectedBatches++;
            }
            return batch.apply(this, args);
        };
    };
})();
