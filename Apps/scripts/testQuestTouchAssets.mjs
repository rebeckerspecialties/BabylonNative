import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { createHash } from "node:crypto";

const assets = new URL("../Playground/Android/quest-assets/Scripts/", import.meta.url);
const script = readFileSync(new URL("quest-touch-v2.js", assets), "utf8");
const base = "https://immersive-web.github.io/webxr-input-profiles/packages/viewer/dist/profiles/oculus-touch-v2/";
const packaged = "app:///Scripts/xr-input-profiles/profiles/oculus-touch-v2/";
const factotumPackaged = "app:///Scripts/pico-input-profiles/profiles/oculus-touch-v2/";
for (const umd of [true, false]) {
    test("substitutes only the two official model URLs: " + (umd ? "UMD" : "module"), () => {
        const options = { PreprocessUrl(url) { assert.equal(this, options); return url.replace("alias:", base); } };
        const context = umd ? { BABYLON: { Tools: options } } : {};
        vm.runInNewContext(script, context);
        if (!umd) context.__installQuestTouchAssets(options);
        for (const hand of ["left", "right"]) {
            assert.equal(options.PreprocessUrl("alias:" + hand + ".glb"), "app:///Scripts/quest-touch-v2/" + hand + ".glb");
            assert.equal(options.PreprocessUrl(packaged + hand + ".glb"), "app:///Scripts/quest-touch-v2/" + hand + ".glb");
            assert.equal(options.PreprocessUrl(factotumPackaged + hand + ".glb"), "app:///Scripts/quest-touch-v2/" + hand + ".glb");
        }
        for (const other of [base + "profile.json", packaged + "profile.json", factotumPackaged + "profile.json", base + "right.glb?v=2", base.replace("v2", "v3") + "left.glb", "https://custom.test/right.glb"]) {
            assert.equal(options.PreprocessUrl(other), other);
        }
    });
}
test("the actual packaged GLBs are the measured derivatives with their license", () => {
    const expected = {"left":"293c7ac42095c56c2a47ebb7af05e2842a6dadf35aa5ea159877fa496c383efc","right":"1c6496842868f0149f59f17a9d25bc88c7e57d88cd930a03afbb7d39ae23faa3"};
    for (const [hand, hash] of Object.entries(expected)) {
        const bytes = readFileSync(new URL("quest-touch-v2/" + hand + ".glb", assets));
        assert.equal(createHash("sha256").update(bytes).digest("hex"), hash);
    }
    assert.match(readFileSync(new URL("quest-touch-v2/LICENSE.txt", assets), "utf8"), /Copyright \(c\) 2019 Amazon/);
});
