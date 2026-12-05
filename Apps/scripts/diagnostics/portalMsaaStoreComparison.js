// Qualification only. Toggle within a single placement; do not move the headset.
(() => {
    const old = globalThis.__nativePlaygroundConfigureEngine;
    const report = globalThis.__nativePlaygroundStatus;
    let enabled = false, hits = 0;
    globalThis.__nativePlaygroundConfigureEngine = engine => {
        old?.(engine);
        const proto = Object.getPrototypeOf(engine._renderEncoder);
        const discard = proto._discardResolvedMSAA;
        if (typeof discard !== "function") throw Error("Missing late MSAA discard hook; cannot run a matched control");
        proto._discardResolvedMSAA = function (...args) {
            if (!enabled) return false;
            const used = discard.apply(this, args);
            if (used) hits++;
            return used;
        };
        report("store-ab:implementation=late");
    };
    globalThis.__nativePlaygroundStatus = msg => {
        report(msg);
        if (!msg.startsWith("native-xr-portal:placed:portal=")) return;
        globalThis.__nativePlaygroundStatus = report;
        const s = BABYLON.EngineStore.LastCreatedScene, e = s.getEngine(), modes=[false,true,true,false];
        let n=-1, t=performance.now(), frames=0, samples=[];
        const obs=s.onAfterRenderObservable.add(()=>{
            const now=performance.now();
            if(n>=0){ ++frames; const ms=e.getGPUFrameTimeCounter()?.current / 1e6; if(ms>0)samples.push(ms); }
            if(now-t < (n<0?8000:22000))return;
            if(n>=0)report("store-ab:result="+JSON.stringify({n,enabled,frames,hits,elapsed:now-t,active:s.getActiveMeshes().length,gpu:samples.sort((a,b)=>a-b)[samples.length>>1]}));
            if(++n===modes.length){s.onAfterRenderObservable.remove(obs);enabled=true;return;}
            enabled=modes[n]; frames=hits=0; samples=[]; t=now; report("store-ab:start="+n);
        });
    };
})();
