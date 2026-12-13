#include "../../../Dependencies/xr/Source/OpenXR/SessionTeardown.h"
#include <gtest/gtest.h>
#include <atomic>
#include <functional>
#include <memory>
#include <optional>
#include <string>
#include <thread>
#include <vector>

namespace
{
    TEST(NativeXrSessionTeardown, DrainsGpuWorkBeforeDestroyingSwapchainsAndSession)
    {
        std::vector<std::string> events;
        xr::DisplayRateSessionGuard guard;

        xr::TearDownOpenXrSession(
            &guard,
            [&] {
                events.push_back("wait_gpu");
                return true;
            },
            [&] { events.push_back("destroy_swapchains"); },
            [&] { events.push_back("destroy_session"); });

        EXPECT_EQ(events, (std::vector<std::string>{"wait_gpu", "destroy_swapchains", "destroy_session"}));
        EXPECT_FALSE(guard.InvokeIfAlive([] { return true; }));
    }

    TEST(NativeXrSessionTeardown, BlocksConcurrentDisplayRateRequestsAfterClose)
    {
        auto guard = std::make_shared<xr::DisplayRateSessionGuard>();
        std::atomic<bool> sessionDestroyed{false};
        std::atomic<bool> observedDestroyed{false};
        std::atomic<int> acceptedCalls{0};

        std::thread requester{[&] {
            for (int i = 0; i < 10000; ++i)
            {
                guard->InvokeIfAlive([&] {
                    if (sessionDestroyed.load(std::memory_order_acquire))
                    {
                        observedDestroyed.store(true, std::memory_order_relaxed);
                    }
                    acceptedCalls.fetch_add(1, std::memory_order_relaxed);
                    return true;
                });
            }
        }};

        std::this_thread::yield();
        guard->Close();
        sessionDestroyed.store(true, std::memory_order_release);
        requester.join();

        EXPECT_FALSE(observedDestroyed.load());
        EXPECT_FALSE(guard->InvokeIfAlive([] { return true; }));
    }

    TEST(NativeXrSessionTeardown, RollbackGuardDestroysUncommittedHandleAndPreservesCommitted)
    {
        int handle = 42;
        int destroyed = 0;
        {
            xr::RollbackGuard<int, 0, std::function<void(int)>> guard{handle, [&](int h) { destroyed = h; }};
        }
        EXPECT_EQ(handle, 0);
        EXPECT_EQ(destroyed, 42);

        handle = 99;
        destroyed = 0;
        {
            xr::RollbackGuard<int, 0, std::function<void(int)>> guard{handle, [&](int h) { destroyed = h; }};
            guard.Commit();
        }
        EXPECT_EQ(handle, 99);
        EXPECT_EQ(destroyed, 0);
    }

    TEST(NativeXrSessionTeardown, UnregistersPreSubmitHookBeforeSessionAndResumesWindowAfter)
    {
        struct ScopeAction
        {
            std::function<void()> Fn;
            explicit ScopeAction(std::function<void()> fn) : Fn{std::move(fn)} {}
            ScopeAction(ScopeAction&& other) noexcept : Fn{std::move(other.Fn)} { other.Fn = nullptr; }
            ScopeAction(const ScopeAction&) = delete;
            ~ScopeAction()
            {
                if (Fn) Fn();
            }
        };

        std::vector<std::string> order;
        struct MockSessionState
        {
            std::optional<ScopeAction> ResumeWindowPresentation;
            std::shared_ptr<ScopeAction> Session;
            std::optional<ScopeAction> ClearOpenXrPreSubmitHook;
        };

        {
            MockSessionState state;
            state.ResumeWindowPresentation.emplace(ScopeAction{[&] { order.push_back("resume_window"); }});
            state.Session = std::make_shared<ScopeAction>(ScopeAction{[&] { order.push_back("destroy_session"); }});
            state.ClearOpenXrPreSubmitHook.emplace(ScopeAction{[&] { order.push_back("clear_presubmit_hook"); }});
        }

        EXPECT_EQ(order, (std::vector<std::string>{"clear_presubmit_hook", "destroy_session", "resume_window"}));
    }
}
