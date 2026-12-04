# Quest 1 controller asset comparison

Use the original left and right GLBs from [oculus-touch-v2](https://github.com/immersive-web/webxr-input-profiles/tree/main/packages/assets/profiles/oculus-touch-v2).
Verify the source by digest, not by its filename (the converter checks the digest).
Redistribute the [asset license](https://github.com/immersive-web/webxr-input-profiles/blob/main/packages/assets/LICENSE.md) with derived assets. This is not an alternate skin.

Run once per hand, outside the render loop:

```sh
python3 resizeQuestTouch.py original/right.glb small/right.glb
# Optional independent vertex-buffer optimization before downsizing:
node interleaveQuestTouch.mjs original/right.glb interleaved/right.glb
python3 resizeQuestTouch.py interleaved/right.glb combined/right.glb
python3 -m unittest test_resizeQuestTouch
```

Create the output directories first. Substitute only the profile's two model URLs in the application asset resolver; keep profile selection, handedness, component animation, and other devices' fallback models unchanged. No runtime-wide URL redirection or network dependency is needed to generate the assets. The diffuse map is filtered in linear light; the roughness map is filtered as data, not converted to sRGB. No vertices, triangles, or material parameters are removed.
