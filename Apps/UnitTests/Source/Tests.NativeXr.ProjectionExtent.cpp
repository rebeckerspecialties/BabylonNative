#include "../../../Dependencies/xr/Source/OpenXR/ProjectionExtent.h"
#include "../../../Dependencies/xr/Source/OpenXR/QualificationEyeSize.h"
#include <gtest/gtest.h>
#include <limits>

TEST(NativeXrProjectionExtent, QualificationScalesOnlyTheCompositorExtent)
{
    const xr::ProjectionExtent base{1216, 1344}, maximum{4096, 4096};
    EXPECT_EQ(xr::QualificationEyeSize(base, maximum, "").Width, base.Width);
    const auto qualified = xr::QualificationEyeSize(base, maximum, "2048");
    EXPECT_EQ(qualified.Width, 2048u);
    EXPECT_EQ(qualified.Height, 2263u);
    EXPECT_EQ(xr::QualificationEyeSize(base, {4096, 1344}, "2048").Width, base.Width);
    for (const auto invalid : {"0", "-1", "2x", "9999999999999"})
    {
        EXPECT_THROW(xr::QualificationEyeSize(base, maximum, invalid), std::invalid_argument);
    }
}

TEST(NativeXrProjectionExtent, PreservesAspectWhenEitherLimitBinds)
{
    const xr::ProjectionExtent base{1216, 1344};
    const auto widthLimited = xr::ScaleProjectionExtent(base, {2048, 4096}, 2.0);
    EXPECT_EQ(widthLimited.Width, 2048u);
    EXPECT_EQ(widthLimited.Height, 2263u);
    const auto heightLimited = xr::ScaleProjectionExtent(base, {4096, 672}, 2.0);
    EXPECT_EQ(heightLimited.Width, 608u);
    EXPECT_EQ(heightLimited.Height, 672u);
}

TEST(NativeXrProjectionExtent, ClampsBeforeNarrowing)
{
    const auto large = xr::ScaleProjectionExtent({4096, 2048}, {8192, 8192}, std::numeric_limits<double>::max());
    EXPECT_EQ(large.Width, 8192u);
    EXPECT_EQ(large.Height, 4096u);
    const auto small = xr::ScaleProjectionExtent({4, 2}, {32, 32}, 0.01);
    EXPECT_EQ(small.Width, 1u);
    EXPECT_EQ(small.Height, 1u);
    EXPECT_THROW(xr::ScaleProjectionExtent({0, 1}, {32, 32}, 1.0), std::invalid_argument);
    EXPECT_THROW(xr::ScaleProjectionExtent({1, 1}, {32, 32}, std::numeric_limits<double>::infinity()), std::invalid_argument);
}
