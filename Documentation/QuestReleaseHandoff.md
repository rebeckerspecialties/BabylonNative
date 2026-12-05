# Quest release qualification: December 4

**Release blocked.** In the headset the current Hill Valley portal flickers on reflective surfaces. In Factotum education the right dependency-ring label is barely legible and the version text on its cube is illegible when targeted. The fixed-pose doorway detector and successful education playback tests did not check these properties. Do not treat either as a visual pass, or ask someone to wear an 8-9 FPS scene through a benchmark.

## What was actually installed

Read-only APK hashes from Quest 1. Match these to the CI download before any replacement. Ordinary launcher packages, not qualification variants:

| App | APK ID | SHA-256 | CI |
|---|---|---|---|
| Hill Valley | `com.android.babylonnative.playground` | `8e289ca293911c53efbf58f19d4f298c373d7e10c8f58066428053533591c445` | [47484665515](https://github.com/rebeckerspecialties/webapp/actions/runs/47484665515) |
| Factotum | `com.rebecker.factotum.xr` | `10749721f1b44e8a8e594cacd81765d93d62f51911a3ebf58ea93d97b619f536` | [47480397631](https://github.com/rebeckerspecialties/webapp/actions/runs/47480397631) |
| Samples | `com.rebeckerspecialties.xrsamples` | `933e9b1ea7630169b5cbe25f5134e40f6dae2e643ce0d5c2da6b1e7e6b64ef80` | [47480397631](https://github.com/rebeckerspecialties/webapp/actions/runs/47480397631) |

The more recent workflow uses webapp `73d18496`, Samples `0d869a4d` and BabylonNative `7dd99610`. Inspect the shared runtime and wgpu pins from that workflow, not the local working copy or the moving head of a PR. The Quest global direct-width override was unset at inventory. At this revision only the portal launcher has a built-in 2032-wide default. Read the same-PID **OpenXR Vulkan projection** log; JS canvas size, suggested resolution, APK name and configured defaults do not establish what reached the compositor.

## Measurements that must not be combined

| Quest 1 workload | Conditions | Result |
|---|---|---|
| Factotum opening FTUX, resolution A/B/A | 60 Hz, FFR 2, 33 C, 24 one-second bins per arm | 2032x2245: 30.04 FPS / 26.76 ms app GPU; 2033x2247: 19.04 / 48.02; 2032x2245 again: 30.00 / 25.78. Minima 30/17/30. A cliff in this scene; neither zero stales nor a specific GMEM transition is established. |
| Placed portal, scene MSAA | **2032x2245 per eye** throughout | [#76](https://github.com/rebeckerspecialties/BabylonNative/pull/76): 4x: 163.42/166.63 ms VrApi App; 2x: 140.32/137.24. This is not the FTUX resolution sweep. |
| Placed portal, final private attachment stores | **2032x2245**, 2x, same 91 meshes and placement, 60 Hz; keep/discard/discard/keep | 87.82/76.47/76.23/87.87 ms median hardware GPU, 8/9/9/8 VrApi FPS. TW about 5 ms throughout. Ordinary launcher 9 FPS for 22 settled bins. The earlier 12.45 FPS portal run used **1216x1344**. |
| Factotum, education | Installed ordinary release, **1216x1344** | 59.05 FPS with 49 stale reports in 20 seconds. Not evidence of 59 FPS or legible text at 2032x2245. |
| Physical Quest Samples, tracked selection | 2032x2245 per eye, 72 Hz, max FFR, runtime timewarp, no application spacewarp | Nine vs four shapes: 18.31 vs 20.13 FPS; App 52.05 vs 46.63 ms. A reduced workload, not an optimization of the nine-shape score. |

The portal's older sparse pass medians identified original-color MSAA (~38.53 ms for both eyes), projection composites (~16.58), G-buffers (~11.65) and AO evaluate/filter/combine (~7.07). These are not additive components of a single frame. Queue/fence waits overlap GPU work. Do not attribute a compositor stall, GC, GMEM spill or overdraw without correlated evidence.

## First two regression tests

1. **Factotum glyphs.** Pause at the same education frame. Capture the right-hand dependency-ring label and select its cube to show the version; keep the same text, distance, glyph atlas, view and focus. Compare actual 1216x1344 and 2032x2245, each with and without [filtered label coverage, webapp #1354](https://github.com/rebeckerspecialties/webapp/pull/1354). The inspected installed bundle creates a mipmapped label texture but lacks the change's two material settings (`useAlphaFromDiffuseTexture`, `MATERIAL_ALPHABLEND`); [#1361](https://github.com/rebeckerspecialties/webapp/pull/1361) only prewarms labels. Check text against its backing and overlapping geometry in both eyes, stationary and on a repeated slow turn, against Quest Browser. Save full frames and legible-size crops; include an assertion that fails on the installed build. Do not shrink selection targets or compare a 1216 FPS result to 2032 pixels.
2. **Portal reflections.** Reproduce from outside looking past the car; capture a fixed hold and a slow left/right return to matched poses. Separate the reflective hood/bumper from the emissive grille, matte curb/building, under-car shadow, door and sky. [#70](https://github.com/rebeckerspecialties/BabylonNative/pull/70) is an earlier physically checked curb/grille comparison, not a universally good binary. Compare scene-color extent before/after `69c7644b` (removes double supersampling) independently of the final-store change in `7dd99610`, then together. Keep submitted 2032x2245, 2x scene MSAA, FFR, particles and camera path fixed; log private attachment extents, resolve/load/store, eye slice and tracking. If neither explains it, isolate reflection/roughness mip selection, normals, lighting, then per-eye GT-VBAO using matched controls. Measure temporal variation after aligning the *same surface*, separately by eye; specular response to motion alone is not an error. Old footage showing 716 complete doorways says nothing about the reflection. Keep performance recordings separate from pixel recordings.

Use one clean CI integration build for all three apps after the fix, verify each install's SHA, and report the exact browser and device baselines. Keep CTS off for physical Quest timing and use normal logging. Leave the tested launchers available. Retain low-level wins in separate commits when they preserve correctness; a single flat FPS result is not grounds for dropping a measured instruction, memory or GPU saving. Test interactions as well as isolated changes.

## Reproduction and scope

- Fixed-eye coverage checker: `Apps/scripts/checkQuestPortalEyes.mjs`. Motion scoring: `Apps/scripts/diagnostics/scorePortalMotion.py`; inspect aligned crops and have the in-lens legibility check confirmed. Do not publish footage of the physical room.
- Matched store comparison: load `Apps/scripts/diagnostics/portalMsaaStoreComparison.js` as a qualification prelude before the Portal. Score timestamped epoch logcat with `python3 Apps/scripts/diagnostics/scorePortalStoreComparison.py system.log` (no Python optimization mode). Reject wrong extent, different active mesh counts, missed retirements or lost focus. Do not enable its instrumentation in the launcher.
- Separate diagnostics: [context-lock wait counters](https://github.com/rebeckerspecialties/BabylonNative/pull/81), [single-view Apple grid replay](https://github.com/rebeckerspecialties/babylonnative-webxr-samples/pull/10). The A14 grid was verified onscreen separately; 0.50 s of attributable CPU counters was insufficient for a cache conclusion.
- [webapp #1368](https://github.com/rebeckerspecialties/webapp/pull/1368) pins the apps; [native #80](https://github.com/rebeckerspecialties/BabylonNative/pull/80) is the runtime integration; [Samples #9](https://github.com/rebeckerspecialties/babylonnative-webxr-samples/pull/9) is the tracked grid. [webapp #1367](https://github.com/rebeckerspecialties/webapp/pull/1367) reduces keyframe allocations but does not eliminate major GC. [Patch inventory](FactotumQuestPatchInventory.md), [transition controls](QuestTransitionProfiling.md), [runtime handoff](QuestRuntimeHandoff.md).
- GT-VBAO is distinct from foliage occlusion. The one-time per-vertex foliage visibility bake exists in `native_xr_portal_foliage_occlusion.js` but is not in the ordinary Quest or iOS portal launch lists at this pin. Measure it in the full scene before promoting; do not substitute full-scene voxel shadows. Preserve the shared GLTF materials, sky, under-car contact and physical floor lock.

## Fresh-session prompt

Restore release visual quality before more tuning. Read this handoff and AGENTS.md; inventory the actual installed CI APKs, bundle hashes, native/wgpu pins and projection extents. Reproduce the unreadable Factotum ring and cube-hover text and Hill Valley's reflective flicker in both eyes during motion. Use matched A/Bs above; find the first bad change, add failing visual regression controls, fix it, and rerun the same CI artifacts on Quest. No silent resolution reductions. Check Samples stereo, controller input, video cadence and settled performance; repeat the shared portal and Factotum paths on iOS 18 and verify visionOS 27 separately. Keep fork integrations separate from upstreamable Babylon.js, BabylonNative and wgpu changes.

The product is a paid native replacement for the existing Meta Horizon and Pico Store Factotum WebXR TWA. Use browser-shaped WebXR-on-WebGPU with one shared wgpu device, Vulkan 1.1 plus advertised extensions on Quest 1, and ARKit/RealityKit on Apple. Match the browser's behavior with the same application code; do not invent device capabilities. Qualify Pico and visionOS on their own hardware. After visual stability, profile nested JS/GC, N-API, native, GPU and compositor costs and preserve composable platform-specific gains. Before claiming shippability, verify GitHub login/return to XR, release signing, entitlements, clean install/upgrade and actionable crash reports.

## Follow-up branches and local changes

- [webapp #1368](https://github.com/rebeckerspecialties/webapp/pull/1368) integrates the filtered glyph blend from #1354 (`74e2c663`) and gates packaging on the label and Portal spatial AO tests (`bff5625d`). [Clean three-APK workflow](https://github.com/rebeckerspecialties/webapp/actions/runs/47491407945). Factotum uses locked Babylon.js 9.38 ESM plus the checked-in native patch. Portal builds its own UMD from the pinned Babylon.js checkout and the checked-in series. Samples resolves its committed BabylonNative gitlink. Do not take a bundle from Apps/node_modules on the development machine.
- The GT-VBAO per-eye fix is `1e9b08aafa4c5aca319f418c683f8a8649a2e028`; the matched tap footprint is `7c7814a66b71fe3d0e3d181e7715699e7b59e79b`; the distant-contact correction is `e6c8a8fa0b1d04165b39cf8243f1aac462d097d1`. All are ancestors of #80 and [the trunk candidate, #83](https://github.com/rebeckerspecialties/BabylonNative/pull/83). Tests: `testNativeXrPortalGtvbaoCosine.mjs`, `testNativeXrPortalAoSpatial.mjs`, `testNativeXrPortalLauncher.mjs`. The workflow compares APK asset bytes against the pinned source. These checks do not say the reflections are fixed.
- Current-wgpu experiment: [wgpu #17](https://github.com/rebeckerspecialties/wgpu/pull/17) plus [wgpu-native #1](https://github.com/rebeckerspecialties/wgpu-native/pull/1), integrated by [BabylonNative #83](https://github.com/rebeckerspecialties/BabylonNative/pull/83). [Portal-only workflow](https://github.com/rebeckerspecialties/webapp/actions/runs/47494184805) on [webapp #1369](https://github.com/rebeckerspecialties/webapp/pull/1369). The first Android release attempt rejected the lockfile for CMake's generated rlib-only bridge. `6998dd38` corrects the resolved graph; both the graphics and standalone WebXR targets passed cross-checks with `--locked`. The regular three-APK comparison stays on wgpu 30.
- `Apps/scripts/diagnostics/questPortalResolution.py` measures post-placement at 60 Hz with no instrumentation or script overrides. It steps 2032, 2030, 2028, etc., requires the installed APK SHA and native stereo extent, checks focus and pose, and restores the width property on exit. Confirm a candidate with a reverse repeat around the inflection, then separately record matched holds and pans for reflective surfaces, curb edges, darkening and contact AO. A higher FPS alone is not a pass.

Canonical worktrees were not staged wholesale:

- **BabylonNative `wgpu`**: 31 modified and 20 untracked paths. Portal transition/motion diagnostics and render-loop error logging have separate published commits in QA; mutex diagnostics are in #81 and single-projection ordering is in #59. Remaining local groups include a different wgpu/Canvas port, NativeWebGPU validation and CTS experiments, and Android V8 build/link changes. None is required by the posted comparison APK. Do not use this checkout to regenerate a claimed CI release.
- **Babylon.js `webgpu-depthprepass-vls`**: four deleted release metadata files, loader and loader-test edits, uniform-buffer code/test, three WGSL fragment shaders, and an untracked accessor transformer. Two local commits are ahead of its configured tracking branch, which also has divergent history. Use the pinned upstream source and tracked bundle patch series instead.
- **webapp `main`**: dirty bubblewrap submodule (untracked Gradle cache). **Samples** and **wgpu** canonical working files clean. **wgpu-native**: untracked `mutants.out/` and `mutants.out.old/` reports; no tracked changes in the canonical checkout.

The follow-up clean build at `bff5625d` passed all three APK jobs. Its ordinary Factotum APK was installed from scratch and the device SHA-256 matched `cacd140437606a267263acaf7c11e312542a8f16e490ca6408c577b1bfa77562`. The APK contains both glyph coverage settings. One startup reached focused stereo with pixels in both eyes at 1216x1344 per eye and FFR 2. This does not qualify moving education glyphs. The earlier Factotum SHA above is historical.

The same installed package's automated education replay passed both-eye pixel coverage at the April checkpoint (38 cubes, four rings), with narration and active recording. Its subsequent 20 one-second bins averaged 60.0 FPS (59-61, 46 compositor stale reports). One Start Story window peaked at 92.96 ms. These figures are at 1216x1344, not the high-resolution label readability run.

Independent uninstrumented Portal control on wgpu 30 (installed original `8e289ca2`), with the headset resting at the same placement, 60 Hz and 2x scene MSAA. Each result has 22 one-second bins:

| Submitted per eye | Mean FPS | Minimum FPS | Median App |
|---|---:|---:|---:|
| 2032x2245 | 8.86 | 8 | 85.60 ms |
| 2030x2243 | 8.23 | 8 | 86.59 ms |
| 2028x2241 | 8.82 | 8 | 85.63 ms |
| 1216x1344 (separate lower-resolution control) | 12.91 | 12 | 37.29 ms |
| 1088x1202 | 14.91 | 14 | 30.05 ms |
| 1024x1131 | 15.05 | 14 | 28.59 ms |

The first two ~0.1% width steps did not expose an AR cliff. The coarse low-resolution bracket does not establish a highest acceptable width or visual quality. The separate normal-color `portalYawReplay.js` (qualification only, no shader override) retained doorway coverage in both eyes in 956 frames at 2032 and 960 at 1088. Do not count those screen-recorded sessions as FPS evidence, nor use doorway coverage as proof of reflection, aliasing, or AO stability.

The [initial wgpu trunk Portal APK](https://github.com/rebeckerspecialties/webapp/actions/runs/47492808282) built cleanly and matched its installed hash `7835e2f2be79163d95b79c06e6935764e19fb97685efa410896d7a6e57ae3cb8`, but failed before a projection was created. The first error was a read view requested from a write-mapped buffer; particle initialization fell back, then SSAO geometry allocation failed and tripped the R8 check. This was not a new shader regression. [BabylonNative #83](https://github.com/rebeckerspecialties/BabylonNative/pull/83) commit `5232c143` preserves write-mapped contents from host data and adds a test that reproduces the exact error on the old code and passes on M4 with the fix. The [corrected Android build](https://github.com/rebeckerspecialties/webapp/actions/runs/47494184805) must pass device startup and motion separately. The prior runnable Portal was restored while CI runs.

The corrected APK shipped from webapp `da580b37`, BabylonNative `5232c143`, wgpu-native `bd691c5b` and wgpu `c235225f` (upstream trunk `b5241ea0` plus the fork stack). It is now installed under the ordinary Playground ID with SHA-256 `8352512cf1ba22532534f1e7e078024792f4722d2af0fa36793a1142f49fc2af`. Its packaged AO shader and preset match the committed source, and startup and tracked-reference-floor placement passed. Matched 60 Hz focused Quest 1, 2x scene MSAA, 22 unrecorded bins each:

| Actual projection per eye | Mean FPS | Minimum FPS | VrApi App median |
|---|---:|---:|---:|
| 2032x2245 | 9.00 | 9 | 81.77 ms |
| 2030x2243 | 9.00 | 9 | 84.29 ms |
| 2028x2241 | 9.00 | 9 | 82.82 ms |
| 1088x1202 (coarse bracket) | 14.41 | 13 | 30.00 ms |
| 1025x1132 | 14.91 | 13 | 28.58 ms |
| 1024x1131 | 15.00 | 14 | 28.76 ms |

There was no one-step AR cliff in either tested interval; the old Factotum VR cliff differs in workload and FFR setting. The low-resolution timing pass is not a visual-quality pass and does not establish a global maximum. Do not change the 2032-wide launch default based on it.

On that same corrected APK, separate normal-color yaw replays retained full doorway coverage in 960/960 captured frames at 1024 and 957/957 at 2032. Sampled bilateral hood/grille and building crops show no recurring large blackout or broad darkening in this narrow desk sweep. At 1024, the façade slats and car lettering visibly lose detail relative to 2032. This does not clear subpixel crawl, specular instability on other surfaces/poses, or motion under physical head tracking. No diagnostic hooks or width override are left enabled in the launcher.
