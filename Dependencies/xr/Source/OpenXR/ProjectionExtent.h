#pragma once

#include <algorithm>
#include <charconv>
#include <cmath>
#include <cstdint>
#include <stdexcept>
#include <string_view>

namespace xr
{
    struct ProjectionExtent
    {
        uint32_t Width;
        uint32_t Height;
    };

    inline ProjectionExtent ScaleProjectionExtent(ProjectionExtent recommended, ProjectionExtent maximum, double requested)
    {
        if (!recommended.Width || !recommended.Height || !maximum.Width || !maximum.Height ||
            !std::isfinite(requested) || requested <= 0.0)
        {
            throw std::invalid_argument{"Invalid XR projection extent or scale"};
        }
        const double scale = std::min({requested, double(maximum.Width) / recommended.Width, double(maximum.Height) / recommended.Height});
        const auto dimension = [scale](uint32_t value, uint32_t limit) {
            return static_cast<uint32_t>(std::clamp(std::floor(value * scale), 1.0, double(limit)));
        };
        return {dimension(recommended.Width, maximum.Width), dimension(recommended.Height, maximum.Height)};
    }
    // Unset or invalid qualification overrides leave the runtime recommendation intact.
    inline ProjectionExtent DirectProjectionExtent(ProjectionExtent recommended, ProjectionExtent maximum, std::string_view width)
    {
        uint32_t pixels{};
        if (width.empty() || !recommended.Width) return recommended;
        const auto end = width.data() + width.size();
        const auto parsed = std::from_chars(width.data(), end, pixels);
        if (parsed.ec != std::errc{} || parsed.ptr != end || !pixels || pixels > maximum.Width) return recommended;
        return ScaleProjectionExtent(recommended, maximum, double(pixels) / recommended.Width);
    }
}
