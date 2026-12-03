#include "../../../Dependencies/xr/Source/ARKit/CompositorCoordinates.h"
#include "../../../Plugins/NativeXr/Source/SingleProjectionOrder.h"

#include <gtest/gtest.h>
#include <stdexcept>
#include <vector>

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
