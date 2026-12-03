// Device A/B only: the original-color postprocess reads the resolve, not its private MSAA attachments.
(function() {
    const proto=BABYLON.WebGPUEngine.prototype, init=proto.initAsync;
    proto.initAsync=async function(...args) {
        const result=await init.apply(this,args), engine=this, device=this._device;
        const prepared=new WeakSet(), discarded=new WeakSet(); let count=0;
        function patch(enc) {
            if(!enc || prepared.has(enc)) return;
            prepared.add(enc);
            const original=enc.beginRenderPass;
            enc.beginRenderPass=function(desc) {
                const rt=engine._currentRenderTarget, colors=desc.colorAttachments, ds=desc.depthStencilAttachment;
                for(const a of colors||[]) if(a && discarded.has(a.view) && a.loadOp==="load")
                    throw Error("Unsafe MSAA color reload: "+desc.label);
                if(ds && discarded.has(ds.view) && (ds.depthLoadOp==="load" || ds.stencilLoadOp==="load"))
                    throw Error("Unsafe MSAA depth/stencil reload: "+desc.label);
                if(!rt || rt.samples!==4 || !colors || colors.length!==1 || !ds || !desc.label?.includes("PostProcessRTT-SSAOOriginalSceneColor - RenderPass"))
                    return original.call(this,desc);
                const c=colors[0];
                if(!c?.resolveTarget || c.loadOp!=="clear" || ds.depthLoadOp!=="clear" || ds.stencilLoadOp!=="clear")
                    return original.call(this,desc);
                discarded.add(c.view);discarded.add(ds.view);
                if(++count===2 || count===100) console.log("portal-resolve-discard",count,rt.width,rt.height);
                return original.call(this,{...desc,colorAttachments:[{...c,storeOp:"discard"}],
                    depthStencilAttachment:{...ds,depthStoreOp:"discard",stencilStoreOp:"discard"}});
            };
        }
        const create=device.createCommandEncoder;
        device.createCommandEncoder=function(...x){const enc=create.apply(this,x);patch(enc);return enc;};
        patch(this._renderEncoder);
        return result;
    };
})();
