#pragma once

#include <cstdint>
#include <string_view>

namespace xr
{
    constexpr bool NeedsMediaSurfaceVerticalFlip(std::string_view runtime, uint16_t major, uint16_t minor, uint32_t patch)
    {
        // This Pico runtime samples Android Surface rows bottom-up. App-owned Vulkan images are unaffected.
        return runtime == "Pico XRRuntime()" && major == 118 && minor == 51072 && patch == 0;
    }
}
