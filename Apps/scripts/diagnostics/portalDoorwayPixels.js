// Load after native_xr_babylon_portal_demo.js. Offscreen, two eye positions; no XR session required.
globalThis.createScene = async function (engine) {
    const B = BABYLON;
    const size = 256;
    const scene = new B.Scene(engine);
    try {
        const camera = new B.FreeCamera("eye", B.Vector3.Zero(), scene);
        const target = new B.RenderTargetTexture("eyeColor", size, scene, false);
        camera.outputRenderTarget = target;
        scene.clearColor = new B.Color4(0, 0, 0, 0);
        const mat = new B.StandardMaterial("neon", scene);
        mat.disableLighting = true;
        mat.emissiveColor = new B.Color3(0.04, 0.55, 1);
        const root = new B.TransformNode("door", scene);
        root.position.x = -0.5;
        const reference = [2, 2, 1.1].map(height => B.MeshBuilder.CreateBox("bar", { width: 0.1, height, depth: 0.1 }, scene));
        reference[1].translate(B.Axis.X, 1, B.Space.LOCAL);
        reference[2].addRotation(0, 0, Math.PI / 2);
        reference[2].translate(B.Axis.Y, 1, B.Space.LOCAL);
        reference[2].translate(B.Axis.Y, -0.5, B.Space.LOCAL);
        reference.forEach(m => { m.parent = root; });
        const merged = createPortalDoorway(scene, root).left;
        const glow = new B.GlowLayer("glow", scene, { mainTextureFixedSize: 128 });
        for (const mesh of [...reference, merged]) { mesh.material = mat; glow.addIncludedOnlyMesh(mesh); }
        const draws = () => navigator.gpu._backendStats().drawCallCount;
        function render(merge) {
            merged.isVisible = merge;
            reference.forEach(m => { m.isVisible = !merge; });
            const before = draws();
            engine.beginFrame();
            try { scene.render(); } finally { engine.endFrame(); }
            return draws() - before;
        }
        const pixels = async () => new Uint8Array(await target.readPixels()).slice();
        const diff = (a,b) => a.reduce((n,v,i) => n + (v !== b[i]), 0);
        camera.position.z = -3;
        await scene.whenReadyAsync();
        const checks = [];
        let stereoDifference = 0, glowDifference = 0;
        for (const yaw of [0.1, 0.37, -0.52]) {
            root.rotation.y = yaw;
            let left;
            for (const eye of [-0.032, 0.032]) {
                camera.position.set(eye + yaw * 0.6, 0, -3);
                camera.setTarget(new B.Vector3(eye + yaw * 0.6, 0, 0));
                let unlit;
                for (const useGlow of [false, true]) {
                    glow.isEnabled = useGlow;
                    render(false); render(true);
                    const before = render(false), ref = await pixels();
                    const after = render(true), next = await pixels();
                    const changed = diff(ref, next);
                    const covered = ref.reduce((n,v,i) => n + (i % 4 === 2 && v > 64), 0);
                    if (ref.length !== size * size * 4 || next.length !== ref.length || covered < 100 || covered > size * size / 2 || changed || !(after < before)) {
                        throw Error(JSON.stringify({ yaw, eye, useGlow, covered, changed, before, after }));
                    }
                    checks.push({ yaw, eye, useGlow, covered, before, after });
                    if (useGlow) {
                        glowDifference += diff(unlit, ref);
                        if (left) stereoDifference += diff(left, ref);
                        else left = ref;
                    } else unlit = ref;
                }
            }
        }
        if (!stereoDifference || !glowDifference) throw Error("Missing stereo disparity or glow");
        console.log("portal-doorway-pixels:" + JSON.stringify({ checks, stereoDifference, glowDifference }));
        TestUtils.exit(0);
    } catch (error) {
        console.error("portal-doorway-pixels:fail:" + (error.stack || error));
        TestUtils.exit(1);
    } finally { scene.dispose(); }
};
