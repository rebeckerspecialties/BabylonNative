# Packaged WebXR assets

Package the controller profiles an app supports at build time. The packager
reads a locked installation of `@webxr-input-profiles/assets`, follows the
declared fallbacks, includes the license and models, and writes a smaller
registry. It does not fetch at runtime.

```sh
# Package all 2018+ WebXR controller profiles + generic fallbacks with offline
# ASTC KTX1 textures (GPU-compressed in VRAM, zero runtime WASM) and tiered
# meshopt geometry optimization (gentle for 2019+, stronger for 2018 devices):
node Apps/scripts/stageWebXRInputProfiles.mjs \
  --2018-plus --optimize \
  /path/to/node_modules/@webxr-input-profiles/assets \
  /path/to/assets/Scripts/xr-input-profiles

# Or package an explicit subset (copies models unchanged without --optimize):
node Apps/scripts/stageWebXRInputProfiles.mjs \
  /path/to/node_modules/@webxr-input-profiles/assets \
  /path/to/assets/Scripts/xr-input-profiles \
  pico-4u pico-4 oculus-touch-v2 meta-quest-touch-plus
```

### Offline optimization guarantees (`--optimize`)
- **2018+ hardware filter (`--2018-plus`)**: Excludes pre-2018 hardware profiles
  (`htc-vive`, `google-daydream`, `oculus-touch`, `samsung-gearvr`,
  `microsoft-mixed-reality`, `windows-mixed-reality`, `samsung-odyssey`) and
  prunes excluded IDs from `fallbackProfileIds` so fallback chains remain closed
  offline.
- **GPU-native ASTC KTX1 textures (zero WASM)**: Encodes embedded PNG/JPEG
  textures offline via `basisu` into embedded `image/ktx` ASTC KTX1 with full
  mipmaps (`-y_flip` for Babylon glTF KTX1 V-orientation, `-linear` for
  normal/metallicRoughness/occlusion maps, sRGB for baseColor/emissive maps).
  Babylon.js `KhronosTextureContainer` uploads ASTC blocks directly to GPU VRAM
  without `ktx2decoder.js` or WASM transcoding, keeping textures hardware-compressed
  in memory.
- **Tiered offline meshopt geometry (zero WASM)**: Runs `meshoptimizer`
  vertex-cache/overdraw/fetch reordering, tiered simplification (gentle 0.85/0.002
  on 2019+ devices; stronger 0.55/0.01 on 2018 pre-2019 devices), and native
  glTF 2.0 `KHR_mesh_quantization` on normals/tangents/UVs only — preserving
  `POSITION` precision and 100% of button/trigger/thumbstick/touchpad rigging
  node names and local transforms without requiring `EXT_meshopt_compression`
  runtime WASM decoding.
- Verify any staged registry with:
  ```sh
  STAGED_PROFILES_ROOT=/path/to/assets/Scripts/xr-input-profiles \
  SOURCE_PROFILES_ROOT=/path/to/node_modules/@webxr-input-profiles/assets \
    node --test Apps/scripts/testWebXRInputProfilesRigging.mjs
  ```

For an Android Playground build, pass
`-PplaygroundInputProfilesDir=/path/to/assets`. The portal uses Babylon.js's
`customControllersRepositoryURL` option when the registry is installed.
An app with its own JavaScript bundle can point that same option at the
packaged `app:///Scripts/xr-input-profiles` directory. Without a packaged
registry, the application retains its existing controller lookup behavior.

Keep other offline assets explicit as well: decoder WASM and its matching
JavaScript module, media fixtures, fonts, and required scene assets. Include
version and digest receipts and test fresh installs with network disabled.
Do not intercept all requests to a CDN or cache API responses that carry
user data. Packaged assets do not change the headset's OS sign-in requirements.
