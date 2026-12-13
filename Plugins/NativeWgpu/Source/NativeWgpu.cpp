#include <Babylon/Plugins/NativeWgpu.h>
#include <Babylon/JsRuntime.h>
#include <Babylon/JsRuntimeScheduler.h>
#include <Babylon/Graphics/WgpuInterop.h>
#include <Babylon/Graphics/DeviceContext.h>

#include <napi/env.h>
#include <napi/napi.h>

#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstdint>
#include <mutex>
#include <functional>
#ifdef BABYLON_NATIVE_WEBGPU_TEST_HOOKS
#include <future>
#endif
#include <initializer_list>
#include <limits>
#include <memory>
#include <optional>
#include <sstream>
#include <stdexcept>
#include <string>
#include <string_view>
#include <type_traits>
#include <unordered_map>
#include <vector>
#include <utility>
#ifdef __ANDROID__
#include <Babylon/Graphics/ExternalImagePixels.h>
#endif

namespace Babylon::Plugins::NativeWgpu
{
    namespace
    {
        std::atomic_bool g_sawWebGpuDrawCall{false};
        std::atomic_uint64_t g_renderPipelineCreateCount{0};
        std::atomic_uint64_t g_asyncRenderPipelineCreateCount{0};
        std::atomic_uint64_t g_commandEncoderCreateCount{0};
        std::atomic_uint64_t g_renderPassBeginCount{0};
        std::atomic_uint64_t g_queueSubmitCount{0};
        std::atomic_uint64_t g_drawCallCount{0};
        std::atomic_uint64_t g_multiDrawIndirectCallCount{0};
        std::atomic_uint64_t g_multiDrawIndirectDrawCount{0};
        std::atomic_uint64_t g_renderPassCommandStreamCount{0};
        std::atomic_uint64_t g_renderPassCommandStreamWordCount{0};
        std::atomic_uint64_t g_renderPassCommandStreamDisabledCount{0};
        std::mutex g_renderPassCommandStreamDisabledReasonMutex;
        std::string g_renderPassCommandStreamDisabledReason;

        // Version of the render-pass command-stream encoding decoded by
        // babylon_wgpu_native_render_pass_record_commands (opcodes 1-14). Must match
        // WebGPURenderPassCommandStreamProtocolVersion in Babylon.js; a mismatch makes
        // the engine fall back to direct encoder calls instead of recording.
        constexpr uint32_t RENDER_PASS_COMMAND_STREAM_PROTOCOL_VERSION = 1;

        // Implements Babylon.js' IWebGPURenderPassCommandRecorderProvider for this
        // backend (webgpuRenderPassCommandStream.ts). Applications install it with
        //   engine.renderPassCommandRecorderProvider =
        //       navigator.gpu.__babylonNativeRenderPassCommandRecorderProvider;
        // It is plain JavaScript on purpose: isEnabled and getResourceId run once per
        // draw and must not cross into native; only the one-time failure report does.
        constexpr const char* JS_RENDER_PASS_COMMAND_RECORDER_PROVIDER_SOURCE = R"javascript(
(function () {
    "use strict";
    const gpu = navigator.gpu;
    const handleIdName = "__babylonNativeWebGPUHandleId";
    const protocolVersion = gpu._renderPassCommandStreamProtocolVersion;
    let enabled = true;
    const provider = {
        protocolVersion: protocolVersion,
        // The decoder records each batch all-or-nothing: a rejected batch has recorded
        // nothing, so the engine may replay it through direct encoder calls.
        recordsAtomically: true,
        isEnabled: function () {
            return enabled;
        },
        getResourceId: function (resource) {
            const id = resource ? resource[handleIdName] : 0;
            return typeof id === "number" && id > 0 ? id : 0;
        },
        getLastError: function () {
            const stats = typeof gpu._backendStats === "function" ? gpu._backendStats() : null;
            return stats && typeof stats.lastError === "string" && stats.lastError.length > 0 ? stats.lastError : undefined;
        },
        onDisabled: function (info) {
            enabled = false;
            gpu._reportRenderPassCommandStreamDisabled(String(info.reason), String(info.message), Number(info.replayedDrawCount) || 0);
        }
    };
    Object.defineProperty(gpu, "__babylonNativeRenderPassCommandRecorderProvider", {
        value: Object.freeze(provider),
        enumerable: false,
        configurable: true,
        writable: false
    });
})();
)javascript";
        constexpr const char* JS_RENDER_PASS_COMMAND_RECORDER_PROVIDER_URL = "babylon-native://plugins/NativeWebGPU/renderPassCommandRecorderProvider.js";
        std::atomic_uint64_t g_textureCreateCount{0};
        std::atomic_uint64_t g_textureViewCreateCount{0};
        std::atomic_uint64_t g_bindGroupCreateCount{0};
        std::atomic_uint64_t g_bufferCreateCount{0};
        std::atomic_uint64_t g_bufferRequestedBytes{0};
        std::atomic_uint64_t g_nextCanvasContextId{1};
        constexpr auto kBackendMode = "wgpu-native-command-recording";
        constexpr auto kWebGpuDeveloperFeaturesMode = "webgpu-developer-features";
        constexpr auto kUnsafeWebGpuMode = "unsafe-webgpu";
        constexpr uint32_t kBufferUsageMapRead = 0x0001;
        constexpr uint32_t kBufferUsageMapWrite = 0x0002;

        constexpr auto JS_NAVIGATOR_NAME = "navigator";
        constexpr auto JS_GPU_NAME = "gpu";
        constexpr auto JS_NATIVE_HANDLE_NAME = "__babylonNativeWebGPUHandle";
        constexpr auto JS_NATIVE_HANDLE_ID_NAME = "__babylonNativeWebGPUHandleId";
        constexpr auto JS_NATIVE_HANDLE_KIND_NAME = "__babylonNativeWebGPUHandleKind";
        constexpr auto JS_NATIVE_JSON_REPLACER_NAME = "__nativeWebGpuJsonReplacer";
        constexpr auto JS_MAPPED_ARRAY_BUFFER_BRIDGE_NAME = "__babylonNativeWebGPUMappedArrayBufferBridge";
        constexpr auto JS_REQUEST_ANIMATION_FRAME_NAME = "requestAnimationFrame";
        constexpr auto JS_CANCEL_ANIMATION_FRAME_NAME = "cancelAnimationFrame";
        constexpr auto JS_ANIMATION_FRAME_STATE_NAME = "__babylonNativeWebGpuAnimationFrameState";
        constexpr auto JS_ANIMATION_FRAME_CALLBACKS_NAME = "callbacks";
        constexpr auto JS_ANIMATION_FRAME_ACTIVE_CALLBACKS_NAME = "activeCallbacks";
        constexpr auto JS_ANIMATION_FRAME_PENDING_IDS_NAME = "pendingIds";
        constexpr auto JS_ANIMATION_FRAME_NEXT_ID_NAME = "nextId";

        enum class NativeResourceKind : uint32_t
        {
            Buffer = 1,
            Texture = 2,
            TextureView = 3,
            Sampler = 4,
            ShaderModule = 5,
            BindGroupLayout = 6,
            PipelineLayout = 7,
            BindGroup = 8,
            RenderPipeline = 9,
            CommandEncoder = 10,
            RenderPass = 11,
            CommandBuffer = 12,
            ComputePipeline = 13,
            ComputePass = 14,
            QuerySet = 15,
            RenderBundleEncoder = 16,
            RenderBundle = 17,
        };

        struct MappedRangeState final
        {
            size_t Offset{};
            size_t Size{};
            Napi::Reference<Napi::ArrayBuffer> ArrayBuffer{};
        };

        struct NativeDeviceState;
        struct DeviceRegistry;

        struct NativeHandleState final
        {
            std::shared_ptr<NativeDeviceState> Device{};
            NativeResourceKind Kind{};
            uint64_t Id{};
            bool CommandBrand{};
            size_t Size{};
            uint32_t Usage{};
            bool Mapped{};
            bool MapPending{};
            bool BackendMapPending{};
            uint64_t MapGeneration{};
            Napi::ObjectReference Object{};
            bool MappedForWrite{};
            size_t MappedOffset{};
            size_t MappedSize{};
            std::vector<MappedRangeState> MappedRanges{};
        };

        struct GpuError final
        {
            uint32_t Kind{};
            std::string Message{};
        };

        struct ErrorScope final
        {
            uint32_t Filter{};
            std::optional<GpuError> Error{};
            size_t Pending{};
            std::shared_ptr<Napi::Promise::Deferred> Deferred{};
            std::weak_ptr<NativeDeviceState> Device{};
        };

        struct NativeDeviceState final
        {
            uint64_t Id{};
            bool TimestampQueryEnabled{};
            bool Destroyed{};
            Napi::ObjectReference Object{}; // Weak: listeners must not root the device through C++.
            std::shared_ptr<Napi::Promise::Deferred> Lost{};
            using HandleOwner = std::shared_ptr<NativeHandleState>;
            std::unordered_map<HandleOwner*, std::weak_ptr<NativeHandleState>> Resources{};
            std::array<Napi::Reference<Napi::External<HandleOwner>>, 3> CommandBrands{};
            std::vector<std::shared_ptr<ErrorScope>> Scopes{};
            std::weak_ptr<DeviceRegistry> Registry{};
        };

        using ErrorScopeList = std::vector<std::shared_ptr<ErrorScope>>;
        thread_local std::shared_ptr<NativeDeviceState> g_activeDevice{};
        thread_local const ErrorScopeList* g_activeScopes{};
        thread_local bool g_rejectedOperation{};
        std::atomic_uint64_t g_nextDeviceId{1};
        constexpr auto JS_DEVICE_STATE_NAME = "__babylonNativeWebGPUDevice";
        constexpr auto JS_DEVICE_REGISTRY_NAME = "__babylonNativeWebGPUDevices";

        void DestroyDevice(Napi::Env env, const std::shared_ptr<NativeDeviceState>& device,
            const char* reason, const std::string& message);

        Napi::Object CreateGpuError(Napi::Env env, const GpuError& error)
        {
            const char* name = error.Kind == 2 ? "GPUOutOfMemoryError" : error.Kind == 3 ? "GPUInternalError" : "GPUValidationError";
            auto constructor = env.Global().Get(name).As<Napi::Function>();
            return constructor.New({Napi::String::New(env, error.Message)});
        }

        Napi::Object CreateDomException(Napi::Env env, const char* name, const std::string& message)
        {
            return env.Global().Get("DOMException").As<Napi::Function>().New({
                Napi::String::New(env, message), Napi::String::New(env, name)});
        }

        void SettleErrorScope(Napi::Env env, const std::shared_ptr<ErrorScope>& scope)
        {
            if (!scope->Deferred || scope->Pending != 0)
            {
                return;
            }
            const auto device = scope->Device.lock();
            auto deferred = std::move(scope->Deferred);
            if (scope->Error && device && !device->Destroyed)
            {
                deferred->Resolve(CreateGpuError(env, *scope->Error));
            }
            else
            {
                deferred->Resolve(env.Null());
            }
        }

        void DispatchUncapturedError(Napi::Env env, const std::shared_ptr<NativeDeviceState>& device, const GpuError& error)
        {
            auto& runtime = Babylon::JsRuntime::GetFromJavaScript(env);
            runtime.Dispatch([device, error](Napi::Env callbackEnv) {
                auto object = device->Object.Value();
                if (object.IsEmpty()) return;
                auto init = Napi::Object::New(callbackEnv);
                init.Set("error", CreateGpuError(callbackEnv, error));
                init.Set("cancelable", true);
                auto event = callbackEnv.Global().Get("GPUUncapturedErrorEvent").As<Napi::Function>().New({
                    Napi::String::New(callbackEnv, "uncapturederror"), init});
                auto dispatch = object.Get("dispatchEvent");
                if (dispatch.IsFunction()) dispatch.As<Napi::Function>().Call(object, {event});
            });
        }

        void ReportGpuError(Napi::Env env, const std::shared_ptr<NativeDeviceState>& device, GpuError error)
        {
            if (!device || device->Destroyed) return;
            const auto& scopes = device == g_activeDevice && g_activeScopes ? *g_activeScopes : device->Scopes;
            for (auto scope = scopes.rbegin(); scope != scopes.rend(); ++scope)
            {
                if ((*scope)->Filter == error.Kind)
                {
                    if (!(*scope)->Error) (*scope)->Error = std::move(error);
                    return; // Only the first matching scope captures, even if already occupied.
                }
            }
            DispatchUncapturedError(env, device, error);
        }

        struct DeviceRegistry final : std::enable_shared_from_this<DeviceRegistry>
        {
            Babylon::JsRuntimeScheduler Scheduler;
            std::unordered_map<uint64_t, std::weak_ptr<NativeDeviceState>> Devices{};
            std::weak_ptr<DeviceRegistry> WeakSelf{};
            std::atomic_bool Stopped{};
            std::atomic_bool WakePending{};

            explicit DeviceRegistry(Babylon::JsRuntime& runtime) : Scheduler{runtime} {}

            struct CompletionWake {
                Babylon::JsRuntimeScheduler Scheduler;
                std::weak_ptr<DeviceRegistry> Registry;
                uint64_t Id;
            };
            uint64_t NextCompletion{};
            std::unordered_map<uint64_t, std::function<void(Napi::Env, bool)>> Completions;

            uintptr_t AddCompletion(std::function<void(Napi::Env, bool)> completion)
            {
                const auto id = ++NextCompletion;
                auto wake = std::make_unique<CompletionWake>(CompletionWake{Scheduler, WeakSelf, id});
                Completions.emplace(id, std::move(completion));
                return reinterpret_cast<uintptr_t>(wake.release());
            }

            static void Completed(uintptr_t context, bool success) noexcept
            {
                // Only the JS thread owns the promises and resource references.
                std::unique_ptr<CompletionWake> wake{reinterpret_cast<CompletionWake*>(context)};
                try {
                    wake->Scheduler([weak = wake->Registry, id = wake->Id, success](Napi::Env env) {
                        auto registry = weak.lock();
                        if (!registry || registry->Stopped) return;
                        auto node = registry->Completions.extract(id);
                        if (!node.empty()) node.mapped()(env, success);
                    });
                } catch (...) {
                    // Dispatch is no longer available during runtime shutdown.
                }
            }

            void Drain(Napi::Env env)
            {
                uint64_t id{};
                uint32_t kind{};
                std::array<char, 2048> buffer{};
                for (;;)
                {
                    const auto required = babylon_wgpu_native_take_error(&id, &kind, buffer.data(), buffer.size());
                    if (required == 0) break;
                    std::string message;
                    if (required > buffer.size())
                    {
                        std::vector<char> extended(required);
                        babylon_wgpu_native_take_error(&id, &kind, extended.data(), extended.size());
                        message = extended.data();
                    }
                    else message = buffer.data();
                    if (id == 0 && kind != 4)
                    {
                        std::fprintf(stderr, "NativeWebGPU renderer error: %s\n", message.c_str());
                        continue;
                    }
                    for (auto it = Devices.begin(); it != Devices.end();)
                    {
                        auto device = it->second.lock();
                        if (!device) { it = Devices.erase(it); continue; }
                        ++it;
                        if (kind == 4) DestroyDevice(env, device, "unknown", message);
                        else if (id == device->Id) ReportGpuError(env, device, {kind, message});
                    }
                }
            }

            static void Wake(void* data)
            {
                auto registry = static_cast<std::weak_ptr<DeviceRegistry>*>(data)->lock();
                if (!registry || registry->Stopped || registry->WakePending.exchange(true)) return;
                try
                {
                    registry->Scheduler([registry](Napi::Env env) {
                        registry->WakePending = false;
                        if (!registry->Stopped) registry->Drain(env);
                    });
                }
                catch (...) { registry->WakePending = false; }
            }
        };

        std::shared_ptr<DeviceRegistry> GetDeviceRegistry(Napi::Env env)
        {
            auto native = JsRuntime::NativeObject::GetFromJavaScript(env);
            if (!native.Has(JS_DEVICE_REGISTRY_NAME))
            {
                auto registry = std::make_shared<DeviceRegistry>(Babylon::JsRuntime::GetFromJavaScript(env));
                registry->WeakSelf = registry;
                native.Set(JS_DEVICE_REGISTRY_NAME, Napi::External<std::shared_ptr<DeviceRegistry>>::New(env,
                    new std::shared_ptr<DeviceRegistry>{registry}, [](Napi::Env, std::shared_ptr<DeviceRegistry>* holder) {
                        (*holder)->Stopped = true;
                        (*holder)->Completions.clear();
                        babylon_wgpu_native_set_error_notify(nullptr, &(*holder)->WeakSelf);
                        delete holder;
                    }));
                babylon_wgpu_native_set_error_notify(&DeviceRegistry::Wake, &registry->WeakSelf);
            }
            return *native.Get(JS_DEVICE_REGISTRY_NAME).As<Napi::External<std::shared_ptr<DeviceRegistry>>>().Data();
        }

        class DeviceCall final
        {
        public:
            DeviceCall(const std::shared_ptr<NativeDeviceState>& device, const ErrorScopeList* scopes = nullptr)
                : m_previous{g_activeDevice}, m_scopes{g_activeScopes}, m_rejected{g_rejectedOperation}
            {
                g_activeDevice = device;
                g_activeScopes = scopes;
                g_rejectedOperation = false;
                babylon_wgpu_native_set_error_device(device ? device->Id : 0, !device || !device->Destroyed);
            }
            ~DeviceCall()
            {
                g_activeDevice = m_previous;
                g_activeScopes = m_scopes;
                g_rejectedOperation = m_rejected;
                babylon_wgpu_native_set_error_device(m_previous ? m_previous->Id : 0,
                    (!m_previous || !m_previous->Destroyed) && !m_rejected);
            }
        private:
            std::shared_ptr<NativeDeviceState> m_previous;
            const ErrorScopeList* m_scopes;
            bool m_rejected;
        };

        NativeHandleState* GetNativeHandleState(const Napi::Value& value);

        template<bool ResourceMethod = false, typename Callback>
        Napi::Function MakeGpuFunction(Napi::Env env, Callback callback, const char* name = nullptr)
        {
            auto device = ResourceMethod ? std::shared_ptr<NativeDeviceState>{} : g_activeDevice;
            return Napi::Function::New(env, [device, callback = std::move(callback)](const Napi::CallbackInfo& info) -> Napi::Value {
                auto owner = device;
                NativeHandleState* receiver{};
                if constexpr (ResourceMethod)
                {
                    // Shared prototype methods are installed before devices exist.
                    receiver = GetNativeHandleState(info.This());
                    owner = receiver ? receiver->Device : nullptr;
                }
                DeviceCall call{owner};
                auto registry = owner ? owner->Registry.lock() : nullptr;
                try
                {
                    Napi::Value result = info.Env().Undefined();
                    auto invoke = [&]() -> decltype(auto) {
                        if constexpr (std::is_invocable_v<Callback, const Napi::CallbackInfo&, NativeHandleState*>)
                            return callback(info, receiver);
                        else
                            return callback(info);
                    };
                    if constexpr (std::is_void_v<decltype(invoke())>) invoke();
                    else result = invoke();
                    if (registry) registry->Drain(info.Env());
                    return result;
                }
                catch (...)
                {
                    if (registry) registry->Drain(info.Env());
                    throw;
                }
            }, name);
        }

        void SetGpuPrototype(Napi::Object object, const char* name)
        {
            auto env = object.Env();
            auto prototype = env.Global().Get(name).As<Napi::Object>().Get("prototype");
            auto objectConstructor = env.Global().Get("Object").As<Napi::Object>();
            objectConstructor.Get("setPrototypeOf").As<Napi::Function>().Call(objectConstructor, {object, prototype});
        }

        // Babylon.js only batches render-pass commands into GPURenderPassEncoder._recordCommands
        // when the host installs an IWebGPURenderPassCommandRecorderProvider on the engine
        // (WebGPUEngine.renderPassCommandRecorderProvider). Install this backend's provider
        // (navigator.gpu.__babylonNativeRenderPassCommandRecorderProvider, defined by
        // JS_RENDER_PASS_COMMAND_RECORDER_PROVIDER_SOURCE) on every WebGPUEngine by default, so
        // hosts do not have to opt in per engine:
        //   - engines loaded through the BABYLON UMD global are covered automatically, as long as
        //     this plugin is initialized before the Babylon.js bundle is evaluated;
        //   - module-bundled apps (no BABYLON global) assign the provider themselves, or call
        //     navigator.gpu._installRenderPassCommandRecorderProvider(WebGPUEngine).
        // An application turns recording off for an engine by setting its
        // renderPassCommandRecorderProvider back to null (e.g. for A/B measurements).
        // Babylon.js builds without the provider property are left untouched.
        void InstallRenderPassCommandRecorderProviderByDefault(Napi::Env env, Napi::Object gpu)
        {
            const auto install = Napi::Eval(env, R"JS(
                ((gpu) => {
                    const provider = gpu.__babylonNativeRenderPassCommandRecorderProvider;
                    if (!provider) {
                        return;
                    }
                    const patched = new WeakSet();
                    const installOnEngineClass = (engineClass) => {
                        const prototype = engineClass && engineClass.prototype;
                        if (!prototype || typeof prototype.initAsync !== "function" || patched.has(prototype)) {
                            return false;
                        }
                        // Only Babylon.js builds that carry the command-stream lowering have the accessor.
                        if (!("renderPassCommandRecorderProvider" in prototype)) {
                            return false;
                        }
                        patched.add(prototype);
                        const initAsync = prototype.initAsync;
                        prototype.initAsync = function (...args) {
                            return initAsync.apply(this, args).then((result) => {
                                // Leave a provider the application installed itself in place.
                                if (!this.renderPassCommandRecorderProvider) {
                                    this.renderPassCommandRecorderProvider = provider;
                                }
                                return result;
                            });
                        };
                        return true;
                    };
                    Object.defineProperty(gpu, "_installRenderPassCommandRecorderProvider", { value: installOnEngineClass, configurable: true });

                    // The UMD bundle assigns an empty globalThis.BABYLON namespace and then fills it
                    // with plain assignments (BABYLON.WebGPUEngine = ...). Observe both assignments,
                    // turning each accessor back into an ordinary data property as it fires, so
                    // nothing remains visible once Babylon.js has loaded. A bundle that exports
                    // differently just replaces the accessor and is left without a provider.
                    const observeAssignment = (target, name, onValue) => {
                        const existing = Object.getOwnPropertyDescriptor(target, name);
                        if (existing && existing.value) {
                            return onValue(existing.value);
                        }
                        if (existing && !existing.configurable) {
                            return;
                        }
                        Object.defineProperty(target, name, {
                            configurable: true,
                            enumerable: true,
                            get: () => undefined,
                            set: (value) => {
                                Object.defineProperty(target, name, { value, writable: true, enumerable: true, configurable: true });
                                if (value) {
                                    onValue(value);
                                }
                            },
                        });
                    };
                    observeAssignment(globalThis, "BABYLON", (babylon) => {
                        if (typeof babylon === "object" || typeof babylon === "function") {
                            observeAssignment(babylon, "WebGPUEngine", installOnEngineClass);
                        }
                    });
                })
            )JS", "babylon-native://plugins/NativeWgpu/renderPassCommandRecorderProviderDefaultInstall.js").As<Napi::Function>();
            install.Call({gpu});
        }

        void InstallGpuInterfaces(Napi::Env env)
        {
            Napi::Eval(env, R"JS(
                (() => {
                    // Headless hosts need the non-DOM EventTarget contract for GPUDevice.
                    // Reuse a host implementation when available; no canvas/DOM objects are needed.
                    if (!globalThis.EventTarget || !globalThis.Event) {
                        const events = new WeakMap(), targets = new WeakMap();
                        class Event {
                            constructor(type, init = {}) {
                                events.set(this, { type: String(type), bubbles: !!init.bubbles,
                                    cancelable: !!init.cancelable, composed: !!init.composed,
                                    target: null, currentTarget: null, eventPhase: 0, defaultPrevented: false,
                                    stopped: false, immediate: false, passive: false, dispatching: false,
                                    timeStamp: globalThis.performance?.now() ?? Date.now() });
                            }
                            preventDefault() { const s = events.get(this); if (s.cancelable && !s.passive) s.defaultPrevented = true; }
                            stopPropagation() { events.get(this).stopped = true; }
                            stopImmediatePropagation() { const s = events.get(this); s.stopped = s.immediate = true; }
                            composedPath() { const s = events.get(this); return s.currentTarget ? [s.currentTarget] : []; }
                            get isTrusted() { return false; }
                        }
                        for (const key of ['type', 'bubbles', 'cancelable', 'composed', 'target',
                            'currentTarget', 'eventPhase', 'defaultPrevented', 'timeStamp']) {
                            Object.defineProperty(Event.prototype, key, { get() { return events.get(this)[key]; } });
                        }
                        class EventTarget {
                            constructor() { targets.set(this, []); }
                            addEventListener(type, callback, options = {}) {
                                if (callback == null) return;
                                const capture = typeof options === 'boolean' ? options : !!options?.capture;
                                const list = targets.get(this), signal = options?.signal;
                                type = String(type);
                                if (signal?.aborted || list.some(l => l.type === type && l.callback === callback && l.capture === capture)) return;
                                const listener = { type, callback, capture, once: !!options?.once, passive: !!options?.passive, removed: false };
                                list.push(listener);
                                signal?.addEventListener('abort', () => this.removeEventListener(type, callback, capture), { once: true });
                            }
                            removeEventListener(type, callback, options = {}) {
                                const capture = typeof options === 'boolean' ? options : !!options?.capture;
                                const list = targets.get(this);
                                const index = list.findIndex(l => l.type === String(type) && l.callback === callback && l.capture === capture);
                                if (index >= 0) { list[index].removed = true; list.splice(index, 1); }
                            }
                            dispatchEvent(event) {
                                const s = events.get(event);
                                if (!s) throw new TypeError('Expected Event');
                                if (s.dispatching) throw new DOMException('Event is already being dispatched', 'InvalidStateError');
                                s.dispatching = true; s.target = s.currentTarget = this; s.eventPhase = 2;
                                const listeners = [...targets.get(this)];
                                for (const capture of [true, false]) for (const l of listeners) {
                                    if (s.immediate || l.removed || l.type !== s.type || l.capture !== capture) continue;
                                    if (l.once) this.removeEventListener(l.type, l.callback, l.capture);
                                    s.passive = l.passive;
                                    try {
                                        if (typeof l.callback === 'function') l.callback.call(this, event);
                                        else l.callback.handleEvent(event);
                                    } catch (error) { globalThis.console?.error(error); }
                                }
                                s.dispatching = s.stopped = s.immediate = s.passive = false;
                                s.currentTarget = null; s.eventPhase = 0;
                                return !s.defaultPrevented;
                            }
                        }
                        Object.assign(globalThis, { Event, EventTarget });
                    }
                    for (const name of ['GPU', 'GPUAdapter', 'GPUDevice', 'GPUQueue', 'GPUBuffer', 'GPUTexture',
                        'GPUTextureView', 'GPUSampler', 'GPUShaderModule', 'GPUBindGroupLayout', 'GPUPipelineLayout',
                        'GPUBindGroup', 'GPURenderPipeline', 'GPUComputePipeline', 'GPUCommandEncoder',
                        'GPURenderPassEncoder', 'GPUComputePassEncoder', 'GPUCommandBuffer',
                        'GPURenderBundleEncoder', 'GPURenderBundle', 'GPUQuerySet', 'GPUCanvasContext', 'GPUDeviceLostInfo']) {
                        if (globalThis[name]) continue;
                        const ctor = { [name]: class { constructor() { throw new TypeError('Illegal constructor'); } } }[name];
                        Object.defineProperty(ctor.prototype, Symbol.toStringTag, { value: name, configurable: true });
                        Object.defineProperty(globalThis, name, { value: ctor, writable: true, configurable: true });
                    }
                    if (!globalThis.DOMException) {
                        globalThis.DOMException = class DOMException extends Error {
                            constructor(message = '', name = 'Error') {
                                super(String(message));
                                this.name = String(name);
                            }
                            get code() { return ({ AbortError: 20, InvalidStateError: 11, NotSupportedError: 9 })[this.name] || 0; }
                        };
                    }
                    Object.setPrototypeOf(GPUDevice.prototype, EventTarget.prototype);
                    const handlers = new WeakMap();
                    Object.defineProperty(GPUDevice.prototype, 'onuncapturederror', {
                        configurable: true, enumerable: true,
                        get() { return handlers.get(this)?.callback ?? null; },
                        set(callback) {
                            let entry = handlers.get(this);
                            if (typeof callback !== 'function') {
                                if (entry) this.removeEventListener('uncapturederror', entry.listener);
                                handlers.delete(this);
                            } else if (entry) entry.callback = callback;
                            else {
                                entry = { callback, listener: event => handlers.get(this)?.callback.call(this, event) };
                                handlers.set(this, entry);
                                this.addEventListener('uncapturederror', entry.listener);
                            }
                        }
                    });
                    class GPUError {
                        constructor(message) {
                            if (new.target === GPUError) throw new TypeError('Illegal constructor');
                            Object.defineProperty(this, 'message', { value: String(message), enumerable: true });
                        }
                    }
                    class GPUValidationError extends GPUError { constructor(message) { super(message); } }
                    class GPUInternalError extends GPUError { constructor(message) { super(message); } }
                    class GPUOutOfMemoryError extends GPUError { constructor(message) { super(message); } }
                    class GPUPipelineError extends DOMException {
                        constructor(message, options) {
                            super(message, 'GPUPipelineError');
                            if (!['validation', 'internal'].includes(options?.reason)) throw new TypeError('Invalid GPUPipelineErrorReason');
                            Object.defineProperty(this, 'reason', { value: options.reason, enumerable: true });
                        }
                    }
                    class GPUUncapturedErrorEvent extends Event {
                        constructor(type, init) {
                            super(type, init);
                            if (!(init?.error instanceof GPUError)) throw new TypeError('GPUError is required');
                            Object.defineProperty(this, 'error', { value: init.error, enumerable: true });
                        }
                    }
                    Object.assign(globalThis, { GPUError, GPUValidationError, GPUInternalError,
                        GPUOutOfMemoryError, GPUPipelineError, GPUUncapturedErrorEvent });
                })();
            )JS", "native-webgpu-interfaces.js");
        }

