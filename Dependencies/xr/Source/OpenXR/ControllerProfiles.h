#pragma once

#include <array>

namespace xr
{
    struct ControllerProfile
    {
        const char* Path;
        const char* WebXrId;
        bool Enabled;
    };

    constexpr auto GetControllerProfiles(bool openXr11, bool pico, bool picoUltra)
    {
        return std::array{
            ControllerProfile{"/interaction_profiles/oculus/touch_controller", "oculus-touch-v2", true},
            ControllerProfile{"/interaction_profiles/bytedance/pico4_controller", "pico-4", openXr11 || pico},
            ControllerProfile{"/interaction_profiles/bytedance/pico_ultra_controller_bd", "pico-4u", picoUltra},
            // Older PICO SDKs used this path under XR_BD_controller_interaction.
            ControllerProfile{"/interaction_profiles/bytedance/pico4s_controller", "pico-4u", pico},
        };
    }
}
