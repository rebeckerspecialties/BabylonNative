#include "../../../Dependencies/xr/Source/OpenXR/ControllerProfiles.h"
#include <gtest/gtest.h>

TEST(NativeXrControllerProfiles, PreservesTouchOnAnOpenXr10Runtime)
{
    const auto profiles = xr::GetControllerProfiles(false, false, false);
    EXPECT_STREQ(profiles[0].WebXrId, "oculus-touch-v2");
    EXPECT_TRUE(profiles[0].Enabled);
    EXPECT_FALSE(profiles[1].Enabled);
    EXPECT_FALSE(profiles[2].Enabled);
    EXPECT_FALSE(profiles[3].Enabled);
}

TEST(NativeXrControllerProfiles, UsesCoreAndAdvertisedPicoProfiles)
{
    const auto core = xr::GetControllerProfiles(true, false, false);
    EXPECT_STREQ(core[1].Path, "/interaction_profiles/bytedance/pico4_controller");
    EXPECT_STREQ(core[1].WebXrId, "pico-4");
    EXPECT_TRUE(core[1].Enabled);
    EXPECT_FALSE(core[2].Enabled);
    EXPECT_FALSE(core[3].Enabled);

    const auto supported = xr::GetControllerProfiles(false, true, true);
    EXPECT_TRUE(supported[1].Enabled);
    EXPECT_TRUE(supported[2].Enabled);
    EXPECT_TRUE(supported[3].Enabled);
    EXPECT_STREQ(supported[2].Path, "/interaction_profiles/bytedance/pico_ultra_controller_bd");
    EXPECT_STREQ(supported[2].WebXrId, "pico-4u");
    EXPECT_STREQ(supported[3].Path, "/interaction_profiles/bytedance/pico4s_controller");
    EXPECT_STREQ(supported[3].WebXrId, "pico-4u");
}
