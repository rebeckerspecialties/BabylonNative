# BabylonNative wgpu Branch Notes

XR animation requests are independent even when their JS callbacks are identical.
Pending requests can share callback/session references; an idle session must not
root the last callback. Test recursive scheduling, interleaved callbacks and
release of the final request before attributing any pacing change to this path.

For Quest projection changes, verify a fixed-pose stereo recording with
`Apps/scripts/checkQuestPortalEyes.mjs`. A single good screenshot or a
COPY_SRC readback can hide intermittent loss; see the Quest runtime handoff.

Use one committed Babylon.js source revision for Portal UMD and Factotum/Samples
ESM. Verify the three APK receipts before replacing an offline control. On Pico,
enable detailed gprobe before launching the app, select its package afterward,
and disable it before collecting uninstrumented frame times.

Android frame-owner experiment: start Playground with `--ez xrFrameThread true` and
`--es args app:///Scripts/native_xr_wgpu_smoke.js`; omit the boolean for the
ordinary pre-armed callback. Check for a focused stereo submission in the same PID
and the dedicated-owner TID before comparing VrApi FPS and stale counts. Keep the
switch off by default: two matched 25-second Quest 1 windows per mode averaged
71.66/71.64 fps (pre-armed/dedicated), with 26 stale counts in each pair.

Check the single-projection order fast path with a same-frame alpha toggle and a
projection -> shaped + projection -> projection transition. Compare an unprofiled
33-second launcher interval separately from sampled off-CPU stacks. A parked JS
condition variable is not time spent waiting for the compositor-order mutex.

For physical Quest acceptance, use the [runtime handoff](Documentation/QuestRuntimeHandoff.md):
verify both eyes and education playback separately from timed layer runs. Importing
a decoder buffer is not a sampling test. Keep hosted simulator screenshots opt-in.

