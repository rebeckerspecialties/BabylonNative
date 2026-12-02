// Load with the portal script: use its normal non-AR GLB loader, without a headset or room data.
globalThis.__nativeArPortalForceNonXrStress = true;
globalThis.__nativeArPortalStartProfile = function (scene) {
    const B = BABYLON;
    try {
        const meshes = scene.getTransformNodeByName("native-xr-portal-stress-root").getChildMeshes();
        const marker = B.MeshBuilder.CreateSphere("outside the town", {}, scene);
        const receivers = meshes.filter(mesh => mesh.getTotalVertices() > 0);
        if (receivers.length < 100) throw Error("Hill Valley was not loaded");
        const expected = new Set(receivers);
        const fill = new B.HemisphericLight("test fill", B.Vector3.Up(), scene);
        const samples = { incremental: [], bulk: [] };
        for (let repeat = 0; repeat < 5; ++repeat) {
            for (const mode of ["incremental", "bulk", "bulk", "incremental"]) {
                fill.includedOnlyMeshes = [];
                const start = performance.now();
                if (mode === "bulk") {
                    includeOnlyPortalMeshes(fill, meshes);
                } else {
                    fill.includedOnlyMeshes = [];
                    for (const mesh of meshes) if (mesh.getTotalVertices() > 0) fill.includedOnlyMeshes.push(mesh);
                }
                const elapsed = performance.now() - start;
                if (repeat) samples[mode].push(elapsed);
                if (fill.includedOnlyMeshes.length !== receivers.length ||
                    receivers.some((mesh, i) => fill.includedOnlyMeshes[i] !== mesh) ||
                    scene.meshes.some(mesh => mesh.lightSources.includes(fill) !== expected.has(mesh)) ||
                    marker.lightSources.includes(fill)) throw Error("Light membership changed");
            }
        }
        console.log("portal-light-receivers:" + JSON.stringify({ meshes: meshes.length, receivers: receivers.length, samples }));
        TestUtils.exit(0);
    } catch (error) {
        console.error("portal-light-receivers:fail:" + error + "\n" + (error.stack || ""));
        TestUtils.exit(1);
    }
};
