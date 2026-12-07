# Quest 1 Vulkan handoff

Start with this file, not the historical timing logs. The renderer is wgpu/Vulkan. Do not enable GLES, a
second graphics device, driver tracing, or camera diagnostics that restart the compositor.

## Pico and Quest shared-engine retest

- The integrated Vulkan extent policy selects 2560x2560 only when neither
  dimension of the OpenXR recommendation exceeds it, the runtime and wgpu limits
  permit it, and both the Vulkan instance and physical device support 1.3.
  The direct-width diagnostic still overrides it; Quest 1 keeps its existing
  preset. Six host extent tests passed. Check the actual extent in the OpenXR
  log. Babylon's standard WebGPU sample-count normalization is 1 or 4; the
  Portal's native descriptor override is the only path translating 4 to 2.
  Set `XR_PORTAL_NATIVE_MSAA2=true` (or `false` for the control) before
  `runPortalAr.sh` to compare it on Android. Leave it opt-in on newer GPUs
  until matching color and depth targets are confirmed on-device.
- Pico GPU capture: run `adb -s PA92Y0MGJ8170280G shell gprobe -e` before
  launching the target, then `gprobe -s PACKAGE` after its process starts.
  Keep this separate from the uninstrumented paused/playing head sweeps and
  finish with `gprobe -d`. Do not publish a spill result if the probe drops.
- Compare `runPortalAr.sh adb:SERIAL gt-vbao` (reuse the active eye's scene
  prepass depth/normals) with `gt-vbao-geometry` (separate submission). Both
  presets keep the same Android AO strength and timing HUD; the test asserts
  that only the geometry source prelude changes. Verify both eyes in motion
  before making shared prepass the Android default.