        struct ByteSpan final
        {
            const uint8_t* Data{};
            size_t Size{};
        };

        struct TextureDescriptorData final
        {
            std::string Label{};
            std::string Format{"bgra8unorm"};
            std::string Dimension{"2d"};
            uint32_t Width{1};
            uint32_t Height{1};
            uint32_t DepthOrArrayLayers{1};
            uint32_t MipLevelCount{1};
            uint32_t SampleCount{1};
            uint32_t Usage{16};
        };

        struct CanvasContextState final
        {
            std::shared_ptr<NativeDeviceState> Device{};
            uint64_t CanvasId{};
            std::string Format{"bgra8unorm"};
            uint32_t Width{1280};
            uint32_t Height{720};
            uint32_t Usage{16};
            bool Configured{};
            bool Destroyed{};
            Napi::ObjectReference CachedTexture{};
        };



        void InstallAnimationFrameFunctions(Napi::Env env)
        {
            auto global = env.Global();
            if (global.Get(JS_REQUEST_ANIMATION_FRAME_NAME).IsFunction())
            {
                return;
            }

            auto state = Napi::Object::New(env);
            state.Set(JS_ANIMATION_FRAME_CALLBACKS_NAME, Napi::Object::New(env));
            state.Set(JS_ANIMATION_FRAME_ACTIVE_CALLBACKS_NAME, Napi::Object::New(env));
            state.Set(JS_ANIMATION_FRAME_PENDING_IDS_NAME, Napi::Array::New(env));
            state.Set(JS_ANIMATION_FRAME_NEXT_ID_NAME, Napi::Number::New(env, 1));
            global.Set(JS_ANIMATION_FRAME_STATE_NAME, state);

            global.Set(JS_REQUEST_ANIMATION_FRAME_NAME, Napi::Function::New(env, [](const Napi::CallbackInfo& info) -> Napi::Value {
                auto env = info.Env();
                if (info.Length() == 0 || !info[0].IsFunction())
                {
                    Napi::TypeError::New(env, "requestAnimationFrame requires a callback.").ThrowAsJavaScriptException();
                    return env.Undefined();
                }

                auto state = env.Global().Get(JS_ANIMATION_FRAME_STATE_NAME).As<Napi::Object>();
                auto callbacks = state.Get(JS_ANIMATION_FRAME_CALLBACKS_NAME).As<Napi::Object>();
                auto activeCallbacks = state.Get(JS_ANIMATION_FRAME_ACTIVE_CALLBACKS_NAME).As<Napi::Object>();
                auto pendingIds = state.Get(JS_ANIMATION_FRAME_PENDING_IDS_NAME).As<Napi::Array>();
                auto id = state.Get(JS_ANIMATION_FRAME_NEXT_ID_NAME).As<Napi::Number>().Uint32Value();
                if (id == 0)
                {
                    id = 1;
                }

                const auto firstCandidate = id;
                while (callbacks.Has(id) || activeCallbacks.Has(id))
                {
                    ++id;
                    if (id == 0)
                    {
                        id = 1;
                    }
                    if (id == firstCandidate)
                    {
                        Napi::Error::New(env, "requestAnimationFrame callback queue is full.").ThrowAsJavaScriptException();
                        return env.Undefined();
                    }
                }

                callbacks.Set(id, info[0]);
                pendingIds.Set(pendingIds.Length(), Napi::Number::New(env, id));
                auto nextId = id + 1;
                state.Set(JS_ANIMATION_FRAME_NEXT_ID_NAME, Napi::Number::New(env, nextId == 0 ? 1 : nextId));
                return Napi::Number::New(env, id);
            }, JS_REQUEST_ANIMATION_FRAME_NAME));

            global.Set(JS_CANCEL_ANIMATION_FRAME_NAME, Napi::Function::New(env, [](const Napi::CallbackInfo& info) -> Napi::Value {
                if (info.Length() > 0)
                {
                    auto state = info.Env().Global().Get(JS_ANIMATION_FRAME_STATE_NAME).As<Napi::Object>();
                    const auto id = info[0].ToNumber().Uint32Value();
                    state.Get(JS_ANIMATION_FRAME_CALLBACKS_NAME).As<Napi::Object>().Delete(id);
                    state.Get(JS_ANIMATION_FRAME_ACTIVE_CALLBACKS_NAME).As<Napi::Object>().Delete(id);
                }
                return info.Env().Undefined();
            }, JS_CANCEL_ANIMATION_FRAME_NAME));
        }

        struct CommandEncoderState final
        {
            Napi::ObjectReference RenderPass{};
            Napi::ObjectReference ComputePass{};
            Napi::ObjectReference CommandBuffer{};
        };

        std::string GetLastWgpuError()
        {
            std::array<char, 2048> buffer{};
            if (babylon_wgpu_get_last_error(buffer.data(), buffer.size()) && buffer[0] != '\0')
            {
                return buffer.data();
            }

            return {};
        }

        bool IsWebGpuTraceEnabled()
        {
            static const bool enabled = std::getenv("BABYLON_NATIVE_WEBGPU_TRACE") != nullptr;
            return enabled;
        }

        std::string NativeWebGpuErrorMessage(const char* message)
        {
            const auto detail = GetLastWgpuError();
            if (!detail.empty())
            {
                return std::string{message} + ": " + detail;
            }

            return message;
        }

        uint32_t ToUint32(const Napi::Value& value, uint32_t fallback)
        {
            if (!value.IsNumber())
            {
                return fallback;
            }

            const auto raw = value.As<Napi::Number>().Int64Value();
            if (raw <= 0)
            {
                return fallback;
            }

            return static_cast<uint32_t>(std::min<int64_t>(raw, std::numeric_limits<uint32_t>::max()));
        }

        double ToFiniteNumber(const Napi::Value& value, double fallback)
        {
            if (!value.IsNumber())
            {
                return fallback;
            }

            const auto raw = value.As<Napi::Number>().DoubleValue();
            return std::isfinite(raw) ? raw : fallback;
        }

        uint32_t ToNonNegativeUint32(double value)
        {
            if (value <= 0)
            {
                return 0;
            }

            return static_cast<uint32_t>(std::min<double>(std::floor(value), std::numeric_limits<uint32_t>::max()));
        }

        struct ScissorRect final
        {
            uint32_t X{};
            uint32_t Y{};
            uint32_t Width{};
            uint32_t Height{};
        };

        ScissorRect ReadScissorRect(const Napi::CallbackInfo& info)
        {
            auto x = info.Length() > 0 ? ToFiniteNumber(info[0], 0) : 0;
            auto y = info.Length() > 1 ? ToFiniteNumber(info[1], 0) : 0;
            auto width = info.Length() > 2 ? ToFiniteNumber(info[2], 1) : 1;
            auto height = info.Length() > 3 ? ToFiniteNumber(info[3], 1) : 1;

            if (x < 0)
            {
                width += x;
                x = 0;
            }
            if (y < 0)
            {
                height += y;
                y = 0;
            }

            return {
                ToNonNegativeUint32(x),
                ToNonNegativeUint32(y),
                ToNonNegativeUint32(width),
                ToNonNegativeUint32(height),
            };
        }

        std::vector<uint32_t> GetDynamicOffsets(const Napi::CallbackInfo& info, size_t index = 2)
        {
            std::vector<uint32_t> dynamicOffsets;
            if (info.Length() <= index || !(info[index].IsArray() || info[index].IsTypedArray()))
            {
                return dynamicOffsets;
            }

            const auto offsetObject = info[index].As<Napi::Object>();
            const uint32_t sourceLength = info[index].IsArray()
                ? info[index].As<Napi::Array>().Length()
                : static_cast<uint32_t>(info[index].As<Napi::TypedArray>().ElementLength());
            const uint32_t start = info.Length() > index + 1 ? ToUint32(info[index + 1], 0) : 0;
            const uint32_t available = start < sourceLength ? sourceLength - start : 0;
            const uint32_t count = info.Length() > index + 2 ? std::min(ToUint32(info[index + 2], available), available) : available;
            if (info[index].IsTypedArray())
            {
                const auto typedArray = info[index].As<Napi::TypedArray>();
                if (typedArray.TypedArrayType() == napi_typedarray_type::napi_uint32_array)
                {
                    const auto uint32Array = info[index].As<Napi::Uint32Array>();
                    const auto* source = uint32Array.Data() + start;
                    dynamicOffsets.assign(source, source + count);
                    return dynamicOffsets;
                }
            }
            dynamicOffsets.reserve(count);
            for (uint32_t i = 0; i < count; ++i)
            {
                dynamicOffsets.push_back(ToUint32(offsetObject.Get(start + i), 0));
            }
            return dynamicOffsets;
        }

        uint32_t GetUint32(const Napi::Object& object, const char* key, uint32_t fallback)
        {
            return object.Has(key) ? ToUint32(object.Get(key), fallback) : fallback;
        }

        bool GetBool(const Napi::Object& object, const char* key, bool fallback)
        {
            return object.Has(key) && object.Get(key).IsBoolean()
                ? object.Get(key).As<Napi::Boolean>().Value()
                : fallback;
        }

        uint32_t GetOriginCoordinate(const Napi::Value& origin, const char* key, uint32_t index)
        {
            if (origin.IsArray())
            {
                auto array = origin.As<Napi::Array>();
                return array.Length() > index ? ToUint32(array.Get(index), 0) : 0;
            }
            if (origin.IsObject())
            {
                return GetUint32(origin.As<Napi::Object>(), key, 0);
            }
            return 0;
        }

        std::string GetString(const Napi::Object& object, const char* key, std::string_view fallback = "")
        {
            if (!object.Has(key))
            {
                return std::string{fallback};
            }

            const auto value = object.Get(key);
            if (!value.IsString())
            {
                return std::string{fallback};
            }

            return value.As<Napi::String>().Utf8Value();
        }

        NativeHandleState* GetNativeHandleState(const Napi::Value& value)
        {
            if (!value.IsObject())
            {
                return nullptr;
            }

            auto object = value.As<Napi::Object>();
            auto handleValue = object.Get(JS_NATIVE_HANDLE_NAME);
            if (!handleValue.IsExternal())
            {
                return nullptr;
            }

            auto* handle = handleValue.As<Napi::External<std::shared_ptr<NativeHandleState>>>().Data()->get();
            if (!handle->CommandBrand) return handle;
            void* wrapped{};
            if (napi_unwrap(value.Env(), object, &wrapped) == napi_ok)
            {
                const auto it = handle->Device->Resources.find(static_cast<NativeDeviceState::HandleOwner*>(wrapped));
                if (it != handle->Device->Resources.end() && it->first->get()->Kind == handle->Kind)
                    return it->first->get();
            }
            // The single-use object still belongs to the original device after consumption.
            return handle;
        }

        bool ValidateHandleOwner(Napi::Env env, NativeHandleState& state)
        {
            if (state.Device && g_activeDevice && state.Device != g_activeDevice)
            {
                ReportGpuError(env, g_activeDevice, {1, "GPU resource belongs to a different GPUDevice."});
                g_rejectedOperation = true;
                babylon_wgpu_native_set_error_device(g_activeDevice->Id, false);
                return false;
            }
            return !state.Device || !state.Device->Destroyed;
        }

        uint64_t GetNativeHandleId(Napi::Env env, NativeHandleState* state, NativeResourceKind expectedKind)
        {
            if (state == nullptr || state->Id == 0 || state->Kind != expectedKind || !ValidateHandleOwner(env, *state))
            {
                return 0;
            }
            return state->Id;
        }

        uint64_t GetNativeHandleId(const Napi::Value& value, NativeResourceKind expectedKind)
        {
            return GetNativeHandleId(value.Env(), GetNativeHandleState(value), expectedKind);
        }

        void DestroyNativeHandleState(NativeHandleState* state)
        {
            if (state != nullptr && state->Id != 0)
            {
                babylon_wgpu_native_destroy_resource(static_cast<uint32_t>(state->Kind), state->Id);
                state->Id = 0;
            }
        }

        void FinalizeNativeHandleState(Napi::Env, std::shared_ptr<NativeHandleState>* holder)
        {
            auto* state = holder->get();
            if (state->Device) state->Device->Resources.erase(holder);
            DestroyNativeHandleState(state);
            delete holder;
        }

        Napi::Object AttachNativeHandle(Napi::Object object, NativeResourceKind kind, uint64_t id, size_t size = 0, uint32_t usage = 0, bool mapped = false, bool mappedForWrite = false)
        {
            auto state = std::make_shared<NativeHandleState>();
            state->Device = g_activeDevice;
            state->Kind = kind;
            state->Id = id;
            state->Size = size;
            state->Usage = usage;
            state->Mapped = mapped;
            state->MappedForWrite = mappedForWrite;
            state->MappedSize = mapped ? size : 0;
            using Owner = NativeDeviceState::HandleOwner;
            auto holder = std::make_unique<Owner>(state);
            const bool oneShot = kind == NativeResourceKind::CommandEncoder || kind == NativeResourceKind::RenderPass || kind == NativeResourceKind::CommandBuffer;
            if (oneShot && state->Device)
            {
                auto& weak = state->Device->CommandBrands[kind == NativeResourceKind::CommandEncoder ? 0 : kind == NativeResourceKind::RenderPass ? 1 : 2];
                auto brand = weak.IsEmpty() ? Napi::External<Owner>{} : weak.Value();
                if (brand.IsEmpty())
                {
                    auto closed = std::make_shared<NativeHandleState>();
                    closed->Kind = kind;
                    closed->Device = state->Device;
                    closed->CommandBrand = true;
                    brand = Napi::External<Owner>::New(object.Env(), new Owner(std::move(closed)), [](Napi::Env, Owner* value) { delete value; });
                    weak = Napi::Weak(brand);
                }
                object.DefineProperty(Napi::PropertyDescriptor::Value(JS_NATIVE_HANDLE_NAME, brand));
                const auto status = napi_wrap(object.Env(), object, holder.get(), [](napi_env env, void* data, void*) {
                    FinalizeNativeHandleState(env, static_cast<Owner*>(data));
                }, nullptr, nullptr);
                if (status != napi_ok) throw Napi::Error::New(object.Env(), "Unable to attach WebGPU command lifetime.");
            }
            else
            {
                object.Set(JS_NATIVE_HANDLE_NAME, Napi::External<Owner>::New(object.Env(), holder.get(), &FinalizeNativeHandleState));
            }
            auto* registered = holder.release();
            if (state->Device) state->Device->Resources.emplace(registered, state);
            object.Set(JS_NATIVE_HANDLE_ID_NAME, Napi::Number::From(object.Env(), static_cast<double>(id)));
            object.Set(JS_NATIVE_HANDLE_KIND_NAME, Napi::Number::From(object.Env(), static_cast<uint32_t>(kind)));
            constexpr std::array names{"GPUBuffer", "GPUTexture", "GPUTextureView", "GPUSampler", "GPUShaderModule",
                "GPUBindGroupLayout", "GPUPipelineLayout", "GPUBindGroup", "GPURenderPipeline", "GPUCommandEncoder",
                "GPURenderPassEncoder", "GPUCommandBuffer", "GPUComputePipeline", "GPUComputePassEncoder", "GPUQuerySet",
                "GPURenderBundleEncoder", "GPURenderBundle"};
            SetGpuPrototype(object, names[static_cast<size_t>(kind) - 1]);
            return object;
        }

        void RetireCommand(const Napi::Value& object, NativeResourceKind kind, NativeHandleState* state)
        {
            if (!state || state->Kind != kind || state->CommandBrand) return;
            state->Id = 0; // The Rust encoder/pass/command buffer has transferred its commands.
            if (!state->Device) return;
            void* wrapped{};
            if (napi_remove_wrap(object.Env(), object, &wrapped) == napi_ok)
                FinalizeNativeHandleState(object.Env(), static_cast<NativeDeviceState::HandleOwner*>(wrapped));
        }

        void AppendJsonString(std::string& output, std::string_view value)
        {
            output.push_back('"');
            for (char c : value)
            {
                switch (c)
                {
                    case '"':
                        output += "\\\"";
                        break;
                    case '\\':
                        output += "\\\\";
                        break;
                    case '\b':
                        output += "\\b";
                        break;
                    case '\f':
                        output += "\\f";
                        break;
                    case '\n':
                        output += "\\n";
                        break;
                    case '\r':
                        output += "\\r";
                        break;
                    case '\t':
                        output += "\\t";
                        break;
                    default:
                        if (static_cast<unsigned char>(c) < 0x20)
                        {
                            const auto byte = static_cast<unsigned char>(c);
                            output += "\\u00";
                            constexpr char kHex[] = "0123456789abcdef";
                            output.push_back(kHex[(byte >> 4) & 0xf]);
                            output.push_back(kHex[byte & 0xf]);
                        }
                        else
                        {
                            output.push_back(c);
                        }
                        break;
                }
            }
            output.push_back('"');
        }

        void AppendJsonValue(std::string& output, const Napi::Value& value, uint32_t depth = 0)
        {
            if (value.IsUndefined() || value.IsNull() || depth > 32)
            {
                output += "null";
                return;
            }

            if (auto* state = GetNativeHandleState(value); state != nullptr)
            {
                output += "{\"$nativeId\":";
                output += std::to_string(ValidateHandleOwner(value.Env(), *state) ? state->Id : 0);
                output += ",\"$nativeKind\":";
                output += std::to_string(static_cast<uint32_t>(state->Kind));
                output += "}";
                return;
            }

            if (value.IsBoolean())
            {
                output += value.As<Napi::Boolean>().Value() ? "true" : "false";
                return;
            }

            if (value.IsNumber())
            {
                output += value.As<Napi::Number>().ToString().Utf8Value();
                return;
            }

            if (value.IsString())
            {
                AppendJsonString(output, value.As<Napi::String>().Utf8Value());
                return;
            }

            if (value.IsArray())
            {
                auto array = value.As<Napi::Array>();
                output.push_back('[');
                bool first = true;
                for (uint32_t i = 0; i < array.Length(); ++i)
                {
                    if (!first)
                    {
                        output.push_back(',');
                    }
                    first = false;
                    AppendJsonValue(output, array.Get(i), depth + 1);
                }
                output.push_back(']');
                return;
            }

            if (!value.IsObject() || value.IsArrayBuffer() || value.IsTypedArray() || value.IsDataView())
            {
                output += "null";
                return;
            }

            auto object = value.As<Napi::Object>();
            auto names = object.GetPropertyNames();
            output.push_back('{');
            bool first = true;
            for (uint32_t i = 0; i < names.Length(); ++i)
            {
                auto keyValue = names.Get(i);
                if (!keyValue.IsString())
                {
                    continue;
                }
                auto key = keyValue.As<Napi::String>().Utf8Value();
                if (key == JS_NATIVE_HANDLE_NAME)
                {
                    continue;
                }
                if (key == JS_NATIVE_HANDLE_ID_NAME)
                {
                    continue;
                }
                if (key == JS_NATIVE_HANDLE_KIND_NAME)
                {
                    continue;
                }

                auto propertyValue = object.Get(key);
                if (propertyValue.IsUndefined() || propertyValue.IsFunction())
                {
                    continue;
                }

                if (!first)
                {
                    output.push_back(',');
                }
                first = false;
                AppendJsonString(output, key);
                output.push_back(':');
                AppendJsonValue(output, propertyValue, depth + 1);
            }
            output.push_back('}');
        }

        std::string ToJson(const Napi::Value& value)
        {
            auto env = value.Env();
            try
            {
                auto nativeObject = JsRuntime::NativeObject::GetFromJavaScript(env);
                Napi::Function replacer{};
                if (nativeObject.Has(JS_NATIVE_JSON_REPLACER_NAME) &&
                    nativeObject.Get(JS_NATIVE_JSON_REPLACER_NAME).IsFunction())
                {
                    replacer = nativeObject.Get(JS_NATIVE_JSON_REPLACER_NAME).As<Napi::Function>();
                }
                else
                {
                    replacer = Napi::Function::New(env, [](const Napi::CallbackInfo& info) -> Napi::Value {
                        if (info.Length() > 1 && info[1].IsObject())
                        {
                            auto object = info[1].As<Napi::Object>();
                            if (auto* state = GetNativeHandleState(object))
                            {
                                auto replacement = Napi::Object::New(info.Env());
                                replacement.Set("$nativeId", Napi::Number::New(info.Env(),
                                    static_cast<double>(ValidateHandleOwner(info.Env(), *state) ? state->Id : 0)));
                                replacement.Set("$nativeKind", Napi::Number::New(info.Env(), static_cast<uint32_t>(state->Kind)));
                                return replacement;
                            }
                        }
                        return info.Length() > 1 ? info[1] : info.Env().Undefined();
                    });
                    nativeObject.Set(JS_NATIVE_JSON_REPLACER_NAME, replacer);
                }

                auto jsonObjectValue = env.Global().Get("JSON");
                if (jsonObjectValue.IsObject())
                {
                    auto jsonObject = jsonObjectValue.As<Napi::Object>();
                    auto stringifyValue = jsonObject.Get("stringify");
                    if (stringifyValue.IsFunction())
                    {
                        auto result = stringifyValue.As<Napi::Function>().Call(jsonObject, {value, replacer});
                        if (result.IsString())
                        {
                            return result.As<Napi::String>().Utf8Value();
                        }
                    }
                }
            }
            catch (const Napi::Error&)
            {
                if (env.IsExceptionPending())
                {
                    env.GetAndClearPendingException();
                }
            }

            std::string output;
            output.reserve(1024);
            AppendJsonValue(output, value);
            return output;
        }

        ByteSpan GetByteSpan(const Napi::Value& value, size_t byteOffset = 0, std::optional<size_t> byteLength = std::nullopt)
        {
            const uint8_t* data{};
            size_t length{};
            if (value.IsArrayBuffer())
            {
                auto arrayBuffer = value.As<Napi::ArrayBuffer>();
                data = static_cast<const uint8_t*>(arrayBuffer.Data());
                length = arrayBuffer.ByteLength();
            }
            else if (value.IsTypedArray())
            {
                auto typedArray = value.As<Napi::TypedArray>();
                auto arrayBuffer = typedArray.ArrayBuffer();
                data = static_cast<const uint8_t*>(arrayBuffer.Data()) + typedArray.ByteOffset();
                length = typedArray.ByteLength();
            }
            else if (value.IsDataView())
            {
                auto dataView = value.As<Napi::DataView>();
                data = static_cast<const uint8_t*>(dataView.Data());
                length = dataView.ByteLength();
            }
            else
            {
                return {};
            }

            if (byteOffset > length)
            {
                return {};
            }
            data += byteOffset;
            length -= byteOffset;
            if (byteLength.has_value())
            {
                length = std::min(length, *byteLength);
            }
            return {data, length};
        }

        std::optional<Napi::Object> ExtractExternalImageSource(const Napi::Value& sourceDescriptor)
        {
            if (!sourceDescriptor.IsObject())
            {
                return std::nullopt;
            }

            auto descriptor = sourceDescriptor.As<Napi::Object>();
            auto source = descriptor.Get("source");
            if (source.IsObject())
            {
                return source.As<Napi::Object>();
            }

            return descriptor;
        }

        struct ExternalImageData final
        {
            Napi::Object Payload;
            ByteSpan Bytes{};
            uint32_t Width{};
            uint32_t Height{};
            uint32_t OriginX{};
            uint32_t OriginY{};
            bool FlipY{};
        };

        std::optional<ExternalImageData> ExtractExternalImageData(const Napi::Value& sourceDescriptor, const std::optional<Napi::Object>& sourceObject)
        {
            if (!sourceObject.has_value() ||
                !sourceObject->Has("_getNativeImageData") ||
                !sourceObject->Get("_getNativeImageData").IsFunction())
            {
                return std::nullopt;
            }

            auto payloadValue = sourceObject->Get("_getNativeImageData").As<Napi::Function>().Call(*sourceObject, {});
            if (!payloadValue.IsObject())
            {
                return std::nullopt;
            }

            auto payload = payloadValue.As<Napi::Object>();
            if (!payload.Has("data"))
            {
                return std::nullopt;
            }

            auto bytes = GetByteSpan(payload.Get("data"));
            const uint32_t width = payload.Has("width") ? ToUint32(payload.Get("width"), 1) : 1;
            const uint32_t height = payload.Has("height") ? ToUint32(payload.Get("height"), 1) : 1;
            if (bytes.Data == nullptr || bytes.Size == 0 || width == 0 || height == 0)
            {
                return std::nullopt;
            }

            auto descriptor = sourceDescriptor.As<Napi::Object>();
            uint32_t originX{};
            uint32_t originY{};
            if (descriptor.Has("origin"))
            {
                const auto origin = descriptor.Get("origin");
                originX = GetOriginCoordinate(origin, "x", 0);
                originY = GetOriginCoordinate(origin, "y", 1);
            }
            return ExternalImageData{
                std::move(payload),
                bytes,
                width,
                height,
                originX,
                originY,
                GetBool(descriptor, "flipY", false),
            };
        }

        bool ImportCanvasTexturePayload(const Napi::Object& payload)
        {
            if (!payload.Has("nativeTexture"))
            {
                return false;
            }

            const auto nativeTextureValue = payload.Get("nativeTexture");
            if (!nativeTextureValue.IsExternal())
            {
                return false;
            }

            const void* nativeTexture = nativeTextureValue.As<Napi::External<void>>().Data();
            if (nativeTexture == nullptr)
            {
                return false;
            }

            const uint32_t width = payload.Has("width") ? ToUint32(payload.Get("width"), 1) : 1;
            const uint32_t height = payload.Has("height") ? ToUint32(payload.Get("height"), 1) : 1;
            return babylon_wgpu_import_canvas_texture_from_native(nativeTexture, width, height);
        }

        std::optional<Napi::Object> ExtractCanvasTexturePayload(const Napi::Value& sourceDescriptor)
        {
            if (!sourceDescriptor.IsObject())
            {
                return std::nullopt;
            }

            auto descriptor = sourceDescriptor.As<Napi::Object>();
            if (descriptor.Has("nativeTexture") && descriptor.Get("nativeTexture").IsExternal())
            {
                return descriptor;
            }

            if (!descriptor.Has("source"))
            {
                return std::nullopt;
            }

            auto sourceValue = descriptor.Get("source");
            if (!sourceValue.IsObject())
            {
                return std::nullopt;
            }

            auto sourceObject = sourceValue.As<Napi::Object>();
            if (sourceObject.Has("nativeTexture") && sourceObject.Get("nativeTexture").IsExternal())
            {
                return sourceObject;
            }

            if (!sourceObject.Has("getCanvasTexture"))
            {
                return std::nullopt;
            }

            if (sourceObject.Has("getContext") && sourceObject.Get("getContext").IsFunction())
            {
                auto contextValue = sourceObject.Get("getContext").As<Napi::Function>().Call(
                    sourceObject,
                    {Napi::String::New(sourceObject.Env(), "2d")});
                if (contextValue.IsObject())
                {
                    auto contextObject = contextValue.As<Napi::Object>();
                    if (contextObject.Has("flush") && contextObject.Get("flush").IsFunction())
                    {
                        contextObject.Get("flush").As<Napi::Function>().Call(contextObject, {});
                    }
                }
            }

            auto getCanvasTextureValue = sourceObject.Get("getCanvasTexture");
            if (!getCanvasTextureValue.IsFunction())
            {
                return std::nullopt;
            }

            auto payloadValue = getCanvasTextureValue.As<Napi::Function>().Call(sourceObject, {});
            if (!payloadValue.IsObject())
            {
                return std::nullopt;
            }

            auto payloadObject = payloadValue.As<Napi::Object>();
            if (!payloadObject.Has("nativeTexture") || !payloadObject.Get("nativeTexture").IsExternal())
            {
                return std::nullopt;
            }

            return payloadObject;
        }

