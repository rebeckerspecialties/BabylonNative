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
    };

    // Quest 1 (monterey) runs Oculus VrRuntimeClient's FenceChecker with a hard 100 ms
    // timeout at xrEndFrame. Heavy immersive-ar frames (e.g. close-up full-screen AR portal)
    // can exceed 100 ms in flight when multiple frames queue up or a single close-up frame
    // takes > 100 ms, causing FenceChecker to time out, reset the fence, and present
    // unfinished tiles. AdaptivePaced keeps normal frames 1-in-flight pipelined (preserving
    // CPU/GPU overlap and >= 15 fps) while measuring the real previous-frame completion window
    // and draining the current frame before xrEndFrame whenever GPU work approaches 100 ms.
    // VR sessions and other headsets remain fully pipelined with no extra waits.
    inline ProjectionReleaseWaitMode SelectProjectionReleaseWaitMode(bool immersiveAr, std::string_view deviceProduct) noexcept
    {
        return (immersiveAr && deviceProduct == "monterey")
                   ? ProjectionReleaseWaitMode::AdaptivePaced
                   : ProjectionReleaseWaitMode::None;
    }
}
