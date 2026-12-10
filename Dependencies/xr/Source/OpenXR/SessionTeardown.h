#pragma once

#include <mutex>
#include <type_traits>
#include <utility>

namespace xr
{
    // Guards asynchronous XRSession.updateTargetFrameRate dispatches against
    // concurrent OpenXR session destruction without introducing any per-frame cost.
    class DisplayRateSessionGuard final
    {
    public:
        template <typename Fn>
        bool InvokeIfAlive(Fn&& fn)
        {
            std::lock_guard lock{m_mutex};
            if (!m_alive)
            {
                return false;
            }
            return std::forward<Fn>(fn)();
        }

        void Close()
        {
            std::lock_guard lock{m_mutex};
            m_alive = false;
        }

    private:
        std::mutex m_mutex{};
        bool m_alive{true};
    };

    // Destroys a partially initialized handle if setup throws before Commit().
    template <typename HandleT, HandleT NullHandle, typename DestroyFn>
    class RollbackGuard final
    {
    public:
        RollbackGuard(HandleT& handle, DestroyFn destroy)
            : m_handle{handle}
            , m_destroy{std::move(destroy)}
        {
        }

        RollbackGuard(const RollbackGuard&) = delete;
        RollbackGuard& operator=(const RollbackGuard&) = delete;

        ~RollbackGuard()
        {
            if (m_armed && m_handle != NullHandle)
            {
                m_destroy(m_handle);
                m_handle = NullHandle;
            }
        }

        void Commit() noexcept
        {
            m_armed = false;
        }

    private:
        HandleT& m_handle;
        DestroyFn m_destroy;
        bool m_armed{true};
    };

    // Runs teardown cleanup steps in strict order: close display-rate dispatch,
    // drain in-flight GPU commands referencing swapchain VkImages, then destroy
    // swapchains/resources and finally the session.
    template <typename WaitFn, typename DestroySwapchainsFn, typename DestroySessionFn>
    void TearDownOpenXrSession(
        DisplayRateSessionGuard* displayRateGuard,
        WaitFn&& waitForSubmittedWork,
        DestroySwapchainsFn&& destroySwapchains,
        DestroySessionFn&& destroySession)
    {
        if (displayRateGuard != nullptr)
        {
            displayRateGuard->Close();
        }
        if constexpr (std::is_convertible_v<WaitFn, bool>)
        {
            if (waitForSubmittedWork)
            {
                waitForSubmittedWork();
            }
        }
        else
        {
            waitForSubmittedWork();
        }
        destroySwapchains();
        destroySession();
    }
}
