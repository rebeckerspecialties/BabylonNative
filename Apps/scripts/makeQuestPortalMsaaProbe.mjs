// Generate an optional Playground prelude, not a WebGPU feature or a shipping default.
import { pathToFileURL } from "node:url";

function measurePortalMsaa(n) {
    const gpu = navigator.gpu, request = gpu.requestAdapter.bind(gpu);
    const adapters = new WeakSet();
    gpu.requestAdapter = async (...args) => {
        const a = await request(...args);
        if (!a || adapters.has(a)) return a;
        adapters.add(a);
        const req = a.requestDevice.bind(a);
        a.requestDevice = async (...args) => {
            const device = await req(...args);
            // Prove the hardware sample count before patching any Babylon descriptor.
            const mk = samples => device.createTexture({size:[4,4],sampleCount:samples,format:"rgba8unorm",usage:GPUTextureUsage.RENDER_ATTACHMENT| (samples === 1 ? GPUTextureUsage.COPY_SRC : 0)});
            device.pushErrorScope("validation");
            const src = mk(n), dst = mk(1);
            const mod = device.createShaderModule({code:`
                @vertex fn vs(@builtin(vertex_index) i:u32)->@builtin(position) vec4f {
                    let p=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3));
                    return vec4f(p[i],0,1);
                }
                @fragment fn fs()->@location(0) vec4f {return vec4f(1);}
            `});
            const pipe = device.createRenderPipeline({layout:"auto",vertex:{module:mod,entryPoint:"vs"},fragment:{module:mod,entryPoint:"fs",targets:[{format:"rgba8unorm"}]},multisample:{count:n,mask:1}});
            const result = device.createBuffer({size:1024,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST});
            const enc = device.createCommandEncoder();
            const pass=enc.beginRenderPass({colorAttachments:[{view:src.createView(),resolveTarget:dst.createView(),clearValue:[0,0,0,0],loadOp:"clear",storeOp:"discard"}]});
            pass.setPipeline(pipe); pass.draw(3); pass.end();
            enc.copyTextureToBuffer({texture:dst},{buffer:result,bytesPerRow:256},[4,4]);
            device.queue.submit([enc.finish()]);
            const error = await device.popErrorScope();
            if (error) throw new Error("MSAA proof: "+error.message);
            await result.mapAsync(GPUMapMode.READ);
            const red=new Uint8Array(result.getMappedRange())[0];
            result.unmap(); result.destroy(); src.destroy(); dst.destroy();
            if (Math.abs(red - 255/n) > 1) throw Error("Wrong resolved sample count: "+n+" yielded "+red);
            console.log("msaa-resolve-proof", n, red);
            const seen=new Set();
            for (const name of ["createTexture","createRenderBundleEncoder","createRenderPipeline","createRenderPipelineAsync"]) {
                if (!device[name]) continue;
                const orig=device[name].bind(device), pipeline=name.includes("Pipeline");
                device[name]=function (d,...args) {
                    if ((pipeline ? d.multisample?.count : d.sampleCount) === 4) {
                        if (!seen.has(name)) { seen.add(name); console.log("msaa-physical-descriptor",name,n,d.label || d.format || "unlabelled"); }
                        d = pipeline ? {...d, multisample:{...d.multisample,count:n}} : {...d,sampleCount:n};
                    }
                    return orig(d,...args);
                };
            }
            return device;
        };
        return a;
    };
}

export function makePortalMsaaProbe(count) {
    if (count !== 2 && count !== 4) throw new RangeError("Expected a native sample count of 2 or 4.");
    return `(${measurePortalMsaa.toString()})(${count});\n`;
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
    process.stdout.write(makePortalMsaaProbe(Number(process.argv[2])));
}
