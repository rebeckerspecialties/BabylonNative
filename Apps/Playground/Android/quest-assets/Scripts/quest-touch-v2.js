// Loaded by Quest 1 applications only, before their XR input sources are created.
(function () {
    const base = "https://immersive-web.github.io/webxr-input-profiles/packages/viewer/dist/profiles/oculus-touch-v2/";
    const packaged = "app:///Scripts/xr-input-profiles/profiles/oculus-touch-v2/";
    const factotumPackaged = "app:///Scripts/pico-input-profiles/profiles/oculus-touch-v2/";
    const local = "app:///Scripts/quest-touch-v2/";
    function install(options) {
        const previous = options.PreprocessUrl;
        options.PreprocessUrl = function (url) {
            const resolved = previous.call(this, url);
            if (resolved === base + "left.glb" || resolved === packaged + "left.glb" || resolved === factotumPackaged + "left.glb") return local + "left.glb";
            if (resolved === base + "right.glb" || resolved === packaged + "right.glb" || resolved === factotumPackaged + "right.glb") return local + "right.glb";
            return resolved;
        };
    }
    if (typeof BABYLON !== "undefined" && BABYLON.Tools) {
        install(BABYLON.Tools);
    } else {
        // Module-bundled apps supply their own FileToolsOptions at startup.
        globalThis.__installQuestTouchAssets = install;
    }
})();
