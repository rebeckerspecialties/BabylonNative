#include "../../../Dependencies/xr/Source/Shared/XRHelpers.h"
#include <gtest/gtest.h>

namespace
{
    using Plane = xr::System::Session::Frame::Plane;
    constexpr auto XYZ = xr::PolygonFormat::XYZ;
    const std::vector<float> Floor{0, 0, 0, 2, 0, 0, 0, 0, 2};
}

TEST(NativeXrPlaneUpdates, ClassificationOnlyChangesAreReportedWithoutReplacingThePolygon)
{
    Plane plane;
    auto vertices = Floor;
    ASSERT_TRUE(xr::UpdateTrackedPlane(plane, {}, vertices, XYZ, false));
    const auto* polygon = plane.Polygon.data();
    vertices = Floor;
    for (const bool reclassified : {false, true, false, true}) // unchanged, acquire floor label, unchanged, lose label
    {
        EXPECT_EQ(xr::UpdateTrackedPlane(plane, {}, vertices, XYZ, reclassified), reclassified);
        EXPECT_EQ(plane.Polygon.data(), polygon);
        EXPECT_EQ(vertices, Floor);
    }
}

TEST(NativeXrPlaneUpdates, ExistingPoseChangeNotificationsKeepTheirTolerance)
{
    Plane plane;
    auto vertices = Floor;
    ASSERT_TRUE(xr::UpdateTrackedPlane(plane, {}, vertices, XYZ, true));
    vertices = Floor;
    auto pose = plane.Center;
    pose.Position.Y = 0.001f;
    EXPECT_FALSE(xr::UpdateTrackedPlane(plane, pose, vertices, XYZ, false));
    pose.Position.Y = 0.03f;
    ASSERT_TRUE(xr::UpdateTrackedPlane(plane, pose, vertices, XYZ, false));
    EXPECT_FLOAT_EQ(plane.Center.Position.Y, pose.Position.Y);
    pose.Orientation = {0, 1, 0, 0};
    EXPECT_TRUE(xr::UpdateTrackedPlane(plane, pose, vertices, XYZ, false));
    EXPECT_FLOAT_EQ(plane.Center.Orientation.Y, 1.f);
    EXPECT_FALSE(xr::UpdateTrackedPlane(plane, pose, vertices, XYZ, false));
}

TEST(NativeXrPlaneUpdates, GeometryAndClassificationCanChangeTogether)
{
    Plane plane;
    auto vertices = Floor;
    ASSERT_TRUE(xr::UpdateTrackedPlane(plane, {}, vertices, XYZ, false));
    vertices = Floor;
    vertices[0] = 0.015f;
    EXPECT_FALSE(xr::UpdateTrackedPlane(plane, {}, vertices, XYZ, false));
    EXPECT_EQ(plane.Polygon, Floor);
    vertices[0] = 0.03f;
    ASSERT_TRUE(xr::UpdateTrackedPlane(plane, {}, vertices, XYZ, true));
    EXPECT_FLOAT_EQ(plane.Polygon[0], 0.03f);
    EXPECT_EQ(plane.PolygonSize, 3u);
}

TEST(NativeXrPlaneUpdates, PublishesFirstEmptyBoundaryThenHandlesXZGrowthAndRemoval)
{
    Plane plane;
    std::vector<float> vertices;
    const auto format = xr::PolygonFormat::XZ;
    EXPECT_TRUE(xr::UpdateTrackedPlane(plane, {}, vertices, format, true));
    EXPECT_FALSE(xr::UpdateTrackedPlane(plane, {}, vertices, format, false));
    vertices = {0, 0, 2, 0, 0, 2};
    EXPECT_TRUE(xr::UpdateTrackedPlane(plane, {}, vertices, format, false));
    EXPECT_EQ(plane.PolygonSize, 3u);
    vertices.clear();
    EXPECT_TRUE(xr::UpdateTrackedPlane(plane, {}, vertices, format, false));
    EXPECT_EQ(plane.PolygonSize, 0u);
}
