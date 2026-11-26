// Inject before creating the Playground engine. Diagnostic only: never load in timing runs.
(function () {
    const previous = globalThis.__nativePlaygroundConfigureEngine;
    globalThis.__nativePlaygroundConfigureEngine = function (engine) {
        previous?.(engine);
        const device = engine._device;
        const modules = new WeakMap();
        const createModule = device.createShaderModule;
        const createPipeline = device.createRenderPipeline;
        let draw;
        const prototype = globalThis.BABYLON?.SubMesh?.prototype;
        if (prototype?.render) {
            const render = prototype.render;
            prototype.render = function (...args) {
                const previousDraw = draw;
                draw = this;
                try {
                    return render.apply(this, args);
                } finally {
                    draw = previousDraw;
                }
            };
        }
        let sequence = 0;
        device.createShaderModule = function (descriptor) {
            const module = createModule.call(this, descriptor);
            const source = descriptor.code;
            let hash = 2166136261;
            for (let i = 0; i < source.length; ++i) {
                hash = Math.imul(hash ^ source.charCodeAt(i), 16777619);
            }
            const name = /SHADER_NAME[^\r\n]{1,70}/.exec(source);
            modules.set(module, { name: name?.[0] ?? descriptor.label, hash: (hash >>> 0).toString(16) });
            return module;
        };
        // The placement tombstone was on this synchronous call, not a compiler worker.
        device.createRenderPipeline = function (descriptor) {
            const id = ++sequence;
            const fragment = descriptor.fragment;
            const state = {
                label: descriptor.label,
                mesh: draw?.getMesh()?.name,
                material: draw?.getMaterial()?.name,
                buffers: Array.isArray(descriptor.vertex.buffers) ? descriptor.vertex.buffers.map(b => b && [b.arrayStride,
                    Array.isArray(b.attributes) ? b.attributes.map(a => [a.shaderLocation, a.format, a.offset]) : undefined]) : undefined,
                winding: descriptor.primitive?.frontFace ?? "ccw",
                cull: descriptor.primitive?.cullMode ?? "none",
                vertex: modules.get(descriptor.vertex.module),
                fragment: fragment && modules.get(fragment.module),
                targets: Array.isArray(fragment?.targets) ? fragment.targets.map(t => t && [t.format, t.writeMask ?? 15, !!t.blend]) : undefined,
                depth: descriptor.depthStencil?.format,
                samples: descriptor.multisample?.count ?? 1,
            };
            console.log("portal-pipeline:begin:" + id + ":" + JSON.stringify(state));
            try {
                const pipeline = createPipeline.call(this, descriptor);
                console.log("portal-pipeline:returned:" + id);
                return pipeline;
            } catch (error) {
                console.log("portal-pipeline:threw:" + id);
                throw error;
            }
        };
        console.log("portal-pipeline:installed");
    };
})();
