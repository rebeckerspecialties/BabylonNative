# Quest performance controls

Use a fresh native build directory for each `BABYLON_NATIVE_WGPU_EXPERIMENT`.
The default is `baseline`; `stack` enables the three backports below. These
controls are independent of GraphicsWgpu frame admission and the JS recorder.

| Value | Upstream implementation | v30 differences |
| --- | --- | --- |
| `trackers` | [#10862](https://github.com/gfx-rs/wgpu/pull/10862), 81ad4d1da | No ray-tracing pass or pipeline tracker in 30.0.1. Release the tracker after retirement and retain the ownership-bit reset. |
| `trim` | [#10880](https://github.com/gfx-rs/wgpu/pull/10880), 6a55ed787 | Use the upstream default window of 64 resets without changing v30's public backend options. Keep the Vulkan 1.0 maintenance extension path. |
| `barriers` | [#10319](https://github.com/gfx-rs/wgpu/pull/10319), 2edafa524 | v30 has no PendingWrites clear-buffer method. Repeated writes to one destination still get an inline write-after-write barrier when required. |

Compare physical APKs at the same education date, XR resolution and refresh,
with CTS disabled. Establish recorder off/on with one baseline APK first.
Record APK hash, elapsed time, VrApi FPS and stale frames per interval;
compare CPU and memory separately from frame delivery. A compile check or a
lower allocation count is not a measured frame-rate gain.
