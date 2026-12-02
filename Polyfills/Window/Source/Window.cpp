#include "Window.h"

#include <Babylon/Graphics/DeviceContext.h>
#include <Babylon/Polyfills/Scheduling.h>

#include <basen.hpp>

namespace Babylon::Polyfills::Internal
{
    namespace
    {
        constexpr auto JS_CLASS_NAME = "Window";
        constexpr auto JS_A_TO_B_NAME = "atob";
        constexpr auto JS_ADD_EVENT_LISTENER_NAME = "addEventListener";
        constexpr auto JS_REMOVE_EVENT_LISTENER_NAME = "removeEventListener";
        constexpr auto JS_DEVICE_PIXEL_RATIO_NAME = "devicePixelRatio";
        constexpr auto JS_DOCUMENT_NAME = "document";
        constexpr auto JS_CREATE_EVENT_NAME = "createEvent";
        constexpr auto JS_LOCATION_NAME = "location";
        constexpr auto JS_HREF_NAME = "href";
        constexpr auto JS_INIT_EVENT_NAME = "initEvent";
        constexpr auto JS_TYPE_NAME = "type";
        constexpr auto JS_BUBBLES_NAME = "bubbles";
        constexpr auto JS_CANCELABLE_NAME = "cancelable";

        void DefineWindowDimension(Napi::Object window, const char* name, Napi::Value (*getter)(const Napi::CallbackInfo&))
        {
            if (window.Has(name))
            {
                return;
            }

            auto env = window.Env();
            auto descriptor = Napi::Object::New(env);
            descriptor.Set("enumerable", true);
            descriptor.Set("configurable", true);
            descriptor.Set("get", Napi::Function::New(env, getter, name));
            // CSSOM View declares these attributes [Replaceable]. Assignment
            // shadows the live getter without resizing the host's viewport.
            descriptor.Set("set", Napi::Function::New(env, [name](const Napi::CallbackInfo& info) {
                info.This().As<Napi::Object>().DefineProperty(Napi::PropertyDescriptor::Value(
                    name, info[0], static_cast<napi_property_attributes>(napi_writable | napi_enumerable | napi_configurable)));
            }));
            auto object = env.Global().Get("Object").As<Napi::Object>();
            object.Get("defineProperty").As<Napi::Function>().Call(object, {window, Napi::String::New(env, name), descriptor});
        }
    }

    void Window::Initialize(Napi::Env env)
    {
        Napi::HandleScope scope{env};

        Napi::Function constructor = DefineClass(
            env,
            JS_CLASS_NAME,
            {});

        auto global = env.Global();
        auto jsNative = JsRuntime::NativeObject::GetFromJavaScript(env);
        auto jsWindow = constructor.New({});

        jsNative.Set(JS_WINDOW_NAME, jsWindow);

        Napi::Object jsLocation{};
        auto existingLocation = global.Get(JS_LOCATION_NAME);
        if (existingLocation.IsObject())
        {
            jsLocation = existingLocation.As<Napi::Object>();
        }
        else
        {
            jsLocation = Napi::Object::New(env);
        }

        if (jsLocation.Get(JS_HREF_NAME).IsUndefined())
        {
            jsLocation.Set(JS_HREF_NAME, Napi::String::New(env, "app:///"));
        }

        global.Set(JS_LOCATION_NAME, jsLocation);
        jsWindow.Set(JS_LOCATION_NAME, jsLocation);

        auto existingDocument = global.Get(JS_DOCUMENT_NAME);
        if (existingDocument.IsObject())
        {
            auto jsDocument = existingDocument.As<Napi::Object>();

            if (jsDocument.Get(JS_CREATE_EVENT_NAME).IsUndefined())
            {
                jsDocument.Set(JS_CREATE_EVENT_NAME, Napi::Function::New(env, &Window::CreateEvent, JS_CREATE_EVENT_NAME));
            }

            jsWindow.Set(JS_DOCUMENT_NAME, jsDocument);
        }

        Scheduling::Initialize(env);
        Napi::Eval(env, R"JS(
            if (!globalThis.queueMicrotask) {
                const resolved = Promise.resolve();
                globalThis.queueMicrotask = function queueMicrotask(callback) {
                    if (typeof callback !== 'function') throw new TypeError('Expected a callback');
                    resolved.then(() => {
                        try { callback(); }
                        catch (error) { setTimeout(() => { throw error; }, 0); }
                    });
                };
            }
        )JS", "window-microtasks.js");

        if (global.Get(JS_A_TO_B_NAME).IsUndefined())
        {
            global.Set(JS_A_TO_B_NAME, Napi::Function::New(env, &Window::DecodeBase64, JS_A_TO_B_NAME));
        }

        if (global.Get(JS_ADD_EVENT_LISTENER_NAME).IsUndefined())
        {
            global.Set(JS_ADD_EVENT_LISTENER_NAME, Napi::Function::New(env, &Window::AddEventListener, JS_ADD_EVENT_LISTENER_NAME));
        }

        if (global.Get(JS_REMOVE_EVENT_LISTENER_NAME).IsUndefined())
        {
            global.Set(JS_REMOVE_EVENT_LISTENER_NAME, Napi::Function::New(env, &Window::RemoveEventListener, JS_REMOVE_EVENT_LISTENER_NAME));
        }

        if (global.Get(JS_DEVICE_PIXEL_RATIO_NAME).IsUndefined())
        {
            // Create an accessor to add to the window object to define window.devicePixelRatio
            Napi::Object descriptor{Napi::Object::New(env)};
            descriptor.Set("enumerable", Napi::Value::From(env, true));
            descriptor.Set("get", Napi::Function::New(env, &Window::GetDevicePixelRatio, JS_DEVICE_PIXEL_RATIO_NAME, &jsWindow));
            Napi::Object object{global.Get("Object").As<Napi::Object>()};
            Napi::Function defineProperty{object.Get("defineProperty").As<Napi::Function>()};
            defineProperty.Call(object, {global, Napi::String::New(env, JS_DEVICE_PIXEL_RATIO_NAME), descriptor});
        }

        DefineWindowDimension(global, "innerWidth", &Window::GetInnerWidth);
        DefineWindowDimension(global, "innerHeight", &Window::GetInnerHeight);
    }

