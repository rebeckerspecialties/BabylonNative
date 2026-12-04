#include "PackagedAssetWorkers.h"

#include <gtest/gtest.h>
#include <atomic>
#include <chrono>
#include <future>
#include <set>

TEST(PackagedAssetWorkers, BlockedReadDoesNotSerializeOtherAssets)
{
    using namespace std::chrono_literals;
    std::promise<void> release;
    auto gate = release.get_future().share();
    std::promise<std::thread::id> first, second;
    UrlLib::PackagedAssetWorkers workers;
    workers([&] { first.set_value(std::this_thread::get_id()); gate.wait(); });
    const auto firstId = first.get_future().get();
    workers([&] { second.set_value(std::this_thread::get_id()); });
    auto done = second.get_future();
    const auto status = done.wait_for(5s);
    release.set_value();
    ASSERT_EQ(status, std::future_status::ready);
    EXPECT_NE(firstId, done.get());
}

TEST(PackagedAssetWorkers, ReusesWorkersAndDrainsAcceptedReadsOnDestruction)
{
    std::set<std::thread::id> threads;
    std::atomic<int> done{};
    std::mutex mutex;
    {
        UrlLib::PackagedAssetWorkers workers;
        for (int i = 0; i < 96; ++i)
        {
            workers([&] {
                std::lock_guard lock{mutex};
                threads.insert(std::this_thread::get_id());
                ++done;
            });
        }
    }
    EXPECT_EQ(done.load(), 96);
    EXPECT_LE(threads.size(), 2u);
    EXPECT_EQ(threads.count(std::this_thread::get_id()), 0u);
}
