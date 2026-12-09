#include <Babylon/Plugins/NativeXr.h>

#include "JsInstanceOf.h"
#include "XRProjectionLayer.h"
#include "XRRigidTransform.h"
#include "XRSession.h"

#include <stdexcept>
#include <algorithm>
#include <cmath>

namespace Babylon
{
    namespace
    {
        constexpr auto JS_CLASS_NAME{"XRProjectionLayer"};
        constexpr uint32_t GPU_TEXTURE_USAGE_RENDER_ATTACHMENT{0x10};

        Napi::Object RequireXRSession(const Napi::CallbackInfo& info)
        {
            if (info.Length() < 1 || !info[0].IsObject())
            {
                throw std::runtime_error{"XRProjectionLayer requires an XRSession and projection-layer init object."};
            }

            const auto session = info[0].As<Napi::Object>();
            if (!IsInstanceOfGlobalClass(session, "XRSession"))
            {
                throw std::runtime_error{"XRProjectionLayer first argument must be an XRSession."};
            }
            return session;
        }

        Napi::Object RequireLayerInit(const Napi::CallbackInfo& info)
        {
            if (info.Length() < 2 || !info[1].IsObject())
            {
                throw std::runtime_error{"XRProjectionLayer requires an XRSession and projection-layer init object."};
            }
            return info[1].As<Napi::Object>();
        }

        Plugins::XRSession* UnwrapXRSession(const Napi::Object& session)
        {
            auto* nativeSession = Plugins::XRSession::Unwrap(session);
            if (nativeSession == nullptr)
            {
                throw std::runtime_error{"XRProjectionLayer could not access the supplied XRSession."};
            }
            return nativeSession;
        }
    }

    void XRProjectionLayer::Initialize(Napi::Env env, const XRTransformInput& input)
    {
        Napi::HandleScope scope{env};
        auto constructor = BindTransformInput(input, [&](void* data) {
                return DefineClass(
            env,
            JS_CLASS_NAME,
            {
                InstanceAccessor("textureWidth", &XRProjectionLayer::GetTextureWidth, nullptr),
                InstanceAccessor("textureHeight", &XRProjectionLayer::GetTextureHeight, nullptr),
                InstanceAccessor("textureArrayLength", &XRProjectionLayer::GetTextureArrayLength, nullptr),
                InstanceAccessor("textureType", &XRProjectionLayer::GetTextureType, nullptr),
                InstanceAccessor("ignoreDepthValues", &XRProjectionLayer::GetIgnoreDepthValues, nullptr),
                InstanceAccessor("blendTextureSourceAlpha", &XRProjectionLayer::GetBlendTextureSourceAlpha, &XRProjectionLayer::SetBlendTextureSourceAlpha),
                InstanceAccessor("layout", &XRProjectionLayer::GetLayout, nullptr),
                InstanceAccessor("fixedFoveation", &XRProjectionLayer::GetFixedFoveation, &XRProjectionLayer::SetFixedFoveation),
                InstanceAccessor("deltaPose", &XRProjectionLayer::GetDeltaPose, &XRProjectionLayer::SetDeltaPose),
            }, data);
            });
        env.Global().Set(JS_CLASS_NAME, constructor);
    }

    Napi::Object XRProjectionLayer::New(Napi::Env env, const Napi::Object& session, const Napi::Object& init, const Napi::Object& device)
    {
        return env.Global().Get(JS_CLASS_NAME).As<Napi::Function>().New({session, init, device});
    }

    XRProjectionLayer::XRProjectionLayer(const Napi::CallbackInfo& info)
        : Napi::ObjectWrap<XRProjectionLayer>{info}
        , m_sessionReference{Napi::Weak(RequireXRSession(info))}
        , m_transformInput{TransformInputFor(info)}
    {
        UnwrapXRSession(m_sessionReference.Value());
        const auto init = RequireLayerInit(info);
        if (info.Length() > 2 && info[2].IsObject())
        {
            m_device = Napi::Persistent(info[2].As<Napi::Object>());
        }
        m_colorFormat = init.Get("colorFormat").As<Napi::String>().Utf8Value();
        if (init.Has("depthStencilFormat") && init.Get("depthStencilFormat").IsString())
        {
            m_depthStencilFormat = init.Get("depthStencilFormat").As<Napi::String>().Utf8Value();
        }
        if (init.Has("textureUsage") && init.Get("textureUsage").IsNumber())
        {
            m_textureUsage = init.Get("textureUsage").As<Napi::Number>().Uint32Value();
        }
        else
        {
            m_textureUsage = GPU_TEXTURE_USAGE_RENDER_ATTACHMENT;
        }
        if (init.Has("scaleFactor") && init.Get("scaleFactor").IsNumber())
        {
            m_scaleFactor = init.Get("scaleFactor").As<Napi::Number>().DoubleValue();
        }
        if (init.Has("textureType") && init.Get("textureType").IsString())
        {
            m_textureType = init.Get("textureType").As<Napi::String>().Utf8Value();
        }
        if (init.Has("ignoreDepthValues") && init.Get("ignoreDepthValues").IsBoolean())
        {
            m_ignoreDepthValues = init.Get("ignoreDepthValues").As<Napi::Boolean>().Value();
        }
    }

    Napi::Value XRProjectionLayer::GetBlendTextureSourceAlpha(const Napi::CallbackInfo& info)
    {
        return Napi::Boolean::New(info.Env(), m_blendTextureSourceAlpha);
    }

