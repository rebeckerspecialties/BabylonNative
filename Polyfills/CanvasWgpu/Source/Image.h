#pragma once

#include <Babylon/Polyfills/Canvas.h>
#include <UrlLib/UrlLib.h>
#include <Babylon/JsRuntimeScheduler.h>
#include <vector>

struct NVGcontext;

namespace Babylon::Polyfills::Internal
{
    class NativeCanvasImage final : public Napi::ObjectWrap<NativeCanvasImage>
    {
    public:
        static void Initialize(Napi::Env env);
        static Napi::Value CreateImageBitmap(const Napi::CallbackInfo& info);

        explicit NativeCanvasImage(const Napi::CallbackInfo& info);
        virtual ~NativeCanvasImage();

        int CreateNVGImageForContext(NVGcontext* nvgContext) const;

        uint32_t GetWidth() const { return m_width; }
        uint32_t GetHeight() const { return m_height; }

    private:
        Napi::Value GetWidth(const Napi::CallbackInfo&);
        Napi::Value GetHeight(const Napi::CallbackInfo&);
        Napi::Value GetNaturalWidth(const Napi::CallbackInfo&);
        Napi::Value GetNaturalHeight(const Napi::CallbackInfo&);
        Napi::Value GetSrc(const Napi::CallbackInfo&);
        Napi::Value GetImageContainer(const Napi::CallbackInfo&);
        Napi::Value GetNativeImageData(const Napi::CallbackInfo&);
        void SetSrc(const Napi::CallbackInfo&, const Napi::Value&);
        void SetOnload(const Napi::CallbackInfo&, const Napi::Value&);
        void SetOnerror(const Napi::CallbackInfo&, const Napi::Value&);
        void DisposeJs(const Napi::CallbackInfo&);
        void HandleLoadImageError(const Napi::Error& error);
        static void DecodeImageBitmap(Napi::Env env, const Napi::Value& source, Napi::Promise::Deferred deferred);
        static Napi::Object SnapshotImageBitmap(Napi::Env env, const Napi::Object& source);
        bool SetBuffer(gsl::span<const std::byte> buffer);
        bool SetPixels(uint32_t width, uint32_t height, std::vector<uint8_t> pixels);
        void Dispose();

        uint32_t m_width{1};
        uint32_t m_height{1};

        std::string m_src{};

        JsRuntimeScheduler m_runtimeScheduler;
        Napi::FunctionReference m_onloadHandlerRef;
        Napi::FunctionReference m_onerrorHandlerRef;
        std::shared_ptr<arcana::cancellation_source> m_cancellationSource{};
        std::vector<uint8_t> m_rgbaData{};
    };
}