        void NoOpCallback(const Napi::CallbackInfo& info)
        {
            (void)info;
        }

        void MarkDrawRequestedCallback(const Napi::CallbackInfo& info)
        {
            (void)info;
            g_sawWebGpuDrawCall.store(true, std::memory_order_release);
            babylon_wgpu_mark_webgpu_draw_requested();
        }

        void MarkDrawCallCallback(const Napi::CallbackInfo& info)
        {
            (void)info;
            g_sawWebGpuDrawCall.store(true, std::memory_order_release);
            g_drawCallCount.fetch_add(1, std::memory_order_relaxed);
            babylon_wgpu_mark_webgpu_draw_requested();
        }

        void MarkDrawCalls(uint64_t count)
        {
            if (count == 0)
            {
                return;
            }
            g_sawWebGpuDrawCall.store(true, std::memory_order_release);
            g_drawCallCount.fetch_add(count, std::memory_order_relaxed);
            babylon_wgpu_mark_webgpu_draw_requested();
        }

        void MarkMultiDrawCalls(uint32_t count)
        {
            if (count == 0)
            {
                return;
            }
            g_multiDrawIndirectCallCount.fetch_add(1, std::memory_order_relaxed);
            g_multiDrawIndirectDrawCount.fetch_add(count, std::memory_order_relaxed);
            MarkDrawCalls(count);
        }

        Napi::Function GetCachedFunction(Napi::Env env, const char* key, void (*callback)(const Napi::CallbackInfo&))
        {
            auto nativeObject = JsRuntime::NativeObject::GetFromJavaScript(env);
            if (nativeObject.Has(key))
            {
                auto cached = nativeObject.Get(key);
                if (cached.IsFunction())
                {
                    return cached.As<Napi::Function>();
                }
            }

            auto function = Napi::Function::New(env, callback);
            nativeObject.Set(key, function);
            return function;
        }

        Napi::Function GetNoOpFunction(Napi::Env env)
        {
            return GetCachedFunction(env, "__nativeWebGpuNoOp", &NoOpCallback);
        }

        [[maybe_unused]] Napi::Function GetMarkDrawRequestedFunction(Napi::Env env)
        {
            return GetCachedFunction(env, "__nativeWebGpuMarkDrawRequested", &MarkDrawRequestedCallback);
        }

        constexpr bool kBuildEnableWebGpuDeveloperFeatures =
#if defined(BABYLON_NATIVE_ENABLE_WEBGPU_DEVELOPER_FEATURES) || defined(BABYLON_NATIVE_WEBGPU_TEST_HOOKS)
            true;
#else
            false;
#endif

        constexpr bool kBuildEnableUnsafeWebGpu =
#if defined(BABYLON_NATIVE_ENABLE_UNSAFE_WEBGPU) || defined(BABYLON_NATIVE_WEBGPU_TEST_HOOKS)
            true;
#else
            false;
#endif

        bool ReadBooleanFlag(const Napi::Object& object, const char* key)
        {
            if (!object.Has(key))
            {
                return false;
            }

            auto value = object.Get(key);
            if (value.IsBoolean())
            {
                return value.As<Napi::Boolean>().Value();
            }

            if (value.IsNumber())
            {
                return value.As<Napi::Number>().Int64Value() != 0;
            }

            if (value.IsString())
            {
                const auto text = value.As<Napi::String>().Utf8Value();
                return text == "1" || text == "true" || text == "on";
            }

            return false;
        }

        bool IsWebGpuDeveloperFeaturesEnabled(Napi::Env env)
        {
            if (kBuildEnableWebGpuDeveloperFeatures)
            {
                return true;
            }

            auto global = env.Global();
            // Chromium/WebKit-aligned naming for non-standard developer surfaces.
            static constexpr std::array<const char*, 4> kFlagNames{
                "__enableWebGPUDeveloperFeatures",
                "__webgpuDeveloperFeatures",
                "__webkitWebGPUDeveloperModeEnabled",
                "__webkitWebGPUDeveloperExtrasEnabled",
            };
            return std::any_of(kFlagNames.begin(), kFlagNames.end(), [&global](const char* flagName) {
                return ReadBooleanFlag(global, flagName);
            });
        }

        bool IsUnsafeWebGpuEnabled(Napi::Env env)
        {
            if (kBuildEnableUnsafeWebGpu)
            {
                return true;
            }

            auto global = env.Global();
            // Chromium-aligned "unsafe webgpu" naming for host-only interop hooks.
            static constexpr std::array<const char*, 3> kFlagNames{
                "__enableUnsafeWebGPU",
                "__unsafeWebGPU",
                "__allowUnsafeWebGPU",
            };
            return std::any_of(kFlagNames.begin(), kFlagNames.end(), [&global](const char* flagName) {
                return ReadBooleanFlag(global, flagName);
            });
        }

        using PromiseResolveFactory = std::function<Napi::Value(Napi::Env)>;

#ifdef BABYLON_NATIVE_WEBGPU_TEST_HOOKS
        struct FuturePromiseState final
        {
            std::future<std::string> Future{};
            std::shared_ptr<Napi::Promise::Deferred> Deferred{};
            PromiseResolveFactory ResolveFactory{};
            std::string OperationName{};
            std::string CallSiteStack{};
        };
#endif

        std::string CaptureCallSiteStack(Napi::Env env, const std::string& operationName)
        {
            auto errorValue = Napi::Error::New(env, operationName).Value();
            if (!errorValue.IsObject())
            {
                return {};
            }

            auto errorObject = errorValue.As<Napi::Object>();
            if (!errorObject.Has("stack"))
            {
                return {};
            }

            auto stackValue = errorObject.Get("stack");
            if (!stackValue.IsString())
            {
                return {};
            }

            return stackValue.As<Napi::String>().Utf8Value();
        }

        std::string MergeCallSiteStack(
            const std::string& errorMessage,
            const std::string& callSiteStack,
            const std::string& operationName,
            const char* nativeFramePrefix)
        {
            std::string stack{"Error: " + errorMessage};

            if (!callSiteStack.empty())
            {
                const auto newlineIndex = callSiteStack.find('\n');
                if (newlineIndex != std::string::npos)
                {
                    stack += callSiteStack.substr(newlineIndex);
                }
            }

            if (!operationName.empty())
            {
                stack += "\n    at ";
                stack += nativeFramePrefix;
                stack += operationName;
            }

            return stack;
        }

        Napi::Value CreateRejectedErrorValue(Napi::Env env, const std::string& errorMessage, const std::string& operationName, const std::string& callSiteStack)
        {
            auto rejectValue = Napi::Error::New(env, errorMessage).Value();
            if (!rejectValue.IsObject())
            {
                return rejectValue;
            }

            auto rejectObject = rejectValue.As<Napi::Object>();
            rejectObject.Set("nativeOperation", Napi::String::New(env, operationName));

            const auto mergedStack = MergeCallSiteStack(errorMessage, callSiteStack, operationName, "[native async] ");
            if (!mergedStack.empty())
            {
                rejectObject.Set("stack", Napi::String::New(env, mergedStack));
            }

            return rejectValue;
        }

        Napi::Error CreateNativeOperationError(Napi::Env env, const std::string& errorMessage, const std::string& operationName)
        {
            auto error = Napi::Error::New(env, errorMessage);
            auto errorValue = error.Value();
            if (errorValue.IsObject() && !operationName.empty())
            {
                auto errorObject = errorValue.As<Napi::Object>();
                errorObject.Set("nativeOperation", Napi::String::New(env, operationName));
                const auto callSiteStack = CaptureCallSiteStack(env, operationName);
                errorObject.Set(
                    "stack",
                    Napi::String::New(env, MergeCallSiteStack(errorMessage, callSiteStack, operationName, "[native] ")));
            }

            return error;
        }

        void ThrowNativeOperationError(Napi::Env env, const std::string& operationName, const std::string& errorMessage)
        {
            if (operationName == "GPUBuffer.getMappedRange")
            {
                Napi::Error{env, CreateDomException(env, "OperationError", errorMessage)}.ThrowAsJavaScriptException();
                return;
            }
            CreateNativeOperationError(env, errorMessage, operationName).ThrowAsJavaScriptException();
        }

        void ThrowNativeWebGpuError(Napi::Env env, const char* message, const char* operationName = nullptr)
        {
            if (g_activeDevice)
            {
                // Backend errors are delivered through scopes/events after its locks are released.
                // Failed creation still returns a typed invalid GPU object, as required by WebGPU.
                return;
            }
            ThrowNativeOperationError(env, operationName != nullptr ? operationName : "", NativeWebGpuErrorMessage(message));
        }

        Napi::ArrayBuffer CreateJsOwnedArrayBuffer(Napi::Env env, size_t byteLength, const char* operationName)
        {
            const auto constructorValue = env.Global().Get("ArrayBuffer");
            if (!constructorValue.IsFunction())
            {
                ThrowNativeOperationError(env, operationName, "ArrayBuffer is not available.");
                return {};
            }

            const auto value = constructorValue.As<Napi::Function>().New({
                Napi::Number::New(env, static_cast<double>(byteLength)),
            });
            if (!value.IsArrayBuffer())
            {
                ThrowNativeOperationError(env, operationName, "ArrayBuffer construction returned an invalid value.");
                return {};
            }

            return value.As<Napi::ArrayBuffer>();
        }

        Napi::Object GetMappedArrayBufferBridge(Napi::Env env, const char* operationName)
        {
            auto global = env.Global();
            if (global.Has(JS_MAPPED_ARRAY_BUFFER_BRIDGE_NAME))
            {
                const auto existing = global.Get(JS_MAPPED_ARRAY_BUFFER_BRIDGE_NAME);
                if (existing.IsObject())
                {
                    return existing.As<Napi::Object>();
                }
            }

            // JavaScriptCore's public C API cannot set [[ArrayBufferDetachKey]].
            // Current Apple JSC does expose the ES transfer methods, so install
            // an equivalent host-private gate: public transfer calls reject
            // protected WebGPU mappings while this closure retains the original
            // intrinsic for GPUBuffer.unmap()/destroy().
            //
            // https://tc39.es/ecma262/multipage/structured-data.html#sec-detacharraybuffer
            constexpr auto source = R"JS(
                (() => {
                  const key = "__babylonNativeWebGPUMappedArrayBufferBridge";
                  if (globalThis[key]) return globalThis[key];

                  const prototype = ArrayBuffer.prototype;
                  const protectedBuffers = new WeakSet();
                  const originals = Object.create(null);

                  function guard(name) {
                    const descriptor = Object.getOwnPropertyDescriptor(prototype, name);
                    if (!descriptor || typeof descriptor.value !== "function") return;
                    const original = descriptor.value;
                    originals[name] = original;
                    Object.defineProperty(prototype, name, {
                      configurable: descriptor.configurable,
                      enumerable: descriptor.enumerable,
                      writable: descriptor.writable,
                      value: function(...args) {
                        if (protectedBuffers.has(this)) {
                          throw new TypeError(
                            "A GPUBuffer mapped range can only be detached by GPUBuffer.unmap() or destroy()");
                        }
                        return Reflect.apply(original, this, args);
                      }
                    });
                  }

                  guard("transfer");
                  guard("transferToFixedLength");
                  const bridge = Object.freeze({
                    canTransfer: typeof originals.transfer === "function",
                    copy: Function.prototype.call.bind(ArrayBuffer.prototype.slice),
                    protect(buffer) {
                      protectedBuffers.add(buffer);
                      return buffer;
                    },
                    detach(buffer) {
                      protectedBuffers.delete(buffer);
                      return Reflect.apply(originals.transfer, buffer, []);
                    }
                  });
                  Object.defineProperty(globalThis, key, {
                    configurable: false,
                    enumerable: false,
                    writable: false,
                    value: bridge
                  });
                  return bridge;
                })()
            )JS";

            const auto bridgeValue = Napi::Eval(env, source, "native-webgpu-arraybuffer-detach-key.js");
            if (!bridgeValue.IsObject())
            {
                ThrowNativeOperationError(env, operationName, "Unable to install the mapped ArrayBuffer detach guard.");
                return {};
            }
            return bridgeValue.As<Napi::Object>();
        }

        Napi::ArrayBuffer ProtectMappedArrayBuffer(
            Napi::Env env,
            const Napi::ArrayBuffer& arrayBuffer,
            const char* operationName)
        {
            const auto bridge = GetMappedArrayBufferBridge(env, operationName);
            if (bridge.IsEmpty())
            {
                return {};
            }
            const auto protectValue = bridge.Get("protect");
            if (!protectValue.IsFunction())
            {
                ThrowNativeOperationError(env, operationName, "Mapped ArrayBuffer protect hook is unavailable.");
                return {};
            }
            protectValue.As<Napi::Function>().Call(bridge, {arrayBuffer});
            return arrayBuffer;
        }

        Napi::ArrayBuffer TransferMappedArrayBuffer(
            Napi::Env env,
            const Napi::ArrayBuffer& arrayBuffer,
            const char* operationName)
        {
            const auto bridge = GetMappedArrayBufferBridge(env, operationName);
            if (bridge.IsEmpty())
            {
                return {};
            }
            const auto detachValue = bridge.Get("detach");
            if (!detachValue.IsFunction())
            {
                ThrowNativeOperationError(env, operationName, "Mapped ArrayBuffer detach hook is unavailable.");
                return {};
            }
            const auto transferredValue = detachValue.As<Napi::Function>().Call(bridge, {arrayBuffer});
            if (!transferredValue.IsArrayBuffer())
            {
                ThrowNativeOperationError(env, operationName, "ArrayBuffer transfer returned an invalid value.");
                return {};
            }

            return transferredValue.As<Napi::ArrayBuffer>();
        }

        bool FinishMappedBuffer(Napi::Env env, NativeHandleState& state, bool writeBack, const char* operationName)
        {
            bool writeSucceeded = true;
            bool detachSucceeded = true;
            std::vector<BabylonWgpuMappedRangeWrite> writes;
            std::vector<Napi::ArrayBuffer> transferredRanges;
            transferredRanges.reserve(state.MappedRanges.size());
            if (writeBack && state.MappedForWrite)
            {
                writes.reserve(state.MappedRanges.size());
            }

            for (auto& range : state.MappedRanges)
            {
                if (range.ArrayBuffer.IsEmpty())
                {
                    continue;
                }

                auto arrayBuffer = range.ArrayBuffer.Value();
                const auto bridge = GetMappedArrayBufferBridge(env, operationName);
                if (!bridge.Get("canTransfer").ToBoolean().Value())
                {
                    // V8 can detach through Node-API before it exposes ES2024
                    // transfer(). Only copy write mappings; never pin the source
                    // with the native byte-pointer API before detaching it.
                    if (writeBack && state.MappedForWrite)
                    {
                        auto copy = bridge.Get("copy").As<Napi::Function>().Call(bridge, {arrayBuffer}).As<Napi::ArrayBuffer>();
                        transferredRanges.push_back(copy);
                        writes.push_back(BabylonWgpuMappedRangeWrite{
                            static_cast<uint64_t>(range.Offset),
                            static_cast<const uint8_t*>(copy.Data()),
                            std::min(range.Size, copy.ByteLength()),
                        });
                    }
                    if (napi_detach_arraybuffer(env, arrayBuffer) != napi_ok)
                    {
                        detachSucceeded = false;
                    }
                }
                else
                {
                    auto transferred = TransferMappedArrayBuffer(env, arrayBuffer, operationName);
                    if (transferred.IsEmpty())
                    {
                        detachSucceeded = false;
                    }
                    else if (writeBack && state.MappedForWrite)
                    {
                        transferredRanges.push_back(transferred);
                        auto& writeData = transferredRanges.back();
                        writes.push_back(BabylonWgpuMappedRangeWrite{
                            static_cast<uint64_t>(range.Offset),
                            static_cast<const uint8_t*>(writeData.Data()),
                            std::min(range.Size, writeData.ByteLength()),
                        });
                    }
                }

                range.ArrayBuffer.Reset();
            }

            if (detachSucceeded && writeBack && state.MappedForWrite && state.Id != 0)
            {
                writeSucceeded = babylon_wgpu_native_write_mapped_ranges(
                    state.Id,
                    static_cast<uint64_t>(state.MappedOffset),
                    static_cast<uint64_t>(state.MappedSize),
                    writes.data(),
                    writes.size());
            }
            else babylon_wgpu_native_unmap_buffer(state.Id);

            state.MappedRanges.clear();
            state.Mapped = false;
            state.MappedForWrite = false;
            state.MappedOffset = 0;
            state.MappedSize = 0;

            if (!detachSucceeded && !env.IsExceptionPending())
            {
                ThrowNativeOperationError(env, operationName, "Runtime could not detach the GPUBuffer mapped ArrayBuffer.");
            }
            else if (!writeSucceeded && detachSucceeded)
            {
                ThrowNativeWebGpuError(env, "NativeWebGPU failed to write GPUBuffer mapped ranges.", operationName);
            }

            return writeSucceeded && detachSucceeded;
        }

        std::optional<size_t> ReadGpuSizeArgument(
            const Napi::CallbackInfo& info,
            size_t index,
            size_t fallback,
            const char* argumentName,
            const char* operationName)
        {
            if (info.Length() <= index || info[index].IsUndefined())
            {
                return fallback;
            }

            const auto value = info[index].ToNumber().DoubleValue();
            const auto truncated = std::trunc(value);
            if (!std::isfinite(value) ||
                truncated < 0 ||
                static_cast<long double>(truncated) > static_cast<long double>(std::numeric_limits<size_t>::max()))
            {
                ThrowNativeOperationError(
                    info.Env(),
                    operationName,
                    std::string{argumentName} + " is outside the supported GPUSize64 range.");
                return std::nullopt;
            }

            return static_cast<size_t>(truncated);
        }

#ifdef BABYLON_NATIVE_WEBGPU_TEST_HOOKS
        void ScheduleFuturePromiseSettlement(
            Babylon::JsRuntimeScheduler scheduler,
            std::shared_ptr<FuturePromiseState> state)
        {
            scheduler([scheduler, state = std::move(state)](Napi::Env callbackEnv) mutable {
                if (state->Future.wait_for(std::chrono::milliseconds{0}) != std::future_status::ready)
                {
                    ScheduleFuturePromiseSettlement(std::move(scheduler), state);
                    return;
                }

                std::string errorMessage{};
                try
                {
                    errorMessage = state->Future.get();
                }
                catch (const std::exception& exception)
                {
                    errorMessage = exception.what();
                }
                catch (...)
                {
                    errorMessage = "Unknown asynchronous failure.";
                }

                Napi::HandleScope scope{callbackEnv};
                if (errorMessage.empty())
                {
                    try
                    {
                        state->Deferred->Resolve(state->ResolveFactory(callbackEnv));
                    }
                    catch (const Napi::Error& error)
                    {
                        errorMessage = error.Message();
                    }
                    catch (const std::exception& exception)
                    {
                        errorMessage = exception.what();
                    }
                    catch (...)
                    {
                        errorMessage = "Unknown JavaScript conversion failure.";
                    }
                }

                if (errorMessage.empty())
                {
                    return;
                }

                state->Deferred->Reject(CreateRejectedErrorValue(callbackEnv, errorMessage, state->OperationName, state->CallSiteStack));
            });
        }

        Napi::Promise ResolvePromiseFromFuture(
            Napi::Env env,
            std::future<std::string>&& future,
            PromiseResolveFactory resolveFactory,
            std::string operationName)
        {
            auto state = std::make_shared<FuturePromiseState>();
            state->Future = std::move(future);
            state->Deferred = std::make_shared<Napi::Promise::Deferred>(Napi::Promise::Deferred::New(env));
            state->ResolveFactory = std::move(resolveFactory);
            state->OperationName = std::move(operationName);
            state->CallSiteStack = CaptureCallSiteStack(env, state->OperationName);

            auto promise = state->Deferred->Promise();
            ScheduleFuturePromiseSettlement(Babylon::JsRuntimeScheduler{Babylon::JsRuntime::GetFromJavaScript(env)}, state);

            return promise;
        }
