#pragma once

#include "ProjectionExtent.h"
#include <charconv>
#include <string_view>

namespace xr
{
    inline ProjectionExtent QualificationEyeSize(ProjectionExtent recommended, ProjectionExtent maximum, std::string_view value)
    {
        if (value.empty()) return recommended;
        uint32_t width{};
        const auto end = value.data() + value.size();
        const auto parsed = std::from_chars(value.data(), end, width);
        if (parsed.ec != std::errc{} || parsed.ptr != end || !width)
        {
            throw std::invalid_argument{"Expected a positive decimal compositor width for debug.babylon.xr_test_width"};
        }
        return ScaleProjectionExtent(recommended, maximum, static_cast<double>(width) / recommended.Width);
    }
}
