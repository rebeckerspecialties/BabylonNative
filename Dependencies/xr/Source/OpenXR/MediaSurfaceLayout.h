#pragma once

#include <string_view>

namespace xr
{
    constexpr bool NeedsMediaSurfaceVerticalFlip(std::string_view runtime, std::string_view device, std::string_view build)
    {
        // This Pico runtime samples Android Surface rows bottom-up. App-owned Vulkan images are unaffected.
        return runtime == "Pico XRRuntime()" && device == "sparrow" && build == "1786140970";
    }
}
