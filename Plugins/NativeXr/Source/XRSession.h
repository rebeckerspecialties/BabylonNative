#pragma once

#include <Babylon/JsRuntimeScheduler.h>
#include <Babylon/Plugins/NativeXr.h>

#include <XR.h>

#include "XRGPUSubImage.h"
#include "GamepadSnapshot.h"
#include "InFlightFrameReferences.h"
#include "SingleProjectionOrder.h"

#include <algorithm>
#include <map>
#include <optional>
#include <string>
#include <vector>

namespace Babylon
{
    class XRProjectionLayer;

    namespace Plugins
    {
        class XRFrame;

        // Implementation of the XRSession interface: https://immersive-web.github.io/webxr/#xrsession-interface
        class XRSession : public Napi::ObjectWrap<XRSession>
        {
            static constexpr auto JS_CLASS_NAME = "XRSession";
            static constexpr auto JS_EVENT_NAME_END = "end";
            static constexpr auto JS_EVENT_NAME_INPUT_SOURCES_CHANGE = "inputsourceschange";
            static constexpr auto JS_EVENT_NAME_SELECT = "select";
            static constexpr auto JS_EVENT_NAME_SELECT_START = "selectstart";
            static constexpr auto JS_EVENT_NAME_SELECT_END = "selectend";
            static constexpr auto JS_EVENT_NAME_SQUEEZE = "squeeze";
            static constexpr auto JS_EVENT_NAME_SQUEEZE_START = "squeezestart";
            static constexpr auto JS_EVENT_NAME_SQUEEZE_END = "squeezeend";
            static constexpr auto JS_EVENT_NAME_EYE_TRACKING_START = "eyetrackingstart";
            static constexpr auto JS_EVENT_NAME_EYE_TRACKING_END = "eyetrackingend";
            struct XRImageTrackingScore
            {
                static constexpr auto UNTRACKABLE{ "untrackable" };
                static constexpr auto TRACKABLE{ "trackable" };
            };

        public:
            static void Initialize(Napi::Env env);
            static Napi::Promise CreateAsync(const Napi::CallbackInfo& info, std::shared_ptr<Plugins::NativeXr::Impl> nativeXr, const Napi::Function& createViewerPose);

            XRSession(const Napi::CallbackInfo& info);
            void InitializeXrLayer(Napi::Object layer);

            bool IsWebGPUFeatureEnabled() const;
            bool IsSpaceWarpEnabled() const { return m_warpEnabled; }
            bool IsLayersFeatureEnabled() const;
            bool IsCurrentAnimationFrame(const Napi::Object& frame) const;
            bool IsInAnimationCallback() const { return m_inAnimationCallback; }
            bool IsCurrentView(const Napi::Object& view) const;
#if defined(__ANDROID__) && defined(BABYLON_NATIVE_XR_OPENXR)
            std::shared_ptr<xr::System::Session> PlatformSession() const { return m_rateSession.lock(); }
            void UpdateProjectionFoveation(const Babylon::XRProjectionLayer& layer);
            XRGPUSubImageData AcquireLayerTexture(uint64_t id, uint32_t width, uint32_t height, uint32_t slices,
                const std::string& format, uint32_t usage, const std::string& depth);
            bool IsCompositionLayerActive(const Napi::Object&) const;
#endif
            bool IsProjectionLayerActive(const Babylon::XRProjectionLayer& layer) const;
            std::optional<XRGPUSubImageData> GetWebGPUSubImage(uint32_t viewIndex) const;
            uint32_t GetWebGPUTextureWidth() const;
            const char* GetWebGPUColorFormat() const;
            uint32_t GetWebGPUTextureHeight() const;
            uint32_t GetWebGPUTextureArrayLength() const;
            Napi::Value GetRenderTargetForEye(const std::string& eye) const;
            void SetRenderTextureFunctions(const Napi::Function& createFunction, const Napi::Function& destroyFunction);
            Napi::Value DeclareNativeAnchor(const Napi::Env& env, xr::NativeAnchorPtr nativeAnchor);

        private:

            JsRuntimeScheduler m_runtimeScheduler;
            std::shared_ptr<Plugins::NativeXr::Impl> m_xr;
            std::weak_ptr<xr::System::Session> m_rateSession;
            float m_reportedFrameRate{};
            Napi::Value GetFrameRate(const Napi::CallbackInfo&);
            Napi::Value GetSupportedFrameRates(const Napi::CallbackInfo&);
            Napi::Value UpdateTargetFrameRate(const Napi::CallbackInfo&);
            void NotifyFrameRateChange(const Napi::Object& session);
            Napi::ObjectReference m_endPromise{};
            Plugins::XRFrame& m_xrFrame;
            Napi::ObjectReference m_jsXRFrame{};
            struct FrameReferences
            {
                Napi::FunctionReference Callback;
                Napi::ObjectReference Session;

