// Exercise the UMD the app actually loads, not its source tree or patch receipt.
export function checkPortalViewBinding(Babylon) {
    const Cache = Babylon.WebGPUCacheBindGroups;
    let creates = 0;
    const device = { createBindGroup: () => ({ id: ++creates }) };
    const layouts = [{}, {}];
    const shaderProcessingContext = {
        bufferNames: ["view", "mesh"], samplerNames: [], textureNames: [],
        bindGroupLayoutEntries: layouts.map(() => [{ binding: 0, buffer: {} }]),
        bindGroupLayoutEntryInfo: [[{ name: "view" }], [{ name: "mesh" }]],
        bindGroupEntries: layouts.map(() => [{ binding: 0, resource: {} }]),
    };
    const pipeline = { bindGroupLayouts: [layouts], shaderProcessingContext };
    const material = { textureState: 0 };
    const buffer = uniqueId => ({ uniqueId, capacity: 64, underlyingResource: {} });
    const left = buffer(1), right = buffer(2);
    const cache = new Cache(device, {}, {});
    const draw = (view, mesh) => cache.getBindGroups(pipeline, {
        buffers: { view, mesh: buffer(mesh) }, isDirty: () => true, resetIsDirty() {},
    }, material);
    Cache.ResetCache();
    try {
        const a = draw(left, 3), b = draw(left, 4), c = draw(right, 5);
        if (creates !== 5 || a[0] !== b[0] || a[1] === b[1] || b[0] === c[0]) {
            throw new Error(`Incorrect WebGPU view bindings in Portal UMD (created ${creates}, expected 5; repeated view must match, changed view must differ).`);
        }
    } finally {
        Cache.ResetCache();
    }
}