#endif

        Napi::Promise ResolvePromiseAsync(
            Napi::Env env,
            PromiseResolveFactory resolveFactory,
            std::string operationName)
        {
            auto deferred = std::make_shared<Napi::Promise::Deferred>(Napi::Promise::Deferred::New(env));
            auto callSiteStack = CaptureCallSiteStack(env, operationName);
            auto promise = deferred->Promise();
            auto& runtime = Babylon::JsRuntime::GetFromJavaScript(env);
            auto device = g_activeDevice;
            auto scopes = device ? (g_activeScopes ? *g_activeScopes : device->Scopes) : ErrorScopeList{};
            for (auto& scope : scopes) ++scope->Pending;

            runtime.Dispatch([deferred = std::move(deferred),
                                 device, scopes = std::move(scopes),
                                 resolveFactory = std::move(resolveFactory),
                                 operationName = std::move(operationName),
                                 callSiteStack = std::move(callSiteStack)](Napi::Env callbackEnv) mutable {
                Napi::HandleScope scope{callbackEnv};
                DeviceCall call{device, &scopes};
                auto registry = device ? device->Registry.lock() : nullptr;
                std::string failure;
                try
                {
                    auto result = resolveFactory(callbackEnv);
                    if (registry) registry->Drain(callbackEnv);
                    deferred->Resolve(result);
                }
                catch (const Napi::Error& error)
                {
                    failure = error.Message();
                }
                catch (const std::exception& exception)
                {
                    failure = exception.what();
                }
                catch (...)
                {
                    failure = "Unknown asynchronous failure.";
                }
                if (!failure.empty())
                {
                    if (registry) registry->Drain(callbackEnv);
                    deferred->Reject(CreateRejectedErrorValue(callbackEnv, failure, operationName, callSiteStack));
                }
                for (auto& pending : scopes) { --pending->Pending; SettleErrorScope(callbackEnv, pending); }
            });

            return promise;
        }

        Napi::Object CreateSet(Napi::Env env, std::initializer_list<const char*> values = {})
        {
            auto setCtorValue = env.Global().Get("Set");
            if (!setCtorValue.IsFunction())
            {
                return Napi::Array::New(env);
            }

            auto set = setCtorValue.As<Napi::Function>().New({});
            auto addValue = set.Get("add");
            if (addValue.IsFunction())
            {
                auto add = addValue.As<Napi::Function>();
                for (const char* value : values)
                {
                    add.Call(set, {Napi::String::New(env, value)});
                }
            }

            return set;
        }

        void AddSetValue(Napi::Env env, Napi::Object set, const char* value)
        {
            auto addValue = set.Get("add");
            if (addValue.IsFunction())
            {
                addValue.As<Napi::Function>().Call(set, {Napi::String::New(env, value)});
            }
        }

        bool SupportsFeature(const BabylonWgpuFeatureInfo& featureInfo, std::string_view feature)
        {
            if (feature == "timestamp-query")
            {
                return featureInfo.timestamp_query != 0;
            }
            if (feature == "bgra8unorm-storage")
            {
                return featureInfo.bgra8unorm_storage != 0;
            }
            if (feature == "float32-filterable")
            {
                return featureInfo.float32_filterable != 0;
            }
            if (feature == "indirect-first-instance")
            {
                return featureInfo.indirect_first_instance != 0;
            }
            if (feature == "shader-f16")
            {
                return featureInfo.shader_f16 != 0;
            }
            if (feature == "subgroups")
            {
                return featureInfo.subgroup != 0;
            }
            if (feature == "texture-compression-bc")
            {
                return featureInfo.texture_compression_bc != 0;
            }
            if (feature == "texture-compression-bc-sliced-3d")
            {
                return featureInfo.texture_compression_bc_sliced_3d != 0;
            }
            if (feature == "texture-compression-etc2")
            {
                return featureInfo.texture_compression_etc2 != 0;
            }
            if (feature == "texture-compression-astc")
            {
                return featureInfo.texture_compression_astc != 0;
            }
            if (feature == "texture-compression-astc-sliced-3d")
            {
                return featureInfo.texture_compression_astc_sliced_3d != 0;
            }
            if (feature == "view-instancing")
            {
                return featureInfo.xr_stereo_multiview != 0;
            }
            if (feature == "multisample-array" || feature == "multisampled-array-textures")
            {
                return featureInfo.multisample_array != 0;
            }
            return false;
        }

        Napi::Object CreateFeatureSet(Napi::Env env)
        {
            auto set = CreateSet(env);
            BabylonWgpuFeatureInfo featureInfo{};
            if (babylon_wgpu_get_feature_info(&featureInfo))
            {
                if (featureInfo.timestamp_query)
                {
                    AddSetValue(env, set, "timestamp-query");
                }
                if (featureInfo.bgra8unorm_storage)
                {
                    AddSetValue(env, set, "bgra8unorm-storage");
                }
                if (featureInfo.indirect_first_instance)
                {
                    AddSetValue(env, set, "indirect-first-instance");
                }
                if (featureInfo.float32_filterable)
                {
                    AddSetValue(env, set, "float32-filterable");
                }
                if (featureInfo.shader_f16)
                {
                    AddSetValue(env, set, "shader-f16");
                }
                if (featureInfo.subgroup)
                {
                    AddSetValue(env, set, "subgroups");
                }
                if (featureInfo.texture_compression_bc)
                {
                    AddSetValue(env, set, "texture-compression-bc");
                }
                if (featureInfo.texture_compression_bc_sliced_3d)
                {
                    AddSetValue(env, set, "texture-compression-bc-sliced-3d");
                }
                if (featureInfo.texture_compression_etc2)
                {
                    AddSetValue(env, set, "texture-compression-etc2");
                }
                if (featureInfo.texture_compression_astc)
                {
                    AddSetValue(env, set, "texture-compression-astc");
                }
                if (featureInfo.texture_compression_astc_sliced_3d)
                {
                    AddSetValue(env, set, "texture-compression-astc-sliced-3d");
                }
                if (featureInfo.xr_stereo_multiview)
                {
                    AddSetValue(env, set, "view-instancing");
                }
                if (featureInfo.multisample_array)
                {
                    AddSetValue(env, set, "multisample-array");
                    AddSetValue(env, set, "multisampled-array-textures");
                }
            }
            return set;
        }

        std::optional<std::string> FindUnsupportedRequiredFeature(const Napi::CallbackInfo& info, Napi::Object enabled, bool& timestamps)
        {
            if (info.Length() == 0 || info[0].IsUndefined() || info[0].IsNull())
            {
                return std::nullopt;
            }
            if (!info[0].IsObject())
            {
                throw Napi::TypeError::New(info.Env(), "GPUAdapter.requestDevice descriptor must be an object.");
            }

            auto requiredFeaturesValue = info[0].As<Napi::Object>().Get("requiredFeatures");
            if (requiredFeaturesValue.IsUndefined())
            {
                return std::nullopt;
            }

            auto arrayConstructorValue = info.Env().Global().Get("Array");
            if (!arrayConstructorValue.IsFunction())
            {
                throw Napi::TypeError::New(info.Env(), "GPUAdapter.requestDevice cannot convert requiredFeatures.");
            }
            auto arrayConstructor = arrayConstructorValue.As<Napi::Function>();
            auto fromValue = arrayConstructor.Get("from");
            if (!fromValue.IsFunction())
            {
                throw Napi::TypeError::New(info.Env(), "GPUAdapter.requestDevice cannot convert requiredFeatures.");
            }
            auto requiredFeaturesArrayValue = fromValue.As<Napi::Function>().Call(arrayConstructor, {requiredFeaturesValue});
            if (!requiredFeaturesArrayValue.IsArray())
            {
                throw Napi::TypeError::New(info.Env(), "GPUAdapter.requestDevice requiredFeatures must be iterable.");
            }

            BabylonWgpuFeatureInfo featureInfo{};
            const bool hasFeatureInfo = babylon_wgpu_get_feature_info(&featureInfo);
            auto requiredFeatures = requiredFeaturesArrayValue.As<Napi::Array>();
            for (uint32_t index = 0; index < requiredFeatures.Length(); ++index)
            {
                auto feature = requiredFeatures.Get(index).ToString().Utf8Value();
                if (!hasFeatureInfo || !SupportsFeature(featureInfo, feature))
                {
                    return feature;
                }
                AddSetValue(info.Env(), enabled, feature.c_str());
                timestamps |= feature == "timestamp-query";
            }

            return std::nullopt;
        }

        Napi::Object CreateNativeFeatureSet(Napi::Env env)
        {
            auto set = CreateSet(env, {"multi-draw-indirect"});
            BabylonWgpuFeatureInfo featureInfo{};
            if (babylon_wgpu_get_feature_info(&featureInfo))
            {
                if (featureInfo.multi_draw_indirect_count)
                {
                    AddSetValue(env, set, "multi-draw-indirect-count");
                }
                if (featureInfo.xr_stereo_multiview)
                {
                    AddSetValue(env, set, "xr-stereo-multiview");
                }
                if (featureInfo.subgroup_barrier)
                {
                    AddSetValue(env, set, "subgroup-barrier");
                }
            }
            return set;
        }

        // TODO(spec-compliance): These limits are hardcoded conservative defaults rather
        // than queried from the actual GPU adapter via the Rust backend. They should be
        // forwarded from the adapter's real limits once the FFI surface supports it.
        Napi::Object CreateLimits(Napi::Env env)
        {
            auto limits = Napi::Object::New(env);

            limits.Set("maxTextureDimension1D", Napi::Number::From(env, 8192));
            limits.Set("maxTextureDimension2D", Napi::Number::From(env, 8192));
            limits.Set("maxTextureDimension3D", Napi::Number::From(env, 2048));
            limits.Set("maxTextureArrayLayers", Napi::Number::From(env, 256));
            limits.Set("maxBindGroups", Napi::Number::From(env, 4));
            limits.Set("maxBindingsPerBindGroup", Napi::Number::From(env, 1000));
            limits.Set("maxDynamicUniformBuffersPerPipelineLayout", Napi::Number::From(env, 8));
            limits.Set("maxDynamicStorageBuffersPerPipelineLayout", Napi::Number::From(env, 4));
            limits.Set("maxSampledTexturesPerShaderStage", Napi::Number::From(env, 16));
            limits.Set("maxSamplersPerShaderStage", Napi::Number::From(env, 16));
            limits.Set("maxStorageBuffersPerShaderStage", Napi::Number::From(env, 8));
            limits.Set("maxStorageTexturesPerShaderStage", Napi::Number::From(env, 4));
            limits.Set("maxUniformBuffersPerShaderStage", Napi::Number::From(env, 12));
            limits.Set("maxUniformBufferBindingSize", Napi::Number::From(env, 65536));
            limits.Set("maxStorageBufferBindingSize", Napi::Number::From(env, 134217728));
            limits.Set("maxVertexBuffers", Napi::Number::From(env, 8));
            limits.Set("maxBufferSize", Napi::Number::From(env, 268435456));
            limits.Set("maxVertexAttributes", Napi::Number::From(env, 16));
            limits.Set("maxVertexBufferArrayStride", Napi::Number::From(env, 2048));
            limits.Set("maxInterStageShaderComponents", Napi::Number::From(env, 60));
            limits.Set("maxInterStageShaderVariables", Napi::Number::From(env, 15));
            limits.Set("maxColorAttachments", Napi::Number::From(env, 8));
            limits.Set("maxColorAttachmentBytesPerSample", Napi::Number::From(env, 32));
            limits.Set("maxComputeWorkgroupStorageSize", Napi::Number::From(env, 16384));
            limits.Set("maxComputeInvocationsPerWorkgroup", Napi::Number::From(env, 256));
            limits.Set("maxComputeWorkgroupSizeX", Napi::Number::From(env, 256));
            limits.Set("maxComputeWorkgroupSizeY", Napi::Number::From(env, 256));
            limits.Set("maxComputeWorkgroupSizeZ", Napi::Number::From(env, 64));
            limits.Set("maxComputeWorkgroupsPerDimension", Napi::Number::From(env, 65535));
            BabylonWgpuFeatureInfo featureInfo{};
            const bool hasFeatureInfo = babylon_wgpu_get_feature_info(&featureInfo);
            if (hasFeatureInfo && featureInfo.xr_stereo_multiview)
            {
                limits.Set("maxViewCount", Napi::Number::From(env, 2));
            }
            if (hasFeatureInfo && featureInfo.subgroup)
            {
                limits.Set("minSubgroupSize", Napi::Number::From(env, featureInfo.min_subgroup_size));
                limits.Set("maxSubgroupSize", Napi::Number::From(env, featureInfo.max_subgroup_size));
            }

            return limits;
        }

        template<typename Visitor>
        void VisitSequence(const Napi::Value& sequence, const char* member, Visitor&& visit)
        {
            auto env = sequence.Env();
            if (!sequence.IsObject())
            {
                throw Napi::TypeError::New(env, std::string{member} + " must be iterable.");
            }
            auto method = sequence.As<Napi::Object>().Get(Napi::Symbol::WellKnown(env, "iterator"));
            if (!method.IsFunction())
            {
                throw Napi::TypeError::New(env, std::string{member} + " must be iterable.");
            }
            auto iterator = method.As<Napi::Function>().Call(sequence, {});
            if (!iterator.IsObject())
            {
                throw Napi::TypeError::New(env, std::string{member} + " iterator must return an object.");
            }
            auto next = iterator.As<Napi::Object>().Get("next");
            if (!next.IsFunction())
            {
                throw Napi::TypeError::New(env, std::string{member} + " iterator has no next method.");
            }
            for (;;)
            {
                auto step = next.As<Napi::Function>().Call(iterator, {});
                if (!step.IsObject())
                {
                    throw Napi::TypeError::New(env, std::string{member} + " iterator result must be an object.");
                }
                auto item = step.As<Napi::Object>();
                if (item.Get("done").ToBoolean().Value())
                {
                    break;
                }
                visit(item.Get("value"));
            }
        }

        TextureDescriptorData ParseTextureDescriptor(const Napi::CallbackInfo& info, uint32_t fallbackWidth = 1, uint32_t fallbackHeight = 1, const std::string& fallbackFormat = "bgra8unorm")
        {
            TextureDescriptorData descriptor{};
            descriptor.Width = fallbackWidth;
            descriptor.Height = fallbackHeight;
            descriptor.Format = fallbackFormat;

            if (info.Length() == 0 || !info[0].IsObject())
            {
                return descriptor;
            }

            const auto jsDescriptor = info[0].As<Napi::Object>();
            descriptor.Label = GetString(jsDescriptor, "label", "");
            descriptor.Format = GetString(jsDescriptor, "format", descriptor.Format);
            descriptor.Dimension = GetString(jsDescriptor, "dimension", descriptor.Dimension);
            descriptor.MipLevelCount = GetUint32(jsDescriptor, "mipLevelCount", descriptor.MipLevelCount);
            descriptor.SampleCount = GetUint32(jsDescriptor, "sampleCount", descriptor.SampleCount);
            descriptor.Usage = GetUint32(jsDescriptor, "usage", descriptor.Usage);

            if (jsDescriptor.Has("size"))
            {
                auto size = jsDescriptor.Get("size");
                if (size.IsArray())
                {
                    auto array = size.As<Napi::Array>();
                    descriptor.Width = array.Length() > 0 ? ToUint32(array.Get(static_cast<uint32_t>(0)), descriptor.Width) : descriptor.Width;
                    descriptor.Height = array.Length() > 1 ? ToUint32(array.Get(static_cast<uint32_t>(1)), descriptor.Height) : descriptor.Height;
                    descriptor.DepthOrArrayLayers = array.Length() > 2 ? ToUint32(array.Get(static_cast<uint32_t>(2)), descriptor.DepthOrArrayLayers) : descriptor.DepthOrArrayLayers;
                }
                else if (size.IsObject())
                {
                    auto sizeObject = size.As<Napi::Object>();
                    descriptor.Width = GetUint32(sizeObject, "width", descriptor.Width);
                    descriptor.Height = GetUint32(sizeObject, "height", descriptor.Height);
                    descriptor.DepthOrArrayLayers = GetUint32(sizeObject, "depthOrArrayLayers", descriptor.DepthOrArrayLayers);
                }
            }

            return descriptor;
        }

        Napi::Object CreateGpuTextureObject(Napi::Env env, const TextureDescriptorData& descriptor, uint64_t nativeId)
        {
            auto texture = Napi::Object::New(env);
            g_textureCreateCount.fetch_add(1, std::memory_order_relaxed);
            AttachNativeHandle(texture, NativeResourceKind::Texture, nativeId);

            texture.Set("label", Napi::String::New(env, descriptor.Label));
            texture.Set("format", Napi::String::New(env, descriptor.Format));
            texture.Set("dimension", Napi::String::New(env, descriptor.Dimension));
            texture.Set("width", Napi::Number::From(env, descriptor.Width));
            texture.Set("height", Napi::Number::From(env, descriptor.Height));
            texture.Set("depthOrArrayLayers", Napi::Number::From(env, descriptor.DepthOrArrayLayers));
            texture.Set("mipLevelCount", Napi::Number::From(env, descriptor.MipLevelCount));
            texture.Set("sampleCount", Napi::Number::From(env, descriptor.SampleCount));
            texture.Set("usage", Napi::Number::From(env, descriptor.Usage));
            // The Babylon render loop requests a default texture view every frame.
            // Cache the descriptor-less view to avoid transient JS allocations.
            texture.Set("__defaultView", env.Undefined());

            texture.Set("createView", MakeGpuFunction(env, [descriptor](const Napi::CallbackInfo& viewInfo) -> Napi::Value {
                const bool hasDescriptor = viewInfo.Length() > 0 && viewInfo[0].IsObject();
                auto textureObject = viewInfo.This().As<Napi::Object>();
                if (!hasDescriptor && textureObject.Has("__defaultView"))
                {
                    auto cachedView = textureObject.Get("__defaultView");
                    if (cachedView.IsObject())
                    {
                        return cachedView;
                    }
                }

                auto viewFormat = descriptor.Format;
                auto viewDimension = descriptor.Dimension == "2d" && descriptor.DepthOrArrayLayers > 1
                    ? std::string{"2d-array"}
                    : descriptor.Dimension;
                auto viewAspect = std::string{"all"};
                auto baseMipLevel = uint32_t{0};
                auto mipLevelCount = descriptor.MipLevelCount;
                auto baseArrayLayer = uint32_t{0};
                auto arrayLayerCount = descriptor.DepthOrArrayLayers;
                double descriptorCacheHash{0.0};
                std::string viewLabel{};

                if (hasDescriptor)
                {
                    const auto viewDescriptor = viewInfo[0].As<Napi::Object>();
                    viewFormat = GetString(viewDescriptor, "format", viewFormat);
                    viewDimension = GetString(viewDescriptor, "dimension", viewDimension);
                    viewAspect = GetString(viewDescriptor, "aspect", viewAspect);
                    baseMipLevel = GetUint32(viewDescriptor, "baseMipLevel", baseMipLevel);
                    mipLevelCount = GetUint32(viewDescriptor, "mipLevelCount", mipLevelCount);
                    baseArrayLayer = GetUint32(viewDescriptor, "baseArrayLayer", baseArrayLayer);
                    arrayLayerCount = GetUint32(viewDescriptor, "arrayLayerCount", arrayLayerCount);
                    viewLabel = GetString(viewDescriptor, "label", "");

                    // Hash the descriptor components to avoid per-frame string
                    // allocation for cache key comparison. FNV-1a on the concatenated
                    // format|dimension|mipLevel|arrayLayer values.
                    auto fnvHash = [](std::string_view s, uint64_t h = 14695981039346656037ULL) -> uint64_t {
                        for (auto c : s) { h ^= static_cast<uint64_t>(c); h *= 1099511628211ULL; }
                        return h;
                    };
                    auto h = fnvHash(viewFormat);
                    h = fnvHash(viewDimension, h ^ 0xff);
                    h = fnvHash(viewAspect, h ^ 0xfe);
                    h ^= static_cast<uint64_t>(baseMipLevel) * 3266489917ULL;
                    h ^= static_cast<uint64_t>(mipLevelCount) * 2654435761ULL;
                    h ^= static_cast<uint64_t>(baseArrayLayer) * 668265263ULL;
                    h ^= static_cast<uint64_t>(arrayLayerCount) * 2246822519ULL;
                    descriptorCacheHash = static_cast<double>(h);

                    if (textureObject.Has("__descriptorViewKey"))
                    {
                        auto cachedKey = textureObject.Get("__descriptorViewKey");
                        if (cachedKey.IsNumber() &&
                            cachedKey.As<Napi::Number>().DoubleValue() == descriptorCacheHash &&
                            textureObject.Has("__descriptorView"))
                        {
                            auto cachedView = textureObject.Get("__descriptorView");
                            if (cachedView.IsObject())
                            {
                                return cachedView;
                            }
                        }
                    }

                }

                auto view = Napi::Object::New(viewInfo.Env());
                g_textureViewCreateCount.fetch_add(1, std::memory_order_relaxed);
                const auto textureId = GetNativeHandleId(textureObject, NativeResourceKind::Texture);
                BabylonWgpuTextureViewDesc viewDesc{};
                if (hasDescriptor)
                {
                    const auto viewDescriptor = viewInfo[0].As<Napi::Object>();
                    viewDesc.label = viewLabel.empty() ? nullptr : viewLabel.c_str();
                    if (viewDescriptor.Has("format") && viewDescriptor.Get("format").IsString())
                    {
                        viewDesc.format = viewFormat.c_str();
                    }
                    if (viewDescriptor.Has("dimension") && viewDescriptor.Get("dimension").IsString())
                    {
                        if (viewDimension == "1d") viewDesc.dimension = BABYLON_WGPU_VIEW_DIM_1D;
                        else if (viewDimension == "2d") viewDesc.dimension = BABYLON_WGPU_VIEW_DIM_2D;
                        else if (viewDimension == "2d-array") viewDesc.dimension = BABYLON_WGPU_VIEW_DIM_2D_ARRAY;
                        else if (viewDimension == "cube") viewDesc.dimension = BABYLON_WGPU_VIEW_DIM_CUBE;
                        else if (viewDimension == "cube-array") viewDesc.dimension = BABYLON_WGPU_VIEW_DIM_CUBE_ARRAY;
                        else if (viewDimension == "3d") viewDesc.dimension = BABYLON_WGPU_VIEW_DIM_3D;
                    }
                    if (viewAspect == "stencil-only") viewDesc.aspect = BABYLON_WGPU_ASPECT_STENCIL_ONLY;
                    else if (viewAspect == "depth-only") viewDesc.aspect = BABYLON_WGPU_ASPECT_DEPTH_ONLY;
                    else viewDesc.aspect = BABYLON_WGPU_ASPECT_ALL;
                    viewDesc.base_mip_level = baseMipLevel;
                    if (viewDescriptor.Has("mipLevelCount") && viewDescriptor.Get("mipLevelCount").IsNumber())
                    {
                        viewDesc.mip_level_count = mipLevelCount;
                    }
                    viewDesc.base_array_layer = baseArrayLayer;
                    if (viewDescriptor.Has("arrayLayerCount") && viewDescriptor.Get("arrayLayerCount").IsNumber())
                    {
                        viewDesc.array_layer_count = arrayLayerCount;
                    }
                }
                if (IsWebGpuTraceEnabled())
                {
                    const auto viewDescriptorJson = hasDescriptor ? ToJson(viewInfo[0]) : std::string{};
                    const auto textureLabel = textureObject.Has("label") && textureObject.Get("label").IsString()
                        ? textureObject.Get("label").As<Napi::String>().Utf8Value()
                        : std::string{};
                    std::fprintf(
                        stderr,
                        "NativeWebGPU trace createTextureView: texture=%llu label=%s desc=%s\n",
                        static_cast<unsigned long long>(textureId),
                        textureLabel.c_str(),
                        hasDescriptor ? viewDescriptorJson.c_str() : "{}");
                }
                const auto nativeViewId = babylon_wgpu_native_create_texture_view_v2(
                    textureId,
                    hasDescriptor ? &viewDesc : nullptr);
                if (nativeViewId == 0)
                {
                    ThrowNativeWebGpuError(viewInfo.Env(), "NativeWebGPU failed to create GPUTextureView", "GPUTexture.createView");
                }
                AttachNativeHandle(view, NativeResourceKind::TextureView, nativeViewId);
                view.Set("label", Napi::String::New(viewInfo.Env(), viewLabel));

                view.Set("format", Napi::String::New(viewInfo.Env(), viewFormat));
                view.Set("dimension", Napi::String::New(viewInfo.Env(), viewDimension));
                view.Set("aspect", Napi::String::New(viewInfo.Env(), viewAspect));
                view.Set("baseMipLevel", Napi::Number::From(viewInfo.Env(), baseMipLevel));
                view.Set("mipLevelCount", Napi::Number::From(viewInfo.Env(), mipLevelCount));
                view.Set("baseArrayLayer", Napi::Number::From(viewInfo.Env(), baseArrayLayer));
                view.Set("arrayLayerCount", Napi::Number::From(viewInfo.Env(), arrayLayerCount));
                view.Set("texture", textureObject);

                if (!hasDescriptor)
                {
                    textureObject.Set("__defaultView", view);
                }
                else
                {
                    textureObject.Set("__descriptorViewKey", Napi::Number::New(viewInfo.Env(), descriptorCacheHash));
                    textureObject.Set("__descriptorView", view);
                }

                return view;
            }));

            texture.Set("destroy", MakeGpuFunction(env, [](const Napi::CallbackInfo& destroyInfo) {
                if (auto* state = GetNativeHandleState(destroyInfo.This()))
                {
                    babylon_wgpu_native_invalidate_resource(static_cast<uint32_t>(state->Kind), state->Id);
                    DestroyNativeHandleState(state);
                }
                destroyInfo.This().As<Napi::Object>().Set("__destroyed", Napi::Boolean::New(destroyInfo.Env(), true));
            }));

            return texture;
        }

        Napi::Object CreateGpuTexture(const Napi::CallbackInfo& info, const TextureDescriptorData& descriptor)
        {
            auto env = info.Env();
            auto fields = Napi::Object::New(env);
            fields.Set("label", descriptor.Label);
            fields.Set("dimension", descriptor.Dimension);
            fields.Set("format", descriptor.Format);
            fields.Set("mipLevelCount", descriptor.MipLevelCount);
            fields.Set("sampleCount", descriptor.SampleCount);
            auto size = Napi::Array::New(env, 3);
            size.Set(uint32_t{0}, descriptor.Width);
            size.Set(uint32_t{1}, descriptor.Height);
            size.Set(uint32_t{2}, descriptor.DepthOrArrayLayers);
            fields.Set("size", size);
            fields.Set("usage", descriptor.Usage);
            if (info.Length() && info[0].IsObject())
            {
                auto formats = info[0].As<Napi::Object>().Get("viewFormats");
                if (!formats.IsUndefined())
                {
                    auto values = Napi::Array::New(env);
                    uint32_t index{};
                    VisitSequence(formats, "GPUTextureDescriptor.viewFormats", [&](Napi::Value format) {
                        values.Set(index++, format.ToString());
                    });
                    fields.Set("viewFormats", values);
                }
            }
            const auto descriptorJson = ToJson(fields);
            if (IsWebGpuTraceEnabled())
            {
                std::fprintf(stderr, "NativeWebGPU trace createTexture: %s\n", descriptorJson.c_str());
            }
            const auto nativeId = babylon_wgpu_native_create_texture(descriptorJson.c_str());
            if (nativeId == 0)
            {
                ThrowNativeWebGpuError(env, "NativeWebGPU failed to create GPUTexture.", "GPUDevice.createTexture");
            }
            return CreateGpuTextureObject(env, descriptor, nativeId);
        }

        Napi::Object CreateGpuRenderPassEncoder(Napi::Env env, uint64_t nativePassId)
        {
            auto pass = Napi::Object::New(env);
            AttachNativeHandle(pass, NativeResourceKind::RenderPass, nativePassId);
            return pass;
        }

        template<NativeResourceKind Kind>
        void InstallRenderCommands(Napi::Env env, Napi::Object pass)
        {
            pass.Set("setPipeline", MakeGpuFunction<true>(env, [](const Napi::CallbackInfo& info, NativeHandleState* receiver) {
                const auto passId = GetNativeHandleId(info.Env(), receiver, Kind);
                const auto pipelineId = info.Length() > 0 ? GetNativeHandleId(info[0], NativeResourceKind::RenderPipeline) : 0;
                if (babylon_wgpu_native_render_pass_set_pipeline(passId, pipelineId))
                {
                    if constexpr (Kind == NativeResourceKind::RenderPass) MarkDrawRequestedCallback(info);
                }
            }));
            pass.Set("setBindGroup", MakeGpuFunction<true>(env, [](const Napi::CallbackInfo& info, NativeHandleState* receiver) {
                const auto passId = GetNativeHandleId(info.Env(), receiver, Kind);
                const auto index = info.Length() > 0 ? ToUint32(info[0], 0) : 0;
                const auto bindGroupId = info.Length() > 1 ? GetNativeHandleId(info[1], NativeResourceKind::BindGroup) : 0;
                auto dynamicOffsets = GetDynamicOffsets(info);
                babylon_wgpu_native_render_pass_set_bind_group(
                    passId,
                    index,
                    bindGroupId,
                    dynamicOffsets.empty() ? nullptr : dynamicOffsets.data(),
                    dynamicOffsets.size());
            }));
            pass.Set("setVertexBuffer", MakeGpuFunction<true>(env, [](const Napi::CallbackInfo& info, NativeHandleState* receiver) {
                const auto passId = GetNativeHandleId(info.Env(), receiver, Kind);
                const auto slot = info.Length() > 0 ? ToUint32(info[0], 0) : 0;
                const auto bufferId = info.Length() > 1 ? GetNativeHandleId(info[1], NativeResourceKind::Buffer) : 0;
                const auto offset = info.Length() > 2 && info[2].IsNumber() ? static_cast<uint64_t>(std::max<int64_t>(0, info[2].As<Napi::Number>().Int64Value())) : 0;
                const auto size = info.Length() > 3 && info[3].IsNumber() ? static_cast<uint64_t>(std::max<int64_t>(0, info[3].As<Napi::Number>().Int64Value())) : UINT64_MAX;
                babylon_wgpu_native_render_pass_set_vertex_buffer(passId, slot, bufferId, offset, size);
            }));
            pass.Set("setIndexBuffer", MakeGpuFunction<true>(env, [](const Napi::CallbackInfo& info, NativeHandleState* receiver) {
                const auto passId = GetNativeHandleId(info.Env(), receiver, Kind);
                const auto bufferId = info.Length() > 0 ? GetNativeHandleId(info[0], NativeResourceKind::Buffer) : 0;
                const auto format = info.Length() > 1 && info[1].IsString() ? info[1].As<Napi::String>().Utf8Value() : std::string{"uint16"};
                const auto offset = info.Length() > 2 && info[2].IsNumber() ? static_cast<uint64_t>(std::max<int64_t>(0, info[2].As<Napi::Number>().Int64Value())) : 0;
                const auto size = info.Length() > 3 && info[3].IsNumber() ? static_cast<uint64_t>(std::max<int64_t>(0, info[3].As<Napi::Number>().Int64Value())) : UINT64_MAX;
                babylon_wgpu_native_render_pass_set_index_buffer(passId, bufferId, format.c_str(), offset, size);
            }));
            pass.Set("draw", MakeGpuFunction<true>(env, [](const Napi::CallbackInfo& info, NativeHandleState* receiver) {
                const auto passId = GetNativeHandleId(info.Env(), receiver, Kind);
                if (babylon_wgpu_native_render_pass_draw(
                        passId,
                        info.Length() > 0 ? ToUint32(info[0], 0) : 0,
                        info.Length() > 1 ? ToUint32(info[1], 1) : 1,
                        info.Length() > 2 ? ToUint32(info[2], 0) : 0,
                        info.Length() > 3 ? ToUint32(info[3], 0) : 0))
                {
                    if constexpr (Kind == NativeResourceKind::RenderPass) MarkDrawCallCallback(info);
                }
            }));
            pass.Set("drawIndexed", MakeGpuFunction<true>(env, [](const Napi::CallbackInfo& info, NativeHandleState* receiver) {
                const auto passId = GetNativeHandleId(info.Env(), receiver, Kind);
                if (babylon_wgpu_native_render_pass_draw_indexed(
                        passId,
                        info.Length() > 0 ? ToUint32(info[0], 0) : 0,
                        info.Length() > 1 ? ToUint32(info[1], 1) : 1,
                        info.Length() > 2 ? ToUint32(info[2], 0) : 0,
                        info.Length() > 3 && info[3].IsNumber() ? static_cast<int32_t>(info[3].As<Napi::Number>().Int32Value()) : 0,
                        info.Length() > 4 ? ToUint32(info[4], 0) : 0))
                {
                    if constexpr (Kind == NativeResourceKind::RenderPass) MarkDrawCallCallback(info);
                }
            }));
            pass.Set("drawIndirect", MakeGpuFunction<true>(env, [](const Napi::CallbackInfo& info, NativeHandleState* receiver) {
                const auto passId = GetNativeHandleId(info.Env(), receiver, Kind);
                const auto bufferId = info.Length() > 0 ? GetNativeHandleId(info[0], NativeResourceKind::Buffer) : 0;
                const auto offset = info.Length() > 1 && info[1].IsNumber()
                    ? static_cast<uint64_t>(std::max<int64_t>(0, info[1].As<Napi::Number>().Int64Value()))
                    : 0;
                if (babylon_wgpu_native_render_pass_draw_indirect(passId, bufferId, offset))
                {
                    if constexpr (Kind == NativeResourceKind::RenderPass) MarkDrawCallCallback(info);
                }
            }));
            pass.Set("drawIndexedIndirect", MakeGpuFunction<true>(env, [](const Napi::CallbackInfo& info, NativeHandleState* receiver) {
                const auto passId = GetNativeHandleId(info.Env(), receiver, Kind);
                const auto bufferId = info.Length() > 0 ? GetNativeHandleId(info[0], NativeResourceKind::Buffer) : 0;
                const auto offset = info.Length() > 1 && info[1].IsNumber()
                    ? static_cast<uint64_t>(std::max<int64_t>(0, info[1].As<Napi::Number>().Int64Value()))
                    : 0;
                if (babylon_wgpu_native_render_pass_draw_indexed_indirect(passId, bufferId, offset))
                {
                    if constexpr (Kind == NativeResourceKind::RenderPass) MarkDrawCallCallback(info);
                }
            }));
        }

        void InstallRenderPassPrototype(Napi::Env env)
        {
            auto pass = env.Global().Get("GPURenderPassEncoder").As<Napi::Object>().Get("prototype").As<Napi::Object>();
            auto noOp = GetNoOpFunction(env);

            InstallRenderCommands<NativeResourceKind::RenderPass>(env, pass);
            pass.Set("setViewport", MakeGpuFunction<true>(env, [](const Napi::CallbackInfo& info, NativeHandleState* receiver) {
                const auto passId = GetNativeHandleId(info.Env(), receiver, NativeResourceKind::RenderPass);
                const auto f = [&info](size_t index, double fallback) {
                    return info.Length() > index && info[index].IsNumber() ? info[index].As<Napi::Number>().DoubleValue() : fallback;
                };
                babylon_wgpu_native_render_pass_set_viewport(passId, static_cast<float>(f(0, 0)), static_cast<float>(f(1, 0)), static_cast<float>(f(2, 1)), static_cast<float>(f(3, 1)), static_cast<float>(f(4, 0)), static_cast<float>(f(5, 1)));
            }));
            pass.Set("setScissorRect", MakeGpuFunction<true>(env, [](const Napi::CallbackInfo& info, NativeHandleState* receiver) {
                const auto passId = GetNativeHandleId(info.Env(), receiver, NativeResourceKind::RenderPass);
                const auto scissor = ReadScissorRect(info);
                babylon_wgpu_native_render_pass_set_scissor_rect(passId, scissor.X, scissor.Y, scissor.Width, scissor.Height);
            }));
            pass.Set("setStencilReference", MakeGpuFunction<true>(env, [](const Napi::CallbackInfo& info, NativeHandleState* receiver) {
                babylon_wgpu_native_render_pass_set_stencil_reference(
                    GetNativeHandleId(info.Env(), receiver, NativeResourceKind::RenderPass),
                    info.Length() > 0 ? ToUint32(info[0], 0) : 0);
            }));
            pass.Set("setBlendConstant", MakeGpuFunction<true>(env, [](const Napi::CallbackInfo& info, NativeHandleState* receiver) {
                const auto passId = GetNativeHandleId(info.Env(), receiver, NativeResourceKind::RenderPass);
                double r{}, g{}, b{}, a{1.0};
                if (info.Length() > 0 && info[0].IsObject())
                {
                    auto color = info[0].As<Napi::Object>();
                    r = color.Has("r") && color.Get("r").IsNumber() ? color.Get("r").As<Napi::Number>().DoubleValue() : 0.0;
                    g = color.Has("g") && color.Get("g").IsNumber() ? color.Get("g").As<Napi::Number>().DoubleValue() : 0.0;
                    b = color.Has("b") && color.Get("b").IsNumber() ? color.Get("b").As<Napi::Number>().DoubleValue() : 0.0;
                    a = color.Has("a") && color.Get("a").IsNumber() ? color.Get("a").As<Napi::Number>().DoubleValue() : 1.0;
                }
                babylon_wgpu_native_render_pass_set_blend_constant(passId, r, g, b, a);
            }));
            pass.Set("multiDrawIndirect", MakeGpuFunction<true>(env, [](const Napi::CallbackInfo& info, NativeHandleState* receiver) {
                const auto passId = GetNativeHandleId(info.Env(), receiver, NativeResourceKind::RenderPass);
                const auto bufferId = info.Length() > 0 ? GetNativeHandleId(info[0], NativeResourceKind::Buffer) : 0;
                const auto offset = info.Length() > 1 && info[1].IsNumber()
                    ? static_cast<uint64_t>(std::max<int64_t>(0, info[1].As<Napi::Number>().Int64Value()))
                    : 0;
                const auto count = info.Length() > 2 ? ToUint32(info[2], 0) : 0;
                if (babylon_wgpu_native_render_pass_multi_draw_indirect(passId, bufferId, offset, count))
                {
                    MarkMultiDrawCalls(count);
                }
            }));
            pass.Set("multiDrawIndexedIndirect", MakeGpuFunction<true>(env, [](const Napi::CallbackInfo& info, NativeHandleState* receiver) {
                const auto passId = GetNativeHandleId(info.Env(), receiver, NativeResourceKind::RenderPass);
                const auto bufferId = info.Length() > 0 ? GetNativeHandleId(info[0], NativeResourceKind::Buffer) : 0;
                const auto offset = info.Length() > 1 && info[1].IsNumber()
                    ? static_cast<uint64_t>(std::max<int64_t>(0, info[1].As<Napi::Number>().Int64Value()))
                    : 0;
                const auto count = info.Length() > 2 ? ToUint32(info[2], 0) : 0;
                if (babylon_wgpu_native_render_pass_multi_draw_indexed_indirect(passId, bufferId, offset, count))
                {
                    MarkMultiDrawCalls(count);
                }
            }));
            pass.Set("_recordCommands", MakeGpuFunction<true>(env, [](const Napi::CallbackInfo& info, NativeHandleState* receiver) -> Napi::Value {
                const auto passId = GetNativeHandleId(info.Env(), receiver, NativeResourceKind::RenderPass);
                if (passId == 0 || info.Length() == 0 || !info[0].IsTypedArray())
                {
                    return Napi::Boolean::New(info.Env(), false);
                }

                const auto typedArray = info[0].As<Napi::TypedArray>();
                if (typedArray.TypedArrayType() != napi_typedarray_type::napi_uint32_array)
                {
                    return Napi::Boolean::New(info.Env(), false);
                }

                const auto commands = info[0].As<Napi::Uint32Array>();
                const auto wordCount = std::min<size_t>(
                    commands.ElementLength(),
                    info.Length() > 4 ? ToUint32(info[4], static_cast<uint32_t>(commands.ElementLength())) : commands.ElementLength());
                if (babylon_wgpu_native_render_pass_record_commands(passId, commands.Data(), wordCount))
                {
                    g_renderPassCommandStreamCount.fetch_add(1, std::memory_order_relaxed);
                    g_renderPassCommandStreamWordCount.fetch_add(wordCount, std::memory_order_relaxed);

                    const auto drawCount = info.Length() > 1 ? ToUint32(info[1], 0) : 0;
                    const auto multiDrawCallCount = info.Length() > 2 ? ToUint32(info[2], 0) : 0;
                    const auto multiDrawDrawCount = info.Length() > 3 ? ToUint32(info[3], 0) : 0;
                    if (multiDrawCallCount > 0)
                    {
                        g_multiDrawIndirectCallCount.fetch_add(multiDrawCallCount, std::memory_order_relaxed);
                        g_multiDrawIndirectDrawCount.fetch_add(multiDrawDrawCount, std::memory_order_relaxed);
                    }
                    MarkDrawCalls(drawCount);
                    return Napi::Boolean::New(info.Env(), true);
                }

                return Napi::Boolean::New(info.Env(), false);
            }));
            pass.Set("executeBundles", MakeGpuFunction<true>(env, [](const Napi::CallbackInfo& info, NativeHandleState* receiver) {
                std::vector<uint64_t> ids;
                VisitSequence(info[0], "GPURenderPassEncoder.executeBundles", [&](Napi::Value value) {
                    auto* state = GetNativeHandleState(value);
                    if (!state || state->Kind != NativeResourceKind::RenderBundle)
                        throw Napi::TypeError::New(info.Env(), "Expected GPURenderBundle.");
                    ids.push_back(GetNativeHandleId(info.Env(), state, NativeResourceKind::RenderBundle));
                });
                const auto passId = GetNativeHandleId(info.Env(), receiver, NativeResourceKind::RenderPass);
                const auto draws = babylon_wgpu_native_execute_bundles(passId, ids.data(), ids.size());
                if (draws) MarkDrawCalls(draws);
            }));
            pass.Set("pushDebugGroup", noOp);
            pass.Set("popDebugGroup", noOp);
            pass.Set("insertDebugMarker", noOp);
            pass.Set("end", MakeGpuFunction<true>(env, [](const Napi::CallbackInfo& info, NativeHandleState* receiver) {
                const auto passId = GetNativeHandleId(info.Env(), receiver, NativeResourceKind::RenderPass);
                babylon_wgpu_native_render_pass_end(passId);
                RetireCommand(info.This(), NativeResourceKind::RenderPass, receiver);
            }));
        }

        void InstallRenderBundlePrototype(Napi::Env env)
        {
            auto proto = env.Global().Get("GPURenderBundleEncoder").As<Napi::Object>().Get("prototype").As<Napi::Object>();
            InstallRenderCommands<NativeResourceKind::RenderBundleEncoder>(env, proto);
            const auto noOp = MakeGpuFunction<true>(env, [](const Napi::CallbackInfo& info, NativeHandleState* receiver) {
                if (!GetNativeHandleId(info.Env(), receiver, NativeResourceKind::RenderBundleEncoder))
                    ReportGpuError(info.Env(), g_activeDevice, {1, "Cannot record markers into a finished GPURenderBundleEncoder."});
            });
            proto.Set("pushDebugGroup", noOp);
            proto.Set("popDebugGroup", noOp);
            proto.Set("insertDebugMarker", noOp);
            proto.Set("finish", MakeGpuFunction<true>(env, [](const Napi::CallbackInfo& info, NativeHandleState* receiver) {
                const auto id = GetNativeHandleId(info.Env(), receiver, NativeResourceKind::RenderBundleEncoder);
                const auto desc = info[0];
                const auto label = desc.IsObject() ? desc.As<Napi::Object>().Get("label") : info.Env().Undefined();
                const auto bundle = babylon_wgpu_native_finish_bundle(id, label.IsString() ? label.As<Napi::String>().Utf8Value().c_str() : "");
                if (receiver && receiver->Kind == NativeResourceKind::RenderBundleEncoder) receiver->Id = 0;
                return AttachNativeHandle(Napi::Object::New(info.Env()), NativeResourceKind::RenderBundle, bundle);
            }));
        }

        Napi::Object CreateGpuComputePassEncoder(Napi::Env env, uint64_t nativePassId)
        {
            auto pass = Napi::Object::New(env);
            auto noOp = GetNoOpFunction(env);
            AttachNativeHandle(pass, NativeResourceKind::ComputePass, nativePassId);

            pass.Set("setPipeline", MakeGpuFunction(env, [](const Napi::CallbackInfo& info) {
                const auto passId = GetNativeHandleId(info.This(), NativeResourceKind::ComputePass);
                const auto pipelineId = info.Length() > 0 ? GetNativeHandleId(info[0], NativeResourceKind::ComputePipeline) : 0;
                babylon_wgpu_native_compute_pass_set_pipeline(passId, pipelineId);
            }));
            pass.Set("setBindGroup", MakeGpuFunction(env, [](const Napi::CallbackInfo& info) {
                const auto passId = GetNativeHandleId(info.This(), NativeResourceKind::ComputePass);
                const auto index = info.Length() > 0 ? ToUint32(info[0], 0) : 0;
                const auto bindGroupId = info.Length() > 1 ? GetNativeHandleId(info[1], NativeResourceKind::BindGroup) : 0;
                auto dynamicOffsets = GetDynamicOffsets(info);
                babylon_wgpu_native_compute_pass_set_bind_group(
                    passId,
                    index,
                    bindGroupId,
                    dynamicOffsets.empty() ? nullptr : dynamicOffsets.data(),
                    dynamicOffsets.size());
            }));
            pass.Set("dispatchWorkgroups", MakeGpuFunction(env, [](const Napi::CallbackInfo& info) {
                babylon_wgpu_native_compute_pass_dispatch_workgroups(
                    GetNativeHandleId(info.This(), NativeResourceKind::ComputePass),
                    info.Length() > 0 ? ToUint32(info[0], 1) : 1,
                    info.Length() > 1 ? ToUint32(info[1], 1) : 1,
                    info.Length() > 2 ? ToUint32(info[2], 1) : 1);
            }));
            pass.Set("dispatchWorkgroupsIndirect", MakeGpuFunction(env, [](const Napi::CallbackInfo& info) {
                const auto passId = GetNativeHandleId(info.This(), NativeResourceKind::ComputePass);
                const auto bufferId = info.Length() > 0 ? GetNativeHandleId(info[0], NativeResourceKind::Buffer) : 0;
                const auto offset = info.Length() > 1 && info[1].IsNumber()
                    ? static_cast<uint64_t>(std::max<int64_t>(0, info[1].As<Napi::Number>().Int64Value()))
                    : 0;
                babylon_wgpu_native_compute_pass_dispatch_workgroups_indirect(passId, bufferId, offset);
            }));
            pass.Set("end", MakeGpuFunction(env, [](const Napi::CallbackInfo& info) {
                const auto passId = GetNativeHandleId(info.This(), NativeResourceKind::ComputePass);
                babylon_wgpu_native_compute_pass_end(passId);
                if (auto* state = GetNativeHandleState(info.This()))
                {
                    state->Id = 0;
                }
            }));
            pass.Set("pushDebugGroup", noOp);
            pass.Set("popDebugGroup", noOp);
            pass.Set("insertDebugMarker", noOp);

            return pass;
        }

        Napi::Object CreateGpuCommandEncoder(Napi::Env env)
        {
            auto encoder = Napi::Object::New(env);
            const auto nativeId = babylon_wgpu_native_create_command_encoder();
            if (nativeId == 0)
            {
                ThrowNativeWebGpuError(env, "NativeWebGPU failed to create GPUCommandEncoder.", "GPUDevice.createCommandEncoder");
            }
            AttachNativeHandle(encoder, NativeResourceKind::CommandEncoder, nativeId);
            return encoder;
        }

        void InstallCommandEncoderPrototype(Napi::Env env)
        {
            auto encoder = env.Global().Get("GPUCommandEncoder").As<Napi::Object>().Get("prototype").As<Napi::Object>();
            encoder.Set("_discardResolvedMSAA", MakeGpuFunction<true>(env, [](const Napi::CallbackInfo& info, NativeHandleState* receiver) {
                const auto id = GetNativeHandleId(info.Env(), receiver, NativeResourceKind::CommandEncoder);
                return Napi::Boolean::New(info.Env(), info.Length() == 3 && babylon_wgpu_native_discard_resolved_msaa(id,
                    GetNativeHandleId(info[0], NativeResourceKind::Texture), GetNativeHandleId(info[1], NativeResourceKind::Texture),
                    GetNativeHandleId(info[2], NativeResourceKind::Texture)));
            }));
            auto noOp = GetNoOpFunction(env);
            encoder.Set("beginRenderPass", MakeGpuFunction<true>(env, [](const Napi::CallbackInfo& info, NativeHandleState* receiver) -> Napi::Value {
                g_renderPassBeginCount.fetch_add(1, std::memory_order_relaxed);
                const auto encoderId = GetNativeHandleId(info.Env(), receiver, NativeResourceKind::CommandEncoder);
                const bool hasDesc = info.Length() > 0 && info[0].IsObject();
                if (IsWebGpuTraceEnabled())
                {
                    const auto descriptorJson = hasDesc ? ToJson(info[0]) : std::string{"{}"};
                    std::fprintf(stderr, "NativeWebGPU trace beginRenderPass: %s\n", descriptorJson.c_str());
                }

                BabylonWgpuRenderPassDesc passDesc{};
                std::string labelStorage{};
                std::array<BabylonWgpuColorAttachmentDesc, 8> stackColors{};
                std::vector<BabylonWgpuColorAttachmentDesc> heapColors{};
                BabylonWgpuDepthStencilAttachmentDesc depthDesc{};

                if (hasDesc)
                {
                    const auto descObj = info[0].As<Napi::Object>();
                    const auto labelVal = descObj.Get("label");
                    if (labelVal.IsString())
                    {
                        labelStorage = labelVal.As<Napi::String>().Utf8Value();
                        passDesc.label = labelStorage.c_str();
                    }

                    const auto colorsVal = descObj.Get("colorAttachments");
                    if (colorsVal.IsArray())
                    {
                        const auto colorsArr = colorsVal.As<Napi::Array>();
                        const uint32_t count = colorsArr.Length();
                        BabylonWgpuColorAttachmentDesc* dst = stackColors.data();
                        if (count > stackColors.size())
                        {
                            heapColors.resize(count);
                            dst = heapColors.data();
                        }
                        passDesc.color_attachments = dst;
                        passDesc.color_attachment_count = count;

                        for (uint32_t i = 0; i < count; ++i)
                        {
                            auto& out = dst[i];
                            out = {};
                            const auto item = colorsArr.Get(i);
                            if (item.IsNull() || item.IsUndefined() || !item.IsObject())
                            {
                                continue;
                            }
                            const auto att = item.As<Napi::Object>();
                            const auto viewVal = att.Get("view");
                            if (!viewVal.IsObject())
                            {
                                ThrowNativeWebGpuError(info.Env(), "GPURenderPassColorAttachment missing view", "GPUCommandEncoder.beginRenderPass");
                            }
                            out.view_id = GetNativeHandleId(viewVal, NativeResourceKind::TextureView);

                            const auto resolveVal = att.Get("resolveTarget");
                            if (resolveVal.IsObject())
                            {
                                out.resolve_target_id = GetNativeHandleId(resolveVal, NativeResourceKind::TextureView);
                            }

                            const auto loadOpVal = att.Get("loadOp");
                            if (loadOpVal.IsString() && loadOpVal.As<Napi::String>().Utf8Value() == "clear")
                            {
                                out.load_op = BABYLON_WGPU_LOAD_OP_CLEAR;
                                const auto cv = att.Get("clearValue");
                                if (cv.IsArray())
                                {
                                    const auto arr = cv.As<Napi::Array>();
                                    if (arr.Length() > 0 && arr.Get(uint32_t{0}).IsNumber()) out.clear_r = arr.Get(uint32_t{0}).As<Napi::Number>().DoubleValue();
                                    if (arr.Length() > 1 && arr.Get(uint32_t{1}).IsNumber()) out.clear_g = arr.Get(uint32_t{1}).As<Napi::Number>().DoubleValue();
                                    if (arr.Length() > 2 && arr.Get(uint32_t{2}).IsNumber()) out.clear_b = arr.Get(uint32_t{2}).As<Napi::Number>().DoubleValue();
                                    if (arr.Length() > 3 && arr.Get(uint32_t{3}).IsNumber()) out.clear_a = arr.Get(uint32_t{3}).As<Napi::Number>().DoubleValue();
                                }
                                else if (cv.IsObject())
                                {
                                    const auto obj = cv.As<Napi::Object>();
                                    const auto r = obj.Get("r"); if (r.IsNumber()) out.clear_r = r.As<Napi::Number>().DoubleValue();
                                    const auto g = obj.Get("g"); if (g.IsNumber()) out.clear_g = g.As<Napi::Number>().DoubleValue();
                                    const auto b = obj.Get("b"); if (b.IsNumber()) out.clear_b = b.As<Napi::Number>().DoubleValue();
                                    const auto a = obj.Get("a"); if (a.IsNumber()) out.clear_a = a.As<Napi::Number>().DoubleValue();
                                }
                            }
                            else
                            {
                                out.load_op = BABYLON_WGPU_LOAD_OP_LOAD;
                            }

                            const auto storeOpVal = att.Get("storeOp");
                            out.store_op = (storeOpVal.IsString() && storeOpVal.As<Napi::String>().Utf8Value() == "discard")
                                ? BABYLON_WGPU_STORE_OP_DISCARD
                                : BABYLON_WGPU_STORE_OP_STORE;

                            const auto sliceVal = att.Get("depthSlice");
                            if (sliceVal.IsNumber())
                            {
                                out.depth_slice = sliceVal.As<Napi::Number>().Uint32Value();
                                out.has_depth_slice = 1;
                            }
                        }
                    }

                    const auto depthVal = descObj.Get("depthStencilAttachment");
                    if (depthVal.IsObject())
                    {
                        const auto dObj = depthVal.As<Napi::Object>();
                        const auto dViewVal = dObj.Get("view");
                        if (!dViewVal.IsObject())
                        {
                            ThrowNativeWebGpuError(info.Env(), "GPURenderPassDepthStencilAttachment missing view", "GPUCommandEncoder.beginRenderPass");
                        }
                        depthDesc.view_id = GetNativeHandleId(dViewVal, NativeResourceKind::TextureView);

                        const auto dLoadVal = dObj.Get("depthLoadOp");
                        if (dLoadVal.IsString())
                        {
                            const auto s = dLoadVal.As<Napi::String>().Utf8Value();
                            depthDesc.depth_load_op = (s == "clear") ? BABYLON_WGPU_LOAD_OP_CLEAR : BABYLON_WGPU_LOAD_OP_LOAD;
                            const auto dClearVal = dObj.Get("depthClearValue");
                            if (dClearVal.IsNumber())
                            {
                                depthDesc.depth_clear_value = static_cast<float>(dClearVal.As<Napi::Number>().DoubleValue());
                            }
                            const auto dStoreVal = dObj.Get("depthStoreOp");
                            depthDesc.depth_store_op = (dStoreVal.IsString() && dStoreVal.As<Napi::String>().Utf8Value() == "discard")
                                ? BABYLON_WGPU_STORE_OP_DISCARD
                                : BABYLON_WGPU_STORE_OP_STORE;
                        }

                        const auto sLoadVal = dObj.Get("stencilLoadOp");
                        if (sLoadVal.IsString())
                        {
                            const auto s = sLoadVal.As<Napi::String>().Utf8Value();
                            depthDesc.stencil_load_op = (s == "clear") ? BABYLON_WGPU_LOAD_OP_CLEAR : BABYLON_WGPU_LOAD_OP_LOAD;
                            const auto sClearVal = dObj.Get("stencilClearValue");
                            if (sClearVal.IsNumber())
                            {
                                depthDesc.stencil_clear_value = sClearVal.As<Napi::Number>().Uint32Value();
                            }
                            const auto sStoreVal = dObj.Get("stencilStoreOp");
                            depthDesc.stencil_store_op = (sStoreVal.IsString() && sStoreVal.As<Napi::String>().Utf8Value() == "discard")
                                ? BABYLON_WGPU_STORE_OP_DISCARD
                                : BABYLON_WGPU_STORE_OP_STORE;
                        }

                        const auto dRoVal = dObj.Get("depthReadOnly");
                        if (dRoVal.IsBoolean() && dRoVal.As<Napi::Boolean>().Value()) depthDesc.depth_read_only = 1;
                        const auto sRoVal = dObj.Get("stencilReadOnly");
                        if (sRoVal.IsBoolean() && sRoVal.As<Napi::Boolean>().Value()) depthDesc.stencil_read_only = 1;

                        passDesc.depth_stencil_attachment = &depthDesc;
                    }

                    const auto mvMaskVal = descObj.Get("multiviewMask");
                    if (mvMaskVal.IsNumber())
                    {
                        passDesc.multiview_mask = mvMaskVal.As<Napi::Number>().Uint32Value();
                    }
                    else
                    {
                        const auto vMaskVal = descObj.Get("viewMask");
                        if (vMaskVal.IsNumber())
                        {
                            passDesc.multiview_mask = vMaskVal.As<Napi::Number>().Uint32Value();
                        }
                        else
                        {
                            const auto vcVal = descObj.Get("viewCount");
                            if (vcVal.IsNumber())
                            {
                                passDesc.view_count = vcVal.As<Napi::Number>().Uint32Value();
                            }
                            else
                            {
                                const auto xrVcVal = descObj.Get("_xrViewCount");
                                if (xrVcVal.IsNumber())
                                {
                                    passDesc.view_count = xrVcVal.As<Napi::Number>().Uint32Value();
                                }
                            }
                        }
                    }

                    const auto tsVal = descObj.Get("timestampWrites");
                    if (tsVal.IsObject())
                    {
                        const auto tsObj = tsVal.As<Napi::Object>();
                        const auto qsVal = tsObj.Get("querySet");
                        if (qsVal.IsObject())
                        {
                            passDesc.timestamp_query_set_id = GetNativeHandleId(qsVal, NativeResourceKind::QuerySet);
                        }
                        const auto beginVal = tsObj.Get("beginningOfPassWriteIndex");
                        if (beginVal.IsNumber()) passDesc.timestamp_beginning_index = beginVal.As<Napi::Number>().Uint32Value();
                        const auto endVal = tsObj.Get("endOfPassWriteIndex");
                        if (endVal.IsNumber()) passDesc.timestamp_end_index = endVal.As<Napi::Number>().Uint32Value();
                    }
                }
                const auto passId = babylon_wgpu_native_command_encoder_begin_render_pass_v2(encoderId, &passDesc);
                if (passId == 0)
                {
                    ThrowNativeWebGpuError(info.Env(), "NativeWebGPU failed to begin GPURenderPassEncoder.", "GPUCommandEncoder.beginRenderPass");
                }
                return CreateGpuRenderPassEncoder(info.Env(), passId);
            }));
            encoder.Set("beginComputePass", MakeGpuFunction<true>(env, [](const Napi::CallbackInfo& info, NativeHandleState* receiver) -> Napi::Value {
                const auto encoderId = GetNativeHandleId(info.Env(), receiver, NativeResourceKind::CommandEncoder);
                const bool hasDesc = info.Length() > 0 && info[0].IsObject();
                BabylonWgpuComputePassDesc passDesc{};
                std::string labelStorage{};
                if (hasDesc)
                {
                    const auto descObj = info[0].As<Napi::Object>();
                    const auto labelVal = descObj.Get("label");
                    if (labelVal.IsString())
                    {
                        labelStorage = labelVal.As<Napi::String>().Utf8Value();
                        passDesc.label = labelStorage.c_str();
                    }
                    const auto tsVal = descObj.Get("timestampWrites");
                    if (tsVal.IsObject())
                    {
                        const auto tsObj = tsVal.As<Napi::Object>();
                        const auto qsVal = tsObj.Get("querySet");
                        if (qsVal.IsObject())
                        {
                            passDesc.timestamp_query_set_id = GetNativeHandleId(qsVal, NativeResourceKind::QuerySet);
                        }
                        const auto beginVal = tsObj.Get("beginningOfPassWriteIndex");
                        if (beginVal.IsNumber()) passDesc.timestamp_beginning_index = beginVal.As<Napi::Number>().Uint32Value();
                        const auto endVal = tsObj.Get("endOfPassWriteIndex");
                        if (endVal.IsNumber()) passDesc.timestamp_end_index = endVal.As<Napi::Number>().Uint32Value();
                    }
                }
                const auto passId = babylon_wgpu_native_command_encoder_begin_compute_pass_v2(encoderId, hasDesc ? &passDesc : nullptr);
                if (passId == 0)
                {
                    ThrowNativeWebGpuError(info.Env(), "NativeWebGPU failed to begin GPUComputePassEncoder.", "GPUCommandEncoder.beginComputePass");
                }
                return CreateGpuComputePassEncoder(info.Env(), passId);
            }));

            encoder.Set("resolveQuerySet", MakeGpuFunction<true>(env, [](const Napi::CallbackInfo& info, NativeHandleState* receiver) {
                if (info.Length() < 5)
                {
                    throw Napi::TypeError::New(info.Env(), "GPUCommandEncoder.resolveQuerySet requires five arguments.");
                }
                auto first = ReadGpuSizeArgument(info, 1, 0, "firstQuery", "GPUCommandEncoder.resolveQuerySet");
                auto count = ReadGpuSizeArgument(info, 2, 0, "queryCount", "GPUCommandEncoder.resolveQuerySet");
                auto offset = ReadGpuSizeArgument(info, 4, 0, "destinationOffset", "GPUCommandEncoder.resolveQuerySet");
                if (!first || !count || !offset) return;
                if (*first > UINT32_MAX || *count > UINT32_MAX)
                {
                    throw Napi::TypeError::New(info.Env(), "Query range exceeds GPUSize32.");
                }
                babylon_wgpu_native_resolve_query_set(GetNativeHandleId(info.Env(), receiver, NativeResourceKind::CommandEncoder),
                    GetNativeHandleId(info[0], NativeResourceKind::QuerySet), static_cast<uint32_t>(*first), static_cast<uint32_t>(*count),
                    GetNativeHandleId(info[3], NativeResourceKind::Buffer), *offset);
            }));
            encoder.Set("copyBufferToBuffer", MakeGpuFunction<true>(env, [](const Napi::CallbackInfo& info, NativeHandleState* receiver) {
                const auto encoderId = GetNativeHandleId(info.Env(), receiver, NativeResourceKind::CommandEncoder);
                const auto sourceId = info.Length() > 0 ? GetNativeHandleId(info[0], NativeResourceKind::Buffer) : 0;
                const bool shorthand = info.Length() > 1 && GetNativeHandleState(info[1]) != nullptr;
                const auto sourceOffset = shorthand ? std::optional<size_t>{0} : ReadGpuSizeArgument(info, 1, 0, "sourceOffset", "GPUCommandEncoder.copyBufferToBuffer");
                const auto destinationId = info.Length() > (shorthand ? 1u : 2u) ? GetNativeHandleId(info[shorthand ? 1 : 2], NativeResourceKind::Buffer) : 0;
                const auto destinationOffset = shorthand ? std::optional<size_t>{0} : ReadGpuSizeArgument(info, 3, 0, "destinationOffset", "GPUCommandEncoder.copyBufferToBuffer");
                const auto* source = info.Length() > 0 ? GetNativeHandleState(info[0]) : nullptr;
                if (!sourceOffset || !destinationOffset) return;
                const auto remaining = source && *sourceOffset <= source->Size ? source->Size - *sourceOffset : 0;
                const auto size = ReadGpuSizeArgument(info, shorthand ? 2 : 4, remaining, "size", "GPUCommandEncoder.copyBufferToBuffer");
                if (size) babylon_wgpu_native_command_encoder_copy_buffer_to_buffer(encoderId, sourceId, *sourceOffset, destinationId, *destinationOffset, *size);
            }));
            encoder.Set("copyTextureToTexture", MakeGpuFunction<true>(env, [](const Napi::CallbackInfo& info, NativeHandleState* receiver) {
                const auto encoderId = GetNativeHandleId(info.Env(), receiver, NativeResourceKind::CommandEncoder);
                const auto sourceJson = info.Length() > 0 ? ToJson(info[0]) : std::string{"{}"};
                const auto destinationJson = info.Length() > 1 ? ToJson(info[1]) : std::string{"{}"};
                const auto sizeJson = info.Length() > 2 ? ToJson(info[2]) : std::string{"{}"};
                babylon_wgpu_native_command_encoder_copy_texture_to_texture(encoderId, sourceJson.c_str(), destinationJson.c_str(), sizeJson.c_str());
            }));
            encoder.Set("copyTextureToBuffer", MakeGpuFunction<true>(env, [](const Napi::CallbackInfo& info, NativeHandleState* receiver) {
                const auto encoderId = GetNativeHandleId(info.Env(), receiver, NativeResourceKind::CommandEncoder);
                const auto sourceJson = info.Length() > 0 ? ToJson(info[0]) : std::string{"{}"};
                const auto destinationJson = info.Length() > 1 ? ToJson(info[1]) : std::string{"{}"};
                const auto sizeJson = info.Length() > 2 ? ToJson(info[2]) : std::string{"{}"};
                babylon_wgpu_native_command_encoder_copy_texture_to_buffer(encoderId, sourceJson.c_str(), destinationJson.c_str(), sizeJson.c_str());
            }));
            encoder.Set("copyBufferToTexture", MakeGpuFunction<true>(env, [](const Napi::CallbackInfo& info, NativeHandleState* receiver) {
                const auto encoderId = GetNativeHandleId(info.Env(), receiver, NativeResourceKind::CommandEncoder);
                const auto sourceJson = info.Length() > 0 ? ToJson(info[0]) : std::string{"{}"};
                const auto destinationJson = info.Length() > 1 ? ToJson(info[1]) : std::string{"{}"};
                const auto sizeJson = info.Length() > 2 ? ToJson(info[2]) : std::string{"{}"};
                babylon_wgpu_native_command_encoder_copy_buffer_to_texture(encoderId, sourceJson.c_str(), destinationJson.c_str(), sizeJson.c_str());
            }));
            encoder.Set("clearBuffer", MakeGpuFunction<true>(env, [](const Napi::CallbackInfo& info, NativeHandleState* receiver) {
                const auto encoderId = GetNativeHandleId(info.Env(), receiver, NativeResourceKind::CommandEncoder);
                const auto bufferId = info.Length() > 0 ? GetNativeHandleId(info[0], NativeResourceKind::Buffer) : 0;
                const auto offset = info.Length() > 1 && info[1].IsNumber()
                    ? static_cast<uint64_t>(std::max<int64_t>(0, info[1].As<Napi::Number>().Int64Value()))
                    : 0;
                const auto size = info.Length() > 2 && info[2].IsNumber()
                    ? static_cast<uint64_t>(std::max<int64_t>(0, info[2].As<Napi::Number>().Int64Value()))
                    : UINT64_MAX;
                babylon_wgpu_native_command_encoder_clear_buffer(encoderId, bufferId, offset, size);
            }));
            encoder.Set("pushDebugGroup", noOp);
            encoder.Set("popDebugGroup", noOp);
            encoder.Set("insertDebugMarker", noOp);

            encoder.Set("finish", MakeGpuFunction<true>(env, [](const Napi::CallbackInfo& info, NativeHandleState* receiver) -> Napi::Value {
                const auto encoderId = GetNativeHandleId(info.Env(), receiver, NativeResourceKind::CommandEncoder);
                const auto commandBufferId = babylon_wgpu_native_command_encoder_finish(encoderId);
                RetireCommand(info.This(), NativeResourceKind::CommandEncoder, receiver);
                if (commandBufferId == 0)
                {
                    ThrowNativeWebGpuError(info.Env(), "NativeWebGPU failed to finish GPUCommandEncoder.", "GPUCommandEncoder.finish");
                }
                auto commandBuffer = Napi::Object::New(info.Env());
                AttachNativeHandle(commandBuffer, NativeResourceKind::CommandBuffer, commandBufferId);
                return commandBuffer;
            }));

        }

        Napi::Object CreateGpuShaderModule(Napi::Env env, std::string code)
        {
            auto shaderModule = Napi::Object::New(env);
            const auto nativeId = babylon_wgpu_native_create_shader_module(code.c_str());
            if (nativeId == 0)
            {
                ThrowNativeWebGpuError(env, "NativeWebGPU failed to create GPUShaderModule.", "GPUDevice.createShaderModule");
            }
            AttachNativeHandle(shaderModule, NativeResourceKind::ShaderModule, nativeId);
            shaderModule.Set("getCompilationInfo", MakeGpuFunction(env, [](const Napi::CallbackInfo& info) -> Napi::Value {
                return ResolvePromiseAsync(info.Env(), [](Napi::Env callbackEnv) -> Napi::Value {
                    auto result = Napi::Object::New(callbackEnv);
                    result.Set("messages", Napi::Array::New(callbackEnv, 0));
                    return result;
                }, "GPUShaderModule.getCompilationInfo");
            }));
            return shaderModule;
        }

        Napi::Object WrapPipeline(Napi::Env env, NativeResourceKind kind, uint64_t nativeId)
        {
            auto pipeline = Napi::Object::New(env);
            AttachNativeHandle(pipeline, kind, nativeId);
            pipeline.Set("getBindGroupLayout", MakeGpuFunction(env, [kind](const Napi::CallbackInfo& info) -> Napi::Value {
                const auto id = GetNativeHandleId(info.This(), kind);
                const auto index = info.Length() > 0 ? ToUint32(info[0], 0) : 0;
                const auto layoutId = kind == NativeResourceKind::RenderPipeline
                    ? babylon_wgpu_native_render_pipeline_get_bind_group_layout(id, index)
                    : babylon_wgpu_native_compute_pipeline_get_bind_group_layout(id, index);
                auto layout = Napi::Object::New(info.Env());
                AttachNativeHandle(layout, NativeResourceKind::BindGroupLayout, layoutId);
                return layout;
            }));
            return pipeline;
        }

        Napi::Object CreateGpuRenderPipeline(Napi::Env env, const Napi::Value& descriptor)
        {
            const auto json = descriptor.IsObject() ? ToJson(descriptor) : std::string{"{}"};
            const auto id = babylon_wgpu_native_create_render_pipeline(json.c_str());
            if (!id) ThrowNativeWebGpuError(env, "NativeWebGPU failed to create GPURenderPipeline.", "GPUDevice.createRenderPipeline");
            return WrapPipeline(env, NativeResourceKind::RenderPipeline, id);
        }

        Napi::Object CreateGpuComputePipeline(Napi::Env env, const Napi::Value& descriptor)
        {
            const auto json = descriptor.IsObject() ? ToJson(descriptor) : std::string{"{}"};
            const auto id = babylon_wgpu_native_create_compute_pipeline(json.c_str());
            if (!id) ThrowNativeWebGpuError(env, "NativeWebGPU failed to create GPUComputePipeline.", "GPUDevice.createComputePipeline");
            return WrapPipeline(env, NativeResourceKind::ComputePipeline, id);
        }

        Napi::Promise CompilePipelineAsync(const Napi::CallbackInfo& info, NativeResourceKind kind)
        {
            struct Job {
                const void* Handle{};
                std::string StartError;
                ~Job() { babylon_wgpu_native_drop_pipeline_job(Handle); }
            };
            auto env = info.Env();
            auto device = g_activeDevice;
            auto registry = device->Registry.lock();
            auto deferred = Napi::Promise::Deferred::New(env);
            auto reject = [deferred](Napi::Env js, const std::string& message, bool internal) {
                auto options = Napi::Object::New(js);
                options.Set("reason", internal ? "internal" : "validation");
                deferred.Reject(js.Global().Get("GPUPipelineError").As<Napi::Function>().New({
                    Napi::String::New(js, message), options}));
            };
            auto promise = deferred.Promise();
            if (!info.Length() || !info[0].IsObject()) {
                reject(env, "Async pipeline creation requires a descriptor object.", false);
                return promise;
            }
            auto validation = std::make_shared<ErrorScope>();
            validation->Filter = 1;
            ErrorScopeList scopes{validation};
            DeviceCall snapshot{device, &scopes};
            const auto json = ToJson(info[0]);
            if (validation->Error) {
                reject(env, validation->Error->Message, false);
                return promise;
            }
            if (!registry || device->Destroyed) {
                deferred.Resolve(WrapPipeline(env, kind, 0));
                return promise;
            }
            auto job = std::make_shared<Job>();
            const auto token = registry->AddCompletion([job, device, kind, deferred, reject](Napi::Env js, bool started) {
                DeviceCall settle{device};
                if (device->Destroyed) {
                    deferred.Resolve(WrapPipeline(js, kind, 0));
                    return;
                }
                if (!started) {
                    reject(js, job->StartError, true);
                    return;
                }
                bool internal{};
                if (const char* message = babylon_wgpu_native_pipeline_failure(job->Handle, &internal)) {
                    reject(js, message, internal);
                    return;
                }
                const auto id = babylon_wgpu_native_adopt_pipeline(job->Handle);
                if (!id) reject(js, NativeWebGpuErrorMessage("WebGPU pipeline no longer belongs to the active renderer"), true);
                else deferred.Resolve(WrapPipeline(js, kind, id));
            });
            job->Handle = babylon_wgpu_native_start_pipeline(json.c_str(), kind == NativeResourceKind::ComputePipeline, DeviceRegistry::Completed, token);
            if (!job->Handle) {
                job->StartError = NativeWebGpuErrorMessage("WebGPU pipeline compiler unavailable");
                DeviceRegistry::Completed(token, false);
            }
            return promise;
        }

        Napi::Object CreateGpuBuffer(Napi::Env env, size_t size, uint32_t usage, bool mappedAtCreation)
        {
            auto buffer = Napi::Object::New(env);
            buffer.Set("size", Napi::Number::From(env, size));
            buffer.Set("usage", Napi::Number::From(env, usage));
            buffer.Set("mapState", Napi::String::New(env, mappedAtCreation ? "mapped" : "unmapped"));
            g_bufferCreateCount.fetch_add(1, std::memory_order_relaxed);
            g_bufferRequestedBytes.fetch_add(static_cast<uint64_t>(size), std::memory_order_relaxed);
            const auto nativeId = babylon_wgpu_native_create_buffer(static_cast<uint64_t>(size), usage, mappedAtCreation);
            if (nativeId == 0)
            {
                ThrowNativeWebGpuError(env, "NativeWebGPU failed to create GPUBuffer.", "GPUDevice.createBuffer");
            }
            AttachNativeHandle(buffer, NativeResourceKind::Buffer, nativeId, size, usage, mappedAtCreation, mappedAtCreation);

            auto handle = *buffer.Get(JS_NATIVE_HANDLE_NAME).As<Napi::External<std::shared_ptr<NativeHandleState>>>().Data();
            handle->Object = Napi::Reference<Napi::Object>::New(buffer, 0);
            return buffer;
        }

        std::shared_ptr<NativeHandleState> GetBufferReceiver(const Napi::Value& receiver)
        {
            if (!receiver.IsObject()) return {};
            auto value = receiver.As<Napi::Object>().Get(JS_NATIVE_HANDLE_NAME);
            if (!value.IsExternal()) return {};
            auto handle = *value.As<Napi::External<std::shared_ptr<NativeHandleState>>>().Data();
            if (!handle || handle->Kind != NativeResourceKind::Buffer || handle->Object.IsEmpty() ||
                !receiver.StrictEquals(handle->Object.Value())) return {};
            return handle;
        }

        void InstallBufferPrototype(Napi::Env env)
        {
            auto prototype = env.Global().Get("GPUBuffer").As<Napi::Object>().Get("prototype").As<Napi::Object>();
            prototype.Set("mapAsync", MakeGpuFunction<true>(env, [](const Napi::CallbackInfo& info) -> Napi::Value {
                auto env = info.Env();
                auto deferred = std::make_shared<Napi::Promise::Deferred>(Napi::Promise::Deferred::New(env));
                auto promise = deferred->Promise();
                auto handle = GetBufferReceiver(info.This());
                if (!handle)
                {
                    deferred->Reject(Napi::TypeError::New(env, "GPUBuffer.mapAsync requires a GPUBuffer receiver.").Value());
                    return promise;
                }
                const auto mode = info.Length() > 0 ? ToUint32(info[0], 0) : 0;
                const auto callSiteStack = CaptureCallSiteStack(env, "GPUBuffer.mapAsync");
                const auto offset = ReadGpuSizeArgument(info, 1, 0, "offset", "GPUBuffer.mapAsync");
                const auto size = ReadGpuSizeArgument(info, 2, offset && *offset <= handle->Size ? handle->Size - *offset : 0, "size", "GPUBuffer.mapAsync");
                if (!offset || !size) return promise;
                if (handle->MapPending || handle->Mapped)
                {
                    ReportGpuError(env, g_activeDevice, {1, "GPUBuffer.mapAsync requires an unmapped buffer."});
                    deferred->Reject(CreateDomException(env, "OperationError", "GPUBuffer is already mapped or has a pending map."));
                    return promise;
                }
                const bool valid = handle->Id != 0 && (mode == kBufferUsageMapRead || mode == kBufferUsageMapWrite)
                    && (handle->Usage & mode) != 0 && *offset % 8 == 0 && *size % 4 == 0
                    && *offset <= handle->Size && *size <= handle->Size - *offset;
                auto device = g_activeDevice;
                auto scopes = device->Scopes;
                for (auto& scope : scopes) ++scope->Pending;
                const auto generation = ++handle->MapGeneration;
                handle->MapPending = true;
                info.This().As<Napi::Object>().Set("mapState", "pending");
                auto registry = GetDeviceRegistry(env);
                const auto ticket = registry->AddCompletion([handle, deferred, device, scopes = std::move(scopes),
                    callSiteStack, valid, generation, mode, offset = *offset, size = *size](Napi::Env callbackEnv, bool success) {
                    DeviceCall call{device, &scopes};
                    auto object = handle->Object.Value();
                    auto reject = [&](const char* name, const std::string& message) {
                        auto error = CreateDomException(callbackEnv, name, message);
                        error.Set("stack", MergeCallSiteStack(message, callSiteStack, "GPUBuffer.mapAsync", "[native] "));
                        deferred->Reject(error);
                    };
                    if (!valid) ReportGpuError(callbackEnv, device, {1, "GPUBuffer.mapAsync requires a valid buffer, matching usage and an aligned, in-bounds range."});
                    if (handle->MapGeneration != generation || device->Destroyed)
                    {
                        if (handle->MapGeneration == generation)
                        {
                            handle->MapPending = false;
                            if (!object.IsEmpty()) object.Set("mapState", "unmapped");
                        }
                        reject("AbortError", "GPUBuffer mapping was cancelled.");
                    }
                    else
                    {
                        handle->MapPending = false;
                        handle->BackendMapPending = false;
                        if (!valid)
                        {
                            if (!object.IsEmpty()) object.Set("mapState", "unmapped");
                            reject("OperationError", "GPUBuffer mapping validation failed.");
                        }
                        else if (!success || !babylon_wgpu_native_finish_map(handle->Id))
                        {
                            if (!object.IsEmpty()) object.Set("mapState", "unmapped");
                            reject("OperationError", "GPUBuffer mapping failed.");
                        }
                        else
                        {
                            handle->Mapped = true;
                            handle->MappedForWrite = mode == kBufferUsageMapWrite;
                            handle->MappedOffset = offset;
                            handle->MappedSize = size;
                            if (!object.IsEmpty()) object.Set("mapState", "mapped");
                            deferred->Resolve(callbackEnv.Undefined());
                        }
                    }
                    if (auto registry = device->Registry.lock()) registry->Drain(callbackEnv);
                    for (auto& scope : scopes) { --scope->Pending; SettleErrorScope(callbackEnv, scope); }
                });
                handle->BackendMapPending = valid && !device->Destroyed;
                if (!handle->BackendMapPending || !babylon_wgpu_native_begin_map(handle->Id, mode, *offset, *size, &DeviceRegistry::Completed, ticket))
                {
                    handle->BackendMapPending = false;
                    DeviceRegistry::Completed(ticket, false);
                }
                return promise;
            }));

            prototype.Set("getMappedRange", MakeGpuFunction<true>(env, [](const Napi::CallbackInfo& info) -> Napi::Value {
                constexpr auto operationName = "GPUBuffer.getMappedRange";
                const auto state = GetBufferReceiver(info.This());
                if (!state) throw Napi::TypeError::New(info.Env(), "GPUBuffer.getMappedRange requires a GPUBuffer receiver.");
                if (state->Id == 0 && !state->Mapped)
                {
                    ThrowNativeOperationError(info.Env(), operationName, "GPUBuffer is destroyed or invalid.");
                    return info.Env().Undefined();
                }
                if (!state->Mapped)
                {
                    ThrowNativeOperationError(info.Env(), operationName, "GPUBuffer is not mapped.");
                    return info.Env().Undefined();
                }

                const auto offset = ReadGpuSizeArgument(info, 0, 0, "offset", operationName);
                if (!offset.has_value())
                {
                    return info.Env().Undefined();
                }
                const auto mappedEnd = state->MappedOffset + state->MappedSize;
                const auto defaultSize = *offset <= state->Size ? state->Size - *offset : 0;
                const auto byteLength = ReadGpuSizeArgument(info, 1, defaultSize, "size", operationName);
                if (!byteLength.has_value())
                {
                    return info.Env().Undefined();
                }
                if ((*offset % 8) != 0 || (*byteLength % 4) != 0)
                {
                    ThrowNativeOperationError(info.Env(), operationName, "offset must be a multiple of 8 and size must be a multiple of 4.");
                    return info.Env().Undefined();
                }
                if (*offset < state->MappedOffset ||
                    *offset > mappedEnd ||
                    *byteLength > mappedEnd - *offset)
                {
                    ThrowNativeOperationError(info.Env(), operationName, "The requested range is outside the active mapping.");
                    return info.Env().Undefined();
                }

                const auto rangeEnd = *offset + *byteLength;
                const auto overlapsExistingRange = std::any_of(
                    state->MappedRanges.begin(),
                    state->MappedRanges.end(),
                    [offset = *offset, rangeEnd](const MappedRangeState& range) {
                        const auto existingEnd = range.Offset + range.Size;
                        return offset < existingEnd && range.Offset < rangeEnd;
                    });
                if (overlapsExistingRange)
                {
                    ThrowNativeOperationError(info.Env(), operationName, "The requested range overlaps an existing mapped range.");
                    return info.Env().Undefined();
                }

                Napi::ArrayBuffer mappedRange;
                if (state->Id == 0)
                {
                    mappedRange = CreateJsOwnedArrayBuffer(info.Env(), *byteLength, operationName);
                }
                else
                {
                    auto nativeBackedRange = Napi::ArrayBuffer::New(info.Env(), *byteLength);
                    if (*byteLength > 0 &&
                        !babylon_wgpu_native_read_buffer(
                            state->Id,
                            *offset,
                            static_cast<uint8_t*>(nativeBackedRange.Data()),
                            nativeBackedRange.ByteLength()))
                    {
                        ThrowNativeWebGpuError(info.Env(), "NativeWebGPU failed to read GPUBuffer mapped range.", operationName);
                        return info.Env().Undefined();
                    }
                    // JSC pins ArrayBuffers exposed through its C byte-pointer API.
                    // Transfer only after filling the temporary; never expose the
                    // returned mapping's pointer until unmap has detached it.
                    auto bridge = GetMappedArrayBufferBridge(info.Env(), operationName);
                    if (bridge.IsEmpty())
                    {
                        return info.Env().Undefined();
                    }
                    mappedRange = bridge.Get("canTransfer").ToBoolean().Value()
                        ? TransferMappedArrayBuffer(info.Env(), nativeBackedRange, operationName)
                        : bridge.Get("copy").As<Napi::Function>().Call(bridge, {nativeBackedRange}).As<Napi::ArrayBuffer>();
                }
                if (mappedRange.IsEmpty())
                {
                    return info.Env().Undefined();
                }
                mappedRange = ProtectMappedArrayBuffer(info.Env(), mappedRange, operationName);
                if (mappedRange.IsEmpty())
                {
                    return info.Env().Undefined();
                }

                state->MappedRanges.push_back(MappedRangeState{
                    *offset,
                    *byteLength,
                    Napi::Persistent(mappedRange),
                });
                return mappedRange;
            }));

            prototype.Set("unmap", MakeGpuFunction<true>(env, [](const Napi::CallbackInfo& info) {
                auto bufferObject = info.This().As<Napi::Object>();
                const auto state = GetBufferReceiver(bufferObject);
                if (!state) throw Napi::TypeError::New(info.Env(), "GPUBuffer.unmap requires a GPUBuffer receiver.");
                if (state->MapPending)
                {
                    if (state->BackendMapPending) babylon_wgpu_native_unmap_buffer(state->Id);
                    state->BackendMapPending = false;
                    ++state->MapGeneration;
                    state->MapPending = false;
                    bufferObject.Set("mapState", "unmapped");
                }
                if (!state->Mapped)
                {
                    return;
                }
                FinishMappedBuffer(info.Env(), *state, true, "GPUBuffer.unmap");
                bufferObject.Set("mapState", Napi::String::New(info.Env(), "unmapped"));
            }));
            prototype.Set("destroy", MakeGpuFunction<true>(env, [](const Napi::CallbackInfo& info) {
                auto bufferObject = info.This().As<Napi::Object>();
                const auto state = GetBufferReceiver(bufferObject);
                if (!state) throw Napi::TypeError::New(info.Env(), "GPUBuffer.destroy requires a GPUBuffer receiver.");
                {
                    ++state->MapGeneration;
                    state->MapPending = false;
                    if (state->Mapped)
                    {
                        FinishMappedBuffer(info.Env(), *state, false, "GPUBuffer.destroy");
                    }
                    bufferObject.Set("mapState", Napi::String::New(info.Env(), "unmapped"));
                    babylon_wgpu_native_invalidate_resource(static_cast<uint32_t>(state->Kind), state->Id);
                    DestroyNativeHandleState(state.get());
                }
            }));
        }

        void DestroyDevice(Napi::Env env, const std::shared_ptr<NativeDeviceState>& device,
            const char* reason, const std::string& message)
        {
            if (device->Destroyed) return;
            device->Destroyed = true;
            DeviceCall call{device};
            // Invalidate the underlying allocations, not just their JS handles:
            // recorded command buffers may still retain clones of these resources.
            std::vector<std::shared_ptr<NativeHandleState>> resources;
            for (auto& [_, weak] : device->Resources)
                if (auto resource = weak.lock()) resources.push_back(std::move(resource));
            for (const auto& resource : resources)
            {
                {
                    ++resource->MapGeneration;
                    resource->MapPending = false;
                    if (resource->Mapped) FinishMappedBuffer(env, *resource, false, "GPUDevice.destroy");
                    auto object = resource->Object.Value();
                    if (!object.IsEmpty()) object.Set("mapState", "unmapped");
                    babylon_wgpu_native_invalidate_resource(static_cast<uint32_t>(resource->Kind), resource->Id);
                    DestroyNativeHandleState(resource.get());
                }
            }
            auto info = Napi::Object::New(env);
            SetGpuPrototype(info, "GPUDeviceLostInfo");
            info.Set("reason", Napi::String::New(env, reason));
            info.Set("message", Napi::String::New(env, message));
            auto lost = std::move(device->Lost);
            lost->Resolve(info);
        }

        Napi::Object CreateGpuQueue(Napi::Env env)
        {
            auto queue = Napi::Object::New(env);
            SetGpuPrototype(queue, "GPUQueue");

            queue.Set("submit", MakeGpuFunction(env, [](const Napi::CallbackInfo& info) {
                g_queueSubmitCount.fetch_add(1, std::memory_order_relaxed);
                std::array<uint64_t, 8> commandBufferIdStack{};
                std::vector<uint64_t> commandBufferIdOverflow;
                uint64_t* commandBufferIds = commandBufferIdStack.data();
                size_t commandBufferCount{};
                auto appendCommandBufferId = [&](uint64_t id) {
                    if (commandBufferCount < commandBufferIdStack.size() && commandBufferIdOverflow.empty())
                    {
                        commandBufferIdStack[commandBufferCount++] = id;
                        return;
                    }

                    if (commandBufferIdOverflow.empty())
                    {
                        commandBufferIdOverflow.assign(commandBufferIdStack.begin(), commandBufferIdStack.begin() + commandBufferCount);
                    }
                    commandBufferIdOverflow.push_back(id);
                    commandBufferIds = commandBufferIdOverflow.data();
                    commandBufferCount = commandBufferIdOverflow.size();
                };
                if (info.Length() > 0 && info[0].IsArray())
                {
                    auto array = info[0].As<Napi::Array>();
                    if (array.Length() > commandBufferIdStack.size())
                    {
                        commandBufferIdOverflow.reserve(array.Length());
                    }
                    for (uint32_t i = 0; i < array.Length(); ++i)
                    {
                        const auto command = array.Get(i);
                        const auto id = GetNativeHandleId(command, NativeResourceKind::CommandBuffer);
                        if (id != 0)
                        {
                            appendCommandBufferId(id);
                            RetireCommand(command, NativeResourceKind::CommandBuffer, GetNativeHandleState(command));
                        }
                    }
                }
                if (IsWebGpuTraceEnabled())
                {
                    std::fprintf(stderr, "NativeWebGPU trace queue.submit: commandBuffers=%zu\n", commandBufferCount);
                }
                babylon_wgpu_native_queue_submit(
                    commandBufferCount == 0 ? nullptr : commandBufferIds,
                    commandBufferCount);
                if (g_sawWebGpuDrawCall.load(std::memory_order_acquire))
                {
                    babylon_wgpu_mark_webgpu_draw_requested();
                }
            }));
            queue.Set("writeBuffer", MakeGpuFunction(env, [](const Napi::CallbackInfo& info) {
                if (info.Length() < 3)
                {
                    return;
                }
                const auto bufferId = GetNativeHandleId(info[0], NativeResourceKind::Buffer);
                const auto bufferOffset = info[1].IsNumber() ? static_cast<uint64_t>(std::max<int64_t>(0, info[1].As<Napi::Number>().Int64Value())) : 0;
                const auto elementSize = info[2].IsTypedArray() ? info[2].As<Napi::TypedArray>().ElementSize() : 1;
                const auto bytes = GetByteSpan(info[2]);
                const auto offset = ReadGpuSizeArgument(info, 3, 0, "dataOffset", "GPUQueue.writeBuffer");
                if (!offset) return;
                const auto available = bytes.Size / elementSize;
                const auto size = ReadGpuSizeArgument(info, 4, *offset <= available ? available - *offset : 0, "size", "GPUQueue.writeBuffer");
                if (!size) return;
                if (*offset > available || *size > available - *offset || (*size * elementSize) % 4 != 0)
                {
                    auto error = CreateDomException(info.Env(), "OperationError", "writeBuffer source range is out of bounds or its byte length is not a multiple of 4.");
                    Napi::Error{info.Env(), error}.ThrowAsJavaScriptException();
                    return;
                }
                auto* state = GetNativeHandleState(info[0]);
                if (state && (state->Mapped || state->MapPending))
                {
                    ReportGpuError(info.Env(), g_activeDevice, {1, "GPUQueue.writeBuffer destination is mapped."});
                    return;
                }
                babylon_wgpu_native_write_buffer(bufferId, bufferOffset, bytes.Data ? bytes.Data + *offset * elementSize : nullptr, *size * elementSize);
            }));
            queue.Set("writeTexture", MakeGpuFunction(env, [](const Napi::CallbackInfo& info) {
                if (info.Length() < 4)
                {
                    return;
                }
                const auto destinationJson = ToJson(info[0]);
                const auto layoutJson = ToJson(info[2]);
                const auto sizeJson = ToJson(info[3]);
                auto bytes = GetByteSpan(info[1]);
                if (bytes.Data != nullptr)
                {
                    if (IsWebGpuTraceEnabled())
                    {
                        std::fprintf(
                            stderr,
                            "NativeWebGPU trace writeTexture: dst=%s layout=%s size=%s bytes=%zu\n",
                            destinationJson.c_str(),
                            layoutJson.c_str(),
                            sizeJson.c_str(),
                            bytes.Size);
                    }
                    if (!babylon_wgpu_native_queue_write_texture(
                        destinationJson.c_str(),
                        bytes.Data,
                        bytes.Size,
                        layoutJson.c_str(),
                        sizeJson.c_str()))
                    {
                        ThrowNativeWebGpuError(info.Env(), "NativeWebGPU failed to write GPUTexture", "GPUQueue.writeTexture");
                    }
                }
            }));
            queue.Set("copyExternalImageToTexture", MakeGpuFunction(env, [](const Napi::CallbackInfo& info) {
                if (info.Length() < 3)
                {
                    return;
                }

                // Standards-aligned bridge:
                // copyExternalImageToTexture({ source: canvasLike }, dst, size)
                // where `canvasLike` can expose getCanvasTexture() in this host.
                const auto destinationJson = ToJson(info[1]);
                const auto sizeJson = ToJson(info[2]);

                auto source = ExtractExternalImageSource(info[0]);
#ifdef __ANDROID__
                void* wrapper{};
                if (source && napi_unwrap(info.Env(), *source, &wrapper) == napi_ok && wrapper)
                {
                    if (auto pixels = Graphics::ExternalImageRegistration::Find(static_cast<napi_env>(info.Env()), wrapper))
                    {
                        const auto descriptor = info[0].As<Napi::Object>();
                        const auto origin = descriptor.Get("origin");
                        const auto x = origin.IsUndefined() ? 0 : GetOriginCoordinate(origin, "x", 0);
                        const auto y = origin.IsUndefined() ? 0 : GetOriginCoordinate(origin, "y", 1);
                        const auto flip = GetBool(descriptor, "flipY", false);
                        bool copied{};
                        bool available;
                        try
                        {
                            available = pixels->ReadCurrentPixels([&](std::span<const uint8_t> bytes, uint32_t width, uint32_t height) {
                                copied = babylon_wgpu_native_queue_copy_external_image_rgba_to_texture(bytes.data(), bytes.size(), width, height,
                                    x, y, flip, destinationJson.c_str(), sizeJson.c_str());
                            });
                        }
                        catch (const std::exception& error)
                        {
                            throw Napi::Error::New(info.Env(), error.what());
                        }
                        if (available)
                        {
                            if (!copied) ThrowNativeWebGpuError(info.Env(), "Failed to copy decoded video pixels", "GPUQueue.copyExternalImageToTexture");
                            else babylon_wgpu_mark_webgpu_draw_requested();
                            return;
                        }
                    }
                }
#endif
                auto imageData = ExtractExternalImageData(info[0], source);
                if (imageData.has_value())
                {
                    if (babylon_wgpu_native_queue_copy_external_image_rgba_to_texture(
                            imageData->Bytes.Data,
                            imageData->Bytes.Size,
                            imageData->Width,
                            imageData->Height,
                            imageData->OriginX,
                            imageData->OriginY,
                            imageData->FlipY ? 1u : 0u,
                            destinationJson.c_str(),
                            sizeJson.c_str()))
                    {
                        babylon_wgpu_mark_webgpu_draw_requested();
                        return;
                    }
                    ThrowNativeWebGpuError(info.Env(), "NativeWebGPU failed to copy external RGBA image to GPUTexture", "GPUQueue.copyExternalImageToTexture");
                    return;
                }

                auto payload = ExtractCanvasTexturePayload(info[0]);
                if (!payload.has_value())
                {
                    return;
                }

                const void* nativeTexture = nullptr;
                if (payload->Has("nativeTexture") && payload->Get("nativeTexture").IsExternal())
                {
                    nativeTexture = payload->Get("nativeTexture").As<Napi::External<void>>().Data();
                }
                const uint32_t width = payload->Has("width") ? ToUint32(payload->Get("width"), 1) : 1;
                const uint32_t height = payload->Has("height") ? ToUint32(payload->Get("height"), 1) : 1;

                const auto descriptor = info[0].As<Napi::Object>();
                const auto origin = descriptor.Get("origin");
                if (nativeTexture != nullptr &&
                    babylon_wgpu_native_queue_copy_external_image_to_texture(
                        nativeTexture,
                        width,
                        height,
                        GetOriginCoordinate(origin, "x", 0),
                        GetOriginCoordinate(origin, "y", 1),
                        GetBool(descriptor, "flipY", false) ? 1u : 0u,
                        destinationJson.c_str(),
                        sizeJson.c_str()))
                {
                    babylon_wgpu_mark_webgpu_draw_requested();
                    return;
                }
                ThrowNativeWebGpuError(info.Env(), "NativeWebGPU failed to copy external native image to GPUTexture", "GPUQueue.copyExternalImageToTexture");
            }));
            queue.Set("onSubmittedWorkDone", MakeGpuFunction(env, [](const Napi::CallbackInfo& info) -> Napi::Value {
                auto env = info.Env();
                auto deferred = std::make_shared<Napi::Promise::Deferred>(Napi::Promise::Deferred::New(env));
                auto device = g_activeDevice;
                const auto ticket = GetDeviceRegistry(env)->AddCompletion([deferred, device](Napi::Env callbackEnv, bool success) {
                    if (success || device->Destroyed) deferred->Resolve(callbackEnv.Undefined());
                    else deferred->Reject(CreateDomException(callbackEnv, "OperationError", "GPUQueue.onSubmittedWorkDone failed."));
                });
                if (device->Destroyed || !babylon_wgpu_native_work_done(&DeviceRegistry::Completed, ticket))
                    DeviceRegistry::Completed(ticket, device->Destroyed);
                return deferred->Promise();
            }));

            return queue;
        }

        Napi::Object CreateGpuDevice(Napi::Env env, Napi::Object enabledFeatures, bool timestamps)
        {
            auto state = std::make_shared<NativeDeviceState>();
            state->Id = g_nextDeviceId.fetch_add(1, std::memory_order_relaxed);
            state->TimestampQueryEnabled = timestamps;
            auto registry = GetDeviceRegistry(env);
            state->Registry = registry;
            registry->Devices.emplace(state->Id, state);
            DeviceCall call{state};
            auto device = env.Global().Get("EventTarget").As<Napi::Function>().New({});
            SetGpuPrototype(device, "GPUDevice");
            state->Object = Napi::Reference<Napi::Object>::New(device, 0);
            device.Set(JS_DEVICE_STATE_NAME, Napi::External<std::shared_ptr<NativeDeviceState>>::New(env,
                new std::shared_ptr<NativeDeviceState>{state}, [](Napi::Env, std::shared_ptr<NativeDeviceState>* holder) { delete holder; }));

            device.Set("features", enabledFeatures);
            device.Set("_nativeFeatures", CreateNativeFeatureSet(env));
            device.Set("limits", CreateLimits(env));
            device.Set("queue", CreateGpuQueue(env));
            state->Lost = std::make_shared<Napi::Promise::Deferred>(Napi::Promise::Deferred::New(env));
            device.Set("lost", state->Lost->Promise());
            device.Set("destroy", MakeGpuFunction(env, [state](const Napi::CallbackInfo& info) {
                DestroyDevice(info.Env(), state, "destroyed", "GPUDevice was destroyed.");
            }));
            device.Set("pushErrorScope", MakeGpuFunction(env, [state](const Napi::CallbackInfo& info) {
                const auto filter = info.Length() ? info[0].ToString().Utf8Value() : "";
                const uint32_t kind = filter == "validation" ? 1 : filter == "out-of-memory" ? 2 : filter == "internal" ? 3 : 0;
                if (kind == 0) { Napi::TypeError::New(info.Env(), "Invalid GPUErrorFilter").ThrowAsJavaScriptException(); return; }
                auto scope = std::make_shared<ErrorScope>();
                scope->Filter = kind;
                scope->Device = state;
                state->Scopes.push_back(std::move(scope));
            }));
            device.Set("popErrorScope", MakeGpuFunction(env, [state](const Napi::CallbackInfo& info) -> Napi::Value {
                auto deferred = std::make_shared<Napi::Promise::Deferred>(Napi::Promise::Deferred::New(info.Env()));
                auto promise = deferred->Promise();
                if (state->Scopes.empty())
                {
                    deferred->Reject(CreateDomException(info.Env(), "OperationError", "No error scope to pop."));
                    return promise;
                }
                auto scope = state->Scopes.back();
                state->Scopes.pop_back();
                scope->Deferred = std::move(deferred);
                SettleErrorScope(info.Env(), scope);
                return promise;
            }));

            device.Set("createBuffer", MakeGpuFunction(env, [](const Napi::CallbackInfo& info) -> Napi::Value {
                size_t size{};
                uint32_t usage{};
                bool mappedAtCreation{};
                if (info.Length() > 0 && info[0].IsObject())
                {
                    auto descriptor = info[0].As<Napi::Object>();
                    if (descriptor.Has("size") && descriptor.Get("size").IsNumber())
                    {
                        size = static_cast<size_t>(std::max<int64_t>(0, descriptor.Get("size").As<Napi::Number>().Int64Value()));
                    }
                    usage = GetUint32(descriptor, "usage", usage);
                    if (descriptor.Has("mappedAtCreation") && descriptor.Get("mappedAtCreation").IsBoolean())
                    {
                        mappedAtCreation = descriptor.Get("mappedAtCreation").As<Napi::Boolean>().Value();
                    }
                }
                return CreateGpuBuffer(info.Env(), size, usage, mappedAtCreation);
            }));

            device.Set("createTexture", MakeGpuFunction(env, [](const Napi::CallbackInfo& info) -> Napi::Value {
                auto descriptor = ParseTextureDescriptor(info);
                return CreateGpuTexture(info, descriptor);
            }));

            device.Set("createSampler", MakeGpuFunction(env, [](const Napi::CallbackInfo& info) -> Napi::Value {
                auto sampler = Napi::Object::New(info.Env());
                const auto descriptorJson = info.Length() > 0 && info[0].IsObject() ? ToJson(info[0]) : std::string{"{}"};
                if (IsWebGpuTraceEnabled())
                {
                    std::fprintf(stderr, "NativeWebGPU trace createSampler: %s\n", descriptorJson.c_str());
                }
                const auto nativeId = babylon_wgpu_native_create_sampler(descriptorJson.c_str());
                if (nativeId == 0)
                {
                    ThrowNativeWebGpuError(info.Env(), "NativeWebGPU failed to create GPUSampler.", "GPUDevice.createSampler");
                }
                AttachNativeHandle(sampler, NativeResourceKind::Sampler, nativeId);
                if (info.Length() > 0 && info[0].IsObject())
                {
                    sampler.Set("label", Napi::String::New(info.Env(), GetString(info[0].As<Napi::Object>(), "label", "")));
                }
                return sampler;
            }));

            device.Set("createShaderModule", MakeGpuFunction(env, [](const Napi::CallbackInfo& info) -> Napi::Value {
                std::string code{};
                if (info.Length() > 0 && info[0].IsObject())
                {
                    const auto descriptor = info[0].As<Napi::Object>();
                    code = GetString(descriptor, "code", "");
                }

                auto module = CreateGpuShaderModule(info.Env(), std::move(code));
                if (IsWebGpuTraceEnabled() && module.Has(JS_NATIVE_HANDLE_ID_NAME))
                {
                    const auto nativeId = module.Get(JS_NATIVE_HANDLE_ID_NAME).As<Napi::Number>().Int64Value();
                    std::fprintf(
                        stderr,
                        "NativeWebGPU trace createShaderModule: id=%lld\n",
                        static_cast<long long>(nativeId));
                }
                return module;
            }));

            device.Set("createCommandEncoder", MakeGpuFunction(env, [](const Napi::CallbackInfo& info) -> Napi::Value {
                g_commandEncoderCreateCount.fetch_add(1, std::memory_order_relaxed);
                return CreateGpuCommandEncoder(info.Env());
            }));

            device.Set("createBindGroupLayout", MakeGpuFunction(env, [](const Napi::CallbackInfo& info) -> Napi::Value {
                auto layout = Napi::Object::New(info.Env());
                const auto descriptorJson = info.Length() > 0 && info[0].IsObject() ? ToJson(info[0]) : std::string{"{}"};
                if (IsWebGpuTraceEnabled())
                {
                    std::fprintf(stderr, "NativeWebGPU trace createBindGroupLayout: %s\n", descriptorJson.c_str());
                }
                const auto nativeId = babylon_wgpu_native_create_bind_group_layout(descriptorJson.c_str());
                if (nativeId == 0)
                {
                    ThrowNativeWebGpuError(info.Env(), "NativeWebGPU failed to create GPUBindGroupLayout.", "GPUDevice.createBindGroupLayout");
                }
                AttachNativeHandle(layout, NativeResourceKind::BindGroupLayout, nativeId);
                return layout;
            }));

            device.Set("createPipelineLayout", MakeGpuFunction(env, [](const Napi::CallbackInfo& info) -> Napi::Value {
                auto layout = Napi::Object::New(info.Env());
                const auto descriptorJson = info.Length() > 0 && info[0].IsObject() ? ToJson(info[0]) : std::string{"{}"};
                const auto nativeId = babylon_wgpu_native_create_pipeline_layout(descriptorJson.c_str());
                if (nativeId == 0)
                {
                    ThrowNativeWebGpuError(info.Env(), "NativeWebGPU failed to create GPUPipelineLayout.", "GPUDevice.createPipelineLayout");
                }
                AttachNativeHandle(layout, NativeResourceKind::PipelineLayout, nativeId);
                return layout;
            }));

            device.Set("createBindGroup", MakeGpuFunction(env, [](const Napi::CallbackInfo& info) -> Napi::Value {
                g_bindGroupCreateCount.fetch_add(1, std::memory_order_relaxed);
                auto bindGroup = Napi::Object::New(info.Env());
                auto env = info.Env();
                if (!info.Length() || !info[0].IsObject())
                {
                    throw Napi::TypeError::New(env, "GPUDevice.createBindGroup requires a descriptor.");
                }
                auto descriptor = info[0].As<Napi::Object>();
                auto labelValue = descriptor.Get("label");
                auto label = labelValue.IsUndefined() ? std::string{} : labelValue.ToString().Utf8Value();
                std::vector<BabylonWgpuBindGroupEntry> bindings;
                const auto integer = [env](Napi::Value value, double limit) -> uint64_t {
                    const double n = std::trunc(value.ToNumber().DoubleValue());
                    if (!std::isfinite(n) || n < 0 || n >= limit)
                    {
                        throw Napi::TypeError::New(env, "GPU bind group binding, offset or size is out of range.");
                    }
                    return static_cast<uint64_t>(n);
                };
                VisitSequence(descriptor.Get("entries"), "GPUBindGroupDescriptor.entries", [&](Napi::Value value) {
                    auto entry = value.ToObject();
                    auto& binding = bindings.emplace_back();
                    binding.binding = static_cast<uint32_t>(integer(entry.Get("binding"), 0x1p32));
                    binding.size = UINT64_MAX;
                    auto resource = entry.Get("resource");
                    if (auto* state = GetNativeHandleState(resource))
                    {
                        binding.kind = static_cast<uint32_t>(state->Kind);
                        binding.resource = ValidateHandleOwner(env, *state) ? state->Id : 0;
                    }
                    else
                    {
                        auto bufferBinding = resource.ToObject();
                        binding.kind = static_cast<uint32_t>(NativeResourceKind::Buffer);
                        binding.resource = GetNativeHandleId(bufferBinding.Get("buffer"), NativeResourceKind::Buffer);
                        auto offset = bufferBinding.Get("offset");
                        binding.offset = offset.IsUndefined() ? 0 : integer(offset, 0x1p64);
                        auto size = bufferBinding.Get("size");
                        binding.size = size.IsUndefined() ? UINT64_MAX : integer(size, 0x1p64);
                    }
                });
                auto layoutId = GetNativeHandleId(descriptor.Get("layout"), NativeResourceKind::BindGroupLayout);
                const auto nativeId = babylon_wgpu_native_create_bind_group(layoutId, label.c_str(), bindings.data(), bindings.size());
                if (nativeId == 0)
                {
                    ThrowNativeWebGpuError(info.Env(), "NativeWebGPU failed to create GPUBindGroup.", "GPUDevice.createBindGroup");
                }
                AttachNativeHandle(bindGroup, NativeResourceKind::BindGroup, nativeId);
                return bindGroup;
            }));

            device.Set("createRenderPipeline", MakeGpuFunction(env, [](const Napi::CallbackInfo& info) -> Napi::Value {
                g_renderPipelineCreateCount.fetch_add(1, std::memory_order_relaxed);
                if (IsWebGpuTraceEnabled())
                {
                    const auto descriptorJson = info.Length() > 0 && info[0].IsObject() ? ToJson(info[0]) : std::string{"{}"};
                    std::fprintf(stderr, "NativeWebGPU trace createRenderPipeline: %s\n", descriptorJson.c_str());
                }
                return CreateGpuRenderPipeline(info.Env(), info.Length() > 0 ? info[0] : info.Env().Undefined());
            }));

            device.Set("createRenderPipelineAsync", MakeGpuFunction(env, [](const Napi::CallbackInfo& info) -> Napi::Value {
                g_renderPipelineCreateCount.fetch_add(1, std::memory_order_relaxed);
                g_asyncRenderPipelineCreateCount.fetch_add(1, std::memory_order_relaxed);
                return CompilePipelineAsync(info, NativeResourceKind::RenderPipeline);
            }));

            device.Set("createRenderBundleEncoder", MakeGpuFunction(env, [](const Napi::CallbackInfo& info) -> Napi::Value {
                if (!info[0].IsObject()) throw Napi::TypeError::New(info.Env(), "Expected GPURenderBundleEncoderDescriptor.");
                const auto descriptor = info[0].As<Napi::Object>();
                auto fields = Napi::Object::New(info.Env());
                auto formats = Napi::Array::New(info.Env());
                uint32_t index{};
                VisitSequence(descriptor.Get("colorFormats"), "GPURenderBundleEncoderDescriptor.colorFormats", [&](Napi::Value format) {
                    if (format.IsNull() || format.IsUndefined()) formats.Set(index++, info.Env().Null());
                    else formats.Set(index++, format.ToString());
                });
                fields.Set("colorFormats", formats);
                for (const char* name : {"label", "depthStencilFormat", "depthReadOnly", "stencilReadOnly", "sampleCount", "viewCount", "multiviewMask", "viewMask", "_xrViewCount"})
                {
                    auto value = descriptor.Get(name);
                    if (!value.IsUndefined()) fields.Set(name, value);
                }
                const auto id = babylon_wgpu_native_create_bundle_encoder(ToJson(fields).c_str());
                return AttachNativeHandle(Napi::Object::New(info.Env()), NativeResourceKind::RenderBundleEncoder, id);
            }));

            device.Set("createComputePipeline", MakeGpuFunction(env, [](const Napi::CallbackInfo& info) -> Napi::Value {
                if (IsWebGpuTraceEnabled())
                {
                    const auto descriptorJson = info.Length() > 0 && info[0].IsObject() ? ToJson(info[0]) : std::string{"{}"};
                    std::fprintf(stderr, "NativeWebGPU trace createComputePipeline: %s\n", descriptorJson.c_str());
                }
                return CreateGpuComputePipeline(info.Env(), info.Length() > 0 ? info[0] : info.Env().Undefined());
            }));

            device.Set("createComputePipelineAsync", MakeGpuFunction(env, [](const Napi::CallbackInfo& info) -> Napi::Value {
                return CompilePipelineAsync(info, NativeResourceKind::ComputePipeline);
            }));

            device.Set("createQuerySet", MakeGpuFunction(env, [](const Napi::CallbackInfo& info) -> Napi::Value {
                if (!info.Length() || !info[0].IsObject())
                    throw Napi::TypeError::New(info.Env(), "GPUDevice.createQuerySet requires a descriptor.");
                auto descriptor = info[0].As<Napi::Object>();
                auto type = descriptor.Get("type").ToString().Utf8Value();
                if (type != "timestamp" && type != "occlusion")
                    throw Napi::TypeError::New(info.Env(), "GPUQuerySet.type must be timestamp or occlusion.");
                if (type == "timestamp" && !g_activeDevice->TimestampQueryEnabled)
                    throw Napi::TypeError::New(info.Env(), "GPUDevice.createQuerySet requires the timestamp-query feature.");
                auto size = descriptor.Get("count").ToNumber().DoubleValue();
                if (!std::isfinite(size) || std::trunc(size) < 0 || std::trunc(size) > UINT32_MAX)
                    throw Napi::TypeError::New(info.Env(), "GPUQuerySet.count must be a GPUSize32.");
                auto count = static_cast<uint32_t>(size);
                auto label = descriptor.Has("label") ? descriptor.Get("label").ToString().Utf8Value() : std::string{};
                auto id = babylon_wgpu_native_create_query_set(type == "timestamp", count, label.c_str());
                auto querySet = Napi::Object::New(info.Env());
                AttachNativeHandle(querySet, NativeResourceKind::QuerySet, id);
                querySet.DefineProperties({
                    Napi::PropertyDescriptor::Value("type", Napi::String::New(info.Env(), type), napi_enumerable),
                    Napi::PropertyDescriptor::Value("count", Napi::Number::New(info.Env(), count), napi_enumerable)});
                querySet.Set("label", label);
                querySet.Set("destroy", MakeGpuFunction(info.Env(), [](const Napi::CallbackInfo& nestedInfo) {
                    auto id = GetNativeHandleId(nestedInfo.This(), NativeResourceKind::QuerySet);
                    if (id) babylon_wgpu_native_invalidate_resource(static_cast<uint32_t>(NativeResourceKind::QuerySet), id);
                }));
                return querySet;
            }));

            return device;
        }

        Napi::Object CreateGpuCanvasContext(Napi::Env env)
        {
            auto context = Napi::Object::New(env);
            SetGpuPrototype(context, "GPUCanvasContext");
            auto state = std::make_shared<CanvasContextState>();
            state->CanvasId = g_nextCanvasContextId.fetch_add(1, std::memory_order_relaxed);

            context.Set("configure", Napi::Function::New(env, [state](const Napi::CallbackInfo& info) {
                if (state->Destroyed)
                {
                    return;
                }

                if (info.Length() > 0 && info[0].IsObject())
                {
                    auto descriptor = info[0].As<Napi::Object>();
                    auto device = descriptor.Get("device");
                    if (!device.IsObject() || !device.As<Napi::Object>().Has(JS_DEVICE_STATE_NAME))
                    {
                        Napi::TypeError::New(info.Env(), "configure requires a GPUDevice").ThrowAsJavaScriptException();
                        return;
                    }
                    if (state->Configured) babylon_wgpu_native_canvas_destroy(state->CanvasId);
                    state->Device = *device.As<Napi::Object>().Get(JS_DEVICE_STATE_NAME)
                        .As<Napi::External<std::shared_ptr<NativeDeviceState>>>().Data();
                    state->Format = GetString(descriptor, "format", state->Format);
                    state->Usage = GetUint32(descriptor, "usage", state->Usage);
                    state->Width = GetUint32(descriptor, "width", state->Width);
                    state->Height = GetUint32(descriptor, "height", state->Height);
                    if (descriptor.Has("size"))
                    {
                        auto sizeValue = descriptor.Get("size");
                        if (sizeValue.IsObject())
                        {
                            auto sizeObject = sizeValue.As<Napi::Object>();
                            state->Width = GetUint32(sizeObject, "width", state->Width);
                            state->Height = GetUint32(sizeObject, "height", state->Height);
                        }
                    }
                }

                state->Configured = true;
                state->CachedTexture.Reset();
            }));

            context.Set("unconfigure", Napi::Function::New(env, [state](const Napi::CallbackInfo& info) {
                (void)info;
                if (state->Destroyed)
                {
                    return;
                }

                state->Configured = false;
                state->CachedTexture.Reset();
                babylon_wgpu_native_canvas_destroy(state->CanvasId);
            }));

            context.Set("getCurrentTexture", Napi::Function::New(env, [state](const Napi::CallbackInfo& info) -> Napi::Value {
                DeviceCall call{state->Device};
                if (!state->Configured)
                {
                    Napi::Error{info.Env(), CreateDomException(info.Env(), "InvalidStateError", "GPUCanvasContext is not configured.")}.ThrowAsJavaScriptException();
                    return info.Env().Undefined();
                }
                if (state->Destroyed)
                {
                    return info.Env().Undefined();
                }

                TextureDescriptorData descriptor{};
                auto contextObject = info.This().As<Napi::Object>();
                if (contextObject.Has("canvas") && contextObject.Get("canvas").IsObject())
                {
                    auto canvas = contextObject.Get("canvas").As<Napi::Object>();
                    state->Width = GetUint32(canvas, "width", state->Width);
                    state->Height = GetUint32(canvas, "height", state->Height);
                }

                descriptor.Format = state->Format;
                descriptor.Width = state->Width;
                descriptor.Height = state->Height;
                descriptor.Usage = state->Usage;
                descriptor.Label = state->Configured ? "swapchain.current" : "swapchain.unconfigured";

                const auto nativeId = babylon_wgpu_native_canvas_get_current_texture(
                    state->CanvasId,
                    descriptor.Width,
                    descriptor.Height,
                    descriptor.Format.c_str(),
                    descriptor.Usage);
                if (state->Device)
                    if (auto registry = state->Device->Registry.lock()) registry->Drain(info.Env());
                if (nativeId == 0)
                {
                    ThrowNativeWebGpuError(info.Env(), "NativeWebGPU failed to acquire current canvas texture.", "GPUCanvasContext.getCurrentTexture");
                }
                if (!state->CachedTexture.IsEmpty())
                {
                    auto cached = state->CachedTexture.Value();
                    if (GetNativeHandleId(cached, NativeResourceKind::Texture) == nativeId)
                    {
                        return cached;
                    }
                    state->CachedTexture.Reset();
                }

                auto texture = CreateGpuTextureObject(info.Env(), descriptor, nativeId);
                state->CachedTexture = Napi::Persistent(texture);
                return texture;
            }));

            context.Set("label", Napi::String::New(env, ""));
            context.Set("canvas", env.Undefined());
            context.Set("destroy", Napi::Function::New(env, [state](const Napi::CallbackInfo& info) {
                (void)info;
                if (state->Destroyed)
                {
                    return;
                }

                state->Destroyed = true;
                state->Configured = false;
                state->CachedTexture.Reset();
                babylon_wgpu_native_canvas_destroy(state->CanvasId);
                state->Format = "bgra8unorm";
                state->Width = 1;
                state->Height = 1;
                state->Usage = 16;
            }));

            return context;
        }

        Napi::Object CreateGpuAdapter(Napi::Env env)
        {
            auto adapter = Napi::Object::New(env);
            SetGpuPrototype(adapter, "GPUAdapter");

            adapter.Set("features", CreateFeatureSet(env));
            adapter.Set("_nativeFeatures", CreateNativeFeatureSet(env));
            adapter.Set("limits", CreateLimits(env));
            adapter.Set("isFallbackAdapter", Napi::Boolean::New(env, false));

            auto createAdapterInfo = [](Napi::Env infoEnv) {
                auto adapterInfo = Napi::Object::New(infoEnv);
                std::string vendor = "BabylonNative";
                std::string description = "BabylonNative WGPU adapter";
                std::string deviceStr = "0";
                BabylonWgpuInfo activeInfo{};
                if (babylon_wgpu_get_active_info(&activeInfo))
                {
                    activeInfo.adapter_name[sizeof(activeInfo.adapter_name) - 1] = '\0';
                    if (activeInfo.adapter_name[0] != '\0')
                    {
                        description = activeInfo.adapter_name;
                    }
                    switch (activeInfo.vendor_id)
                    {
                        case 0x5143:
                            vendor = "qualcomm";
                            break;
                        case 0x106b:
                            vendor = "apple";
                            break;
                        case 0x13b5:
                            vendor = "arm";
                            break;
                        case 0x8086:
                            vendor = "intel";
                            break;
                        case 0x10de:
                            vendor = "nvidia";
                            break;
                        case 0x1002:
                            vendor = "amd";
                            break;
                        default:
                            if (activeInfo.vendor_id != 0)
                            {
                                char buf[16]{};
                                std::snprintf(buf, sizeof(buf), "0x%x", activeInfo.vendor_id);
                                vendor = buf;
                            }
                            break;
                    }
                    if (activeInfo.device_id != 0)
                    {
                        char buf[16]{};
                        std::snprintf(buf, sizeof(buf), "0x%x", activeInfo.device_id);
                        deviceStr = buf;
                    }
                }
                adapterInfo.Set("vendor", Napi::String::New(infoEnv, vendor));
                adapterInfo.Set("architecture", Napi::String::New(infoEnv, "wgpu"));
                adapterInfo.Set("description", Napi::String::New(infoEnv, description));
                adapterInfo.Set("device", Napi::String::New(infoEnv, deviceStr));
                BabylonWgpuFeatureInfo featureInfo{};
                if (babylon_wgpu_get_feature_info(&featureInfo) && featureInfo.subgroup)
                {
                    adapterInfo.Set("subgroupMinSize", Napi::Number::From(infoEnv, featureInfo.min_subgroup_size));
                    adapterInfo.Set("subgroupMaxSize", Napi::Number::From(infoEnv, featureInfo.max_subgroup_size));
                }
                return adapterInfo;
            };
            adapter.Set("info", createAdapterInfo(env));

            adapter.Set("requestAdapterInfo", Napi::Function::New(env, [createAdapterInfo](const Napi::CallbackInfo& callbackInfo) -> Napi::Value {
                return ResolvePromiseAsync(callbackInfo.Env(), [createAdapterInfo](Napi::Env callbackEnv) {
                    return createAdapterInfo(callbackEnv);
                }, "GPUAdapter.requestAdapterInfo");
            }));

            adapter.Set("requestDevice", Napi::Function::New(env, [](const Napi::CallbackInfo& info) -> Napi::Value {
                auto deferred = Napi::Promise::Deferred::New(info.Env());
                try
                {
                    auto enabledFeatures = CreateSet(info.Env());
                    bool timestamps{};
                    if (auto unsupportedFeature = FindUnsupportedRequiredFeature(info, enabledFeatures, timestamps))
                    {
                        deferred.Reject(Napi::TypeError::New(
                            info.Env(),
                            "GPUAdapter.requestDevice: required feature '" + *unsupportedFeature + "' is not supported.")
                                .Value());
                        return deferred.Promise();
                    }
                    deferred.Resolve(CreateGpuDevice(info.Env(), enabledFeatures, timestamps));
                }
                catch (const Napi::Error& error)
                {
                    deferred.Reject(error.Value());
                }
                catch (const std::exception& error)
                {
                    deferred.Reject(Napi::Error::New(info.Env(), error.what()).Value());
                }
                return deferred.Promise();
            }));

            return adapter;
        }

        Napi::Object CreateConstantsObject(Napi::Env env, std::initializer_list<std::pair<const char*, uint32_t>> values)
        {
            auto object = Napi::Object::New(env);
            for (const auto& [name, value] : values)
            {
                object.Set(name, Napi::Number::From(env, value));
            }
            return object;
        }

        void InstallWebGpuConstants(Napi::Env env)
        {
            auto global = env.Global();
            if (!global.Has("GPUBufferUsage"))
            {
                global.Set("GPUBufferUsage", CreateConstantsObject(env, {
                    {"MAP_READ", 0x0001},
                    {"MAP_WRITE", 0x0002},
                    {"COPY_SRC", 0x0004},
                    {"COPY_DST", 0x0008},
                    {"INDEX", 0x0010},
                    {"VERTEX", 0x0020},
                    {"UNIFORM", 0x0040},
                    {"STORAGE", 0x0080},
                    {"INDIRECT", 0x0100},
                    {"QUERY_RESOLVE", 0x0200},
                }));
            }

            if (!global.Has("GPUTextureUsage"))
            {
                global.Set("GPUTextureUsage", CreateConstantsObject(env, {
                    {"COPY_SRC", 0x01},
                    {"COPY_DST", 0x02},
                    {"TEXTURE_BINDING", 0x04},
                    {"STORAGE_BINDING", 0x08},
                    {"RENDER_ATTACHMENT", 0x10},
                }));
            }

            if (!global.Has("GPUShaderStage"))
            {
                global.Set("GPUShaderStage", CreateConstantsObject(env, {
                    {"VERTEX", 0x1},
                    {"FRAGMENT", 0x2},
                    {"COMPUTE", 0x4},
                }));
            }

            if (!global.Has("GPUColorWrite"))
            {
                global.Set("GPUColorWrite", CreateConstantsObject(env, {
                    {"RED", 0x1},
                    {"GREEN", 0x2},
                    {"BLUE", 0x4},
                    {"ALPHA", 0x8},
                    {"ALL", 0xf},
                }));
            }

            if (!global.Has("GPUMapMode"))
            {
                global.Set("GPUMapMode", CreateConstantsObject(env, {
                    {"READ", 0x1},
                    {"WRITE", 0x2},
                }));
            }
        }

        Napi::Function CreateBackendStatsFunction(Napi::Env env)
        {
            return Napi::Function::New(env, [](const Napi::CallbackInfo& info) -> Napi::Value {
                auto env = info.Env();
                auto stats = Napi::Object::New(env);
                stats.Set("renderPipelineCreateCount", Napi::Number::From(env, static_cast<double>(g_renderPipelineCreateCount.load(std::memory_order_relaxed))));
                stats.Set("asyncRenderPipelineCreateCount", Napi::Number::From(env, static_cast<double>(g_asyncRenderPipelineCreateCount.load(std::memory_order_relaxed))));
                stats.Set("commandEncoderCreateCount", Napi::Number::From(env, static_cast<double>(g_commandEncoderCreateCount.load(std::memory_order_relaxed))));
                stats.Set("renderPassBeginCount", Napi::Number::From(env, static_cast<double>(g_renderPassBeginCount.load(std::memory_order_relaxed))));
                stats.Set("queueSubmitCount", Napi::Number::From(env, static_cast<double>(g_queueSubmitCount.load(std::memory_order_relaxed))));
                stats.Set("drawCallCount", Napi::Number::From(env, static_cast<double>(g_drawCallCount.load(std::memory_order_relaxed))));
                stats.Set("multiDrawIndirectCallCount", Napi::Number::From(env, static_cast<double>(g_multiDrawIndirectCallCount.load(std::memory_order_relaxed))));
                stats.Set("multiDrawIndirectDrawCount", Napi::Number::From(env, static_cast<double>(g_multiDrawIndirectDrawCount.load(std::memory_order_relaxed))));
                stats.Set("renderPassCommandStreamCount", Napi::Number::From(env, static_cast<double>(g_renderPassCommandStreamCount.load(std::memory_order_relaxed))));
                stats.Set("renderPassCommandStreamWordCount", Napi::Number::From(env, static_cast<double>(g_renderPassCommandStreamWordCount.load(std::memory_order_relaxed))));
                stats.Set("textureCreateCount", Napi::Number::From(env, static_cast<double>(g_textureCreateCount.load(std::memory_order_relaxed))));
                stats.Set("textureViewCreateCount", Napi::Number::From(env, static_cast<double>(g_textureViewCreateCount.load(std::memory_order_relaxed))));
                stats.Set("bindGroupCreateCount", Napi::Number::From(env, static_cast<double>(g_bindGroupCreateCount.load(std::memory_order_relaxed))));
                stats.Set("bufferCreateCount", Napi::Number::From(env, static_cast<double>(g_bufferCreateCount.load(std::memory_order_relaxed))));
                stats.Set("bufferRequestedBytes", Napi::Number::From(env, static_cast<double>(g_bufferRequestedBytes.load(std::memory_order_relaxed))));
                stats.Set("drawPathActive", Napi::Boolean::New(env, babylon_wgpu_is_webgpu_draw_enabled()));
                stats.Set("nativeRenderFrameCount", Napi::Number::From(env, static_cast<double>(babylon_wgpu_get_render_frame_count())));
                stats.Set("canvasTextureHash", Napi::Number::From(env, static_cast<double>(babylon_wgpu_get_canvas_texture_hash())));
                stats.Set("canvasTextureWidth", Napi::Number::From(env, static_cast<double>(babylon_wgpu_get_canvas_texture_width())));
                stats.Set("canvasTextureHeight", Napi::Number::From(env, static_cast<double>(babylon_wgpu_get_canvas_texture_height())));
                // Legacy stat keys kept for compatibility with older scripts.
                stats.Set("debugTextureHash", Napi::Number::From(env, static_cast<double>(babylon_wgpu_get_canvas_texture_hash())));
                stats.Set("debugTextureWidth", Napi::Number::From(env, static_cast<double>(babylon_wgpu_get_canvas_texture_width())));
                stats.Set("debugTextureHeight", Napi::Number::From(env, static_cast<double>(babylon_wgpu_get_canvas_texture_height())));
                stats.Set("estimatedGpuMemoryBytes", Napi::Number::From(env, static_cast<double>(babylon_wgpu_get_estimated_gpu_memory_bytes())));
                stats.Set("canvasTextureImportSkipCount", Napi::Number::From(env, static_cast<double>(babylon_wgpu_get_canvas_texture_import_skip_count())));
                stats.Set("debugTextureImportSkipCount", Napi::Number::From(env, static_cast<double>(babylon_wgpu_get_canvas_texture_import_skip_count())));
                stats.Set("externalImageUploadBorrowedCount", Napi::Number::From(env, static_cast<double>(babylon_wgpu_native_get_external_image_upload_borrowed_count())));
                stats.Set("externalImageUploadBorrowedBytes", Napi::Number::From(env, static_cast<double>(babylon_wgpu_native_get_external_image_upload_borrowed_bytes())));
                stats.Set("externalImageUploadOwnedCount", Napi::Number::From(env, static_cast<double>(babylon_wgpu_native_get_external_image_upload_owned_count())));
                stats.Set("canvasGpuSnapshotCount", Napi::Number::From(env, static_cast<double>(babylon_wgpu_native_get_canvas_snapshot_count(false))));
                stats.Set("canvasCpuSnapshotCount", Napi::Number::From(env, static_cast<double>(babylon_wgpu_native_get_canvas_snapshot_count(true))));
                stats.Set("externalImageUploadOwnedBytes", Napi::Number::From(env, static_cast<double>(babylon_wgpu_native_get_external_image_upload_owned_bytes())));
                stats.Set("backendMode", Napi::String::New(env, kBackendMode));
                stats.Set("presentationPath", Napi::String::New(env, "webgpu-offscreen-present"));
                stats.Set("placeholderRendererActive", Napi::Boolean::New(env, false));
                stats.Set("developerFeaturesMode", Napi::String::New(env, kWebGpuDeveloperFeaturesMode));
                stats.Set("lastError", Napi::String::New(env, GetLastWgpuError()));
                stats.Set("renderPassCommandStreamCount", Napi::Number::From(env, static_cast<double>(g_renderPassCommandStreamCount.load(std::memory_order_relaxed))));
                stats.Set("renderPassCommandStreamWordCount", Napi::Number::From(env, static_cast<double>(g_renderPassCommandStreamWordCount.load(std::memory_order_relaxed))));
                stats.Set("renderPassCommandStreamDisabledCount", Napi::Number::From(env, static_cast<double>(g_renderPassCommandStreamDisabledCount.load(std::memory_order_relaxed))));
                {
                    std::lock_guard<std::mutex> lock{g_renderPassCommandStreamDisabledReasonMutex};
                    stats.Set("renderPassCommandStreamDisabledReason", Napi::String::New(env, g_renderPassCommandStreamDisabledReason));
                }
                return stats;
            });
        }

        Napi::Value ImportCanvasTextureFromNative(const Napi::CallbackInfo& info)
        {
            if (info.Length() == 0)
            {
                return Napi::Boolean::New(info.Env(), false);
            }

            auto payload = ExtractCanvasTexturePayload(info[0]);
            if (!payload.has_value())
            {
                return Napi::Boolean::New(info.Env(), false);
            }

            return Napi::Boolean::New(info.Env(), ImportCanvasTexturePayload(*payload));
        }

        Napi::Object CreateGpu(Napi::Env env, bool developerFeaturesEnabled, bool unsafeWebGpuEnabled)
        {
            auto gpu = Napi::Object::New(env);
            SetGpuPrototype(gpu, "GPU");

            gpu.Set("wgslLanguageFeatures", CreateSet(env));
            gpu.Set("requestAdapter", Napi::Function::New(env, [](const Napi::CallbackInfo& info) -> Napi::Value {
                auto env = info.Env();
                auto deferred = std::make_shared<Napi::Promise::Deferred>(Napi::Promise::Deferred::New(env));
                if (babylon_wgpu_has_active_context())
                {
                    deferred->Resolve(CreateGpuAdapter(env));
                }
                else if (auto ready = Graphics::DeviceContext::TryGetInitializationTask(env))
                {
                    Babylon::JsRuntimeScheduler js{Babylon::JsRuntime::GetFromJavaScript(env)};
                    ready->then(arcana::inline_scheduler, arcana::cancellation::none(), [js, deferred](bool success) {
                        js([deferred, success](Napi::Env callbackEnv) {
                            if (success && babylon_wgpu_has_active_context())
                                deferred->Resolve(CreateGpuAdapter(callbackEnv));
                            else
                                deferred->Resolve(callbackEnv.Null());
                        });
                    });
                }
                else
                {
                    deferred->Resolve(env.Null());
                }
                return deferred->Promise();
            }));

            gpu.Set("getPreferredCanvasFormat", Napi::Function::New(env, [](const Napi::CallbackInfo& info) -> Napi::Value {
                auto options = info.Env().Global().Get("_playgroundOptions");
                if (options.IsObject() && options.As<Napi::Object>().Get("hdr10").ToBoolean())
                {
                    return Napi::String::New(info.Env(), "rgba16float");
                }
                return Napi::String::New(info.Env(), "bgra8unorm");
            }));

            // Non-standard helper for native-hosted canvases until HTMLCanvasElement
            // integration is implemented for WGPU mode.
            gpu.Set("_createCanvasContext", Napi::Function::New(env, [](const Napi::CallbackInfo& info) -> Napi::Value {
                return CreateGpuCanvasContext(info.Env());
            }));

            auto backendStats = CreateBackendStatsFunction(env);
            gpu.Set("_backendStats", backendStats);
            gpu.Set("_renderPassCommandStreamProtocolVersion", Napi::Number::From(env, RENDER_PASS_COMMAND_STREAM_PROTOCOL_VERSION));
            gpu.Set("_reportRenderPassCommandStreamDisabled", Napi::Function::New(env, [](const Napi::CallbackInfo& info) -> Napi::Value {
                // One-time report from the engine when it stops recording batches (see the
                // provider's onDisabled). Kept in the backend stats for field diagnostics and
                // logged like renderer errors.
                const auto reason = info.Length() > 0 && info[0].IsString() ? info[0].As<Napi::String>().Utf8Value() : std::string{"unknown"};
                const auto message = info.Length() > 1 && info[1].IsString() ? info[1].As<Napi::String>().Utf8Value() : std::string{};
                const auto replayedDrawCount = info.Length() > 2 ? ToUint32(info[2], 0) : 0;
                g_renderPassCommandStreamDisabledCount.fetch_add(1, std::memory_order_relaxed);
                {
                    std::lock_guard<std::mutex> lock{g_renderPassCommandStreamDisabledReasonMutex};
                    g_renderPassCommandStreamDisabledReason = reason;
                }
                std::fprintf(stderr, "NativeWebGPU render pass command stream disabled (%s, %u draws replayed): %s\n", reason.c_str(), replayedDrawCount, message.c_str());
                return info.Env().Undefined();
            }));
            // Back-compat alias kept for existing tests/scripts.
            gpu.Set("_debugStats", backendStats);

            if (developerFeaturesEnabled)
            {
                // Non-standard helper for native validation to execute a WGSL compute shader
                // through the native Rust wgpu backend.
                gpu.Set("_dispatchCompute", Napi::Function::New(env, [](const Napi::CallbackInfo& info) -> Napi::Value {
                    if (info.Length() == 0 || !info[0].IsString())
                    {
                        return Napi::Boolean::New(info.Env(), false);
                    }

                    const auto shaderCode = info[0].As<Napi::String>().Utf8Value();
                    const auto entryPoint = info.Length() > 1 && info[1].IsString() ? info[1].As<Napi::String>().Utf8Value() : std::string{"main"};
                    const auto x = info.Length() > 2 ? ToUint32(info[2], 1) : 1;
                    const auto y = info.Length() > 3 ? ToUint32(info[3], 1) : 1;
                    const auto z = info.Length() > 4 ? ToUint32(info[4], 1) : 1;

                    const bool ok = babylon_wgpu_dispatch_compute_global(shaderCode.c_str(), entryPoint.c_str(), x, y, z);
                    return Napi::Boolean::New(info.Env(), ok);
                }));

                gpu.Set("_markWebGpuDrawRequested", Napi::Function::New(env, [](const Napi::CallbackInfo& info) -> Napi::Value {
                    (void)info;
                    babylon_wgpu_mark_webgpu_draw_requested();
                    return info.Env().Undefined();
                }));

                gpu.Set("_isDrawPathActive", Napi::Function::New(env, [](const Napi::CallbackInfo& info) -> Napi::Value {
                    (void)info;
                    return Napi::Boolean::New(info.Env(), babylon_wgpu_is_webgpu_draw_enabled());
                }));
            }

            if (unsafeWebGpuEnabled)
            {
                // Non-standard helper used to import a CanvasWgpu native interop
                // handle into the GraphicsWgpu-presented texture path.
                gpu.Set("_importCanvasTextureFromNative", Napi::Function::New(env, &ImportCanvasTextureFromNative));
                // Back-compat alias kept for existing Playground/test scripts.
                gpu.Set("_setDebugTextureFromNative", Napi::Function::New(env, &ImportCanvasTextureFromNative));
                gpu.Set("_unsafeMode", Napi::String::New(env, kUnsafeWebGpuMode));
            }

#ifdef BABYLON_NATIVE_WEBGPU_TEST_HOOKS
            // Non-standard helpers used only by native unit tests to validate
            // async std::future -> JS Promise semantics and rejection propagation.
            gpu.Set("_testResetDebugStats", Napi::Function::New(env, [](const Napi::CallbackInfo& info) -> Napi::Value {
                (void)info;
                g_sawWebGpuDrawCall.store(false, std::memory_order_release);
                g_renderPipelineCreateCount.store(0, std::memory_order_relaxed);
                g_asyncRenderPipelineCreateCount.store(0, std::memory_order_relaxed);
                g_commandEncoderCreateCount.store(0, std::memory_order_relaxed);
                g_renderPassBeginCount.store(0, std::memory_order_relaxed);
                g_queueSubmitCount.store(0, std::memory_order_relaxed);
                g_drawCallCount.store(0, std::memory_order_relaxed);
                g_multiDrawIndirectCallCount.store(0, std::memory_order_relaxed);
                g_multiDrawIndirectDrawCount.store(0, std::memory_order_relaxed);
                g_renderPassCommandStreamCount.store(0, std::memory_order_relaxed);
                g_renderPassCommandStreamWordCount.store(0, std::memory_order_relaxed);
                g_textureCreateCount.store(0, std::memory_order_relaxed);
                g_textureViewCreateCount.store(0, std::memory_order_relaxed);
                g_bindGroupCreateCount.store(0, std::memory_order_relaxed);
                g_bufferCreateCount.store(0, std::memory_order_relaxed);
                g_bufferRequestedBytes.store(0, std::memory_order_relaxed);
                babylon_wgpu_native_reset_external_image_upload_stats();
                babylon_wgpu_reset_webgpu_draw_requested();
                return info.Env().Undefined();
            }));

            gpu.Set("_testAsyncResolve", Napi::Function::New(env, [](const Napi::CallbackInfo& info) -> Napi::Value {
                const auto value = info.Length() > 0 && info[0].IsString() ? info[0].As<Napi::String>().Utf8Value() : std::string{"ok"};
                auto future = std::async(std::launch::async, []() -> std::string {
                    return {};
                });

                return ResolvePromiseFromFuture(info.Env(), std::move(future), [value = std::move(value)](Napi::Env callbackEnv) {
                    return Napi::String::New(callbackEnv, value);
                }, "NativeWebGPU._testAsyncResolve");
            }));

            gpu.Set("_testAsyncReject", Napi::Function::New(env, [](const Napi::CallbackInfo& info) -> Napi::Value {
                const auto message = info.Length() > 0 && info[0].IsString() ? info[0].As<Napi::String>().Utf8Value() : std::string{"NativeWebGPU async rejection"};
                auto future = std::async(std::launch::async, [message]() -> std::string {
                    throw std::runtime_error{message};
                });

                return ResolvePromiseFromFuture(info.Env(), std::move(future), [](Napi::Env callbackEnv) {
                    return callbackEnv.Undefined();
                }, "NativeWebGPU._testAsyncReject");
            }));

            gpu.Set("_testAsyncResolveFactoryThrows", Napi::Function::New(env, [](const Napi::CallbackInfo& info) -> Napi::Value {
                const auto message = info.Length() > 0 && info[0].IsString() ? info[0].As<Napi::String>().Utf8Value() : std::string{"NativeWebGPU resolve factory rejection"};
                auto future = std::async(std::launch::async, []() -> std::string {
                    return {};
                });

                return ResolvePromiseFromFuture(info.Env(), std::move(future), [message](Napi::Env callbackEnv) -> Napi::Value {
                    (void)callbackEnv;
                    throw std::runtime_error{message};
                }, "NativeWebGPU._testAsyncResolveFactoryThrows");
            }));

            gpu.Set("_testThrowRustError", Napi::Function::New(env, [](const Napi::CallbackInfo& info) -> Napi::Value {
                static constexpr const char* kOperation = "NativeWebGPU._testThrowRustError";
                if (!babylon_wgpu_native_queue_copy_external_image_rgba_to_texture(
                        nullptr,
                        0,
                        0,
                        0,
                        0,
                        0,
                        0,
                        "{}",
                        "{}"))
                {
                    ThrowNativeWebGpuError(info.Env(), "NativeWebGPU._testThrowRustError observed a Rust backend failure", kOperation);
                    return info.Env().Undefined();
                }

                ThrowNativeOperationError(info.Env(), kOperation, "NativeWebGPU._testThrowRustError unexpectedly succeeded.");
                return info.Env().Undefined();
            }));

            gpu.Set("_testThrowCppException", Napi::Function::New(env, [](const Napi::CallbackInfo& info) -> Napi::Value {
                static constexpr const char* kOperation = "NativeWebGPU._testThrowCppException";
                try
                {
                    throw std::runtime_error{"NativeWebGPU._testThrowCppException simulated C++ exception with operation context"};
                }
                catch (const std::exception& exception)
                {
                    ThrowNativeOperationError(info.Env(), kOperation, exception.what());
                }

                return info.Env().Undefined();
            }));

            gpu.Set("_testReadTexturePixel", Napi::Function::New(env, [](const Napi::CallbackInfo& info) -> Napi::Value {
                static constexpr const char* kOperation = "NativeWebGPU._testReadTexturePixel";
                if (info.Length() == 0)
                {
                    ThrowNativeOperationError(info.Env(), kOperation, "NativeWebGPU._testReadTexturePixel requires a GPUTexture.");
                    return info.Env().Undefined();
                }

                const auto textureId = GetNativeHandleId(info[0], NativeResourceKind::Texture);
                if (textureId == 0)
                {
                    ThrowNativeOperationError(info.Env(), kOperation, "NativeWebGPU._testReadTexturePixel received an invalid or destroyed GPUTexture.");
                    return info.Env().Undefined();
                }

                const auto x = info.Length() > 1 ? ToUint32(info[1], 0) : 0;
                const auto y = info.Length() > 2 ? ToUint32(info[2], 0) : 0;
                std::array<uint8_t, 4> rgba{};
                if (!babylon_wgpu_native_test_read_texture_pixel(textureId, x, y, rgba.data(), rgba.size()))
                {
                    ThrowNativeWebGpuError(info.Env(), "NativeWebGPU failed to read GPUTexture pixel", kOperation);
                    return info.Env().Undefined();
                }

                auto result = Napi::Array::New(info.Env(), rgba.size());
                for (size_t i = 0; i < rgba.size(); ++i)
                {
                    result.Set(static_cast<uint32_t>(i), Napi::Number::From(info.Env(), rgba[i]));
                }
                return result;
            }));
#endif

            return gpu;
        }
    }

    Napi::Object CreateTextureFromNativeId(
        Napi::Env env,
        uint64_t nativeId,
        const char* label,
        const char* format,
        uint32_t width,
        uint32_t height,
        uint32_t depthOrArrayLayers,
        uint32_t usage)
    {
        TextureDescriptorData descriptor{};
        descriptor.Label = label != nullptr ? label : "";
        descriptor.Format = format != nullptr ? format : "bgra8unorm";
        descriptor.Width = std::max<uint32_t>(1, width);
        descriptor.Height = std::max<uint32_t>(1, height);
        descriptor.DepthOrArrayLayers = std::max<uint32_t>(1, depthOrArrayLayers);
        descriptor.Usage = usage;
        return CreateGpuTextureObject(env, descriptor, nativeId);
    }

    void TickAnimationFrame(Napi::Env env)
    {
        Napi::HandleScope scope{env};

        auto global = env.Global();
        auto stateValue = global.Get(JS_ANIMATION_FRAME_STATE_NAME);
        if (!stateValue.IsObject())
        {
            return;
        }

        auto state = stateValue.As<Napi::Object>();
        auto callbacksValue = state.Get(JS_ANIMATION_FRAME_CALLBACKS_NAME);
        auto pendingIdsValue = state.Get(JS_ANIMATION_FRAME_PENDING_IDS_NAME);
        if (!callbacksValue.IsObject() || !pendingIdsValue.IsArray())
        {
            return;
        }

        auto callbacks = callbacksValue.As<Napi::Object>();
        auto pendingIds = pendingIdsValue.As<Napi::Array>();
        const auto count = pendingIds.Length();
        if (count == 0)
        {
            // Immersive sessions can tick the window without any window rAF callbacks.
            return;
        }
        state.Set(JS_ANIMATION_FRAME_ACTIVE_CALLBACKS_NAME, callbacks);
        state.Set(JS_ANIMATION_FRAME_CALLBACKS_NAME, Napi::Object::New(env));
        state.Set(JS_ANIMATION_FRAME_PENDING_IDS_NAME, Napi::Array::New(env));

        double timestamp = std::chrono::duration<double, std::milli>(
            std::chrono::steady_clock::now().time_since_epoch()).count();
        auto performanceValue = global.Get("performance");
        if (performanceValue.IsObject())
        {
            auto performance = performanceValue.As<Napi::Object>();
            auto nowValue = performance.Get("now");
            if (nowValue.IsFunction())
            {
                auto now = nowValue.As<Napi::Function>().Call(performance, {});
                if (now.IsNumber())
                {
                    timestamp = now.As<Napi::Number>().DoubleValue();
                }
            }
        }

        try
        {
            for (uint32_t index = 0; index < count; ++index)
            {
                const auto id = pendingIds.Get(index).As<Napi::Number>().Uint32Value();
                auto callback = callbacks.Get(id);
                callbacks.Delete(id);
                if (callback.IsFunction())
                {
                    callback.As<Napi::Function>().Call(global, {Napi::Number::New(env, timestamp)});
                }
            }
        }
        catch (...)
        {
            state.Set(JS_ANIMATION_FRAME_ACTIVE_CALLBACKS_NAME, Napi::Object::New(env));
            throw;
        }
        state.Set(JS_ANIMATION_FRAME_ACTIVE_CALLBACKS_NAME, Napi::Object::New(env));
    }

    // Initialization contract: this function must be called from an
    // AppRuntime::Dispatch callback BEFORE any user JavaScript executes.
    // The AppRuntime WorkQueue is FIFO, and ScriptLoader dispatches through
    // the same queue, so navigator.gpu is guaranteed to be synchronously
    // available by the time any script runs. Embedders do NOT need to poll
    // for navigator.gpu or use a readiness promise — just call Initialize()
    // in the Dispatch callback and load scripts via ScriptLoader afterward.
    //
    // This matches the W3C WebGPU spec where navigator.gpu is a synchronous
    // [SameObject] attribute, always present when WebGPU is enabled.
    void Initialize(Napi::Env env)
    {
        Napi::HandleScope scope{env};

        auto global = env.Global();
        InstallAnimationFrameFunctions(env);
        Napi::Object navigator;

        if (global.Has(JS_NAVIGATOR_NAME) && global.Get(JS_NAVIGATOR_NAME).IsObject())
        {
            navigator = global.Get(JS_NAVIGATOR_NAME).As<Napi::Object>();
        }
        else
        {
            navigator = Napi::Object::New(env);
            global.Set(JS_NAVIGATOR_NAME, navigator);
        }

        if (navigator.Has(JS_GPU_NAME))
        {
            auto existingGpu = navigator.Get(JS_GPU_NAME);
            if (existingGpu.IsObject())
            {
                // navigator.gpu already exists (e.g. re-initialization after
                // Android surface recreation). Per W3C spec, navigator.gpu is
                // a [SameObject] attribute — nothing else to do.
                return;
            }
        }

        const bool developerFeaturesEnabled = IsWebGpuDeveloperFeaturesEnabled(env);
        const bool unsafeWebGpuEnabled = developerFeaturesEnabled || IsUnsafeWebGpuEnabled(env);
        InstallGpuInterfaces(env);
        InstallBufferPrototype(env);
        InstallRenderPassPrototype(env);
        InstallRenderBundlePrototype(env);
        InstallCommandEncoderPrototype(env);
        InstallWebGpuConstants(env);
        auto gpu = CreateGpu(env, developerFeaturesEnabled, unsafeWebGpuEnabled);
        navigator.Set(JS_GPU_NAME, gpu);
        Napi::Eval(env, JS_RENDER_PASS_COMMAND_RECORDER_PROVIDER_SOURCE, JS_RENDER_PASS_COMMAND_RECORDER_PROVIDER_URL);
        InstallRenderPassCommandRecorderProviderByDefault(env, gpu);
    }
}
