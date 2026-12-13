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

    // Do not introduce an extra pipelined wait frame at OpenXR projection release:
    // queuing a frame adds unacceptable input-to-photon latency, and draining synchronously
    // collapses frame rate on heavy scenes. Instead, apps dynamically schedule GPU effects
    // within the frame budget so submissions finish well before the compositor fence timeout.
    inline ProjectionReleaseWaitMode SelectProjectionReleaseWaitMode(bool /*immersiveAr*/, std::string_view /*deviceProduct*/) noexcept
    {
        return ProjectionReleaseWaitMode::None;
    }
}