                FrameReferences(const Napi::Function& callback, const Napi::Object& session)
                    : Callback{Napi::Persistent(callback)}, Session{Napi::Persistent(session)}
                {
                }
            };
            InFlightFrameReferences<FrameReferences> m_inFlightFrameReferences;
            uint32_t m_nextAnimationHandle{};
            std::chrono::steady_clock::time_point m_clockOrigin{std::chrono::steady_clock::now()};
            double m_originMilliseconds{}, m_frameMilliseconds{};
            Napi::ObjectReference m_renderState{};
            Napi::ObjectReference m_pendingRenderState{};
            Napi::ObjectReference m_pendingProjectionLayer{};
            Napi::ObjectReference m_currentProjectionLayer{};
            std::weak_ptr<const xr::System::Session::Frame> m_renderStateFrame;
            bool m_inAnimationCallback{};
            Babylon::XRProjectionLayer* m_activeProjectionLayer{};
            float m_depthNear{0.1f};
            float m_depthFar{1000.0f};
            bool m_webGPUFeatureEnabled{};
#if defined(__ANDROID__) && defined(BABYLON_NATIVE_XR_OPENXR)
            bool m_warpRequested{}, m_warpRequired{};
            SingleProjectionOrder m_singleProjectionOrder;
            void PublishCompositorLayers();
#endif
            bool m_warpEnabled{};
            std::vector<std::string> m_enabledFeatures{};
            std::shared_ptr<float> m_localFloorHeight;

            std::vector<std::pair<std::string, Napi::FunctionReference>> m_eventNamesAndCallbacks{};

            Napi::Reference<Napi::Array> m_jsInputSources{};
            struct InputSourceState
            {
                Napi::ObjectReference Object;
                GamepadSnapshot Gamepad;
                const xr::System::Session::Frame::InputSource* SpaceOwner{};
            };
            std::map<xr::System::Session::Frame::InputSource::Identifier, InputSourceState> m_idToInputSource{};
            Napi::ObjectReference m_jsEyeTrackedSource{};
            std::vector<xr::System::Session::Frame::InputSource::Identifier> m_activeSelects{};
            std::vector<xr::System::Session::Frame::InputSource::Identifier> m_activeSqueezes{};

            std::vector<xr::System::Session::ImageTrackingRequest> m_imageTrackingRequests{};

            Napi::Value GetInputSources(const Napi::CallbackInfo& /*info*/)
            {
                return m_jsInputSources.Value();
            }

            void AddEventListener(const Napi::CallbackInfo& info)
            {
                m_eventNamesAndCallbacks.emplace_back(
                    info[0].As<Napi::String>().Utf8Value(),
                    Napi::Persistent(info[1].As<Napi::Function>()));
            }

            void RemoveEventListener(const Napi::CallbackInfo& info)
            {
                auto name = info[0].As<Napi::String>().Utf8Value();
                auto callback = info[1].As<Napi::Function>();
                m_eventNamesAndCallbacks.erase(
                    std::remove_if(
                        m_eventNamesAndCallbacks.begin(),
                        m_eventNamesAndCallbacks.end(),
                        [&name, &callback](const std::pair<std::string, Napi::FunctionReference>& listener) {
                            return listener.first == name && listener.second.Value() == callback;
                        }),
                    m_eventNamesAndCallbacks.end());
            }

            Napi::Value RequestReferenceSpace(const Napi::CallbackInfo& info);

            Napi::Value UpdateRenderState(const Napi::CallbackInfo& info);

            void ProcessEyeInputSource(const xr::System::Session::Frame& frame, Napi::Env env);
            void ProcessControllerInputSources(const xr::System::Session::Frame& frame, Napi::Env env);

            Napi::Value RequestAnimationFrame(const Napi::CallbackInfo& info);
            void UpdateWorldTrackingState(const Napi::CallbackInfo& info);
            Napi::Object GenerateXRInputSourceEvent(Napi::Object& inputSource, Napi::Env env);
            void FireInputSourceEvent(Napi::Object& inputSourceEvent, std::string eventName);
            void UpdateInputSourceEventValues(
                const std::vector<xr::System::Session::Frame::InputSource::Identifier>& selectStarts,
                const std::vector<xr::System::Session::Frame::InputSource::Identifier>& selectEnds,
                const std::vector<xr::System::Session::Frame::InputSource::Identifier>& squeezeStarts,
                const std::vector<xr::System::Session::Frame::InputSource::Identifier>& squeezeEnds,
                Napi::Env env);
            Napi::Value TrySetFeaturePointCloudEnabled(const Napi::CallbackInfo& info);
            Napi::Value End(const Napi::CallbackInfo& info);
            Napi::Value RequestHitTestSource(const Napi::CallbackInfo& info);
            Napi::Value TrySetPreferredPlaneDetectorOptions(const Napi::CallbackInfo& info);
            Napi::Value TrySetMeshDetectorEnabled(const Napi::CallbackInfo& info);
            Napi::Value TrySetPreferredMeshDetectorOptions(const Napi::CallbackInfo& info);
            Napi::Value GetTrackedImageScores(const Napi::CallbackInfo& info);
        };
    } // Plugins
} // Babylon
