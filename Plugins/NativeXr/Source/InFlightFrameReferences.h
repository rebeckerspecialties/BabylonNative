#pragma once

#include <memory>

namespace Babylon::Plugins
{
    // JS-thread only. Queued requests own the references; the session only remembers
    // how to find the last pair during a recursive requestAnimationFrame.
    template<typename References>
    class InFlightFrameReferences
    {
    public:
        template<typename Matches, typename Create>
        std::shared_ptr<References> Acquire(Matches matches, Create create)
        {
            if (auto live = m_last.lock(); live && matches(*live))
            {
                return live;
            }
            auto next = create();
            m_last = next;
            return next;
        }

    private:
        std::weak_ptr<References> m_last;
    };
}
