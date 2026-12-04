#pragma once

#include <arcana/functional/inplace_function.h>
#include <array>
#include <condition_variable>
#include <mutex>
#include <queue>
#include <thread>
#include <utility>

namespace UrlLib
{
    // APK assets are local and finite. Never send potentially blocking network
    // requests here: a stalled connection must not prevent loading the next asset.
    class PackagedAssetWorkers final
    {
        using Work = stdext::inplace_function<void(), 32, alignof(std::max_align_t), false>;

    public:
        PackagedAssetWorkers()
        {
            try
            {
                for (auto& worker : m_workers)
                {
                    worker = std::thread{[this] { Run(); }};
                }
            }
            catch (...)
            {
                Stop();
                throw;
            }
        }

        ~PackagedAssetWorkers() { Stop(); }

        void operator()(Work work)
        {
            {
                std::lock_guard lock{m_mutex};
                m_pending.emplace(std::move(work));
            }
            m_ready.notify_one();
        }

    private:
        void Run()
        {
            for (;;)
            {
                Work work;
                {
                    std::unique_lock lock{m_mutex};
                    m_ready.wait(lock, [this] { return m_stopping || !m_pending.empty(); });
                    if (m_pending.empty()) return;
                    work = std::move(m_pending.front());
                    m_pending.pop();
                }
                work();
            }
        }

        void Stop()
        {
            {
                std::lock_guard lock{m_mutex};
                m_stopping = true;
            }
            m_ready.notify_all();
            for (auto& worker : m_workers)
            {
                if (worker.joinable()) worker.join();
            }
        }

        std::mutex m_mutex;
        std::condition_variable m_ready;
        std::queue<Work> m_pending;
        bool m_stopping{};
        std::array<std::thread, 2> m_workers;
    };
}
