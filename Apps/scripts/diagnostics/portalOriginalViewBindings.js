// Qualification control only: retain the ordinary whole-set cache and every other optimization.
(() => {
    const prototype = BABYLON.WebGPUCacheBindGroups.prototype;
    if (typeof prototype._getSingleBufferGroup !== "function") {
        throw new Error("The Portal bundle does not contain the single-buffer group fast path.");
    }
    prototype._getSingleBufferGroup = function (layout, entries) {
        return this._device.createBindGroup({ layout, entries });
    };
})();
