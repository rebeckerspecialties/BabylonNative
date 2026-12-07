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

    inline constexpr ProjectionExtent PreferredProjectionExtent(ProjectionExtent recommended, ProjectionExtent maximum, bool vulkan13)
    {
        constexpr ProjectionExtent supersampled{2560, 2560};
        if (vulkan13 && recommended.Width && recommended.Height &&
            recommended.Width <= supersampled.Width && recommended.Height <= supersampled.Height &&
            maximum.Width >= supersampled.Width && maximum.Height >= supersampled.Height)
        {
            return supersampled;
        }
        return recommended;
    }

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

    // Diagnostic override of the projection width, in pixels, for qualifying a direct-presentation
    // extent. The height follows the recommended aspect ratio. The result is either exactly the
    // width asked for or the unchanged recommendation: an unset, malformed or zero value, or one
    // whose width or height would exceed the runtime's limit, is not applied in part.
    inline ProjectionExtent DirectProjectionExtent(ProjectionExtent recommended, ProjectionExtent maximum, std::string_view width)
    {
        uint32_t pixels{};
        if (width.empty() || !recommended.Width || !recommended.Height) return recommended;
        const auto end = width.data() + width.size();
        const auto parsed = std::from_chars(width.data(), end, pixels);
        if (parsed.ec != std::errc{} || parsed.ptr != end || !pixels || pixels > maximum.Width) return recommended;
        const uint64_t height = std::max<uint64_t>(1, uint64_t{pixels} * recommended.Height / recommended.Width);
        if (height > maximum.Height) return recommended;
        return {pixels, static_cast<uint32_t>(height)};
    }
}