- The shared Babylon.js integration starts at upstream `c4deb73979` (9.38.1
  release plus newer master fixes). [Babylon.js fork #18](https://github.com/rebeckerspecialties/Babylon.js/pull/18)
  contains the rebased shared PBR UBO (`27359f019f`) and retained bundle, render
  and per-eye geometry changes (`f1de75ae99`), plus the spectator-safe projection
  clear on top of upstream lazy clears (`760ed4de58`). The follow-up
  `9d241226dd` retains one-shot prepared draw contexts for the first primary
  projection targets. Its 265 focused source tests and 16 Portal UMD checks
  passed; the headset receipt below is for `760ed4de58`, not that follow-up.
  Keep bit-exact integer staging, same-frame A/B/A isolation and recorded-draw
  buffer protection.
- Upstream already contains the fast snapshot clear (#19196), first post-process
  extent (#19269), on-demand video pipeline (#19233), scissor (#19273), utility
  picking (#19275), compute binding reuse (#19276), texture upload (#19277),
  frame timing (#19279), glow depth (#19281), MRT count (#19282), effect-layer
  filtering (#19293), single-buffer groups (#19298) and async pipelines (#19090).
  Retire those backports when switching the consumers, not from the older pinned
  release. Keep the per-eye prepass extent, geometry gathering, and prepared XR
  draw-context work until equivalent behavior is verified. Check reprojection,
  transparent depth and spectator output separately before dropping any clear
  or output-target hunk.
- The [last hosted three-APK build](https://github.com/rebeckerspecialties/webapp/actions/runs/47699628270)
  used separate JS source pins. It is the qualified Pico media control, not the
  shared-engine candidate. [Samples #12](https://github.com/rebeckerspecialties/babylonnative-webxr-samples/pull/12)
  builds ESM from `760ed4de58` without the 9.37.1 text rewrites and verifies the
  APK's engine receipt. [Hosted Samples candidate](https://github.com/rebeckerspecialties/babylonnative-webxr-samples/actions/runs/47709375073).
  That run passed. The exact APK (SHA-256 `18dfdc52106065a058cdb4044a3695482b861b8747ce1f168c855967401968cd`)
  ran offline on Quest 1: two-pass stereo with and without depth and the quad
  image passed. The quad ran at 71.58 FPS with four missed refreshes in 23.0 s
  steady. A direct intent completed the 32-frame stereo fixture and returned
  to the menu; the first log-stream round-trip attempt timed out.
  Portal's verified UMD built from both revisions with
  `BABYLONJS_SOURCE_REVISION` and `BABYLONJS_SOURCE_VERSION`; keep these in the
  environment for packaging and receipt verification. The [unified CI run](https://github.com/rebeckerspecialties/webapp/actions/runs/47723069952)
  builds Babylon.js `30fa6cc3bb` with the rebased Factotum overlays, the current
  retained-queue and hover PR heads, and the tested integration fixes. It pins
  BabylonNative `eab54eb4`, Samples `71fa34b7`, and wgpu `05363cae`. The
  staged wgpu-native bridge and renderer now resolve the same wgpu, wgpu-core,
  and Naga revisions in locked Cargo metadata. Check every packaged source
  receipt and installed APK hash before timing. The older Factotum timing below
  does not use this integration. The `f82823a769` CI run is a control only.
- The `30fa6cc3bb` run installed all three exact APKs on both devices with
  Wi-Fi off (Factotum `9a8aaf19`, Samples `8143ed1f`, Portal `c5065342`). Both
  devices completed Samples cases `3-8,10-13,25-28`. Pico Factotum advanced
  through three education dates, with visible changes in each eye and active
  Android MediaPlayer audio. Quest Factotum stayed at 36 pending opening assets
  on two cold launches. Pico used a 2560x2560 projection; Quest retained its
  presets. Enabling `gprobe` before the current Pico launch and selecting the
  focused Factotum PID by package still returned zero trace contexts.
- Quest Portal left `data:EnvironmentBRDFTexture0` pending even with the 2x
  override off. A diagnostic on the same APK showed that bypassing the
  browser WebGL image fallback let its 256x256 PNG decode and RGBD conversion
  finish. Babylon.js `87f5512e36` guards that fallback when WebGL is absent;
  its regression fails without the guard and all 70 image tests pass with it.
  The [corrected shared-engine build](https://github.com/rebeckerspecialties/webapp/actions/runs/47726799695)
  passed, and the three unchanged APKs were installed on both headsets with
  Wi-Fi off (Factotum `565d70ac`, Samples `646e1c7e`, Portal `c99c965b`).
  Quest Factotum reached education, played packaged narration, and showed
  advancing geometry in both eyes. The recorder handled 2,248 streams in a
  playback window that averaged 59.5 FPS at 60 Hz with 30 stale counts in 20 s.
  Stop the previous XR app before starting a timed Samples run: with Factotum
  still running, the first 72 Hz request timed out; the exclusive replay switched.
  With Guardian clear, the diagnostic restored the car, street and sky in
  both Quest eyes for both AO paths. Separate geometry allocated 2x RGBA8
  color and 2x D24S8 depth, resolving to a single-sample projection image.
  The shared prepass added four passes per stereo frame and did not establish
  a speed win. The corrected APK repeated the fixed-pose check at 2032x2245
  using packaged placement fixtures: the car, street and sky were present
  in both eyes, with no missing doorway eye in 126 separate-geometry and
  96 shared-prepass display frames. Before recording, separate geometry
  was about 9 FPS (24 passes/frame); prepass was about 6 FPS (28 passes).
  Attachment sample counts differ, so this is not a matched MSAA comparison.
  Keep reuse opt-in. A doorway score does not detect missing scene color;
  inspect that separately and discard frames with Guardian over the scene.
- The corrected Quest Samples APK passed cases `3-8,10-13,25-28`. In 23 s
  steady windows at 60 Hz, compositor media equirect/cylinder/quad each
  missed zero predicted refreshes; the 30 FPS video-on-texture path missed
  eight and averaged 58.77 FPS. This is the 14-case high-risk replay, not
  full visual qualification of every sample. Pico's boundary UI prevented
  launch of the corrected Samples APK; its prior run is a separate control.
- Pico baseline education, Wi-Fi off, PID 27461: the 1 kHz process-scoped
  simpleperf run collected 2,769 CPU samples in 4.99 s with none lost.
  Megamorphic LoadIC, LoadIC trampoline and KeyedLoadIC builtins account for
  11.6% of self samples combined. The native stacks include encoder finish ->
  render-pass encoding -> Adreno `vkCreateFramebuffer`. Frame-pointer unwinding
  failed on most stacks; do not name the originating JS call sites from this.
  Separate 5 s Perfetto scheduler capture on JS TID 27491: 2,686 ms running,
  2,242 ms sleeping, 21.6 ms runnable and a longest runnable delay of 1.18 ms.
  The longest continuous running interval was 33.24 ms. This points to work
  on the render thread in this capture, not proof of a contended mutex or a
  causal explanation for the react-native checkpoint. The package-scoped
  Pico `gprobe` attempt returned a connection reset, so no spill or GPU PMU
  claims follow from this run.
- Early March 2015 react-native, same Pico PID, paused: the user's wide sweep
  dips when distant rings enter view at the sides; playback isn't required.
  The logged window stayed at 68-72 FPS and did not capture the reported sub-60
  event. A separate 1 kHz DWARF sample recorded 4,141 CPU samples, zero lost;
  the same three LoadIC builtins were 12.64% of self samples. The user later
  pinpointed February 28, 2015 as the first dip into the 40s. Use that date
  for both arms of the wide head sweep. The boundary screen blocked the
  corrected build's replay; do not substitute the earlier paused profile
  for a matched paused/playing comparison. JS function attribution is open.
- Quest 1 installed baseline, PID 7772: focused stereo reached education.
  A separate 1 kHz DWARF capture recorded 4,686 samples, zero lost;
  megamorphic property loads were the leading self hotspot (8.96% for
  `Builtins_LoadIC_Megamorphic`). Render-pass encoding was 10.88% inclusive,
  and queue submission stacks also reached Adreno `vkBeginCommandBuffer`
  and jemalloc's allocation slow path. This is an education control, not a
  matched react-native sweep or evidence for a specific mutex wait.
- Android `cmd gpu vkjson` reports dynamic-rendering and imageless-framebuffer
  extensions on Pico Adreno 740, neither on Quest 1 Adreno 540. Check Vulkan
  feature bits too. Test dynamic rendering against the classic path on Pico
  before promoting it; retain Vulkan 1.1 fallback on Quest. The smaller
  framebuffer key in [wgpu fork #19](https://github.com/rebeckerspecialties/wgpu/pull/19)
  passes Vulkan HAL and Android compile tests; it has no device A/B yet.
  [wgpu fork #20](https://github.com/rebeckerspecialties/wgpu/pull/20) avoids
  allocations and COPY_DST transitions for already initialized buffer ranges;
  48 Metal correctness cases passed. A/B both changes independently and stacked
  on Android. Do not keep concrete framebuffers beyond their image views or reuse
  an acquired XR image before its release fence. Start Pico at the
  runtime-recommended eye extent; 2560x2560
  is a tested extent ceiling, not a proven performance target.
- [wgpu fork #21](https://github.com/rebeckerspecialties/wgpu/pull/21) makes
  the internal queue-submit transit encoder lazy. Pausing playback does not
  remove the actual per-frame Vulkan recording, but an empty transit encoder
  need not be opened. In two matched on-device Vulkan batches on Quest 1, the
  eight-empty-encoder submission median fell from 141-144 to 53-54 us; the
  real-color-transition control showed no repeatable win across both devices.
  This candidate is separate from the unified CI baseline, with app A/B pending.
- For AO, reuse scene depth and eligible normals instead of rerendering opaque
  geometry just for AO. Sample visibility on the GPU as the existing GT-VBAO
  shader does. Qualify two-eye depth/normal reprojection and portal stencil
  pixels first, then measure pass count, GPU timestamps and bandwidth. A
  screen-space neighborhood can cross tile boundaries; do not make a sampled
  attachment memoryless or assume compute removes external bandwidth.
- Head-motion gap logging is opt-in (`debug.babylon.xr_timing=1` before
  launch). It reuses the already located head pose. Match the repo, date, eye
  extent, FFR, visibility and head sweep before comparing pause/play. Collect
  V8 CPU/heap, native sampling and scheduler/GPU traces separately, then
  repeat without probes. Turn the property off and relaunch after diagnostics.

## Known-good inputs

- **Hill Valley ordering controls (Quest 1):** the built-in front-to-back comparator
  saw one cached distance across all 59 left-eye and 63 right-eye opaque draws.
  [Babylon.js #19291](https://github.com/BabylonJS/Babylon.js/pull/19291) fixes
  explicit distance sorting; using real per-eye distances did not establish a GPU
  advantage over the default material sort. Keep this separate from triangle order.
  At the same desk pose, an offline meshoptimizer 0.25.0 reorder of 82 opaque
  primitives preserved triangle winding, multiplicity, vertex attributes and all
  blended index streams. The median GPU sum of both eyes' geometry and scene-color
  passes was 25.11 / 24.04 / 23.77 / 24.55 ms (original / reordered / reordered /
  original; 48 stereo frames each). App rates overlapped at 10.0-10.6 fps.
  Verify the loaded Lampasolo index hash before timing (31-based unsigned rolling
  hash: original 4028434253, reordered 2151461597). Keep the stock asset until
  moving-eye images, including coplanar surfaces, have been compared.

- **Native render bundles:** run `NativeWebGPUAsyncBridge.FinishedRenderBundleIsImmutableAndReusable`
  and `NativeWebGPUAsyncBridge.RenderBundlesValidateAttachmentLayout` before comparing performance.
  For Hill Valley, compare the actual per-eye depth/normal attachments with
  `Apps/scripts/diagnostics/portalOpaqueGeometryReplay.js`. The Quest 1 native bundle
  path matched direct draws in both eyes. Replaying opaque color and geometry together
  reduced render-thread CPU from 55.9 to 41.4 ms per stereo frame at a fixed pose
  (11.69 to 12.98 fps). This was an opt-in static-scene experiment; keep normal
  material/visibility evaluation and the ordinary launcher as the acceptance baseline.
  The empty-list state reset works around [wgpu #11199](https://github.com/gfx-rs/wgpu/pull/11199).

- **Quest 1 passthrough projection:** check an entire fixed-pose, post-placement
  side-by-side display recording with `node Apps/scripts/checkQuestPortalEyes.mjs capture.mp4`.
  The asynchronous baseline lost the complete right doorway in 31/186 frames.
  A GPU memory barrier still lost 32/361 complete and 20 partial right doorways.
  Waiting outside the context mutex for the final projection submission had
  zero complete or partial losses in 1,559 captured frames (22 seconds).
  The app was rendering only 4–5 new frames/s. Separately test floor lock
  under translation; compositor frames are not independent app frames.

- To make the Playground icon launch Hill Valley, build Android Release with
  `"-PplaygroundDefaultArgs=$(sh Apps/scripts/runPortalAr.sh print:quest1)"`.
  Explicit intent arguments still win. Test the icon with a normal MAIN launch:
  the adb script alone does not test which scene the icon opens.
- Never overlap immersive qualification with standalone GPU CTS jobs. During a
  Quest lockup the previous kernel log showed a `cts_runner` with OOM score
  adjustment -1000 invoking the OOM killer; Home and Samples were both killed.
  Use a normal Android bug report's LAST KMSG after a reboot; distinguish faults
  logged during shutdown from the event that stopped tracking.

- For current APKs use the BabylonNative gitlink in [Samples draft #1](https://github.com/rebeckerspecialties/babylonnative-webxr-samples/pull/1); do not substitute the latest checkout. The [earlier clean ARM64 artifact](https://github.com/rebeckerspecialties/babylonnative-webxr-samples/actions/runs/45291729947) predates stereo cube arrays and lazy XR snapshots.
- Cube: mirror the *entire* source strip before slicing, not just the order or just the face pixels. The six decoded faces match the original transform exactly.
- Android video: the direct XR media surface played the reference VP8; the old texture path displayed green stripes while the video clock and RGB changed. Read CPU-accessible MediaCodec output images; use plane position/limit, strides, crop and color range. Actual texture samples at 12.5 and 13.5 s matched both source eyes (<0.30/255 mean error, correlation >0.999). Separate final-display markers verified eye routing off/max, including swapped/duplicate controls.
- Quest texture video: 1056 and 1062 XR callbacks per 15 seconds (default/max foveation); source clip is 30 fps. Warp validation is submission of paired motion/depth, not an optical synthetic-frame measurement. Do not transfer these rates to Factotum year two.
- Factotum: [ARM64 qualification change](https://github.com/rebeckerspecialties/webapp/commit/275b5522). Install separately from the user's production package. The normal app opens education through Start Story; automation/replay belongs in tests. Hosted simulator screenshot work is deferred; x86-64 artifacts do not run on Quest.
- Physical qualification sequence: Home + passthrough -> one APK/case -> normal exit -> Home + passthrough. Record APK hash, package, focused activity, first *visible* stereo, menu glyphs, controller and post-exit behavior separately. A callback, process launch or passing package test is not a visible-eye result.
- Clean Samples APK SHA-256: `9a032f2cdca7d95b5f178bdcc1f847afa4553602685a75b36f9ba92647b6e8a9`. Installed the downloaded artifact on Quest 1, ran case 6 alone, and inspected a system display capture: ceiling and hanging lamp above, workbench below in both eyes. After the test runner closed Samples, `com.oculus.shellenv/.ShellEnvActivity` was resumed. Home being resumed does not establish optical passthrough.

## Passthrough relapse

The [hosted Samples APK at 95ede2f](https://github.com/rebeckerspecialties/babylonnative-webxr-samples/actions/runs/45508469215)
passed case 119: 1,435 tracked frames, room visible behind the markers, Home
passthrough working after normal session end (both checked through the lenses).
This run used runtime `be4997de`. Switching directly between two active apps
is a different lifecycle case and has left the previous app on the display.

The owner confirmed a browser AR sample still displayed real passthrough on the same headset while Home passthrough stayed black. Treat Home/Guardian presentation as a separate path: this control is inconsistent with global camera unavailability. Do not reset tracking, clear Guardian or reboot before comparing those paths.

After reboot, the user confirmed Home and tracking recovered. After subsequent runs the user again saw broken passthrough. During this second failure Home was resumed, neither test app was running, and CAMERA app-ops showed no operations for Samples or either Factotum package. Stock Quest does not expose Android's media.camera service. Vendor tracking remained in 6DoF with changing exposure on all four cameras, zero reported camera issues per minute, and intermittent skipped map-tracking updates. No contemporaneous GPU fault was identified. This excludes a surviving test process as the camera owner at that point; it does not identify which system session or presentation transition failed.
- The ordinary system log at 15:45:42 shows Samples completing both `xrEndSession` and `xrDestroySession`; Guardian reported zero client references, disconnection and removal of the active client. At 15:45:44 it received Home's focus and primary-package events. Inspect events *after* that handoff as well as interrupted session exits. No system tracing or service restart is needed to collect these events.
- [ ] Establish Home-only control after reboot; compare one normal session exit with background/stop. Inspect vendor service ownership and session transition logs before resetting anything. Do not kill system services or clear Guardian data.
- [ ] Isolate plain projection, static layer, texture video and direct media in separate runs. Test physical passthrough after each, then warp/foveation only if baseline passes.
- [ ] Use screenshots for app content, not proof of real passthrough. Check system passthrough in the lenses.

## Factotum acceptance

**Education playback:** `native/ci/quest-education.py SERIAL PACKAGE OUT` passed on
the installed `com.rebecker.factotum.openingcheck` build: May 1 2024, 77 cubes,
five rings, tour7 narration and changing display pixels in both eyes (2.76%/2.74%).
The earlier [qualification artifact](https://github.com/rebeckerspecialties/webapp/actions/runs/45293795788)
failed with a black left eye. Qualify each new APK independently, including normal Back.

**Factotum lifecycle (failed).** A normal Android Back from the active Release session resumed Home but also produced SIGSEGV. The separate debug comparator showed the same path: `NativeXr::Impl::SessionState` released N-API references through `napi_delete_reference` / `napi_env__::DequeueFinalizer` during graphics device destruction. The embedding destroys AppRuntime before the device; a frame/task can still retain XR state. Check teardown of a live session without an explicit JS end, including a queued RAF, vs explicit `session.end()` before exit. Release JS-owned references on their owning runtime while still alive, and verify repeated Back/re-entry without a native crash. This failure does not establish the cause of Home-only black passthrough.

## Upstream runtime audit

- [N-API v7 #2100](https://github.com/BabylonJS/BabylonNative/pull/2100), audited `5f04b149`: JSC length-only queries avoid requesting the native byte pointer; detach verifies its postcondition and refreshes wrapper metadata. `DetachNeverReportsSuccessForPinnedBuffer`, `ArrayBufferWrapperRefreshesInfoAfterDetach`, fallback/empty buffer and V8 finalizer tests are present. NativeWgpu's actual GPUBuffer range ownership/unmap/reattach tests remain renderer tests. Keep [Intl-enabled Android V8 #2107](https://github.com/BabylonJS/BabylonNative/pull/2107) separate.
- [Workers #2101](https://github.com/BabylonJS/BabylonNative/pull/2101), audited `2b0d9d51`: parent teardown stress, same-task close ordering, retained scheduler, structured-message transfer and failed-getter/no-detach tests exist. Android's WPT runner installs a custom `Options.ScriptResolver`. Its default `LoadSource(app:...)` uses a filesystem path; the tested fork instead reads APK assets in the worker ([cfd12e0e](https://github.com/rebeckerspecialties/BabylonNative/commit/cfd12e0e)). Do not replace the upstream resolver/close/error work wholesale. Also absent at this head: fork's global same-realm `structuredClone` and its cyclic/alias/invalid-date/getter/transfer tests ([ff30a3a7](https://github.com/rebeckerspecialties/BabylonNative/commit/ff30a3a7)); distinguish it from postMessage cloning. No direct structuredClone call was found in the checked Factotum visualization/libs sources.
- Retested the Node Lite `test/js-native-api/test_typedarray/test.js` addon on physical Quest V8 at #2100's head, including detachment of every typed-array kind; exit 0. Pass the absolute path to the JS entry in this Android harness. Test JSC pointer pinning on JSC, not with this V8 executable.
- Worker #2101 implements transfer semantics, not zero-copy transport. Its JS serializer snapshots with `buffer.slice(0)`; `Serialize` copies into a native vector and `Deserialize` copies into the receiving realm. Do not remove the JSC snapshot without preserving detachment and lifetime rules. Benchmark archive-size transfers and peak memory against [webapp #1323](https://github.com/rebeckerspecialties/webapp/pull/1323) before changing the portable fallback.
- [ ] Add a production-default packaged Worker entry plus nested relative import, missing asset and explicit-resolver override test. Upstream documents that an embedder can supply a resolver; either wire it in the production Android embedding or provide an Android-only default while preserving explicit resolver precedence. Distinguish real default APK behavior from extracted-test-directory or injected-resolver success. Keep [Streams #2103](https://github.com/BabylonJS/BabylonNative/pull/2103), [UrlLib #2078](https://github.com/BabylonJS/BabylonNative/pull/2078), [N-API harness #2097](https://github.com/BabylonJS/BabylonNative/pull/2097) and Vulkan out of the Worker diff.
- Fork Native #28/#29 and upstream #2100/#2101 use the same code branches. Do not commit fork-only handoff files to a shared upstream head. Link this maintained handoff in the fork PR description instead.

## Review index

Per-PR ownership, implementation reminders and physical acceptance criteria. Consult the linked PR for its latest status.

| Fork PR | Scope | Next implementation check | Next device check |
|---|---|---|---|
| [BabylonNative #28](https://github.com/rebeckerspecialties/BabylonNative/pull/28) | N-API v7: JSC detached-buffer metadata and pinned-pointer postcondition are present on upstream #2100. | Keep renderer-specific mapping ownership out of Node-API; reconcile V8 14 support with #2107. | Run detach, zero-length, finalizer and transfer failures on the exact adapter heads; run mapped write/unmap in NativeWgpu separately. |
| [BabylonNative #29](https://github.com/rebeckerspecialties/BabylonNative/pull/29) | Dedicated Workers: distinguish production APK assets from the Android WPT custom ScriptResolver. | Supply and pin a default APK asset path for app:/// entry and relative importScripts; compare same-realm structuredClone with the fork. Preserve parent-realm FIFO shutdown/error delivery. | Without an injected resolver, load nested APK scripts, transfer real bytes, terminate during delivery, and replay education then react-native. |
| [BabylonNative #30](https://github.com/rebeckerspecialties/BabylonNative/pull/30) | XRRigidTransform: portable dictionary defaults; keep independent of the Vulkan renderer. | Keep defaults independent for omitted translation/orientation and cover invalid and partial dictionaries. | Verify identical left/right poses under translation-only and rotation-only transforms, followed by session re-entry. |
| [BabylonNative #31](https://github.com/rebeckerspecialties/BabylonNative/pull/31) | Reference spaces: test offsets using a moving viewer, not just stationary identity transforms. | Check nested offsets, ray direction and poses after recentering; avoid applying a view transform twice. | Test panning and vertical translation on a tracking headset; validate hit/anchor on a device that actually supports them. |
| [BabylonNative #32](https://github.com/rebeckerspecialties/BabylonNative/pull/32) | XR animation timing and end events must follow session lifecycle, not request-handle numbering. | Audit cancellation, repeated sessions and exactly-once end delivery with queued callbacks. | Run enter/end/re-enter, background/resume and normal Home handoff; check the clock stays monotonic. |
| [BabylonNative #33](https://github.com/rebeckerspecialties/BabylonNative/pull/33) | Session negotiation: reject unavailable required features, omit unavailable optional ones. | Keep enabledFeatures matched to granted runtime capabilities, including negative paths on other backends. | Test unknown required/optional features, unsupported immersive-ar on Quest, and retry a valid session. |
| [BabylonNative #34](https://github.com/rebeckerspecialties/BabylonNative/pull/34) | Keep direct media on the compositor surface; texture uploads need CPU-readable MediaCodec planes, not decoded vendor surface storage. | Cover looping, crop/stride, pause/resume and loss of the decoder; keep scope independent of XR eye geometry. | Read both packed texture halves against FFmpeg; run Samples 10/36 and tagged display 105/106; check Home passthrough after exit. |
| [BabylonNative #35](https://github.com/rebeckerspecialties/BabylonNative/pull/35) | Projection density, motion and depth are separate from media-layer eye routing. A successful endFrame alone is insufficient. | Audit end-session swapchain/surface retirement and interrupted media cleanup; keep unsupported extension behavior explicit. | Repeat off/max/off density and 102-106, including a cold Home/Guardian/passthrough check after each individual case. |
| [wgpu #5](https://github.com/rebeckerspecialties/wgpu/pull/5) | Vulkan fragment-density attachments: preserve ordinary render targets and target-handle portability. | Keep attachment lifetime, feature fallback and targets without atomic u64 covered; do not assume every adapter accepts density images. | Compare peripheral/center raster in both eyes at off/max/off and rerun a non-density Vulkan control. |
| [babylonnative-webxr-samples #1](https://github.com/rebeckerspecialties/babylonnative-webxr-samples/pull/1) | Samples 6/10/36 qualify atlas orientation and actual movie content; 105/106 distinguish eye identity after composition. | Keep hosted APK asset checks, independent FFmpeg oracle and swapped-eye controls; investigate the Home passthrough relapse independently of successful layer output. | Install the clean artifact; verify cube floor/ceiling, movie and eye markers, normal exit and Home passthrough before the next case. |
| [webapp #1340](https://github.com/rebeckerspecialties/webapp/pull/1340) | Emoji WebGPU texture arrays require the array-layer operand, independent of the renderer's normal maps. | Keep WGSL index distinct from mip level and avoid changing the WebGL path. | Verify layer 0/layer 1 and disabled-plugin pixels; inspect commit-cube tops in stereo during playback. |
| [webapp #1341](https://github.com/rebeckerspecialties/webapp/pull/1341) | Default qualification is a side-by-side ARM64 APK. Hosted simulator screenshots are deferred; never replace the user's main install. | Preserve compressed education data, all opening assets and the real Start Story action. Keep the emulator gate opt-in. | Cold-start the exact APK, verify menu in both eyes, start education, pause, navigate to react-native and exit to a functioning Home. |
| [webapp #1342](https://github.com/rebeckerspecialties/webapp/pull/1342) | Use valid WGSL in Factotum material/skill-ring plugins; keep web and native shader semantics aligned. | Keep per-variant syntax checks and distinguish shader correctness from geometry LOD or filtering. | Compare per-eye ring edges, alpha ordering, material colors and cube shimmer at the same playback date. |
| [webapp #1324](https://github.com/rebeckerspecialties/webapp/pull/1324) | Integration preview is for matched baseline playback, not a substitute for production bundle qualification. | Keep automatic input and diagnostics test-only; track source branches separately. | Compare Quest Browser 112 and native at the same education and year-two react-native checkpoints, then verify Home after exit. |
| [webapp #1323](https://github.com/rebeckerspecialties/webapp/pull/1323) | Shared worker transport must retain a working transferable fallback. | Verify ownership, error paths, teardown and absence of duplicate copies before enabling shared storage. | Replay large archives across repeated navigation; measure stalls and memory and check that no requests are orphaned. |
| [webapp #1322](https://github.com/rebeckerspecialties/webapp/pull/1322) | Retained render data/prewarm addresses navigation work, not every GPU-bound playback frame. | Check partial ranges, growth and stale-label invalidation against real archive transitions. | Compare cold menu, first release and year-two playback at fixed eye resolution; inspect label centering during navigation. |
| [webapp #1320](https://github.com/rebeckerspecialties/webapp/pull/1320) | Animated issue and PR cubes need a visible, stable reaction on release. | Check asset/shader variant selection and animated to idle transitions without changing scene-wide AA. | Inspect cube tops, dependency labels and release rings in both eyes before and after a release. |
| [Babylon.js #17](https://github.com/rebeckerspecialties/Babylon.js/pull/17) | Fast snapshot rendering group clears must preserve visible group ordering. | Verify replay and non-snapshot clear behavior against the same recorded clear flags. | Test dialog/cube transparency and spectator output with snapshot rendering on and off. |
| [Babylon.js #16](https://github.com/rebeckerspecialties/Babylon.js/pull/16) | Only inline accessor expressions when receiver identity and evaluation count are preserved. | Pin impure getters, overridden accessors and changed receivers; retain unchanged bundle fallback. | Run moving-camera release A/B on interpreter-bound hardware; check same-frame and multi-view material changes. |
| [Babylon.js #15](https://github.com/rebeckerspecialties/Babylon.js/pull/15) | Uniform matrix policy is per update, not a frame-wide constant. | Pin same-frame policy changes and preserve behavior when the receiver or matrix changes. | A/B uninstrumented moving-camera runs and verify both views see updated transforms. |
| [Babylon.js #14](https://github.com/rebeckerspecialties/Babylon.js/pull/14) | Versioned material UBOs must remain correct across views and same-frame changes. | Cover invalidation, effect layout differences and disposal; do not share per-view or per-mesh state as material state. | Compare moving car reflections, sky, under-car shading and stereo materials under same-frame mutation. |
| [Babylon.js #13](https://github.com/rebeckerspecialties/Babylon.js/pull/13) | Reserve command storage without changing opcode layout, order or fallback semantics. | Keep exact word counts, capacity growth and rejected pass behavior covered. | Compare recorded/direct pixel results and bridge traversals at identical draw counts. |
| [Babylon.js #12](https://github.com/rebeckerspecialties/Babylon.js/pull/12) | Bundle specialization is opt-in and cannot assume arbitrary Babylon config is invariant. | Pin fallback behavior and overrides; fail if required transforms silently do not run. | Compare stock/specialized bundles with matched thermals, moving camera and no per-call probes. |
| [Babylon.js #11](https://github.com/rebeckerspecialties/Babylon.js/pull/11) | Uniform comparison length caching must preserve zero-length updates and immediate same-frame writes. | Retain regression tests for dirty ranges and mutation; distinguish CPU-side shadow data from depth comparison sampling. | A/B with identical visuals and report sustained JS CPU, not just FPS. |
| [Babylon.js #2](https://github.com/rebeckerspecialties/Babylon.js/pull/2) | Render-command recorder support has moved upstream; use the published optional recorder contract. | Compare current upstream atomic replay and fallback before carrying remaining patches. | Exercise with provider absent, present and rejected; compare pixels, call counts and scene timing. |
| [Babylon.js #1](https://github.com/rebeckerspecialties/Babylon.js/pull/1) | Thin-instance buffers affect release animation cost, not static menu fill rate. | Compare against retained/partial writes in webapp #1322; preserve instance picking, bounds and update order. | Measure the first releases and the same year-two checkpoint in both eyes, including buffer churn. |
| [wgpu #4](https://github.com/rebeckerspecialties/wgpu/pull/4) | Apple Metal signed-normalized vertex conversion and register pressure are separate from Quest's Vulkan results. | Preserve format semantics and retest regenerated Metal output and controls before upstreaming. | Check matching pixels and actual register pressure at matched thermals on the XS and iPhone 12. |
| [femtovg #10](https://github.com/rebeckerspecialties/femtovg/pull/10) | Canvas rendering cost and clipping are distinct from XR eye resolution. | Preserve nested clip/layer coverage and compare recording allocations without a GPU readback. | Inspect full-resolution label and icon edges in both eyes and check memory through modal reopen. |
| [femtovg #11](https://github.com/rebeckerspecialties/femtovg/pull/11) | Released transient images must survive queued drawing and flush. | Pin delayed flush, reuse and shutdown ordering while keeping the image lifetime bounded. | Open/close text-heavy modals repeatedly and verify pixels after resource reuse. |
| [femtovg #12](https://github.com/rebeckerspecialties/femtovg/pull/12) | Correct contour holes before attributing missing glyph details to XR downsampling. | Verify nested/touching contour cases; pair accuracy and performance checks rather than tuning screenshot thresholds. | Compare text counters and glyph holes at full native label resolution before stereo downsample. |

### Historical runtime and transport branches

The handoff-only commits on the obsolete forks were UrlLib #2 `5fc844f47`
and #3 `b2c781855`; JsRuntimeHost #4 `bae163f8`, #8 `5fcab45b`,
#9 `0ab421e2`, #10 `7afdcc92`, #11 `d4291d3f`, and #12 `336d59cb`.
Use the table below in this monorepo, not those copies, for follow-up.
The HTTP/3 option and its HTTP semantics tests are in `Dependencies/UrlLib`.
JsRuntimeHost #13 (`be360c65`) is different: it contains a bounded-drain
prototype. Its scheduling predates the maintained runtime's post-GC task;
do not cherry-pick the old polling loop. Measure finalizer producers and
validate teardown on `Dependencies/JsRuntimeHost` before changing scheduling.

Use the [maintained finalizer probe](https://github.com/rebeckerspecialties/BabylonNative/pull/37)
for post-GC timing and the [allocation comparison](https://github.com/rebeckerspecialties/BabylonNative/pull/39)
for producer counts. The [XR teardown test](https://github.com/rebeckerspecialties/BabylonNative/pull/43)
checks owner-thread release before environment shutdown; timing alone does not test teardown.

| Fork PR | Scope | Next implementation check | Next device check |
|---|---|---|---|
| [JsRuntimeHost #4](https://github.com/rebeckerspecialties/JsRuntimeHost/pull/4) | Historical v7 port. The maintained monorepo adapter is upstream BabylonNative #2100; do not reapply this tree wholesale. | Diff detach and pinned-pointer behavior against #2100 rather than rebasing an archived runtime. | Run the Quest Node Lite typed-array fixture and run the pinned-byte-pointer case separately on iOS system JSC. |
| [JsRuntimeHost #8](https://github.com/rebeckerspecialties/JsRuntimeHost/pull/8) | Historical Workers implementation; compare with BabylonNative #2101, not with the XR renderer. | Keep production Android APK resolution separate from host filesystem roots and from a test-only resolver. | Load an APK Worker entry and its relative import without injection; ensure pending messages drain on shutdown. |
| [JsRuntimeHost #9](https://github.com/rebeckerspecialties/JsRuntimeHost/pull/9) | The in-memory IndexedDB facility is not persistent browser storage. Factotum reports IndexedDB availability at startup. | Confirm which opening and navigation code paths require persistence; keep IndexedDB separate from Worker and N-API. | Cold start a fresh qualification package, navigate twice, then relaunch and compare application storage behavior with the browser. |
| [JsRuntimeHost #10](https://github.com/rebeckerspecialties/JsRuntimeHost/pull/10) | QuickJS exception state affects Worker failure reporting independently of message delivery. | Compare pending-exception status, error message and stack preservation with the monorepo adapter before porting. | Run the worker failed-getter and missing-script fixtures on QuickJS and verify the parent stays usable. |
| [JsRuntimeHost #11](https://github.com/rebeckerspecialties/JsRuntimeHost/pull/11) | Use the maintained BabylonNative conformance port (#2097) for new cases; this is a historical CI twin. | Keep relevant regressions and explicit per-engine skips; do not duplicate the maintained harness. | Run the detach and typed-array subsets on Quest V8, then run pointer-pinning on physical system JSC. |
| [JsRuntimeHost #12](https://github.com/rebeckerspecialties/JsRuntimeHost/pull/12) | Android addons and the embedding must see the same runtime and N-API shared library. | Check DT_NEEDED and packaged native library ownership in the final APK; do not link a second adapter. | Load a real Android addon on the Quest; test detachment and shutdown on the same adapter instance. |
| [UrlLib #2](https://github.com/rebeckerspecialties/UrlLib/pull/2) | Historical transport error and CI mirror. The monorepo transport review is BabylonNative #2078. | Keep HTTP status distinct from transport failure and avoid porting CI-only commits into production code. | Check packaged and HTTP archives independently, including truncated bodies and an offline fetch on the Quest. |
| [UrlLib #3](https://github.com/rebeckerspecialties/UrlLib/pull/3) | HTTP/2 and optional HTTP/3 are separate from Worker APK asset resolution. | Test protocol negotiation and fallback without turning HTTP/3 into a requirement for local app URLs. | Verify a real HTTPS response, an offline failure, and packaged education on an unmodified transport configuration. |

See the [patch inventory](FactotumQuestPatchInventory.md) for upstream equivalents, historical playback PRs, and dispositions. Do not update upstream PRs with fork-specific qualification notes.
## Projection and opening display regressions

Factotum's two-view startup log and a submitted OpenXR frame both occurred with the entire left eye black. Its sky disables color clears. On Babylon.js 9.10.1 the camera output-target path then omitted the requested depth/stencil clear for both eyes. Independent depth clears restored the textured room and UI to both halves of a Quest display capture, with the original color and swapchain settings. Use the physical display gate from [the application draft](https://github.com/rebeckerspecialties/webapp/pull/1341); a mock framebuffer bind or pooled menu OCR cannot detect this.

For a background layer, the samples submit the image or film *before* the transparent controller projection. Native OpenXR honors the projection's `blendTextureSourceAlpha`; it must not reorder an application's layers. The [sample draft](https://github.com/rebeckerspecialties/babylonnative-webxr-samples/pull/1) has physical display controls 107/108: red in the left eye, blue in the right, panorama visible with source alpha, black around the markers without it. Stop other test apps before capture: an older focused Factotum frame can otherwise appear even when Samples logs successful submissions.

## Android movie and JS hitches

For a separate timing diagnosis, set `adb shell setprop debug.babylon.xr_timing 1`
before creating the session, capture ordinary logcat, then set the property to
`0` and restart before qualification. `XR predicted gap` splits the previous
frame into eye preparation, JS queue delay, callback (including native calls),
time after JS, and frame submission; `wait` belongs to the *next* frame.
`projectionRelease` is part of `afterJs`, not an additional cost: it times
preparing the Vulkan images for release, including the Quest 1 AR completion
wait. A negative value means no images were timed. Only `threadCPU` measures
CPU time; none of these intervals are GPU timestamps. On the Quad
image with controller/HUD, three of five missed refreshes included 16–22 ms
inside the JS task; the other two included 4.5–7.3 ms of JS queue delay.
To correlate GC, enable `debug.babylon.gc=1` for a separate run, retain
`BabylonNative` and `BabylonGC` logcat tags with threadtime timestamps, and run
`node Apps/scripts/summarizeQuestFrameGaps.mjs LOG APP_PID`. Disable both flags
and restart before timing. A 24/72 direct VP9 run had nine steady render-isolate
collections but none overlapping its four late callbacks or dispatch waits.
The decoder wrote to the compositor Surface; there were zero app movie uploads.

V8 drains Node-API finalizers in a separate runtime task after GC (#2056).
For a diagnostic process, set `debug.babylon.finalizers=1` before launch and retain
the `BabylonFinalize` tag. Group by PID and render-isolate TID, not the compositor
thread. Run `node Apps/scripts/summarizeQuestFinalizers.mjs LOG PID TID "Education checkpoint"`.
Use `debug.babylon.fin_detail=1` (callback clocks and ELF offsets) and
`debug.babylon.fin_heap=1` (process-wide net allocator bytes) only in a separate
attribution run. Restore the properties and restart before ordinary timing.
On Quest 1, 20 batch-only drains after the education checkpoint cost 4.01–9.34 ms
wall (median 7.37 ms; median thread CPU 7.28 ms). Their median initial queue
was 2,873 entries; the drain began a median 13.53 ms after V8's GC epilogue.
In a separate detailed capture, no single callback exceeded 0.672 ms. The most expensive callbacks in some batches
resolved to native GPU handles or XR subimages; a slowest-callback address
does not identify the most frequent allocation type. Compare against XR frame
intervals: most of the first 24 predicted gaps did not overlap a drain.

Run the same packaged Hill Valley scene with `sh Apps/scripts/runPortalAr.sh
adb:SERIAL` on Android or the iOS UDID on Apple. With detected planes it
settles on a semantic floor; without them a stable controller or viewer aim
places on the calibrated local-floor. A tracked-pointer select can also confirm
the position. A reference floor is not a detected plane.
The XS Max placed with shared-prepass GT-VBAO and passed physical inspection.
Quest 1 defaults to `gt-vbao-geometry`: the same 12-sample cosine shader
and R8 filter, with separate geometry-buffer inputs. On the Release desk
comparison, the doorway had 9,290/9,320 pixels left/right (see the check
below for the exact count on each new capture). The car, road, storefront
and passthrough were visible. The packaged APK had one 9,429/0 startup capture,
later 9,448/9,348; seven captures on the next cold launch had both eyes.
Keep the startup failure open. Desk placement does not establish floor lock.

**December 1 portal retest (Quest 1, local Release, CTS off).** The Android
portal preset uses `--xr-only`; omit it for window/spectator output. Cold
launch from the ordinary activity, log epoch timestamps starting before launch,
and measure first stereo submission, `:placed:` and `:virtual-world:`
separately. The floor-space halo replaces full-eye bloom only while the
calibrated-floor reticle is visible: holding the marker at a fixed pose gave
24-26 fps with bloom, then 64-72 fps with the halo restored. In the ordinary
launcher retest with per-eye AO geometry and no unused utility scene: 2.63 s first stereo,
3.80 s calibrated-floor placement, 5.63 s world attachment; 7.50 fps at
72 Hz across 30 reports, 2160 stale.
Fast held-marker cadence is not fast cold-start interactivity. The sub-five-
second interactive and sustained >36 fps gates fail. The geometry-buffer
path passed all 257 fixed-pose capture frames in the utility-layer retest
(no missing, partial or duplicate jambs), but moving-view flashes and sharpness
remain unqualified. Do not promote the shared integration pin.

The exporter welds byte-identical position/normal/UV tuples within each mesh,
after quantization. Run `node --test Apps/scripts/testNativeXrPortalCompactGeometry.mjs`
to check all 1,069,884 indexed corners against the pre-weld digest. The GLB went
from 601,329 to 452,515 vertex records; the ordinary Quest launcher used
129.93 vs 133.33 MiB tracked at the same 346 draws/frame. One cold run reached
stereo submission at 2.54 s, reference-floor placement at 3.05 s and world
attachment at 4.78 s. Cadence remained poor: 7.77 fps over 30 reports at 72 Hz,
2160 stale. Both eyes passed 214 fixed-pose captured frames; repeats are
possible at this cadence. This is an asset-size and memory win, not a pacing fix.

With Babylon.js #19276, local Release APK `69b88de943da` reached first stereo
submission at 2.63 s, calibrated reference-floor placement at 3.13 s (no
semantic plane), and world attachment at 4.88 s. Settled stats had zero new
bind groups instead of 12/frame, at unchanged 346 draws/frame and 129.93 MiB.
The ordinary launcher averaged 7.63 fps over 30 VrApi reports at 72 Hz, with
2160 stale. Both jambs persisted in both eyes across 208 captured fixed-pose
frames. This does not qualify moving-view sharpness, flashes or interactive startup.
Run `node Apps/scripts/checkQuestPortalComputeReuse.mjs launch.log receipt.json`
on the ordinary desk launcher capture: before, 3,216 new groups in 268 settled
frames; after, zero in 255 frames. This counter check is separate from cadence.

Interleave the packed position, normal and UV into one 24-byte glTF vertex
record. The original indexed-corner digest still passes. Matched local APKs
differed only in the GLB: 477 to 249 buffer views, 1,228 to 1,000 observed
buffer creations through startup, and 13,928 to 11,200 recorder words/frame
at the same 346 draws. On Quest, interleaved/planar/interleaved median GPU
times were 71.36/72.70/71.12 ms; corresponding callback-thread L1D miss rates
were 3.78/3.85/3.81% (six-second thread-scoped PMU pairs). Steady cadence was
about 8 fps in all three. The ordinary interleaved APK (`70079c9b11c9`)
averaged 7.8 fps, 2160 stale/30 reports; both jambs persisted in 204 fixed-pose
capture frames. No head-motion, iOS or shared-pin qualification follows from this.

**Keep the doorway out of AO.** In the separate G-buffer, a transparent draw
publishes normals and linear depth without writing hardware depth. This was
wrong for the invisible doorway mask. Route only that material to the target's
depth-only list. Ordinary glass, the scene color pass and iOS shared pre-pass
are unchanged. In the centered desk fixture load
`Apps/scripts/diagnostics/portalAoAperturePixels.js` after the GT-VBAO preludes
and before the scene. Require `portal-ao-aperture:pass` for both eyes. Of
146,692 reduced texels/eye, the outer strips had 46,722/44,211 false AO
receivers before, zero/zero after. Rendering the whole town or leaving the
whole buffer empty must not pass. Keep readback out of timing runs.

**Distinguish AO from compositor artifacts.** On a stationary Quest with the
doorway centered, add `Apps/scripts/diagnostics/portalProjectionPixels.js`
as a prelude immediately before the scene in the normal GT-VBAO launch.
Require `portal-projection-pixels` with `pass:true` and `samples:[12,12]`.
It sweeps the portal 16 cm each way and compares every scene-color texel with
the matching projection texel before XR release. The old sparse check missed
5,875 alpha differences across 39,223,296 texel comparisons on Quest 1.
The R8 combine preserves alpha in its arithmetic, but its bilinear scene-color
read mixed coverage at sharp edges. Point sampling only the 1:1 eye-color
input gave zero alpha differences at the same 12 stereo checkpoints; AO still
shaded the opaque interior. Neither run introduced extreme white or black
opaque pixels. This test doesn't cover flashes already in scene color,
unsampled frames, or compositor reprojection during head movement.

On the same desk sweep, skipping only particle draws or only glow composition
separates color from cost. At 304x336 before AO, the median per-eye count of
opaque near-white samples (all RGB >245) was 4860 with both, 862 without
glow, 4658 without particles, 861 without either and 4807 restored. Separate
stereo scene-color GPU medians were 18.27/17.70/12.00/11.76 ms respectively.
Keep both effects. Glow accounts for broad highlights and particles cost GPU
time; neither finding identifies the flashes reported during head movement.

In the centered desk view, high-contrast edges on the upper storefront still
fluctuated with both effects off. Alternating only the original eye-color
pass between 1/4/1/4/1 samples retained both eyes at 1216x1344. Across six-second
display recordings, the median number of pixels differing by more than 35
luma levels from the registered temporal median (window/wire crop) was 21-34
per eye at 1x and zero at 4x. One 4x clip had a larger tracking shift and
still had outliers. Separate stereo color-pass GPU medians, with two seconds
excluded after each switch and no screen recording, were 17.10/28.48/17.24/
30.29/19.11 ms. Keep 1x as the default: 4x color alone exceeded the 36 fps
budget. Hiding the five `vitre_trans_*`, `courthouse_vitre_*` and
`memorial_vitre` meshes plus `Fils001` left the diagonal visible and 24/26
fluctuating pixels (left/right median, 147 frames); restored: 23/19.
Don't remove those assets. Physical-motion flashes remain a separate test.

[Bounded Vulkan framebuffer reuse](https://github.com/rebeckerspecialties/wgpu/pull/16)
reduced sampled driver create/destroy work, not frame time. On the same Quest
desk pose, original/candidate/original gave 6.81/2.98/5.28% of process cycles
in those two call chains (10-second simpleperf samples); separate unprofiled
launches gave 11.73/11.70/11.57 fps. The shared runtime pin is unchanged.

**GT-VBAO filter qualification.** With the Quest facing the doorway, load
`Apps/scripts/diagnostics/portalAoBlurPixels.js` immediately before the scene,
after the GT-VBAO and R8 preludes. Require `portal-blur-pixels` with
`pass:true`, eight samples per eye, and filtered detail in each direction.
Both real R8 targets matched the scalar reference exactly across 2,347,072
texels per stage on Quest. Bypassing the horizontal pass failed (peak 47/255).
Do not run the readback during FPS or GPU timing.

Outside the doorway, a three-texel-padded projected rectangle still omitted
213 non-neutral reduced geometry texels over 16 eye captures, even after
correcting the texture Y direction. Don't use it as the AO scissor. Fusing
the successive blurs in compute (8x8 outputs, two halo rows on either side)
instead cost 1.27 ms stereo vs 0.76 ms for the two R8 raster passes. Skipping
tiles whose entire 12x12 AO footprint was white reduced compute to 1.02 ms
vs 0.76 ms raster (30 timestamped frames per control). The compute trial wrote
RGBA8 storage after the existing passes; these are GPU pass times, not an
end-to-end replacement benchmark. Keep the raster filter.

In the same separate-G-buffer graph each eye opens with a color/depth clear-only
projection pass and ends with a fullscreen combine. Issuing exactly those clears
just before each combine reduced 26 to 24 passes at the same 386 draws/stereo
frame. The sum of projection pass GPU durations fell from 5.82 to 5.57 ms
(28/20 instrumented frames); delivery remained about 12 fps. Don't defer the
clear generically: an earlier observer, readback or pass may consume its result.

Control/fix/control/fix/control median GPU times: 70.3/59.6/70.6/59.1/70.2 ms.
The separate stereo GT-VBAO buffer uses two geometry texels per AO texel on
each axis. On Quest this is 728x806 for 364x403 AO; scene color and projection
are still 1216x1344 per eye. A reversible geometry-size sweep measured GPU
medians of 58.3/47.4/44.7/57.9 ms (full/60%/30%/full). Do not use the 30%
control: the four geometry samples then cover only one texel.
Ordinary Release `8dd523c34288`: stereo submission 2.60 s, calibrated-floor
placement 3.10 s (no detected plane), world attachment 4.84 s. Compared with
`d3b924215861`, 8.73 to 10.0 fps and 129.93 to 117.94 MiB tracked;
2160 stale over 30 reports in both. Both jambs were present in 297/297
fixed-pose frames, and the AO check counted 15590/15558 receivers with zero
in either outer strip. The 36 fps and moving-view gates remain open.

Projection-only, two-pass portal: submit after the first eye's postprocessing,
without waiting or releasing either XR image. Ten-second windows in one Quest
process produced 98/118/119/118/102 frames (off/first eye/first eye plus both
geometry passes/first eye/off). Keep just the first-eye submit. Release
`9c979826519f`: first stereo 2.54 s, calibrated-floor placement 3.04 s,
town attached 4.81 s. Over 30 compositor reports: 11.43 fps, minimum 1,
1946 stale; 346 draws/frame and 117.94 MiB tracked. Both jambs remained
present in 275/275 fixed-pose frames. Repeat cold launch: 2.59 s, 11.07 fps,
1951 stale, minimum 1. Do not equate world attachment with interactive frame
delivery or this recording with moving-head artifact clearance.

With `debug.babylon.xr_timing=1`, compare the previous scene script against
the packaged scene in the same APK. Medians of 24 late frames per run:
callback thread CPU 46.03/52.40 ms, projection release 46.69/22.73 ms,
predicted-frame gap 97.47/83.54 ms. The overlap saves wait time, not CPU.
The V8 sampling profile (6.01 s excluding profiler startup) attributed
18.4% of wall samples to flushFramebuffer stacks, 5.6% to active mesh
evaluation and 0.24% to GC; 36.9% was unattributed program time. A single
2.39 s first delta preceded periodic sampling and is not shader-uniform cost.

In a separate pass-isolation run, scissoring the four intermediate AO passes
in both eyes to the center quarter changed median GPU time from 71.5 to
57.2 ms (70.4 ms restored). This omits pixels and changes downstream work;
it is diagnostic only. Keeping full raster coverage but discarding unused
hardware depth after the original color and geometry passes measured 68.2 vs
70.1 ms in one run. Verify depth consumers across views before adopting it.

Fixed-pose stereo aperture control: rejecting disjoint blocks of 64 triangles
outside both padded projections retained 353,622 of 1,069,884 source indices
(70.7/63.6/70.2 ms full/filtered/restored). This control rewrote index buffers.
Restricting only the start/count of existing draws for a conservative viewing
cell retained 949,086 indices and saved less than 1 ms across two repetitions.
Neither control ships. A partial Babylon submesh needs explicit bounds when
it stops borrowing the bounds of its whole mesh.

For a Quest APK, pass the full output of `sh Apps/scripts/runPortalAr.sh print:quest1`
as the Gradle `playgroundDefaultArgs` property. First run
`node Apps/scripts/buildBabylonBundle.mjs --install --source /path/to/Babylon.js`.
The Portal Release gate opens the final APK, checks its UMD and accessor receipt
against the patch series, and exercises same-view reuse and changed-view isolation.
To A/B [Babylon.js #19298](https://github.com/BabylonJS/Babylon.js/pull/19298)
in one installed APK, insert `Apps/scripts/diagnostics/portalOriginalViewBindings.js`
as a device file URL before the scene script for the control only. It leaves
the whole-set cache enabled. Keep the launch preset, placement and camera pose
matched; creation counts are first-render evidence, not sustained FPS.
Plain `assembleRelease` packages
the GLB too but launches the flat smoke scene; verify from the launcher without extras.
At the settled desk pose, 24 late frames had median callback CPU 47.8 ms and
70.8 ms inside projection release (70.9 ms total after JS); OpenXR end took
0.4 ms. Keep the right-eye completion safeguard.

To isolate pixel cost, insert `Apps/scripts/diagnostics/portalRasterGeometry.js`
after the AO preludes and before the scene, on the desk only. It changes scissor
and submitted index count independently without touching bounds. At 278 indexed
world draws per frame, median GPU time was 75.2 ms normally, 22.8 ms with
a one-pixel scissor, 11.3 ms with both limits and 57.3 ms with one triangle per
submesh at full raster area. These controls destroy the picture; they are not
quality presets. Even with both limits, only 130 frames completed in ten seconds.

Reusing the original per-eye color input for GT-VBAO removed two copies:
38 to 36 passes/frame and 201.98 to 195.75 MiB tracked. Skipping the parent
canvas clear and empty restore in projection-only mode removed another two
passes (34 total before the particle change). Babylon.js #19274 prevents loading hand assets when the
session did not grant hand-tracking (192.93 MiB tracked). None of these changes
measurably improved steady cadence. The five-second
capture showed the doorway against passthrough, not the loaded world. A
diagnostic scissoring the graph to 24.8% of each eye gave
median GPU times of 77.8/48.8/75.6 ms (full/bounded/restored) and VrApi
cadence of 7/9/7 fps. It is not a shipping clip: controllers, particles,
filter margins and doorway crossing need independent coverage.
Babylon.js #19273 fixes scissor restoration independently. Run
`Apps/scripts/diagnostics/webgpuScissorPixels.js` on Quest: clipping draws
8/32 red pixels; disabling it must allow the next draw to cover all 32.

Opt-in shared pre-pass: four attachments previously used the 2880x1600
canvas. At a fixed pose, canvas/eye/canvas sizing gave 4/8/4-5 fps
and 257.29/206.24/257.29 MiB tracked. The packaged backport of Babylon.js
#19271 produced 1216x1344 for all four attachments and both eyes without a
runtime override. The centered two-jamb check passed all 151 recorded frames;
it detects missing or doubled jambs, not flickering materials.

On the ASTC-flare build, a shared color/normal/depth pre-pass at eye resolution
(RGBA8/RGBA16F/R16F, single-sample, reusing the eye's color input) cut 386 to
209 draws/stereo frame. In five settled 4.2-second windows the reporting thread
used 49.6 vs 54.9 ms CPU/frame (shared vs separate medians, including native
work). In separate timestamp runs of 24 consecutive-frame pairs per graph,
the shared GPU spans were 29.9/28.2 ms per eye vs 21.9/21.4 ms separate
(first frame of each pair, medians). Neither exceeded 12 fps in the CPU
windows. Keep the separate graph as the Quest default; reducing draw count
alone traded CPU work for GPU work here.

At full eye size (1216x1344) the separate geometry depth attachment only needs
R16F on this device, saving 9.35 MiB over RGBA16F. For isolation, run
the same placement with WebGPU timestamp queries, three emitters and GT-VBAO.
The six particle compute dispatches interrupted eye color rendering. Setting
`GPUParticleSystem.updateInAnimate` kept all six updates and both eye draws,
but removed six render passes. Median GPU times for render/animate/render
were 75.3/67.2/70.3 ms; all three intervals had median 8 fps. Even disabling
particle simulation and drawing entirely took 60.3 ms, above the 27.8 ms budget.
Keep both particles and glow.

The three doorway emitters share a 512x491 grayscale flare. WebGPU requests ASTC
and selects the linear 4x4 KTX only if granted; the CPU path and unsupported
adapters keep the PNG. Regenerate with `node Apps/scripts/encodePortalParticleFlare.mjs`
(ImageMagick 7 and basisu 2.50). Each preflipped mip matches GPU linear blits
from the original odd-sized image; ordinary offline box filtering made the last
mip 41/255 too dark. On Quest, insert `Apps/scripts/diagnostics/portalParticleFlarePixels.js`
before the scene script: require `portal-flare-pixels:{"pass":true` for the
texture actually bound by all three emitters. Keep this readback out of timing.
With the ASTC feature granted, medians for stereo scene color were 19.32/21.61/
21.23/19.10 ms (KTX/PNG/PNG/KTX, 12 samples and 14,400 drawn particles per
condition, same 4x sampler). With 173 meshes and 143 materials in both runs,
tracked GPU allocation fell from 176.49 to 175.54 MiB.
The ordinary launcher still missed the target: 2.71 s first stereo, 3.95 s
reference-floor placement, 11.03 fps and 1,972 stale counts in 30 reports.
Both eyes retained doorway coverage in 223 recorded frames, but the centered
jamb check failed on both KTX and PNG controls at this pose. It split the
cyan edges of a continuous near-white jamb into separate column runs.
Keep the failing gate distinct from a missing eye or physical motion stability.

Release `ef57e2f8516a` includes Babylon.js #19277's compressed mip queue writes.
Across two control/write pairs on Quest, the gap between the previous render
ending and the first town render beginning fell from 872/868 ms to 588/597 ms:
280 fewer staging submissions for 17,683,968 ASTC bytes. The first town render
itself still took roughly one second. Ordinary launch: first stereo 2.66 s,
calibrated placement 3.16 s, town attachment 4.62 s, 11.47 fps and 1935 stale
in 30 reports (minimum 1). Both jambs in 234/234 fixed-pose frames. Separate
pixel run: identical mip texels before/after, 15583/15564 AO receivers,
zero outside either strip. Recording did not test head motion.

First-town V8 sample on that Release: arm the sampler before releasing the
GLB request; do not use the delayed run for launch FPS. Of 6.01 s (excluding
sampler startup), 1.65 s was in synchronous render pipeline creation, 0.19 s
in stage compilation, 0.26 s integrating diffuse irradiance, 0.15 s in GC.
Only one of 59 modules had identical WGSL and label (0.55 ms on the control).
Target first-use pipeline work rather than a shader-source deduplication map.

Vulkan's in-process pipeline cache is opt-in: pass
`-PBABYLON_NATIVE_WGPU_PIPELINE_CACHE=ON` to the Android build. No disk
cache or change to JS semantics. In four Quest cold launches (off/on/on/off)
the same 36 synchronous render pipelines took 1872/1672/1675/1890 ms in
total. The slowest compile took 114/127/127/115 ms; this helps aggregate
work, not worst-case latency. A separate on/off/off/on series measured
560/478/485/481 MiB process PSS after 17 settled compositor reports; the
driver serialized 711018 bytes on both enabled runs. Serialization is
diagnostic only and is not in the release path. Do not infer a memory or
steady-state FPS saving from these samples.
Cache-enabled arm64 Release (`9e473e18ff03`): the stereo projection pixel
check passed 12 samples/eye. Ordinary cold launch: first stereo 2.75 s,
reference-floor placement 3.90 s (no detected plane), town attachment 5.33 s;
11.43 fps, minimum 1, 1971 stale in 30 reports at 72 Hz. The display capture
shows the car and doorway in both eyes. The moving-head and sustained 36 fps
requirements are still unmet.

Generate the diffuse irradiance from the original six sRGB JPEGs alongside
the ASTC cube with `Apps/scripts/generateNativeXrPortalEnvironment.js`
(basisu and ImageMagick). Do not integrate WebGPU `readPixels` blocks from
compressed faces ([Babylon.js #19278](https://github.com/BabylonJS/Babylon.js/issues/19278)).
The source-baked red xx coefficient is 0.25683; it was 0.01574 with block
readback. After placement, the untimed `portalIrradiancePixels.js` prelude
requires all 27 channels within 0.001 of the hardware-decoded base mip.
Quest Release `c2851657874a`: max error 0.000849; AO receivers 15585/15566,
none outside. Normal launch: first stereo 2.63 s, calibrated-floor placement
3.12 s, town attachment 4.65 s, 11.47 fps (minimum 1), 1963 stale/30 reports.
Both jambs persisted in 238/238 captured frames. The lighting fix did not
restore cadence or qualify the reported motion-dependent flashes.

GT-VBAO surface-aware upsample: gather the four AO values in row order and
skip plane reconstruction only for an all-white footprint. The cutout mix is
unchanged. Run `Apps/scripts/diagnostics/portalAoUpsamplePixels.js` after the
GT-VBAO preludes: 761 Quest results match independent scalar clamped loads,
including non-power-of-two and one-dimensional targets. In one warmed Quest
process the reported combine-pass medians were 3.30/2.98/3.34/2.94/3.17 ms
(scalar/gather/scalar/gather/scalar, 72-83 samples per window). With no probes
Release `a45d00640f11` reached first stereo in 2.63/3.19 s, calibrated-floor
placement in 3.13/3.71 s, and town attachment in 4.57/5.29 s. Two 30-report
runs: 11.80/11.40 fps, minima 7/1, 1948/1954 stale. Both jambs persisted in
283/283 fixed-pose capture frames. No sustained frame-rate gain established.

**Stereo GPU timing:** Babylon.js #19279 starts the GPU frame timer at beginFrame.
Previously, an intermediate submit after the first eye could start the timer;
do not use older engine frame counters as full-frame timings without checking
their scope. Old/new/old/new/old in one process: 23.41/55.84/25.83/54.56/24.28
ms median elapsed GPU span (includes any inter-submit idle). Release
`d2049e392afb` with the observe-only `portalFrameTimestampScope.js`: 98 starts
at begin, zero at 98 intermediate flushes, 55.87 ms median. Uninstrumented:
first stereo 2.62 s, calibrated floor 3.11 s, town attached 4.63 s, still only
the doorway visible in the five-second capture. 11.47 fps, minimum 1, 1954
stale/30 reports; both jambs in both eyes for all 278 fixed-pose capture frames.

Release `fa1b0797409b` omits two unused glow blur depth attachments
([Babylon.js #19281](https://github.com/BabylonJS/Babylon.js/pull/19281)).
In the centered desk fixture, `portalGlowBlurPixels.js` compared the real
256x256 and 128x128 outputs against same-eye, same-input depth-enabled
references: all 163,840 RGBA pixels matched, across both eyes. Tracked GPU
allocation fell from 117.94 to 117.62 MiB at 346 draws; the main glow target
still has depth. Normal launch: stereo 2.64 s, calibrated floor 3.13 s,
world attached 4.53 s, 11.37 fps, minimum 1, 1938 stale/30 reports.
222/222 fixed-pose recording frames had both jambs per eye. No FPS gain.

**Stereo submit gaps:** run `Apps/scripts/diagnostics/portalStereoQueueSpans.js`
alone after the GT-VBAO preludes (no other readback or timing scripts).
The seven GPU intervals in ms are left, inter-eye gap, right, gap to the next
left, then left/gap/right again. The nine host intervals are encoding before
the first flush, first flush, encoding to the end flush, end flush, gap to the
next beginFrame, then the four encoding/flush intervals again. On Quest 1:
24 valid frame pairs, GPU 26.0/7.6/23.2/**42.6**/26.1/5.7/23.6 ms. These are
queue timestamp intervals, not utilization or compositor ownership. In the
same PID's last ten seconds, 24 slow-frame reports had median callback thread
CPU 61.94 ms, projection release 20.45 ms and XR wait 13.07 ms. The intervals
overlap; do not add release time to GPU time or remove the stereo release fence.

Fixed-pose controls with the full-frame timer: replacing only PBR final RGB
(keeping alpha/depth) saved about 1-2 ms on the scene-color target. Reducing
town index ranges to one triangle in each of the two passes left 44.3/44.5 ms
stereo spans (full 53.1-56.3 ms); neither visual shortcut ships. In a separate
settled A/B, neither of the two internal Babylon upload encoders per frame
recorded a command. Skipping their creation and finish kept all 190 queue
submissions in each eight-second window, without a cadence gain. Real uploads
and timestamp writes still require ordering before render commands.

**Doorway candidate culling (diagnostic only).** Load
`Apps/scripts/diagnostics/portalStereoAperture.js` after the GT-VBAO preludes
and before the scene. It alternates stock/filtered/stock/filtered/stock, eight
seconds each, then restores the original candidate provider. In the centered
Quest fixture: 346/306/346/306/346 draws per stereo frame, 95/96/96/97/96
frames. The bounds test keeps meshes visible to either eye; check the independent
corner-projection oracle with `node --test Apps/scripts/testQuestPortalStereoAperture.mjs`.
The five separate compositor captures retained the car and doorway. This
does not establish identical pixels during movement; the filter is not in
the launcher. Do not trade the inside/walkthrough path for this small saving.

The centered separate G-buffer has 52/58 opaque town submeshes left/right.
All used the same normals/linear-depth shader, with five consecutive cull-state
runs per eye. A diagnostic merged consecutive compatible runs without
reordering the index lists: 346 to 254 draws/stereo frame, but still about
12 fps. Render-thread scheduler CPU in eight-second off/on/off/on/off windows
was 54.03/52.03/50.71/48.74/50.11 ms per delivered frame; runnable wait was
below 0.07 ms/frame. Full stereo GPU elapsed medians in a separate timed run
were 54.7/56.1/54.7/54.6/55.4 ms. The runtime proxies used 21.5 MiB extra
and changed 16/20 depth texels in same-pose replay; they do not ship.

Release `653e74766e7c` incorporates Babylon.js #19282. The standalone
geometry shader emitted two color outputs for both eyes, not three.
The aperture pixel check found 15,630/15,613 receivers and zero in the outer
strips. Cold launch: stereo 2.70 s, calibrated reference floor 3.19 s,
town attachment 4.69 s. The five-second image still showed only the doorway
and passthrough. 11.87 fps, minimum 8, 1,938 stale across 30 reports; both
jambs in both eyes across 191 fixed-pose recorded frames.

**Layered geometry prerequisite:** load `Apps/scripts/diagnostics/portalStereoGeometryPixels.js`
after the usual GT-VBAO preludes. It draws the actual Delorean body (41,658
indices) at the two tracked poses into independent 256-square R16F linear
depth and RGBA16F world-normal layers with D16 hardware depth. Require
`portal-mrt-stereo` with `pass:true`: two ordinary passes must agree bit for
bit with one native multiview pass, with nonempty, distinct silhouettes.
The live portal still renders two passes. This diagnostic does not qualify
alpha cutouts, the portal mask, AO sampling or the full-scene frame budget.

The three emissive doorway bars use one mesh; particles retain three distinct
emitter poses. Run `node --test Apps/scripts/testNativeXrPortalDoorway.mjs`.
For GPU validation, load `Apps/scripts/diagnostics/portalDoorwayPixels.js`
after the portal script. On XS Max, all 12 offscreen RGBA8 images at 256x256
(three poses, two eyes, glow off/on) matched the original three-mesh geometry
byte for byte. Native draws fell from 3 to 1 without glow, 11 to 7 with it.
These are isolated doorway counts, not Quest frame-time measurements.

For the loading hitch, append `Apps/scripts/diagnostics/portalLightReceivers.js`
to the portal script. This non-AR replay checks all 135 light receivers in the
real Hill Valley GLB. On XS Max, building the include list before assigning it
reduced median CPU time per fill light from 8.02 to 0.106 ms (eight samples per
path, alternating order). This is a one-time lighting cost, not frame time.

**Opaque geometry replay (desk diagnostic, not a launcher option):** append
`Apps/scripts/diagnostics/portalOpaqueGeometryReplay.js` after the GT-VBAO
preludes. This retains the original Babylon pipelines and GPU buffers. Require
both `opaque-replay-pixels` reports to say `used:1,pass:true`: matching pixels
after falling back to ordinary draws is not a replay test. Each same-frame
render of an object renderer advances its scene UBO slot. Warm both eye/slot
pairs across frames before comparing; keying by eye alone tested a rebuild.
Require `opaque-replay-stereo:{"pass":true` too. On Quest, both full 728x806
depth/normal images matched pixel-for-pixel; 103,908 silhouette pixels
differed between eyes. In the stock renderer the tracked projections placed
the doorway about 139 texels apart horizontally (opposite lens-center offsets
of 0.174 in NDC plus eye separation). The measured depth centroids differed by
139.2 texels horizontally and less than 0.01 vertically in that pose.
For timing, set `__portalReplayTimingOnly=true` before loading the diagnostic;
sample the reporting TID's schedstat at `opaque-replay-marker` 0 through 5.
Off/on/off/on/off: 59.69/52.34/53.23/49.50/51.00 ms thread CPU per delivered
frame, 69/71/70/72/72 frames per six seconds. Earlier windows include warmup.
Do not use this static workload cache for arbitrary scene/material mutations.

**GT-VBAO normal cancellation.** After the cosine prelude, run
`Apps/scripts/diagnostics/webgpuPortalAoGeometryPixels.js` as a Playground
script (no XR/CTS required). Four coplanar texels with opposite normals
produced three binary16 NaNs (0x7e00) on Quest. The reducer now falls back to
the selected plane normal. Require all seven pixel fixtures, including negative
Z, majority, cutout, entirely missing/clipped and one-covered controls.
Empty or clipped taps skip normal sampling and position reconstruction. At a
fixed Quest pose, the median GPU duration of the two AO geometry reductions
was 1.26/0.86/1.27 ms (reference/skip/reference; 48 stereo frames each).
This isolates a shader optimization; evaluating the
reported moving-view flashes still requires the real scene.

For grazing angles, run `Apps/scripts/diagnostics/webgpuPortalAoGrazingAngles.js`
after the same prelude. The Quest produced 1,962 normalized sines above one in
65,536 grazing inputs, but **zero nonfinite angles even before** the domain fix.
The host arithmetic regression did yield NaN before clamping. Keep the fix for
portable WGSL; do not attribute the reported headset flashes to this probe.

**December 1 Quest AR preset.** Request 60 Hz when the AR session advertises it;
confirm the actual VrApi denominator (not just a resolved request). Passthrough
is compositor-owned; this does not select the physical camera sensor rate.
For placement, distinguish `auto-place:settled-hit-test` (hit matched to a
detected floor), `auto-place:bounded-floor-ray` (plane detection without a
hit-test grant), and `auto-place:tracked-reference-floor` (calibration only).
Both detected-floor routes locate the plane in the current frame; a cached
polygon is not evidence of a current pose. An empty room model must not fall
back to calibration. Android OpenXR does not yet query or report scene planes:
on this Quest 1 the scene-declared build advertised FB scene and entity query,
but not EXT plane detection. The physical timings below used calibration,
not a queried semantic floor.
VR is unchanged. Only the Quest 1 separate-eye preset raises contact strength
from 0.42 to 1.2 and filters 1520x1680 town color into each 1216x1344 eye.
AO geometry, kernel, output size, authored meshes and particles are unchanged.
Same-frame opaque road samples directly below the car darkened by 14/13% before
and 41/36% after (left/right); the road control and sky did not darken.
The fixed-pose curb crop had 33/35, 13/20, then 19/30 unstable pixels per
frame (medians, native/supersampled/native). Hiding the parking paint did not
eliminate the shimmer. Keep the paint. Full-layer supersampling cost 120 MiB
and delivered 8 fps; halving particles plus discarding three unused depth
attachments raised that control to 9. Color alone cost about 3.4 MiB.
Use `Apps/scripts/diagnostics/portalProjectionPixels.js` after the preset:
the filtered reference is an independent pure-color raster, not a nearest
sample or a tolerance. All 1,634,304 pixels per eye, 12 poses each, matched
in alpha with no unexpected black/white output. Forcing nearest failed.
Ordinary Release: first stereo 2.72 s, tracked-floor placement 4.04 s,
world attachment 5.39 s, 11.77 fps (minimum 7), 1581 stale/30 reports at
60 Hz. Both jambs in 200/200 fixed-pose display frames. This still needs
moving-head inspection and a faster first town frame.

A second cold start reached stereo in 2.81 s and again delivered 11.77 fps
(minimum 7, 1588 stale/30 reports). At the fixed pose, alternating
store/discard/discard/store for 80 timestamped frames (skip eight warmup)
gave 26.86 vs 25.06 ms median summed GPU time across the stereo geometry,
glow and original scene-color passes. First-to-last GPU span was 48.43 vs
47.22 ms. Only discard depth/stencil if the *next consumer* does not need
it; these pass names are diagnostic controls, not a production lifetime
policy. Aperture culling on the half-particle/discard stack removed 34 of
386 draws per stereo frame but stayed near 12 fps at this pose. Requalify
with both eyes moving before enabling that cull.

On Quest Vulkan, run `xr_multiview_pixels --msaa4 --split-at-upload` with
and without `--reverse-depth`.
It submits the near draw, uploads an unrelated texture, then loads the
attachments in a new pass for the far draw. Check the upload and both eye
images against independent passes; run the queued, unsplit upload control
as well. This tests Vulkan, not the WebGL OCULUS_multiview extension.

**Two-pass stereo AO:** the previous geometry-buffer baseline rendered 28
passes/frame but sampled left-eye geometry for right-eye AO. The geometry
component from Babylon.js #19262 restores the missing pass (29 passes).
The portal has no near-interaction targets. Disabling that feature and backporting
Babylon.js #19275 for far-pointer picking removes three empty depth clears
(26 passes, still 350 draws). Far selection and controller rendering remain enabled.
At this pose, geometry buffers received 1.39 million indices across the eyes
and the color passes received another 1.39 million. The opt-in shared pre-pass
reduced draws to 193, but median GPU time was still 69.8 ms vs 75.3 ms separate.
Add diagnostic prelude
`Apps/scripts/diagnostics/portalEyeGeometry.js` after the AO preludes and before
the scene. Require `portal-eye-geometry:pass:3:geometry0,ao0,geometry1,ao1`.

**Quest placement crash: single-target mesh draw (Nov 26).** The Nov 24 tombstone
(PID 27819, TID 27849, embedding ELF build ID
`d743a6213cf0435dd663f298a661eb24d1906cae`) faults inside Qualcomm's
graphics compiler during synchronous render-pipeline creation. The native call
retains a 1,020-byte serialized descriptor (libc++ string in frame 23),
render-pipeline ID (13, epoch 1), a 69-byte label, one color target, three
vertex bindings and reverse-depth comparison. The partial JSON includes a
12-byte vertex stride and location 0 as float32x3. No shader source or
physical select was logged by this PID. The later N-API teardown crash has a different PID.
On the same Quest, forcing the **shared pre-pass** gave these controls:

| Native renderer / JS | Placement and coverage | Instrumented calls returned |
| --- | --- | ---: |
| Installed `03c8116bd56ed2ad7a5630b379d0fe673ff1c64b` / installed | Desk placement | 26/26 |
| Recovered Nov 24 renderer / installed | Desk placement | 27/27 |
| Recovered renderer / archived Nov 24 Babylon and AO scripts | Two-minute warm-up; then off-frustum materials included | 28/28 |
| Same archived stack | Render marker, replay page select in an XR frame | 30/30 |
| Same archived stack | Same select with official right Touch GLB visible | 43/43 |
| Same archived stack | Babylon Touch v2 profile, pointer observers, gamepad press/release and page select | 46/46 |

All six runs reached post-placement frame submissions. The 108 compared scene
inputs, including the Hill Valley GLB and KTX textures, matched the archived
iOS build byte-for-byte. The visibility fragment
(`b0859a94`), geometry reduction (`47ca077a`), both R8 blurs (`8c799275`,
`84527396`) and surface combine (`7ecb0c0d`) returned in the archived
selection replay. The only matches for the surviving vertex layout, label
length and target count in the full Touch replay were the two windings of
`skel_controller_materials_controllerMTL` (PBR `29beac44` / `ab631d1b`,
RGBA8 + depth24plus-stencil8, 1 sample, cull none). Hill Valley's packed
meshes use snorm16x4 at location 0. Do not equate a replay sequence number
with the original wgpu registry ID, or call winding or three bindings causal:
both stock variants also compiled. These are finished-WGSL fingerprints, not
driver cache keys.

Candidate mitigation: run `node Apps/scripts/diagnostics/interleaveQuestTouch.mjs
INPUT.glb OUTPUT.glb` on the original Touch v2 left/right profile assets.
This interleaves just the Touch GLB (POSITION/NORMAL/TEXCOORD_0,
stride 32, offsets 0/12/24). On Quest this preserved both PBR hashes and all
23 accessors and two embedded images byte-for-byte per hand, with one binding instead
of three. Both controller modules passed Naga 30.0.2 and offline SPIR-V 1.3
validation for Vulkan 1.1. The fragment uses front-facing for two-sided
normals; do not merge the two windings. On the original embedding, all 46
instrumented pipelines returned after replaying the Touch input with the
interleaved model. That build also reported an unused external-video pipeline
validation error at startup; the #19233 backport removed it from the December 1 runs.
The regular geometry-buffer GT-VBAO run passed the doorway pixel
check (7,289 left / 7,573 right); a shared-prepass capture had zero in both.
These desk replays had no physical input source. Do not ship a global shader
change or disable AO on this evidence. A stereo capture also showed a doubled doorway
on the right despite passing the doorway-presence check. Keep that separate.

To capture an actual trigger without rebuilding, push
`Apps/scripts/diagnostics/portalPipelineReceipts.js` to
`/sdcard/Android/data/com.android.babylonnative.playground/files/`; insert its
`file:///sdcard/Android/data/com.android.babylonnative.playground/files/portalPipelineReceipts.js`
URL after the manual prelude in the explicit `gt-vbao` launch. Start
`adb logcat -T 1 -v threadtime -s BabylonNative libc DEBUG` **before** launch;
require `portal-pipeline:installed`, capture through placement, and pair
`begin`/`returned` by PID and ID. A returned pipeline alone is not validation
success; check WebGPU errors and subsequent submissions. Do not enable the
logger for performance runs. Patch 0011 remains necessary to bind the right eye.
With stock shared-prepass SSAO2
the main MRT contains color, normals and depth for both eyes, but the doorway
is missing from the display. The combine's saved scene color and AO are nonzero;
a constant-color marker in its final shader is also missing. Direct WebGPU commands,
per-eye clears and resizing did not restore it. For the fixed desk view, run
`node Apps/scripts/checkQuestPortalEyes.mjs CAPTURE.png` (requires FFmpeg).
Do not launch Factotum over a still-active Samples
session for the education check: Android can resume Factotum and advance the
tour while the display continues showing Samples. Test normal app handoff
separately from each app's isolated performance.

On Quest 1 the V8 sampler attributed 19.6 MB/25 s to the stereo projection clear
callback and 9.7 MB to its caller; separate timing runs used no sampler. Render-pass
and command-encoder methods belong on the receiver's prototype, not each instance.
Keep native pose storage independent per frame; materialize JS matrices only on access.
For 45-second texture/direct comparisons run Samples 111-114; read steady missed
refreshes and longest clean interval, not just headline FPS. See the
[raw and interactive device results](https://github.com/rebeckerspecialties/babylonnative-webxr-samples/blob/b812f88/qualification/quest-1/pacing.md);
the interactive measurements include the controller projection and FPS HUD. See the
[decoder import probe](../Core/GraphicsWgpu/Tests/AndroidDecoderImport.md) before
changing the production upload path. For iOS, ARKit currently grants immersive AR,
not the stereo VR presentation required by the Quest applications.

Quest 1, 960x1080 VP8, same 72 Hz layer test alternating texture and direct media twice:
copying 4,147,200 decoded bytes into a new JS ArrayBuffer for every texture frame gave
61.5/57.4 app FPS; lending the decoder front buffer synchronously gave 68.9/68.8.
The V8 render-thread collections longer than 1 ms fell from 257/266 per test to 9/5.
Direct media remained 71.1-71.5 FPS. Prefer the Android compositor Surface for
presentation: VP8 and hardware VP9 Profile 0 need no app pixel upload. Quest 1
did not decode the 10-bit Profile 2 control. Its actual decoder buffers lacked
Vulkan's external-format sampled-image bit. The WebGPU texture fallback still
converts YUV and writes a texture; do not expose the native span past the call.
Check real left/right pixels against the timed VP8 reference after changes.

Factotum uses a different V8 build (Intl, linked into its N-API library).
One opening-menu major collection took 47 ms; the JS wait was 46 ms and the
next headset reporting windows contained 12 stale frames. Other education
stalls occurred without a contemporaneous JS collection. A common 4-second
GC timer has not been established. A separate 307 ms major GC in the settled
menu blocked the waiting XR task for 300 ms; the headset then reported 29/60
FPS with 7.9 ms app GPU time. Never replace its V8 adapter with the one
from Samples when profiling; verify DT_NEEDED for the actual installed library.

Silent texture movies have a second requirement: MediaPlayer on Quest Android
does not advance a playback clock without an audio track or attached Surface.
Drive the independent texture decoder from monotonic playing time in that case
only. Preserve the MediaPlayer position for audio-bearing clips and direct
compositor surfaces. Samples cases 109/110 run a real, silent 24 fps stereo
remux at 72 Hz; verify actual left/right source content, not just currentTime.