For Pico and Quest A/B runs, start with the
[shared-engine and device receipts](Documentation/QuestRuntimeHandoff.md#pico-and-quest-shared-engine-retest).
Compare the same paused and playing react-native checkpoint under the same head
sweep; do not mix education, menu or unpinned timing captures into that result.

This branch is a durable WebGPU/wgpu-native fork, not an upstream bgfx replacement. Keep changes mergeable with upstream BabylonNative and Babylon.js 9.x, and avoid adding JS-visible nonstandard hooks unless they are hidden behind browser-shaped APIs or validation-only internals.

## Local Workspace

- Canonical BabylonNative checkout: `/Users/matt/src/BabylonNative` on branch `wgpu`. Use isolated git worktrees (never edit dirty canonical checkouts directly) for PR/integration work.
- Babylon.js integration branch for Quest / Android XR `wgpu 31.0.1`: `rebeckerspecialties/Babylon.js#20` (`integration/android-xr-wgpu-31.0.1`, pinned at `7427f6dfe1` on upstream `master` `4451992a1a` plus open upstream PRs #19376, #19377, #19392, #19409–#19411, #19414–#19416).
- Prefer clean worktrees off tracked integration branches over detached Codex worktrees under `/Users/matt/.codex/worktrees/...`.
- Runtime changes, tests and handoffs for JsRuntimeHost, AndroidExtensions and UrlLib belong in this monorepo. The old forks are for provenance only. The [handoff ledger](Documentation/QuestRuntimeHandoff.md) maps their historical PRs to the maintained ones.
- Replace Quest test builds from scratch, even when signers match. Verify the APK's application ID, uninstall that exact test package without retaining data, confirm it is absent, then install without `-r`. Do not create another variant to bypass a signer mismatch or remove unrelated packages. Retain the CI run, APK hash and compact device receipts; remove superseded artifacts and test-only installs after qualification.
- Use Rust through rustup, especially `/Users/matt/.rustup/toolchains/1.94.1-aarch64-apple-darwin/bin`, so Rust LLVM stays aligned with the Xcode 26.5/LTO work.
- Do not commit build outputs or generated dependency trees. Build artifacts should stay under top-level build directories.

## Babylon.js Bundle Flow

The `Apps` package no longer runs upstream's `postinstall` ES5 downlevel
(`scripts/downlevelNativeScripts.mjs`): every engine this branch targets
(JavaScriptCore on Apple and Android, V8, QuickJS) runs the ES2015+ UMD bundles
directly, and the TypeScript ES5 lowering of Babylon.js 9.32's minified bundle
emits a destructuring temporary that collides with the local named `_` in
`WebGPUShaderProcessorWGSL.textureProcessor`, so cube/3D/array texture layouts
are created with an object for `viewDimension` and every cube-sampling pipeline
fails validation (upstream's published `babylon.es5.js` has the same defect).
The script is kept byte-identical to upstream for Chakra consumers; do not run
it over `Apps/node_modules` on this branch.


When Babylon.js source changes are needed for WebGPU correctness:

1. Patch `/Users/matt/src/Babylon.js`.
2. Run the relevant Babylon.js builds, usually:
   - `npx nx build babylonjs --outputStyle=static`
   - `npx nx build babylonjs-gui --outputStyle=static` when GUI package code changed
3. Copy rebuilt UMD bundles into BabylonNative before local validation:
   - `packages/public/umd/babylonjs/babylon.max.js` to `Apps/node_modules/babylonjs/babylon.max.js`
   - `packages/public/umd/babylonjs/babylon.js` to `Apps/node_modules/babylonjs/babylon.js`
   - `packages/public/umd/babylonjs-gui/babylon.gui.js` to `Apps/node_modules/babylonjs-gui/babylon.gui.js` when GUI changed

Those bundle files are local validation inputs and may be ignored by git; the durable fixes should live in the Babylon.js branch/PR.

## PR Stack Integration (September 2026)

The `integration/wgpu-native-parity` work was merged into canonical `wgpu`.
An isolated integration checkout remains under
`/Users/matt/src/BabylonNative/build_wgpu_pr_stack/BabylonNative` for controlled
comparisons. The canonical checkout has concurrent Android/OpenXR/visionOS
changes; preserve them. `build_wgpu_pr_stack/README.md`, `verify-stack.mjs`,
and `validate-m4.mjs` record the
runtime-first/test-second branches, attribution, current upstream pins, and
validation commands. Those sibling repositories are durable work, not build
artifacts to clean away. Use `configure-integration.mjs --canonical` and
`validate-m4.mjs --canonical --run` to target the merged checkout. Ordinary
builds pin **`wgpu 31.0.1`** (`rebeckerspecialties/wgpu#24`, `48775081ae9b2ce140315016c477bd5d7adf39a1`)
and **`wgpu-native`** (`34452f836d3b802e49f25d9af54ef3237ae9323f`) directly in
`Cargo.toml` / `CMakeLists.txt` (superseding the historical `8322fe1a` +
`0001-wgpu-30.0.1.patch` pin). A source override must match that `wgpu 31.0.1`
revision.

The local M4 Max exposes Metal and runs real WebGPU workloads with full
execution access. A missing-adapter result in a restricted process does not
establish a hardware limitation. Keep GPU screenshots, direct C API behavior,
CPU checks, and physical-device/performance evidence separate.

Use titles when selecting native tests: upstream catalog merges changed
indices. At this integration revision GUI Slate is 177, GUI Near Menu 178,
PBR refraction 250, local refraction STD/PBR 315/316, MeshDebugPluginMaterial
378, and texture repetition STD/PBR 606/607. The imported Dawn catalog has
its own indices. The older baseline below does not describe this integration:
GUI Slate now matches pixel-for-pixel and PBR texture repetition passes its
unchanged 1% threshold. See `Apps/Playground/Scripts/DAWN_VALIDATION.md` for
current evidence and exact revision boundaries.

Validation harness lessons:

- The replacement wgpu-native PRs are runtime #630 and dependent tests #631.
  Both currently need maintainer Actions approval. Empty-pop/Internal-filter C
  API fixes must remain a separate follow-up after both replacements pass CI.
- NativeWgpu CTS lives in `Plugins/NativeWgpu/Tests/CTS/README.md`. The
  original 25-case operation selection and the 75-case error/mapping selection
  now pass natively on M4 Metal. Keep the packaged Dawn control's eight mapping
  failures visible; no CTS assertions or screenshot thresholds were relaxed.
- GPU validation is delivered through scopes/events, not synchronous JS throws.
  Encoding must validate by `finish`, not only by `submit`. Async pipelines
  reject `GPUPipelineError` without leaking into scopes or uncaptured events.
- JS devices share one physical renderer. Preserve logical resource ownership
  and never implement JS `device.destroy()` by destroying that physical device.
- Never expose a returned mapped ArrayBuffer to JSC's native byte-pointer API
  before detaching it. That pins the mapping and breaks `unmap` detachment.
- Passing the JS CTS does not validate wgpu-native's C error scopes: direct
  probes still abort on empty pop and the Internal filter. See the C API ledger.
- Use the CTS `configure.mjs` sanitizer build instructions, including upstream
  LLVM 23 on macOS 27. LLVM 21's ASan runtime deadlocks before main in dyld on
  this host; AppleClang's sanitizer ABI does not match Rust's. Never count a
  pre-main sanitizer failure as a CTS/device result. Rust instrumentation and
  rebuilt std require the explicit `BABYLON_NATIVE_RUST_SANITIZERS` option.
- Keep `ENABLE_SANITIZERS` restored after the temporary JsRuntimeHost override.
  The shared Cargo build consumes only wgpu-native's rlib; do not re-enable
  unused cdylib/staticlib outputs that try to link separate sanitizer runtimes.

- Pair every WebGPU readiness render with `beginFrame`/`endFrame`, including
  exception cleanup. Omitting submission boundaries caused real device loss.
- `ignoreAnimations` does not suppress render observers or GPU particles.
  Keep the explicit no-pump policy for state-sensitive fixtures; do not add
  frames or relax image thresholds to compensate for asset-load timing.
- Keep one validation-owned readiness deadline. Babylon's internal timer can
  already be running when scene loading completes; shortening it can silently
  remove ready callbacks before the validation deadline.
- Never assign pending scene promises to `currentScene`. Dispose late results
  and check both test identity and run lifetime, including repeated tests.
- Run the eight focused Node tests documented in `DAWN_VALIDATION.md` when
  editing readiness or scene-lifetime handling.
- Large exact-byte assets may need a recorded SHA-256-verified local URL cache
  to fit the 30-second load deadline. The suite is not fully offline.
- Keep the lid open during GPU tests. Idle-sleep assertions do not prevent
  clamshell sleep; retain such interrupted attempts separately from results.

No new Babylon.js source experiment was needed for these integration fixes.
Do not create replacement upstream PRs before integration acceptance, and
preserve author/email/date plus source-commit provenance when reshaping tests.

## Remaining NativeWgpu Visual Exclusions & TODOs

- GUI3D (`26` SpherePanel, `178` GUI Near Menu), `177` GUI Slate, PBR refraction (`250`), local refraction STD/PBR (`315`/`316`), `MeshDebugPluginMaterial` (`378`), texture repetition STD/PBR (`606`/`607`), and particle ramp-gradient tests (`649`–`651`) pass natively; see `Apps/Playground/Scripts/DAWN_VALIDATION.md` for current catalog indices and baselines.
- GLSL-only samples stay explicitly excluded from NativeWgpu unless they gain WGSL implementations:
  - `337` Material Plugin (GLSL-only custom `MaterialPlugin`).
  - `656` Particles - Effects (custom GLSL `createEffectForParticles`).
- GUI gradient tests remain open CanvasWgpu/browser-Canvas semantics work (not a screenshot threshold problem):
  - `354` GUI Gradient Linear, `355` GUI Gradient Radial, `356` GUI Gradient Linear with transparency.

## Validation Commands

Build Playground and UnitTests with the pinned Rust toolchain first:

```sh
PATH=/Users/matt/.rustup/toolchains/1.94.1-aarch64-apple-darwin/bin:$PATH cmake --build build_wgpu_29_asan_ubsan --target Playground UnitTests --parallel 10
```

Focused screenshot smoke after Babylon.js/WebGPU material changes:

```sh
./build_wgpu_29_asan_ubsan/Apps/Playground/Playground.app/Contents/MacOS/Playground --test-index 26,176,177,131,249,314,315,337,376,656 --save-results true
```

Failure-driving checks for the current visual TODOs:

```sh
./build_wgpu_29_asan_ubsan/Apps/Playground/Playground.app/Contents/MacOS/Playground --test-index 176 --once --save-results true
./build_wgpu_29_asan_ubsan/Apps/Playground/Playground.app/Contents/MacOS/Playground --test "Texture Repetition - PBR Material" --once --save-results true
```

JavaScript unit sweep:

```sh
./build_wgpu_29_asan_ubsan/Apps/UnitTests/UnitTests '--gtest_filter=JavaScript.*'
PATH=/Users/matt/.rustup/toolchains/1.94.1-aarch64-apple-darwin/bin:$PATH cmake --build build_wgpu_29_tsan --target UnitTests --parallel 10
PATH=/Users/matt/.rustup/toolchains/1.94.1-aarch64-apple-darwin/bin:$PATH ./build_wgpu_29_tsan/Apps/UnitTests/UnitTests '--gtest_filter=JavaScript.*'
```

Before starting a new visible Playground run, make sure no previous Playground instance is still running.

## Native Performance Profiling Notes

For BabylonNative performance work, use the optimized Release/LTO builds, not
ASan/UBSan builds. The current local build directories used for this are:

```sh
PATH=/Users/matt/.rustup/toolchains/1.94.1-aarch64-apple-darwin/bin:$PATH cmake --build build_wgpu_29_release_lto --target Playground --parallel 10
PATH=/Users/matt/.rustup/toolchains/1.94.1-aarch64-apple-darwin/bin:$PATH cmake --build build_wgpu_29_ios_release_lto --target Playground --config Release --parallel 10
```

For iOS device profiling, keep using the existing Rebecker Specialties signing
setup. The observed Playground bundle id is
`com.rebeckerspecialties.BabylonNative.Playground`, signed with
`Apple Development: Matthew Donovan Hargett (79G4CD2XGC)` and the local
`iOS Team Provisioning Profile: *` profile.

The current macOS and iOS Release/LTO builds use the public operating-system
JavaScriptCore framework, not V8/JSI. Check
`NAPI_JAVASCRIPT_ENGINE:STRING=JavaScriptCore` in the active `CMakeCache.txt`
and `otool -L` on the built Playground binary if this needs to be revalidated.

The `Fluid rendering particle system` screenshot test is native catalog index
`348`. It is excluded from automatic runs, so force it explicitly:

```sh
xcrun devicectl device process launch --device <COREDEVICE_ID> --terminate-existing --console com.rebeckerspecialties.BabylonNative.Playground --test-index 348 --include-excluded --once --save-results true
```

Do not insert a standalone `--` before the Playground flags in that
`devicectl` command. The Playground parser treats `--` as end-of-options and
then interprets later arguments as script URLs, which fails with
`URL does not have a valid scheme`.

Useful local device ids from the profiling pass:

- iPhone 12 CoreDevice: `B5D4CA48-8949-525C-8E5D-4F661161BD9D`; xctrace UDID:
  `00008101-000A044A3C28801E`
- iPhone XS CoreDevice: `C7A1D5AD-C89D-5E03-99B9-5E65EEC30486`; xctrace UDID:
  `00008020-001C292A2190003A`

iPhone 12 can provide low-level CPU counter / PMU data through xctrace. iPhone
XS cannot provide those low-level PMU counters; use Time Profiler,
per-process CPU load, core behavior, run logs, and Metal traces instead. If
`devicectl` can launch the XS but `xcrun xctrace list devices` reports it
under `Devices Offline`, do not use the resulting failed trace as performance
evidence.

The first committed native-stack optimization sequence for this workload is:

1. Batch WebGPU queue submit command buffers.
2. Stage WebGPU buffer writes through a reusable staging belt.
3. Reuse staged WebGPU buffer write storage to avoid per-frame `Vec` allocation
   churn in the buffer write path.

Use `BABYLON_NATIVE_WEBGPU_PROFILE_TRACE=1` for targeted native upload/flush
timing. It logs WebGPU staged-buffer flushes plus `writeTexture` and
`copyExternalImageToTexture` CPU phase timings without changing default runs.
On the fluid test, that trace showed external-image CPU upload work was
sub-millisecond on both M4 Max and iPhone 12; the long startup gap correlated
with `wgpu`/Metal internal `PendingWrites` transfer lifetimes and synchronous
scene setup, not native row-copy CPU time.

Do not treat the validation log line `First pixel off...` as TTMFR. It is the
screenshot comparison point after the configured `renderCount` / readiness
pump, so it includes validation wait frames and readback/comparison work. In a
fresh iPhone 12 Metal trace, steady displayed frames were still about 59.8 fps,
while the visible long intervals were startup placeholder presentation, one
post-startup missed vsync during upload/mipmap work, and validation shutdown.
The corresponding Time Profiler samples were dominated by one JavaScriptCore
LLInt thread during scene setup; within the native stack, the actionable part
was the smaller upload/mipmap burst after setup, not the whole multi-second
startup hold.

Startup overlap experiment: moving WGPU bootstrap to a background future and
putting a ScriptLoader-ordered readiness barrier after the core Babylon.js
bundles was functionally safe, but on M4 Max and iPhone 12 the `WGPU
initialized` log still arrived about 0.13-0.32s before the Babylon.js engine
log. Direct fluid runs stayed essentially flat, so current TTMFR is not blocked
by serialized WGPU creation before Babylon.js parsing on these devices.

When `xctrace record` prints `Waiting for device to boot` for the iPhone 12
even though `devicectl` can launch it, a later `devicectl` launch may kick the
recording into `Starting recording...`. If that happens after app launch, use
the trace only for steady-state/render-path evidence, not TTMFR. CPU Counters
traces are only useful as PMU evidence when the exported trace contains the
dynamic `MetricAggregationForProcess` / `CounterMetric...` tables; a trace that
only exports generic `time-profile` / `time-sample` tables should not be
reported as low-level counter data. Use absolute `.trace` output paths for CPU
Counters; a relative output path failed to save with `trace_status=17`. In the
latest valid iPhone 12 CPU Counters capture, `MetricAggregationForProcess` and
`CoreTypeByThread` exported successfully, but xctrace still began recording
after WGPU/Babylon.js startup logs, so it is steady-render PMU evidence only.
Attempts to wait for `Starting recording...` before launching, or to use
`xctrace --launch` with the iOS bundle id, produced empty/error traces on this
device/toolchain combination.

On macOS, `xctrace record --launch` may fail against the local Playground bundle
because the CMake-generated `Info.plist` still contains unresolved
`$(EXECUTABLE_NAME)` placeholders. For local M4 traces, start an all-processes
recording first and then run
`build_wgpu_29_release_lto/Apps/Playground/Playground.app/Contents/MacOS/Playground`
directly with the test flags. Keep host Metal traces short and targeted:
an 18s all-process Metal trace generated a 5.3 GB in-progress package and spent
minutes in `DVTInstrumentsAnalysisCore` post-processing after the app had
finished. A target-scoped attach recorded the app but `xctrace` exited with
`Trace/BPT trap: 5` and exported a malformed trace, so preserve the app run log
and do not report the trace as valid unless schema export succeeds.

For 120 Hz / HDR checks on the local M4 Mac, do not treat the
`MTKView preferredFramesPerSecond=120` log as proof that the fluid simulation is
updating at 120 fps. It only proves the requested/native display cap. Use
`--profile-frames --preferred-fps 120 --hdr10` and compare three signals:

- macOS native frame logs from `drawInMTKView`, which should settle near 120 Hz
  after startup if the display path is actually ticking at that cadence.
- Validation JS frame logs, which report Babylon render-loop cadence and native
  WebGPU deltas.
- Particle profile fields: for the HDR fluid test, `particleUpdateCalls=30`
  per 30-frame window proves the GPU particle update path is running every
  validation frame; `particleUpdateInAnimate=true` confirms the fluid renderer
  has moved GPU particle updates into `animate()`.

The current M4 Max HDR fluid validation run requested/preferred/maxed at
`120` and measured native windows around `120 fps` after warmup, while JS render
windows ranged roughly `109-120 fps`. The validation harness intentionally sets
`useConstantAnimationDeltaTime`, so this run reported `animationRatio=0.9600`
and `particleTimeDelta=0.0192`; perceived motion speed in validation is
therefore not the same evidence as wall-clock display cadence. Screenshot
readback/comparison is also not live cadence evidence: the native frame window
dropped to about `73 fps` during the screenshot phase.

Focused local M4 HDR fluid cadence check:

```sh
pkill -x Playground || true
BABYLON_NATIVE_WEBGPU_MEMORY_TRACE=1 build_wgpu_29_release_lto/Apps/Playground/Playground.app/Contents/MacOS/Playground --test "Fluid rendering particle system HDR10" --include-excluded --once --save-results false --hdr10 --profile-frames --preferred-fps 120 --inspection-hold-ms 0
```

Performance lessons from rejected experiments:

- Staging texture writes in this layer regressed PMU/submit behavior. `wgpu`
  already stages and copies for `Queue::write_texture`, so the extra native
  staging added row repacking, owned data copies, and ordering flushes.
- Immediate staging-belt allocation in the buffer write call path regressed CPU
  cycles. Keeping writes cheap and encoding them later was better than moving
  mapped staging allocation into the hot call path.
- Reducing `device.poll(Poll)` improved some first-render timings but worsened
  PMU counters. Treat that poll as pacing/progress work, not pure overhead.
- Command-vector pooling should not scan pools in the hot path. A `.pop()` pool
  variant improved some iPhone 12 Metal metrics, but PMU was mixed and XS
  trace validation was incomplete, so do not commit that idea without a fresh
  per-device retest.

## NativeXR Portal Demo State

On Quest 1, `sh Apps/scripts/runPortalAr.sh adb:SERIAL gt-vbao-temporal` selects
per-eye AO history explicitly; the ordinary launcher runs without history. Its
two-step contact preset reports `subpixel-contact=filtered`. Check both histories
separately; a diagnostic run with temporal accumulation does not qualify the launcher. Compare moving curb
and building patches in each eye using `Apps/scripts/diagnostics/scorePortalMotion.py`
(AO in red, pre-AO luminance in green). In normal color, stand outside looking past
the car: check its right bumper during a yaw sweep, both jambs, and the under-car
shadow. Expect `ao-order=opaque-before-transparency` on the separate stereo G-buffer;
custom diagnostic combines keep their own ordering. Capture throughput without recording.

Launch the installed AR portal with its cosine-weighted GT-VBAO pipeline (use
the CoreDevice ID or UDID for the attached phone):

```sh
sh Apps/scripts/runPortalAr.sh 00008020-001C292A2190003A
```

Use the optional `ssao2` argument for the stock shared-pre-pass control. Running
the scene script alone or selecting just the pre-pass does not enable GT-VBAO.
Require both `gtvbao=cosine-weighted` and real placement for the GT-VBAO run.
Use a device display capture, not the app framebuffer: a successful install
and draw count did not catch normals/depth being composited as scene color.
Do not enable the single-camera non-AR color-reuse shortcut in XR. Compare
performance only after placement with comparable geometry in view.
XS Max (iOS 18.7.10): physical inspection confirmed normal color and under-car
shadow with GT-VBAO. The distant storefront stayed stable while panning with
`xr-reversed-depth=true`. Babylon reverses its per-eye matrix copies only
when the single projection layer ignores depth; XRView and clip distances are
unchanged. Verify this in AR, not just in the flat stress scene.

Original functional baseline (May 2026):

- Physical iPhone 12 manual inspection showed camera passthrough, a world-fixed
  portal, floor-plane placement from the marker torus, the original blue/glowing
  torus and doorway, and the full Hill Valley scene visible inside the portal.
- The Hill Valley package is local-only: `native_xr_portal_hillvalley.astc.glb`,
  ASTC `.ktx` textures, `native_xr_portal_environment.ktx`, and
  `native_xr_portal_blue_noise_rgb.png` live under
  `Apps/Playground/Scripts/native_xr_portal_assets/`. The old loose
  `.babylon`, JPG, and PNG asset set was removed from the packaged resources.
- The portal asset CMake rule intentionally uses `GLOB_RECURSE` so nested local
  assets are copied into app bundles. Do not change it back to single-level
  globbing unless the asset layout changes.
- Backdrop, panorama, sky, mountain, and welcome materials must remain
  `KHR_materials_unlit` plus emissive/base-color texture. That is what keeps the
  sky bright blue instead of becoming a dim PBR surface.
- Runtime material overrides still mirror those GLB hints to protect the demo if
  Babylon.js import behavior changes. Keep the GLB hints and the runtime safety
  net in sync.
- Live staggered 6-face `ReflectionProbe` is default-ON (`__nativeArPortalUseSceneReflectionProbe=true`, 1–2 Hz adaptive cadence, including door frame, exterior playspace floor proxy, and 6DOF controller meshes) with amortized single-face WebGPU mipgen; the packaged environment cube remains as fallback/base.
- IBL shadows are default-off. Cosine-weighted multiview GT-VBAO (live every-frame multiview G-buffer with dynamic resolution/sample tiers) is the default AO path; SSAO2 remains an explicit opt-in control (`ssao2`).
- Do not reintroduce `scene.freezeActiveMeshes()` or manual active-mesh freezing
  for this demo yet. It caused frustum/portal-stencil regressions where only a
  subset of the scene rendered.
- Anchor updates are intentionally ignored by default
  (`__nativeArPortalApplyAnchorUpdates=false`) after creation. Applying ARKit
  anchor updates directly caused visible portal drift/chasing; treat future
  anchor-update work as a filtered/reconciliation problem.
- Marker placement waits for a stable real floor-plane hit test by default.
  Fallback placement and estimated-point placement stay disabled unless a
  specific experiment opts into them.

Useful portal diagnostics and regeneration commands:

```sh
node --check Apps/Playground/Scripts/native_xr_babylon_portal_demo.js
node --check Apps/scripts/transcodeHillValleyToGltf.js
node --check Apps/scripts/tuneHillValleyGltfMaterials.js
node --check Apps/scripts/generateNativeXrPortalEnvironment.js
node Apps/scripts/transcodeHillValleyToGltf.js --source /path/to/native_xr_portal_hillvalley.babylon
node Apps/scripts/generateNativeXrPortalEnvironment.js --source-dir /path/to/loose/native_xr_portal_assets
node Apps/scripts/tuneHillValleyGltfMaterials.js
```

`basisu` must be on `PATH` or passed with `--basisu`. The transcode path writes
GPU-native ASTC KTX textures and avoids runtime CPU decompression on iOS. Use
`__nativeArPortalLogMeshDiagnostics=true` only for targeted debugging; normal
runs should not emit the active-mesh diagnostic stream.

Memoryless (transient) depth attachments and A12:

- `TextureUsages::TRANSIENT_ATTACHMENT` maps to `MTLStorageModeMemoryless`, which
  keeps a depth attachment in tile memory and off DRAM. The XR depth buffer is a
  natural candidate: it is only ever cleared and discarded.
- It is nonetheless left as ordinary storage, because Babylon.js calls
  `GPUTexture.createView` on that attachment and **Metal refuses to create a view
  of a memoryless texture on some GPU families**. Measured with the AR portal:
  iPhone 12 (A14) renders 1964 XR frames with the depth attachment memoryless,
  while iPhone XS (A12) dies on the second frame. `newTextureViewWithPixelFormat`
  returns nil there, and wgpu-hal's Metal backend unwrapped it into a process
  abort, so there was nothing to catch.
- Fixed upstream in gfx-rs/wgpu#10145 (return an error instead of panicking).
  Once that lands, this can become a capability check that keeps the bandwidth
  win on the GPUs that allow the view instead of an unconditional opt-out.
- The mechanism itself is verified on device by `webgpu-caps/tools/memoryless-probe`,
  which reads `MTLStorageMode` back off the texture: A12, A14, and M4 all report
  `Memoryless` for a `TRANSIENT_ATTACHMENT` depth texture, so creation is fine
  everywhere; only view creation is restricted.

Where the AR portal's frame time actually goes (iPhone 12, measured 2026-08-22):

- Pre-placement, with no active meshes at all, SSAO2 alone costs the difference
  between 60 fps and 50 fps: 16.67 ms (vsync-locked) versus 20.1 ms per frame,
  6 extra render passes per frame (14 vs 8), and ~190 MiB of GPU memory
  (283 vs 92 MiB). It runs its whole chain over an empty scene.
- Full-scene (`__nativeArPortalForceNonXrStress=true`, 112 active meshes) runs at
  18-22 fps. SSAO2 costs ~20% there and roughly doubles the draw count, because
  its geometry buffer re-renders the scene: 81 draws per frame with it, 47
  without.
- The WebGPU render-command batcher (Babylon.js `WebGPUEngine.renderPassCommandRecorderProvider`,
  upstream since 9.33) is installed by default since 2026-11-10. NativeWgpu defines one provider,
  `navigator.gpu.__babylonNativeRenderPassCommandRecorderProvider` (`recordsAtomically: true`,
  `onDisabled` reports into `_backendStats()`), and installs it after `initAsync` on every engine
  created from the `BABYLON` UMD global (`InstallRenderPassCommandRecorderProviderByDefault` in
  `Plugins/NativeWgpu/Source/NativeWgpu.cpp`). Module-bundled apps (no `BABYLON` global) call
  `navigator.gpu._installRenderPassCommandRecorderProvider(WebGPUEngine)` once, or assign the
  provider themselves. To compare without it, set `engine.renderPassCommandRecorderProvider = null`.
  Confirm with `navigator.gpu._backendStats()`: `renderPassCommandStreamCount` advances once per
  render pass and `renderPassCommandStreamDisabledCount` stays 0. The Rust decoder is
  all-or-nothing (a rejected batch truncates the pass to its pre-call length), which Babylon.js
  requires since BabylonJS/Babylon.js#19084. Before this, nothing installed a provider outside the
  validation harness, so earlier portal measurements ran without the batcher; the old
  `__babylonNativeEnableRenderPassCommandStream` global and its two prelude scripts are gone.
  Earlier estimate for the portal: no change pre-placement (about 10 draws per frame) and about
  8% in the draw-heavy non-XR scene (18 -> 19.5 fps).
- iPhone XS, 225 cloned spheres / 8 StandardMaterials, 1125x2436 (2026-11-10): 16.6 fps
  without the batcher, 20-22 fps with it. The frame is JavaScriptCore-interpreter bound
  (92% of process CPU; wgpu + plugin about 1.5%), so the stream is not what gets this to
  60 fps: instancing (8 draws) or `snapshotRenderingMode = SNAPSHOTRENDERING_FAST` both hold
  58-60 fps, `compatibilityMode = false` is slower (15.9 fps), and `freezeActiveMeshes` plus
  frozen materials alone changes nothing on WebGPU.
- So the first pre-placement win is skipping SSAO2 while the scene has no active
  meshes, and the real post-placement target is the draw/pass count, not the
  per-draw JS bridge cost.

Open NativeXR portal questions for the next optimization session:

- Establish device-side CPU/GPU evidence for the full portal scene on iPhone 12
  and iPhone XS after this baseline commit. Pre-placement can be 60 fps, but
  post-placement with the full scene and SSAO2 was still far below the 60 fps
  goal in manual logs.
- Native-side wins should come first: WebGPU render pass/submit behavior,
  resource lifetime churn, compressed texture upload paths, camera background
  compositing, and any ARKit frame synchronization overhead.
- Browser-shaped Babylon.js changes are still acceptable when profiling proves
  the API-compatible WebGPU path is doing unnecessary per-frame JavaScript work.
- A true SpringBoard/display-compositor screenshot path is still needed for AR
  camera passthrough validation. BabylonNative's in-app framebuffer readback is
  not enough evidence for physical camera composition.

## Android XR & wgpu 31.0.1 Measurements (December 2026)

### Pico 4 Ultra `gprobe` GPU Profiling

- Enable the daemon **before** launching the target app:
  `adb -s PA92Y0MGJ8170280G shell gprobe -e`
- Launch the app, wait for its PID to exist, then attach by package:
  `adb -s PA92Y0MGJ8170280G shell gprobe -s <PACKAGE>`
- Always disable before uninstrumented timing runs:
  `adb -s PA92Y0MGJ8170280G shell gprobe -d`
- Zero trace contexts or a connection reset means the capture failed; never draw GMEM spill or GPU PMU claims from a dropped probe.

### Quest 1 (Adreno 540, Vulkan 1.1) Runtime & App Findings

- **Adapter capabilities:** Exposes `timestamp-query`, `texture-compression-astc`, `view-instancing`, `multisample-array`, and `multisampled-array-textures`. Does **not** expose `subgroups` (do not build Quest 1 optimizations around WGSL subgroups).
- **View-instancing multiview MSAA:** Exposing `multisampled-array-textures` and inferring `multiview_mask = 0b11` for WGSL `enable view_instancing` / `@builtin(view_index)` pipelines (`5d358e8e`) unlocks single-pass multiview 4× MSAA in standard WebXR WebGPU apps (including `input-selection-benchmark`). Note that `NativeWgpu` caches only one descriptor-keyed `createView(desc)` slot per texture: single-pass multiview (`2d-array`) hits 100%, whereas two-pass stereo (`layer 0` / `layer 1`) thrashes that slot per eye and misses `wgpu-hal`'s Vulkan framebuffer cache.
- **OpenXR controller filtering:** Ignore controllers with an empty interaction profile (`XR_NULL_PATH`) and `PoseState::Unlocated` (`e417171d`), eliminating the phantom Oculus Go generic wand at `(0,0,0)` when only one Touch controller is connected (`controllerMeshes`: `13 → 6`).
- **AR Portal (`com.android.babylonnative.playground`, Babylon.js `7427f6dfe1` / prior `93b0673995`, `2032×2245` 2-slice 4× MSAA + `fixedFoveation=1` + 100% live multiview GT-VBAO + live reflection probe + GlowLayer + GPU particles, zero `+1` frame latency, 0 `FenceChecker` timeouts):**
  - Cold-launch TTFMP: `12.5 s → 3.31 s` (`2.35 s` to `enter-request`, default launch enters live AR immediately while `townTicket` preloads asynchronously; opt-in pre-XR prewarm via `__nativeArPortalPrewarmBeforeXr = true`).
  - Settled outside/full-view: `12–13/60 FPS` (`App=40–50 ms`, `CPU&GPU=69–75 ms`, 0 timeouts) with live every-frame multiview G-buffer + dynamic cached resolution/sample tiers (`1.0×` / `0.72×` / `0.54×`, `PORTAL_FAST_SAMPLES` 2×2 at tier ≥ 1), 6-plane frustum offscreen check (near-plane straddling keeps AO live with full-screen scissor), irradiance-cache staggered 6-face `ReflectionProbe` + amortized single-face updates, and view-gated `GlowLayer`.
- **WebXR Samples (`com.rebeckerspecialties.xrsamples`, `1216×1344`, Quest V8 Intl monolith):**
  - Cold menu TTFMP: `~8.5 s → 2.42 s` (`72/72 FPS`, `App=7.7 ms`, `Stale=0`, stereo-correct laser) after splitting `femtovg` ordinary paint into its own `ShaderModule` (Naga v31.0.1 `process_overrides` does not dead-branch-prune `if (false)` or re-compact `filters.wgsl`, previously causing a 5.25 s `libllvm-qgl.so` stall), defaulting `BABYLON_NATIVE_WGPU_PIPELINE_CACHE=ON` on Android, parallelizing `PipelineCompiler` (`2–4` threads), and eager-attaching offscreen XR views.
  - Tracked Input Selection 2×2 (`Fov=3`): `60/72 FPS` (`App=17.4 ms`, `Early=0`, `Tear=0`); 3×3 (`Fov=3`): `36/72 FPS` with adaptive `PreWaitFrame` queue cap (`2` in-flight below `36 ms`, `1` in-flight at `>= 42 ms`); Space Warp: `21/72 FPS` + `ASW=40–46` (fixing prior `1/72 FPS` timeout); `SelectEmitReleaseBarrier` emits the Adreno 540 color-attachment write-flush barrier on both VR and AR on `monterey`.
  - Gates: `test-roundtrip.py` 3/3 PASS; `test-layers.py` `[25,26,27,28,51,52,101]` PASS; `validateDensity` (`sampleCount=4`) `240/240/240/240 → 240/0/240/0 → 240/240/240/240` PASS.
- **Factotum (`com.rebecker.factotum.xr`, `1216×1344`, Quest V8 Intl monolith):**
  - Cold launch: `0.29 s` WebGPU host init, `8.62 s` first stereo frame, `30/60 FPS` opening scene (`App=18.5 ms`, `Early=0`), 0 phantom controllers, clean teardown.
- **Wave 2 Native & V8 Shape-Stability / GC Pass (2026-12-15):**
  - **Rust hot path (`#98`):** cached `BABYLON_NATIVE_WEBGPU_TRACE` and `BABYLON_NATIVE_WEBGPU_STAGING_TRACE` via `OnceLock<bool>` (eliminating ~5.73% `getenv` overhead in `execute_encoder_command` on Quest 1) and stack-allocated `color_attachments` (`<= 8` attachments) per render pass.
  - **AR Portal JS (`#98`):** replaced `delete manager._takePreparedProjectionRenderer` with `= undefined`, deduplicated `isDoorwayInCameraView` per `renderId` with a reused mono rig array, skipped redundant `syncProbeRenderList()` on steady-state probe refreshes, and added `out` scratch `Vector3` reuse in `portalReferenceFloorPoint`.
  - **Babylon.js Wave 1+2 (`Babylon.js#20` @ `7427f6dfe1`):** rolled in upstream PRs `#19409`–`#19411` plus Wave 2 `#19414` (`UniformBuffer` single hidden class + specialized static `updateUniform` loops, 1.58×), `#19415` (`Mesh`/`Node` internal storage shape stability + null-prototype thin-instance dicts, 1.64×), and `#19416` (`WebGPUDrawContext`/`MaterialContext`/`WebGPUDataBuffer` single hidden class + `setBuffer` fast path, 2.19×).
  - **App-side V8/GC wins:** Factotum `rebeckerspecialties/webapp#1375` (monomorphic `VisualizedDataItemWorldView`, default `'packed-index-merge'` depth resort, zero-alloc consumer/date/trail/burnout hot loops, guarded `setEnabled`, `Map` replacing `delete`); WebXR Samples `rebeckerspecialties/babylonnative-webxr-samples#15` (`spatial.ts` scratch `Matrix` + direct plane iteration, guarded `gripModel.mjs`, allocation-free `trackedInput.js`, monomorphic `owned` entries + bounded video validation scopes in `composition.mjs`, hoisted hover-sweep ray in `publicMenu.ts`).

### What Did Not Help or Did Not Stack Well (Do Not Reintroduce)

- **`OpenXrAdaptivePacer` (+1 frame pipelining + synchronous drain at `xrEndFrame`):** added unacceptable `+1` frame input-to-photon latency (`Prd=128 ms`) and collapsed Portal to `5–7 FPS`. Use adaptive `PreWaitFrame` before `xrWaitFrame` (`1` in-flight for `>= 42 ms` GPU frames, `2` in-flight for `<= 36 ms`).
- **Staggered G-buffer skipping + `portalReprojectUvMv` infinity reprojection & `ndc === null` offscreen test (`7ffd979d`):** caused misaligned AO after-images on head pitch (unflipped `uv` vs top-left `textureLoad`), AO flashing off/on whenever a doorway corner crossed `minZ`, and un-reset Babylon state in `GPURenderBundle` replay. Keep 100% live every-frame G-buffer + dynamic-tier GT-VBAO + 6-plane frustum check.
- **Unconditional `ProjectionReleaseWaitMode::None` on Quest 1:** let two 65–80 ms Portal frames stack past Oculus's 100 ms `FenceChecker` timeout, causing whole-scene flickering on head turn and `1/72 FPS` Space Warp stalls.
- **`override image_effects: bool` in combined `femtovg` `shader.wgsl + filters.wgsl`:** Naga v31.0.1 still emits `filters.wgsl` / `blurAt` into ordinary-paint SPIR-V (5.25 s Adreno compile stall); split ordinary paint into its own `ShaderModule`.
- **Exposing `GPUTextureUsage.TRANSIENT_ATTACHMENT` (`0x20`) under `wgpu-core` 31.0.1:** `wgpu-core` rejects `TRANSIENT_ATTACHMENT` when `depth_or_array_layers != 1`, causing 2-layer multiview MSAA passes in `input-selection-benchmark` to fail validation and draw black.
- **Shared prepass vs separate geometry buffer on Quest 1:** added 4 passes with mismatched sample counts and no speedup; keep separate geometry buffer default.
- **Unthrottled 128 px / 64-tap `GlowLayer` & 333 ms `ReflectionProbe` cadence:** burned 10 GlowLayer passes/frame inside the portal (and when looking away) and injected 20–30 ms periodic probe spikes.
- **Adding `GPUTextureUsage.COPY_SRC` during timing runs (`--ez validateDensity true`):** disables Adreno UBWC compression and adds ~8–12 ms/frame; keep density verification separate from timing runs.

## Error Handling Expectations

- NativeWgpu does not ship glslang/twgsl. If Babylon.js code asks WebGPU to compile GLSL, surface an actionable JS error that names the shader/effect and says the path needs WGSL or an explicit NativeWgpu exclusion.
- Async shader preparation rejection must propagate into Babylon.js effect compilation errors with a useful stack. Do not let readiness pumps turn those into anonymous timeouts.
- Keep screenshot validation failures diagnostic-first: capture the scene readiness state, native backend stats, and saved result/error images instead of adding sleeps or broad thresholds.
