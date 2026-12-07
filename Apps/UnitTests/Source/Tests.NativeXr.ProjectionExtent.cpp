#include "../../../Dependencies/xr/Source/OpenXR/ProjectionExtent.h"
#include <gtest/gtest.h>
#include <algorithm>
#include <cstdint>
#include <limits>
#include <string>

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

TEST(NativeXrProjectionExtent, SupersamplesOnlyWhenBothDimensionsAndLimitsPermit)
{
    const auto supersampled = xr::PreferredProjectionExtent({2160, 2160}, {4096, 4096}, true);
    EXPECT_EQ(supersampled.Width, 2560u);
    EXPECT_EQ(supersampled.Height, 2560u);

    const auto wide = xr::PreferredProjectionExtent({2732, 2200}, {4096, 4096}, true);
    EXPECT_EQ(wide.Width, 2732u);
    EXPECT_EQ(wide.Height, 2200u);

    const auto tall = xr::PreferredProjectionExtent({2368, 2700}, {4096, 4096}, true);
    EXPECT_EQ(tall.Width, 2368u);
    EXPECT_EQ(tall.Height, 2700u);

    const auto limited = xr::PreferredProjectionExtent({1920, 2160}, {2400, 4096}, true);
    EXPECT_EQ(limited.Width, 1920u);
    EXPECT_EQ(limited.Height, 2160u);

    const auto legacy = xr::PreferredProjectionExtent({1216, 1344}, {4096, 4096}, false);
    EXPECT_EQ(legacy.Width, 1216u);
    EXPECT_EQ(legacy.Height, 1344u);
}

namespace
{
    constexpr xr::ProjectionExtent Recommended{1216, 1344};
    constexpr xr::ProjectionExtent Limit{4096, 4096};

    void ExpectExtent(xr::ProjectionExtent actual, xr::ProjectionExtent expected, const char* width)
    {
        EXPECT_EQ(actual.Width, expected.Width) << "override \"" << width << "\"";
        EXPECT_EQ(actual.Height, expected.Height) << "override \"" << width << "\"";
    }
}

TEST(ProjectionExtentQualification, DirectWidthPreservesAspectAndRejectsInvalidOverrides)
{
    for (const char* invalid : {"", "0", "-1", "+2006", "2006px", "0x7d6", "2006.5", " 2006", "2006 ", "2006\n", "4097", "4294967296"})
    {
        ExpectExtent(xr::DirectProjectionExtent(Recommended, Limit, invalid), Recommended, invalid);
    }
    ExpectExtent(xr::DirectProjectionExtent(Recommended, Limit, "2006"), {2006, 2217}, "2006");
    // Decimal only: a leading zero is not an octal prefix.
    ExpectExtent(xr::DirectProjectionExtent(Recommended, Limit, "02006"), {2006, 2217}, "02006");
    ExpectExtent(xr::DirectProjectionExtent(Recommended, Limit, "608"), {608, 672}, "608");
    ExpectExtent(xr::DirectProjectionExtent(Recommended, Limit, "1"), {1, 1}, "1");
    ExpectExtent(xr::DirectProjectionExtent(Recommended, Limit, "4096"), Recommended, "4096");
}

TEST(ProjectionExtentQualification, DirectWidthIsExactOrNotAppliedAtAll)
{
    // The width asked for is the width created, for every value the runtime allows.
    for (uint32_t width = 1; width <= 3705; ++width)
    {
        const auto text = std::to_string(width);
        const auto extent = xr::DirectProjectionExtent(Recommended, Limit, text);
        ASSERT_EQ(extent.Width, width);
        ASSERT_EQ(extent.Height, std::max<uint32_t>(1, static_cast<uint32_t>(uint64_t{width} * Recommended.Height / Recommended.Width)));
        ASSERT_LE(extent.Height, Limit.Height);
    }
    // 3706 wide needs 4096.1 rows: one more than the runtime allows. Do not shrink the request
    // to fit, and do not keep the width with a clamped height.
    ExpectExtent(xr::DirectProjectionExtent(Recommended, Limit, "3707"), Recommended, "3707");
    ExpectExtent(xr::DirectProjectionExtent(Recommended, {4096, 2000}, "2006"), Recommended, "2006");
    ExpectExtent(xr::DirectProjectionExtent(Recommended, {4096, 2217}, "2006"), {2006, 2217}, "2006");
}

TEST(ProjectionExtentQualification, UnsetOrDegenerateInputsKeepTheRecommendation)
{
    ExpectExtent(xr::DirectProjectionExtent(Recommended, Limit, {}), Recommended, "(unset)");
    ExpectExtent(xr::DirectProjectionExtent(Recommended, Limit, "1216"), Recommended, "1216");
    ExpectExtent(xr::DirectProjectionExtent(Limit, Limit, "4096"), Limit, "4096");
    // A runtime that reports nothing usable must not turn the override into an exception.
    for (const auto degenerate : {xr::ProjectionExtent{0, 1344}, xr::ProjectionExtent{1216, 0}, xr::ProjectionExtent{0, 0}})
    {
        xr::ProjectionExtent result{};
        EXPECT_NO_THROW(result = xr::DirectProjectionExtent(degenerate, Limit, "2006"));
        ExpectExtent(result, degenerate, "2006");
        EXPECT_NO_THROW(result = xr::DirectProjectionExtent(Recommended, degenerate, "600"));
        ExpectExtent(result, Recommended, "600");
    }
}
