import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import {readFileSync} from "node:fs";
const source = readFileSync(new URL("../Playground/Scripts/native_xr_portal_contact_strength.js",import.meta.url),"utf8");
test("a tracked controller can enter and leave a DOM-free scene without stopping its render loop", () => {
    let now=0, frame, end, enabled, created=0, draws=[], board, disposed=false;
    const ctx={fillText:s=>draws.push(s),fillRect(){}};
    const library={DynamicTexture:class {getContext(){return ctx;} update(){}}, StandardMaterial:class {},
        Color3:{Black:()=>0}, Mesh:{BILLBOARDMODE_ALL:7,DOUBLESIDE:2}, MeshBuilder:{CreatePlane(){
            created++;return board={position:{set(){}},isDisposed:()=>false,setEnabled:b=>enabled=b,dispose:()=>disposed=true};}}};
    const runtime=vm.createContext({BABYLON:library,performance:{now:()=>now}});
    vm.runInContext(source,runtime);
    const source1={targetRayMode:"tracked-pointer",gripSpace:{}}, real={inputSource:source1,grip:{}}, stale={inputSource:{...source1}};
    const counter={count:1,current:12345678};
    runtime.__nativeArPortalAttachControllerTiming({getEngine:()=>({getGPUFrameTimeCounter:()=>counter})},
        {input:{controllers:[stale,real]},baseExperience:{sessionManager:{onXRSessionEnded:{add:f=>end=f},onXRFrameObservable:{add:f=>frame=f}}}});
    const tick=(sources,pose)=>{now+=600;frame({session:{inputSources:sources},getPose:()=>pose});};
    tick([],null);tick([],null);assert.equal(created,0);
    tick([source1],{});assert.equal(created,1);assert.equal(board.parent,real.grip);assert.equal(draws.at(-1),"GPU 12.3 ms");
    tick([source1],{});assert.equal(draws.at(-1),"GPU --");
    tick([source1],null);assert.equal(enabled,false);
    tick([source1],{});assert.equal(enabled,true);assert.equal(created,1);
    end();assert.equal(disposed,true);
});
