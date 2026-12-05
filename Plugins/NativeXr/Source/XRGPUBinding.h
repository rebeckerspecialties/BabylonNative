#pragma once

#include "XRTransformInput.h"

#include <napi/napi.h>

namespace Babylon
{
    namespace Plugins
    {
        class XRSession;
    }

    // WebXR-WebGPU XRGPUBinding implementation.
    class XRGPUBinding final : public Napi::ObjectWrap<XRGPUBinding>
    {
    public:
        static void Initialize(Napi::Env env, const XRTransformInput& input);

        explicit XRGPUBinding(const Napi::CallbackInfo& info);

    private:
        Napi::ObjectReference m_sessionReference{};
        Napi::ObjectReference m_deviceReference{};
        Plugins::XRSession& m_session;
        const char* m_preferredColorFormat{};

        Napi::Value GetNativeProjectionScaleFactor(const Napi::CallbackInfo& info);
        Napi::Value GetUsesDepthValues(const Napi::CallbackInfo& info);
        Napi::Value GetPreferredColorFormat(const Napi::CallbackInfo& info);
        Napi::Value CreateProjectionLayer(const Napi::CallbackInfo& info);
        Napi::Value CreateShapedLayer(const Napi::CallbackInfo& info);
        Napi::Value GetSubImage(const Napi::CallbackInfo& info);
        Napi::Value GetViewSubImage(const Napi::CallbackInfo& info);
        Napi::Object GetSubImageForEye(Napi::Env env, const Napi::Object& layer, uint32_t viewIndex);
    };
}
