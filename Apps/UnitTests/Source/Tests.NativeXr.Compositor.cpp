#include "../../../Dependencies/xr/Source/ARKit/CompositorCoordinates.h"
#include "../../../Dependencies/xr/Source/OpenXR/MediaSurfaceLayout.h"
#include "../../../Plugins/NativeXr/Source/SingleProjectionOrder.h"
#include "../../../Plugins/NativeXr/Source/InFlightFrameReferences.h"
#include "../../../Plugins/NativeXr/Source/ProjectionReleasePolicy.h"

#include <gtest/gtest.h>
#include <stdexcept>
#include <vector>

TEST(NativeXrCompositor, LimitsAndroidSurfaceInversionToConfirmedRuntime)
{
    EXPECT_TRUE(xr::NeedsMediaSurfaceVerticalFlip("Pico XRRuntime()", "sparrow", "1786140970"));
    EXPECT_FALSE(xr::NeedsMediaSurfaceVerticalFlip("Pico XRRuntime()", "sparrow", ""));
    EXPECT_FALSE(xr::NeedsMediaSurfaceVerticalFlip("Pico XRRuntime()", "sparrow", "1786140971"));
    EXPECT_FALSE(xr::NeedsMediaSurfaceVerticalFlip("Oculus", "sparrow", "1786140970"));
    EXPECT_FALSE(xr::NeedsMediaSurfaceVerticalFlip("Pico XRRuntime()", "other", "1786140970"));
}

TEST(NativeXrCompositor, RecursiveRequestsReuseReferencesOnlyWhileInFlight)
{
    Babylon::Plugins::InFlightFrameReferences<int> cache;
    unsigned created{};
    const auto request = [&](int id) {
        return cache.Acquire([&](int held) { return held == id; },
            [&] { ++created; return std::make_shared<int>(id); });
    };
    auto current = request(1);
    const std::weak_ptr<int> lifetime{current};
    for (int frame = 0; frame < 72; ++frame)
    {
        auto next = request(1);
        EXPECT_EQ(current, next);
        current = std::move(next);
    }
    EXPECT_EQ(created, 1u);
    current.reset();
    EXPECT_TRUE(lifetime.expired());
    EXPECT_EQ(*request(1), 1);
    EXPECT_EQ(created, 2u);
}

TEST(NativeXrCompositor, DistinctCallbacksRemainIndependentlyOwnedAndFailedRequestsDoNotReplaceThem)
{
    Babylon::Plugins::InFlightFrameReferences<int> cache;
    const auto request = [&](int id) {
        return cache.Acquire([&](int held) { return held == id; },
            [&] { return std::make_shared<int>(id); });
    };
    auto first = request(1);
    auto second = request(2);
    EXPECT_THROW(cache.Acquire([](int) { return false; },
        []() -> std::shared_ptr<int> { throw std::bad_alloc{}; }), std::bad_alloc);
    EXPECT_EQ(second, request(2));
    EXPECT_EQ(*first, 1);
    EXPECT_EQ(*second, 2);
    second.reset();
    EXPECT_EQ(*first, 1);
}

TEST(NativeXrCompositor, KeepsProjectionOrderUntilAlphaOrLayerMembershipChanges)
{
    Babylon::Plugins::SingleProjectionOrder order;
    std::vector<bool> written;
    const auto submit = [&](bool blend) { written.push_back(blend); };
    order.Publish(false, submit);
    for (int i = 0; i < 72; ++i) order.Publish(false, submit);
    order.Publish(true, submit);
    order.Publish(false, submit);
    order.Invalidate();
    order.Publish(false, submit);
    EXPECT_EQ(written, (std::vector<bool>{false, true, false, false}));
}

TEST(NativeXrCompositor, RetriesProjectionOrderAfterSubmissionFails)
{
    Babylon::Plugins::SingleProjectionOrder order;
    EXPECT_THROW(order.Publish(true, [](bool) { throw std::runtime_error{"test"}; }), std::runtime_error);
    bool written{};
    order.Publish(true, [&](bool blend) { written = blend; });
    EXPECT_TRUE(written);
}

TEST(NativeXrCompositor, MapsTopAndBottomToTheCorrespondingTextureRows)
{
    EXPECT_FLOAT_EQ(xr::CompositorTextureV(1.0f), 0.0f);
    EXPECT_FLOAT_EQ(xr::CompositorTextureV(-1.0f), 1.0f);
    EXPECT_FLOAT_EQ(xr::CompositorTextureV(0.0f), 0.5f);
}

TEST(NativeXrCompositor, PreservesProjectedDisplayPositionsOnBothSidesOfCenter)
{
    for (const float height : {720.0f, 1125.0f, 2436.0f})
    {
        for (const float fraction : {0.0f, 0.125f, 0.25f, 0.5f, 0.75f, 0.875f, 1.0f})
        {
            const float projectedY = height * fraction;
            const float clipY = 1.0f - 2.0f * projectedY / height;
            EXPECT_FLOAT_EQ(xr::CompositorTextureV(clipY) * height, projectedY);
        }
    }
}

TEST(NativeXrCompositor, SelectsZeroLatencyPreWaitFramePacingAndReleaseBarrierForMonterey)
{
    using Mode = Babylon::Plugins::ProjectionReleaseWaitMode;
    EXPECT_EQ(Babylon::Plugins::SelectProjectionReleaseWaitMode(true, "monterey"), Mode::PreWaitFrame);
    EXPECT_EQ(Babylon::Plugins::SelectProjectionReleaseWaitMode(false, "monterey"), Mode::PreWaitFrame);
    EXPECT_EQ(Babylon::Plugins::SelectProjectionReleaseWaitMode(true, "sparrow"), Mode::None);
    EXPECT_EQ(Babylon::Plugins::SelectProjectionReleaseWaitMode(true, ""), Mode::None);
    EXPECT_EQ(Babylon::Plugins::SelectProjectionReleaseWaitMode(false, "sparrow"), Mode::None);

    EXPECT_TRUE(Babylon::Plugins::SelectEmitReleaseBarrier(true, "monterey"));
    EXPECT_TRUE(Babylon::Plugins::SelectEmitReleaseBarrier(false, "monterey"));
    EXPECT_TRUE(Babylon::Plugins::SelectEmitReleaseBarrier(true, "sparrow"));
    EXPECT_FALSE(Babylon::Plugins::SelectEmitReleaseBarrier(false, "sparrow"));
}
