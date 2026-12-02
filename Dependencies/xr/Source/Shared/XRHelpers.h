#pragma once
#include <XR.h>
#include <algorithm>
#include <cmath>

namespace xr
{
    inline bool UpdateTrackedPlane(System::Session::Frame::Plane& plane, const Pose& center, std::vector<float>& polygon,
        PolygonFormat format, bool classificationChanged)
    {
        const auto withinTolerance = [](float a, float b) { return std::abs(a - b) <= 0.02f; };
        const Pose& old = plane.Center;
        const bool samePose = withinTolerance(old.Position.X, center.Position.X) && withinTolerance(old.Position.Y, center.Position.Y) &&
            withinTolerance(old.Position.Z, center.Position.Z) && withinTolerance(old.Orientation.X, center.Orientation.X) &&
            withinTolerance(old.Orientation.Y, center.Orientation.Y) && withinTolerance(old.Orientation.Z, center.Orientation.Z) &&
            withinTolerance(old.Orientation.W, center.Orientation.W);
        if (samePose && plane.PolygonFormat == format &&
            std::equal(plane.Polygon.begin(), plane.Polygon.end(), polygon.begin(), polygon.end(), withinTolerance))
        {
            // A new floor label still needs a plane update, even if the boundary did not move.
            return classificationChanged;
        }
        plane.Center = center;
        plane.Polygon.swap(polygon);
        plane.PolygonFormat = format;
        plane.PolygonSize = plane.Polygon.size() / (format == PolygonFormat::XZ ? 2 : 3);
        return true;
    }
}
