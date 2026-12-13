#pragma once

#include <cstdint>
#include <string_view>

namespace Babylon::Plugins
{
    enum class ProjectionReleaseWaitMode : uint32_t
    {
        None = 0,
        WaitCurrent = 1,
        AdaptivePaced = 2,
        PreWaitFrame = 3,
    };

    // Quest 1 (monterey) runs Oculus VrRuntimeClient's FenceChecker with a hard 100 ms
    // timeout from xrEndFrame. Unbounded 2-frame Vulkan queue depth lets two heavy frames
    // (~60-75 ms each) overlap past 100 ms, tripping FenceChecker and presenting unfinished
    // flickering tiles. PreWaitFrame waits on frame N-1's submission BEFORE xrWaitFrame
    // (before sampling pose N), capping GPU queue depth at 1 with zero added input-to-photon
    // latency and zero EndFrame stall. Light 72 Hz frames already finish before the next
    // VSync, so PreWaitFrame is a zero-cost wait there too.
    inline ProjectionReleaseWaitMode SelectProjectionReleaseWaitMode(bool /*immersiveAr*/, std::string_view deviceProduct) noexcept
    {
        return deviceProduct == "monterey"
                   ? ProjectionReleaseWaitMode::PreWaitFrame
                   : ProjectionReleaseWaitMode::None;
    }

    // Emit the GPU-side Vulkan color-attachment write-flush barrier before xrReleaseSwapchainImage
    // for all immersive-ar sessions and for Adreno 540 (monterey) VR sessions so late-drawn
    // MSAA-resolved tiles (such as tracked controllers and lasers) flush from GMEM cleanly.
    inline bool SelectEmitReleaseBarrier(bool immersiveAr, std::string_view deviceProduct) noexcept
    {
        return immersiveAr || deviceProduct == "monterey";
    }
}
