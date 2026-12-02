// Compare the real PBR color and geometry-buffer silhouettes, with no AO filter, XR session or MSAA.
globalThis.__babylonUseWebGPU = true;
globalThis.createScene = async function (engine) {
    const B = BABYLON, G = B.GeometryBufferRenderer, C = B.Constants, size = 256;
    const scene = new B.Scene(engine);
    try {
        engine.useReverseDepthBuffer = true;
        const camera = new B.FreeCamera("eye", B.Vector3.Zero(), scene);
        camera.minZ = 0.1;
        camera.maxZ = 50;
        const color = new B.RenderTargetTexture("pbrColor", size, scene, false);
        camera.outputRenderTarget = color;
        camera.freezeProjectionMatrix(B.Matrix.PerspectiveFovLH(0.85, 1, camera.maxZ, camera.minZ, engine.isNDCHalfZRange, 0, true));
        scene.clearColor = new B.Color4(0, 0, 0, 0);
        const geometry = scene.enableGeometryBufferRenderer({ width: size, height: size }, undefined, {
            [G.DEPTH_TEXTURE_TYPE]: { textureFormat: C.TEXTUREFORMAT_R, textureType: C.TEXTURETYPE_FLOAT }
        });
        const depth = geometry.getGBuffer().textures[geometry.getTextureIndex(G.DEPTH_TEXTURE_TYPE)];
        const mesh = new B.Mesh("thin edges", scene);
        const vertices = new B.VertexData();
        const positions = [], normals = [], indices = [];
        for (let iy = -10; iy < 10; ++iy) {
            for (let ix = -10; ix < 10; ++ix) {
                const x = 0.11 * ix, y = 0.11 * iy, z = 0.14 * Math.sin(ix + iy);
                const i = positions.length / 3;
                positions.push(x, y, z, x + 0.09, y + 0.023, z, x + 0.031, y + 0.095, z);
                normals.push(0, 0, -1, 0, 0, -1, 0, 0, -1);
                indices.push(i, i + 1, i + 2);
            }
        }
        Object.assign(vertices, { positions, normals, indices });
        vertices.applyToMesh(mesh);
        mesh.rotation.set(0.18, -0.23, 0.07);
        mesh.material = new B.PBRMaterial("opaque unlit", scene);
        mesh.material.unlit = true;
        mesh.material.backFaceCulling = false;
        mesh.material.albedoColor = B.Color3.White();
        const render = () => {
            engine.beginFrame();
            try { scene.render(); } finally { engine.endFrame(); }
        };
        const checks = [];
        for (const offset of [0, 64, 512, 4096]) {
            mesh.position.set(offset, -0.47 * offset, 0.71 * offset);
            const masks = [];
            for (const eye of [-0.032, 0.032]) {
                for (const angle of [0, 0.09, 0.18]) {
                    const target = mesh.position.add(new B.Vector3(eye, 0, 0));
                    camera.position.copyFrom(target).addInPlace(new B.Vector3(0.11 + angle, 0.23, -4));
                    camera.setTarget(target);
                    render();
                    if (!checks.length) {
                        await scene.whenReadyAsync(true);
                        const deadline = Date.now() + 10000;
                        while (!geometry.getGBuffer().isReadyForRendering()) {
                            if (Date.now() >= deadline) throw Error("Geometry shader was not ready");
                            await new Promise(resolve => setTimeout(resolve, 10));
                        }
                    }
                    render();
                    const a = await color.readPixels(), z = await depth.readPixels();
                    const pixels = size * size, stride = z.length / pixels;
                    if (!(a instanceof Uint8Array) || a.length !== 4 * pixels || !(z instanceof Float32Array) || (stride !== 1 && stride !== 4)) {
                        throw Error("Unexpected color/depth layout: " + a.length + "/" + z.length);
                    }
                    let colorOnly = 0, depthOnly = 0, covered = 0;
                    const mask = new Uint8Array(pixels);
                    for (let i = 0; i < pixels; ++i) {
                        const c = a[4 * i] > 128, depthValue = z[stride * i], d = depthValue > 2 && depthValue < 8;
                        mask[i] = c;
                        colorOnly += c && !d;
                        depthOnly += d && !c;
                        covered += c && d;
                    }
                    if (covered < 1000 || covered > size * size / 2) {
                        let minDepth = Infinity, maxDepth = -Infinity;
                        for (let i = 0; i < pixels; ++i) {
                            minDepth = Math.min(minDepth, z[stride * i]);
                            maxDepth = Math.max(maxDepth, z[stride * i]);
                        }
                        throw Error("Invalid shared coverage: " + JSON.stringify({ offset, eye, angle, colorOnly, depthOnly, covered, stride, minDepth, maxDepth }));
                    }
                    for (const previous of masks) {
                        let changed = 0;
                        for (let i = 0; i < pixels; ++i) changed += mask[i] !== previous[i];
                        if (changed < 40) throw Error("Eye or camera motion did not change the image: " + JSON.stringify({ offset, eye, angle, changed }));
                    }
                    masks.push(mask);
                    checks.push({ offset, eye, angle, covered, colorOnly, depthOnly });
                }
            }
        }
        const totals = {};
        for (const row of checks) totals[row.offset] = (totals[row.offset] || 0) + row.colorOnly + row.depthOnly;
        console.log("geometry-color-coverage:" + JSON.stringify({ views: checks.length, mismatchedPixels: totals }));
        TestUtils.exit(checks.every(c => !c.colorOnly && !c.depthOnly) ? 0 : 1);
    } catch (error) {
        console.error("geometry-color-coverage:fail:" + String(error));
        TestUtils.exit(1);
    } finally {
        scene.dispose();
    }
};
