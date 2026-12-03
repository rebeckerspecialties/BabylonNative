#pragma once

#include <optional>

namespace Babylon::Plugins
{
    // Only the projection's alpha flag is part of a projection-only order.
    // Pose, image index, view configuration and the layer itself remain live.
    class SingleProjectionOrder
    {
    public:
        template<typename Submit>
        void Publish(bool blend, Submit&& submit)
        {
            if (m_blend != blend)
            {
                submit(blend);
                m_blend = blend;
            }
        }

        void Invalidate() { m_blend.reset(); }

    private:
        std::optional<bool> m_blend;
    };
}
