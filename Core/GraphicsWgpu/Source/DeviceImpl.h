#pragma once

#include "DeviceContext.h"
#include "SafeTimespanGuarantor.h"
#include "WgpuNative.h"

#include <Babylon/Graphics/Device.h>

#include <arcana/threading/cancellation.h>
#include <arcana/threading/dispatcher.h>

#include <napi/env.h>

#include <condition_variable>
#include <functional>
#include <future>
#include <map>
#include <memory>
#include <mutex>
#include <queue>
#include <string>
#include <vector>

namespace Babylon::Graphics
{
    class DeviceImpl
    {
    public:
        explicit DeviceImpl(const Configuration& config);
        ~DeviceImpl();

        DeviceImpl(const DeviceImpl&) = delete;
        DeviceImpl& operator=(const DeviceImpl&) = delete;

        DeviceImpl(DeviceImpl&&) noexcept = delete;
        DeviceImpl& operator=(DeviceImpl&&) noexcept = delete;

        /* ********** BEGIN DEVICE CONTRACT ********** */
        void UpdateWindow(WindowT window);
        void UpdateDevice(DeviceT device);
        void UpdateSize(size_t width, size_t height);
        void UpdateMSAA(uint8_t value);
        void UpdateAlphaPremultiplied(bool enabled);

#ifdef GRAPHICS_BACK_BUFFER_SUPPORT
        void UpdateBackBuffer(BackBufferColorT backBufferColor, BackBufferDepthStencilT backBufferDepthStencil);
#endif

        void AddToJavaScript(Napi::Env);
        static DeviceImpl& GetFromJavaScript(Napi::Env);
        std::optional<arcana::task<bool, std::exception_ptr>> GetInitializationTask();

        Napi::Value CreateContext(Napi::Env);

        void SetRenderResetCallback(std::function<void()> callback);

        void EnableRendering();
        void DisableRendering();

        // Thread-safe. True once the wgpu device reported loss (other than an explicit destroy)
        // until a replacement device is bootstrapped.
        bool IsDeviceLost() const;

        SafeTimespanGuarantor& GetSafeTimespanGuarantor(const char* updateName);

        void SetDiagnosticOutput(std::function<void(const char* output)> diagnosticOutput);

        void StartRenderingCurrentFrame();
        void FinishRenderingCurrentFrame();

        float GetHardwareScalingLevel() const;
        void SetHardwareScalingLevel(float level);

        float GetDevicePixelRatio() const;

        PlatformInfo GetPlatformInfo() const;

        uintptr_t GetId() const;

        /* ********** END DEVICE CONTRACT ********** */

        /* ********** BEGIN DEVICE CONTEXT CONTRACT ********** */

        size_t GetWidth() const;
        size_t GetHeight() const;

        continuation_scheduler<>& BeforeRenderScheduler();
        continuation_scheduler<>& AfterRenderScheduler();
        continuation_scheduler<>& FrameStartScheduler();

        void IncrementPendingFrameScopes();
        bool TryIncrementPendingFrameScopes();
        void DecrementPendingFrameScopes();

        void RequestScreenShot(std::function<void(ScreenShotData)> callback);

        /* ********** END DEVICE CONTEXT CONTRACT ********** */

        DeviceContext& GetContext()
        {
            return m_context;
        }

    private:
        static float GetDevicePixelRatio(WindowT window);

        void BeginRenderingInitialization();
        std::shared_ptr<WgpuNative> CompleteRenderingInitialization();
        std::shared_ptr<WgpuNative> CompleteRenderingInitialization(std::exception_ptr& error);
        void LogWgpuInitialized(const std::shared_ptr<WgpuNative>& wgpu);

        uint32_t CurrentRenderWidth() const;
        uint32_t CurrentRenderHeight() const;

        struct
        {
            mutable std::recursive_mutex Mutex{};

#if defined(__ANDROID__)
            std::shared_ptr<ANativeWindow> Window;
#else
            WindowT Window{};
#endif
            DeviceT Device{};
            bool Hdr10{};

            struct
            {
                size_t Width{};
                size_t Height{};
                float HardwareScalingLevel{1.0f};
                float DevicePixelRatio{1.0f};
            } Resolution{};
        } m_state;

        bool m_rendering{false};

        std::shared_ptr<arcana::cancellation_source> m_cancellationSource{};

        // Declare m_wgpu before the render dispatchers so reverse member destruction drops
        // queued continuations (such as NativeXr teardown tasks holding OpenXR sessions/swapchains)
        // before shutting down the underlying Vulkan/WGPU device.
        std::shared_ptr<WgpuNative> m_wgpu{};
        std::shared_future<std::shared_ptr<WgpuNative>> m_pendingWgpu{};

        continuation_dispatcher<> m_beforeRenderDispatcher{};
        continuation_dispatcher<> m_afterRenderDispatcher{};
        continuation_dispatcher<> m_frameStartDispatcher{};

        std::mutex m_frameSyncMutex{};
        std::condition_variable m_frameSyncCV{};
        bool m_frameBlocked{true};
        size_t m_pendingFrameScopes{};

        std::queue<std::function<void(ScreenShotData)>> m_screenShotCallbacks{};
        std::mutex m_screenShotCallbacksMutex{};

        std::map<std::string, SafeTimespanGuarantor> m_updateSafeTimespans{};
        std::mutex m_updateSafeTimespansMutex{};

        DeviceContext m_context;
        uintptr_t m_deviceId{0};
        std::function<void()> m_renderResetCallback{};
        std::function<void(const char* output)> m_diagnosticOutput{};

        std::optional<arcana::task<bool, std::exception_ptr>> m_initializationTask{};
        uint32_t m_pendingWgpuWidth{};
        uint32_t m_pendingWgpuHeight{};
        bool m_startFrameBeforeRenderPending{};
        bool m_wgpuInitializationLogged{};
    };
}