    Window& Window::GetFromJavaScript(Napi::Env env)
    {
        return *Window::Unwrap(JsRuntime::NativeObject::GetFromJavaScript(env).Get(JS_WINDOW_NAME).As<Napi::Object>());
    }

    Window::Window(const Napi::CallbackInfo& info)
        : Napi::ObjectWrap<Window>{info}
        , m_runtime{JsRuntime::GetFromJavaScript(info.Env())}
    {
    }

    Napi::Value Window::DecodeBase64(const Napi::CallbackInfo& info)
    {
        std::string encodedData = info[0].As<Napi::String>().Utf8Value();
        std::u16string decodedData;
        bn::decode_b64(encodedData.begin(), encodedData.end(), std::back_inserter(decodedData));
        return Napi::Value::From(info.Env(), decodedData);
    }

    Napi::Value Window::CreateEvent(const Napi::CallbackInfo& info)
    {
        auto env = info.Env();
        auto event = Napi::Object::New(env);

        event.Set(JS_TYPE_NAME, Napi::String::New(env, ""));
        event.Set(JS_BUBBLES_NAME, Napi::Boolean::New(env, false));
        event.Set(JS_CANCELABLE_NAME, Napi::Boolean::New(env, false));
        event.Set(JS_INIT_EVENT_NAME, Napi::Function::New(env, [](const Napi::CallbackInfo& info) {
            auto event = info.This().As<Napi::Object>();
            event.Set(JS_TYPE_NAME, info[0].IsUndefined() ? Napi::String::New(info.Env(), "") : info[0].ToString());
            event.Set(JS_BUBBLES_NAME, Napi::Boolean::New(info.Env(), info[1].ToBoolean()));
            event.Set(JS_CANCELABLE_NAME, Napi::Boolean::New(info.Env(), info[2].ToBoolean()));
        }, JS_INIT_EVENT_NAME));

        return event;
    }

    void Window::AddEventListener(const Napi::CallbackInfo& /*info*/)
    {
        // TODO: handle events
    }

    void Window::RemoveEventListener(const Napi::CallbackInfo& /*info*/)
    {
        // TODO: handle events
    }

    Napi::Value Window::GetDevicePixelRatio(const Napi::CallbackInfo& info)
    {
        auto env{info.Env()};
        try
        {
            return Napi::Value::From(env, Graphics::DeviceContext::GetFromJavaScript(env).GetDevicePixelRatio());
        }
        catch (const Napi::Error&)
        {
            // No graphics device context is registered (e.g. the NativeWebGPU /
            // WebGPU backend, which does not create a bgfx Graphics device).
            // Default to a 1.0 device-pixel ratio so windowing consumers — e.g.
            // WebGPUEngine's constructor, which reads devicePixelRatio — work
            // without a bgfx device rather than throwing "Invalid argument".
            return Napi::Value::From(env, 1.0f);
        }
    }

    Napi::Value Window::GetInnerWidth(const Napi::CallbackInfo& info)
    {
        // DeviceContext dimensions are logical pixels, before hardware scaling.
        return Napi::Number::New(info.Env(), Graphics::DeviceContext::GetFromJavaScript(info.Env()).GetWidth());
    }

    Napi::Value Window::GetInnerHeight(const Napi::CallbackInfo& info)
    {
        return Napi::Number::New(info.Env(), Graphics::DeviceContext::GetFromJavaScript(info.Env()).GetHeight());
    }
}

namespace Babylon::Polyfills::Window
{
    void BABYLON_API Initialize(Napi::Env env)
    {
        Internal::Window::Initialize(env);
    }
}
