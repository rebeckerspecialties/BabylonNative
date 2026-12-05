# Quest 1 interaction and shadow regression checks

The control is [unified Release workflow 47001437755](https://github.com/rebeckerspecialties/webapp/actions/runs/47001437755),
head `4cef3d5bb669948932f3debd578f36ab2e616ee5`. Portal, Samples and Factotum qualification artifact
IDs are 15670577688, 15670481628 and 15671435273, respectively. Driver tracing and CTS were off.
The workflow's native pin is `9a032f54ea54ea558e350a2b8cf19eee7c3b2180`, not the subsequent
optional frame-thread commit. The packaged temporal experiment is [fork PR 58](https://github.com/rebeckerspecialties/BabylonNative/pull/58).
Candidate timings below used local experiments against those binaries. They do not describe new CI APKs.

## Placement and Start Story

Use the same two eye slices, eye extent, display Hz, scene content, pose and foreground PID.
For portal, the desk replay invokes the real placement handler; it does not measure physical-trigger latency.
Frame-end gaps and one-second compositor FPS bins answer different questions. Do not use timewarp updates
of an old image as evidence of a new application frame.

| Quest portal, 2032x2245 per eye, 60 Hz, 4x town-color MSAA | Longest logged application gap in first 5 s | Minimum VrApi bin |
| --- | ---: | ---: |
| Hosted control, cold process | 2839 ms | 1 fps |
| Exact async pipeline warmup, hidden-material readiness and early stereo pass allocation | 509 ms | 5 fps |
| Same, additionally preparing real draw bindings in a 16x16 offscreen target | 425 ms | 5 fps |
| Early stereo passes plus conservative aperture culling, no offscreen draw warmup | 418 ms | 5 fps |
| Same, with offscreen draw warmup restored | 356 ms | 5 fps |
| All of the above plus one-tap temporal AO and guarded MSAA discard | 378 ms | 5 fps |

- Warm only exact device-owned shader/layout/attachment/sample-count descriptors. Fall back on a miss or unfinished async pipeline. Never change the identity contract of public WebGPU creation methods. Prewarm experiments are not production defaults.
- Offscreen preparation visited 135 meshes but took up to **376 ms in one pre-placement callback**. Moving a hitch before the trigger is not a comfort fix.
- The hosted 2839 ms placement gap contained 22 synchronous render-pipeline creates above 4 ms, totaling 1433 ms. None exceeded 4 ms inside the 356 ms warmed gap. Compilation explains a substantial part of the original stall, not the entire remainder.
- The combined run also had a 1453 ms frame in the **five seconds before** placement. Its private 16x16 binding target inherited its rig eye's postprocesses. With the boundary redrawn, control allocated left-eye histories 33 times at each of 4x4 and 609x673. Setting `useCameraPostProcesses = false` on **only this target** left one full-size pair per eye and avoided 200 MiB of cumulative allocations, not 200 MiB of resident memory. The longest offscreen callback fell from 377 to 123 ms and worst pre-trigger gap from 2016 to 1253 ms; the frame spanning placement went from 361 to 394 ms. The real RTT regression exercises `render(true)` without disabling ordinary eye effects.
- Aperture culling rejected a mesh only outside **both** eyes. Settled draws went from 338 to 272/frame, and recorder words from 9744 to 7901/frame; pass count stayed at 26. Steady FPS was still roughly 5-6 in this exterior view. Do not apply this experiment to captures, shadow cameras, spectators or untested geometry paths.
- Cost isolation, seconds 9-19 after placement: stock averaged 5.5 fps / 176.7 ms VrApi App time. With neutral horizon visibility and the same passes: 5.8 / 168.8 ms. Without 4x town-color MSAA: 6.9 / 131.9 ms. Compositor TW stayed 5.3 ms. Neither quality reduction is an accepted fix; neither explains the cold placement stall.
- The intermediate town color is 2540x2806 per eye at 4x MSAA, before resolving into the 2032x2245 projection. Scissoring the town-color draw to 29.7% of the target did not raise its minimum beyond 5 fps.
- The first 16 real town-color passes all resolved color and then stored the private MSAA color, depth and stencil, which the next eye cleared. A diagnostic discarding the three aspects while preserving the resolve measured **5 -> 6 fps minimum, 5.36 -> 6.23 mean**, with VrApi App **170.03 -> 136.34 ms** and compositor TW 5.32 -> 5.27 ms (22 one-second bins 9-31 s after placement; separate 10-bin comparison: 176.74 -> 138.49 ms). No display recording in either timing run. The guarded replay was scoped to the observed pass layout. **Do not ship a label match or infer last use from a clear at pass start:** an upload, observer, camera, later texture read, or intermediate unbind can change the lifetime. Production lowering needs a proved final use for each aspect; retain stores on uncertainty.
- Install both the geometry/depth and R8 hooks **before** the first postprocess allocation. An intentionally retained failed experiment reported 30 fps while the render loop logged exceptions and was no longer rendering the requested workload.

Run `node Apps/scripts/summarizeQuestTransition.mjs EPOCH_LOG` on the ordinary epoch-format log
with `XR-FRAME-GAP <start-ms> <duration-ms>` from the end-of-frame observer. The tool also accepts
an event substring and window length. Missing gap samples are reported as unknown, not a zero-ms pause.
The scorer assigns the full measured duration to every window it overlaps, using log receipt to approximate frame completion.
Use a separate, unrecorded run for throughput and verify the actual projection extent from the launch log.

Factotum's focused 30-second education windows, 2032x2245, 60 Hz, FFR 2:

| Qualification build | Worst bin | Mean fps | VrApi stale |
| --- | ---: | ---: | ---: |
| Hosted, first / repeat | 6 / 11 | 29.13 / 29.63 | 1092 / 1070 |
| Prewarm five exact Story pipelines | 18 | 29.63 | 1069 |
| Bounded shader syntax-tree reuse only | 11 | 29.80 | 1059 |
| Both | 15 | 29.80 | 1046 |
| Same unchanged hosted control after cold reboot and Guardian redraw | 25 | 29.97 | 1145 |

The parser candidate shares only immutable syntax, not preprocessor results, callbacks or bindings.
The combined run had 43 parse hits, 33 misses and five pipeline hits. The separate two-eye education test
observed advancing dates, 137 cubes, five rings and narration. Do not compare its later 5-second FPS window
with the cold transition above. The minimum improved in these runs; a durable FPS floor is not established.

**Event-aligned education control.** After Guardian recovery, four fresh installs of the same qualification package were run in control / candidate / candidate / control order. Only the exact-pipeline plus syntax prewarm varied; both had the same end-frame observer, recording to a fixed-size array and logging once. All runs reached education audio, stayed focused, and reported 34 C. Worst frame in the first five seconds: **723 / 443 / 395 / 748 ms**; p95: **59 / 56 / 55 / 65 ms**. Button handler: 9.4–9.8 ms; frame spanning the click: 39–42 ms. Minimum 1-second VrApi bins **4 / 9 / 11 / 27 fps** did not reliably order the four runs. The remaining freeze happens after the handler.

In separate 99 Hz process traces, the worst frame ran from 357 to 1091 ms after click (control, 733 ms), versus 378 to 845 ms (candidate, 467 ms). The render thread spent **717 / 459 ms** waiting in `FinishRenderingCurrentFrame` for the app, not in a GPU fence. Of 72 / 45 JS-thread CPU samples, **22 / 10** had a Qualcomm shader-compiler leaf. GC-related safepoint/job waits accounted for **16 / 29 ms**; they matter but do not explain the whole frame. The warmed build subsequently recorded two synchronous rgba8unorm/depth32float pipeline misses (43 and 44 ms) and four shader modules (18 ms combined) during the peak. These attribution runs are separate from the unprofiled timing comparison.

Comparing shader sources and layouts for the misses identified distinct UV2/two-sided PBR and instanced/alpha-tested Standard variants. Training on the descriptors actually used in education, rather than only those first created after clicking, increased the warm set from five to eight. This added 116,573 bytes of shader source. Two unprofiled runs at the same extent and refresh (36 C) had worst frames **283/284 ms**, p95 **54/54 ms**, and 1-second minima **14/14 fps**. A separate 99 Hz trace of a 309 ms frame had **0/30** JS samples in the Qualcomm compiler and about 20 ms of GC-related waiting; the render thread still waited 290 ms for application work. The remaining time cannot all be assigned to GC. Education advanced with narration, 14 cubes and four rings; changed pixel fractions were 1.25%/1.47% in the two eyes. These are diagnostic APK results; don't ship serialized device-specific pipelines or use a 30-second average to clear this regression.

In a separate replay, the actual mesh names using the seven post-click pipeline variants were `Avatar_Coffee`, `skillRing-avatarInstancer`, `visualizedDataContainerRing`, `avatarTrail`, `RING_LABEL`, `baseMesh-default` and `visualizedDataContainerLabel`. Four existed before playback. Preparing those four with disposable material probes in addition to the eight GPU variants gave worst frames **237/234 ms** at 36 C (vs 283/284 without), but click-crossing frames rose to **85/69 ms** and p95 to **58/59 ms**. Thirty-second minima were 20/22 fps vs 14/14; averages stayed near 30. Do not ship these probe clones: the three meshes created during playback (avatar trail, ring text and base cube) and the frame *containing* the click need separate treatment. [Reproducible app-frame gate](https://github.com/rebeckerspecialties/webapp/pull/1357).

## Blotches

A stationary image or a global difference statistic can miss a shadow moving across a stationary
surface. In the instrumented final combine, put AO in red and pre-AO scene luminance in green and blue.
Keep both the replay and the floor pose fixed across A/B, and yaw the virtual reference space by 2.5
degrees either side while recording the display. Register each eye independently with the green
channel. Score red changes only on registered surfaces moving 1-4 pixels, with a stable green residual;
retain separate curb, building and under-car results. This is a quality test, not an FPS run.

`Apps/Playground/Scripts/native_xr_portal_temporal_ao.js` is opt-in, after the cosine GT-VBAO prelude.
It stores visibility, depth and normal in per-eye half-float ping-pong targets at the existing AO
resolution and uses the existing vertical blur pass. At the tested eye extent, four 609x673 targets
cost about 12.5 MiB. Do not share history between eyes or advance it for a skipped draw.
At 2032x2245 the building median of moving-pair p95 changes (8-bit levels) fell from **5.46/5.76**
to **3.02/3.09** (left/right); worst curb p95 fell from **31.22/32.81** to **7.53/2.40**.
Median under-car occlusion stayed within 0.41 levels per eye. With discard and one-tap history
together, 22 moving pairs in each eye gave building 3.05/3.67
and worst curb 3.84/3.80. Both under-car controls remained present (170.93/177.88).
Four-tap history gave mixed results; the default experiment uses one tap. The values are not zero; neither physical comfort nor all head
positions can be qualified from this replay.

To catch slow blotching, the same scorer separately compares disjoint registered regions 500-750 ms apart, requiring stable pre-AO luminance. Using the green plane at t=1 s of the stock video as the common reference, 34 intervals/eye gave worst curb **34.08/32.50 -> 9.87/8.45** and building median p95 **7.37/7.59 -> 5.03/5.05**. The under-car control changed by at most 0.12 levels. With discard and history together (33 pairs/eye), worst curb was 11.30/10.83. These image differences include display capture and registration error; use the same reference for all comparisons.

After the boundary redraw, a further experiment tested previously rejected history against the surface plane at the actual history texel. In two alternating pairs (33 half-second intervals per eye per run), worst curb p95 was 17.23/16.88 and 12.62/11.69 with ordinary history; 12.82/13.89 and 14.40/11.65 with the plane test. Rejecting horizon hits within the estimated half-float depth error gave 9.48/13.93. Intersecting the requested subtexel ray with the sampled surface gave 16.49/16.40. Clamping reduced depth to a neighborhood-supported surface gave 12.02/15.78. None beat both controls in both eyes. Retain ordinary history; don't infer zero blotching or a faster shader from these tests.

```sh
python3 Apps/scripts/diagnostics/scorePortalMotion.py motion.mp4 same-desk-reference.png
node --test Apps/scripts/testPortalTemporalAo.mjs Apps/scripts/testPortalApertureCulling.mjs Apps/scripts/testQuestTransition.mjs
```

The scoring tool requires OpenCV and NumPy, checks for a real shadow and rejects recordings without
enough moving pairs. Its named regions are calibrated only for this replay.

## Waits and cadence

- Count waiting time **between a failed try-lock and acquisition**, not time spent holding the guard or total GPU wait. The opt-in CMake switch `BABYLON_NATIVE_PROFILE_WGPU_CONTEXT_LOCK` exposes cumulative `contextLockContended`, `contextLockWaitMs` and `contextLockMaxWaitMs` in NativeWebGPU backend stats. The counters are not in the hosted control.
- The separate physical-device evidence used process-scoped `simpleperf record -p PID -e cpu-clock -f 99 --trace-offcpu --call-graph fp`. Aggregate thread-ms are not critical-path wall time. Keep unidentified futexes, known conditions, and symbolized mutexes separate. In one 3-second placement capture, 6.05 thread-ms were attributable to named mutexes, including 4.07 ms in V8 page release; a 1.98-second wait was ART's idle heap task daemon. Neither explains the original multi-second stall.
- In the settled portal (PID 22416, three seconds), JS spent 2.065 seconds parked in its work dispatcher. The render thread waited in OpenXR EndFrame -> wgpu device poll -> Qualcomm vkWaitForFences -> sync_wait, up to 134.9 ms. Named mutex waits across the process totaled 0.297 thread-ms. The Quest projection-release wait is outside the Rust active-context guard; omitting it previously corrupted stereo. Do not attribute fence wait time to mutex contention.
- Retain actual sample IDs, terminal results, PID and focus. Wait profiles are not visual assertions. The two 43-second direct-media windows had zero missed predicted refreshes (24/72 and 30/60); sampled texture video had one and two, respectively. The four stereo still-image variants each had a 23-second clean window. A separate 33-second launcher window had nine missed callbacks, maximum 55.7 ms. Short polling or simply reaching a submitted-frame count does not qualify pacing.
- During launcher startup one JS-thread wait in V8 StackGuard::HandleInterrupts took 6.79 ms (17.91 aggregate named-mutex thread-ms across the process in that two-second capture). In a separate eight-second settled sample the JS thread had no identified mutex wait; its condition-variable waits totaled 6.49 seconds. That 33-second launcher run still missed two callbacks. Neither the JS event loop nor an isolated mutex sample establishes the cause of every miss.
- An aligned 33.013-second launcher window contained 2,366 callback intervals and five misses (max 27.86 ms). In the five corresponding 45-ms profiling windows the JS dispatcher was mostly asleep and no named JS mutex wait was sampled. One kernel memory-map wait was about 1.1 ms; that does not establish GC as the cause. Find per-process lock waits and unclassified futexes for all 73 raw layer-check IDs (3-54 and 100-120) in `build_quest_projection_measurements/transitions/wait-inventory.md`. Interactive checks that timed out without motion are flagged, not passed.
- [Fork PR 59](https://github.com/rebeckerspecialties/BabylonNative/pull/59) removes repeated type probes, vector construction and order-mutex acquisition for an unchanged single projection. Its [stripped Release APK](https://github.com/rebeckerspecialties/babylonnative-webxr-samples/actions/runs/47197651377), native `0053cc4a`, SHA-256 `a81db7adefa603dd6d98fa8a514f9da6b285bc9d7d949dffd128c4e0d5cb39b0`, passed stereo color/depth (25–28) and physical-display foreground/alpha checks (107–108). Earlier unstripped standalone builds are not timing controls.
- At 1216x1344 and FFR 2, normal logging: the 72 Hz launcher missed 11 refreshes / 17 stale in the 33 s control versus 2 / 5 and 2 / 4 in two candidate runs. Mixed-layer direct media remained variable (23 s each): at 24/72, misses 9 -> 4; at 30/60, 0 -> 3. In separate 33 s CPU profiles, JS samples containing shaped-layer classification went from 8/1681 to 0/1606. Candidate had 6 misses across four gaps; JS spent 31–38 ms of each surrounding 45 ms window waiting on a condition, with no identified sleeping JS mutex. Two samples in GC across the entire steady interval do not explain the four gaps. Do not read inclusive sample counts as exact binding-call counts.
- Run raw stereo/depth variants (25-28 and 51-54) in an ordinary projection session. All eight passed; per-case waits for 26, 28, 52 and 54 were also captured in that configuration. Combining them with space warp in one session returned a 304x336 motion depth extent versus 1216x1344 projection color, invalidating four checks' equal-size assumption. Keep that combination separate from the four passing dedicated warp cases (100, 102-104) and the standalone passthrough check (119).
- Space-warp Input Selection held 35.9 fps at two shapes and fell to 29.7 at three. This was its own reported benchmark, not the ordinary 72 Hz test or a stationary menu interval.
- The head-sweep checks require real tracked head motion of 15 degrees; selection needs a real input edge. Never turn a stationary timeout into a pass. Check visible education content independently in each eye and require the original shadow and callback responsiveness with a moving controller before promoting a candidate.
