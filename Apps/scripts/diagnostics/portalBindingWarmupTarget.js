// Private offscreen target for the portal draw-binding experiment.
function createPortalBindingWarmupTarget(scene, eye) {
    const target = new BABYLON.RenderTargetTexture("portal-binding-warmup", 16, scene, {
        generateMipMaps: false,
        generateDepthBuffer: true,
        generateStencilBuffer: true,
        samples: 4,
        type: BABYLON.Constants.TEXTURETYPE_UNSIGNED_BYTE,
    });
    // When activeCamera is a rig eye, Scene can pass render(true) for this RTT.
    // Preparing geometry must not resize or write the eye's live postprocess history.
    target.useCameraPostProcesses = false;
    target.renderParticles = false;
    target.renderSprites = false;
    target.activeCamera = eye;
    return target;
}