    void XRProjectionLayer::SetBlendTextureSourceAlpha(const Napi::CallbackInfo&, const Napi::Value& value)
    {
        m_blendTextureSourceAlpha = value.ToBoolean().Value();
    }

    bool XRProjectionLayer::BelongsTo(const Plugins::XRSession& session) const
    {
        if (m_sessionReference.IsEmpty())
        {
            return false;
        }

        const auto sessionObject = m_sessionReference.Value();
        return !sessionObject.IsEmpty() && Plugins::XRSession::Unwrap(sessionObject) == &session;
    }

    const std::string& XRProjectionLayer::ColorFormat() const
    {
        return m_colorFormat;
    }

    bool XRProjectionLayer::UsesDevice(const Napi::Object& device) const
    {
        return !m_device.IsEmpty() && m_device.Value().StrictEquals(device);
    }

    Napi::Value XRProjectionLayer::GetFixedFoveation(const Napi::CallbackInfo& info)
    {
#if defined(__ANDROID__) && defined(BABYLON_NATIVE_XR_OPENXR)
        if (auto platform = GetSession().PlatformSession(); platform && platform->SupportsFoveation(m_scaleFactor))
            return Napi::Number::New(info.Env(), m_foveation);
#endif
        return info.Env().Null();
    }

    void XRProjectionLayer::SetFixedFoveation(const Napi::CallbackInfo& info, const Napi::Value& value)
    {
        const double amount = value.ToNumber().DoubleValue();
        if (!std::isfinite(amount)) throw Napi::TypeError::New(info.Env(), "fixedFoveation must be finite");
#if defined(__ANDROID__) && defined(BABYLON_NATIVE_XR_OPENXR)
        auto& session = GetSession();
        if (auto platform = session.PlatformSession(); platform && platform->SupportsFoveation(m_scaleFactor))
        {
            m_foveation = std::clamp(amount, 0.0, 1.0);
            session.UpdateProjectionFoveation(*this);
        }
#endif
    }

    xr::Pose XRProjectionLayer::DeltaPose() const
    {
        return m_deltaPose.IsEmpty() ? xr::Pose{{0, 0, 0}, {0, 0, 0, 1}} : XRRigidTransform::Unwrap(m_nativeDeltaPose.Value())->GetNativePose();
    }

    Napi::Value XRProjectionLayer::GetDeltaPose(const Napi::CallbackInfo& info)
    {
        return m_deltaPose.IsEmpty() ? info.Env().Null() : Napi::Value{m_deltaPose.Value()};
    }

    void XRProjectionLayer::SetDeltaPose(const Napi::CallbackInfo& info, const Napi::Value& value)
    {
        if (!GetSession().IsSpaceWarpEnabled()) return;
        if (value.IsNull() || value.IsUndefined()) { m_deltaPose.Reset(); m_nativeDeltaPose.Reset(); return; }
        if (!value.IsObject() || !IsInstanceOfGlobalClass(value.As<Napi::Object>(), "XRRigidTransform"))
            throw Napi::TypeError::New(info.Env(), "deltaPose must be an XRRigidTransform or null");
        m_nativeDeltaPose = Napi::Persistent(NativeTransform(m_transformInput, value));
        m_deltaPose = Napi::Persistent(value.As<Napi::Object>());
    }

    const std::string& XRProjectionLayer::DepthStencilFormat() const
    {
        return m_depthStencilFormat;
    }

    uint32_t XRProjectionLayer::TextureUsage() const
    {
        return m_textureUsage;
    }

    Plugins::XRSession& XRProjectionLayer::GetSession() const
    {
        if (m_sessionReference.IsEmpty())
        {
            throw std::runtime_error{"XRProjectionLayer's XRSession is no longer available."};
        }

        const auto sessionObject = m_sessionReference.Value();
        if (sessionObject.IsEmpty())
        {
            throw std::runtime_error{"XRProjectionLayer's XRSession is no longer available."};
        }
        return *UnwrapXRSession(sessionObject);
    }

    Napi::Value XRProjectionLayer::GetTextureWidth(const Napi::CallbackInfo& info)
    {
        const auto width = GetSession().GetWebGPUTextureWidth();
        return Napi::Number::New(info.Env(), width == 0 ? 1 : width);
    }

    Napi::Value XRProjectionLayer::GetTextureHeight(const Napi::CallbackInfo& info)
    {
        const auto height = GetSession().GetWebGPUTextureHeight();
        return Napi::Number::New(info.Env(), height == 0 ? 1 : height);
    }

    Napi::Value XRProjectionLayer::GetTextureArrayLength(const Napi::CallbackInfo& info)
    {
        const auto layers = GetSession().GetWebGPUTextureArrayLength();
        return Napi::Number::New(info.Env(), layers == 0 ? 1 : layers);
    }

    Napi::Value XRProjectionLayer::GetTextureType(const Napi::CallbackInfo& info)
    {
        return Napi::String::New(info.Env(), m_textureType);
    }

    Napi::Value XRProjectionLayer::GetIgnoreDepthValues(const Napi::CallbackInfo& info)
    {
        return Napi::Boolean::New(info.Env(), m_ignoreDepthValues);
    }

    Napi::Value XRProjectionLayer::GetLayout(const Napi::CallbackInfo& info)
    {
        return Napi::String::New(info.Env(), "default");
    }
}
