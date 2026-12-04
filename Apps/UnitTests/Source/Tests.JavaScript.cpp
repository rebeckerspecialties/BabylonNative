#include <gtest/gtest.h>

#include <Babylon/AppRuntime.h>
#include <Babylon/Graphics/Device.h>
#include <Babylon/Polyfills/XMLHttpRequest.h>
#include <Babylon/Polyfills/Console.h>
#include <Babylon/Polyfills/Window.h>
#include <Babylon/Polyfills/Canvas.h>
#include <Babylon/Polyfills/Blob.h>
#include <Babylon/Polyfills/Compression.h>
#include <Babylon/Polyfills/Fetch.h>
#include <Babylon/Polyfills/File.h>
#include <Babylon/Polyfills/Streams.h>
#include <Babylon/Polyfills/TextDecoder.h>
#include <Babylon/Polyfills/TextEncoder.h>
#include <Babylon/Polyfills/URL.h>
#include <Babylon/ScriptLoader.h>

#if defined(HAS_NATIVE_DRACO)
#include <Babylon/Plugins/NativeDraco.h>
#endif

#if defined(HAS_NATIVE_MESHOPT)
#include <Babylon/Plugins/NativeMeshopt.h>
#endif

#ifdef HAS_NATIVE_OPTIMIZATIONS
#include <Babylon/Plugins/NativeOptimizations.h>
#endif

#ifdef HAS_NATIVE_IMAGE_LOADING
#include <UrlLib/UrlLib.h>
#include <gsl/util>
#include <memory>
#include <vector>
#endif

#if defined(BABYLON_NATIVE_UNITTESTS_WITH_NATIVEENGINE)
#include <Babylon/Plugins/NativeEngine.h>
#endif

#if defined(BABYLON_NATIVE_UNITTESTS_WITH_NATIVEENCODING)
#include <Babylon/Plugins/NativeEncoding.h>
#endif

#if defined(BABYLON_NATIVE_UNITTESTS_WITH_WEBGPU)
#include <Babylon/Plugins/NativeWgpu.h>
#endif

#include <chrono>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <future>
#include <optional>

extern Babylon::Graphics::Configuration g_deviceConfig;

using namespace std::chrono_literals;

namespace
{
    const char* EnumToString(Babylon::Polyfills::Console::LogLevel logLevel)
    {
        switch (logLevel)
        {
            case Babylon::Polyfills::Console::LogLevel::Log:
                return "log";
            case Babylon::Polyfills::Console::LogLevel::Warn:
                return "warn";
            case Babylon::Polyfills::Console::LogLevel::Error:
                return "error";
        }

        return "unknown";
    }
}

class ScriptLoaderTest : public testing::TestWithParam<bool>
{
protected:
    void Evaluate(Babylon::ScriptLoader& loader, std::string source)
    {
        if (GetParam())
        {
            std::ofstream file{m_path, std::ios::binary};
            ASSERT_TRUE(file.is_open());
            file.write(source.data(), source.size());
            file.close();
            ASSERT_TRUE(file);

            const auto path = m_path.generic_string();
            loader.LoadScript((path.front() == '/' ? "file://" : "file:///") + path);
        }
        else
        {
            loader.Eval(std::move(source), "test.js");
        }
    }

    void TearDown() override
    {
        std::error_code error{};
        std::filesystem::remove(m_path, error);
        EXPECT_FALSE(error) << error.message();
    }

private:
    const std::filesystem::path m_path = std::filesystem::temp_directory_path() / "babylon-native-scriptloader.js";
};

TEST_P(ScriptLoaderTest, RejectsEmbeddedNulBeforeExecution)
{
    struct Failure
    {
        std::string name;
        std::string message;
        bool executed;
    };
    auto done = std::make_shared<std::promise<Failure>>();
    auto completion = done->get_future();
    Babylon::AppRuntime::Options options{};
    options.UnhandledExceptionHandler = [done](const Napi::Error& error) {
        const auto global = error.Env().Global();
        done->set_value({
            error.Value().Get("name").As<Napi::String>().Utf8Value(),
            error.Message(),
            global.Has("beforeNul") || global.Has("afterNul")});
    };

    Babylon::AppRuntime runtime{options};
    Babylon::ScriptLoader loader{runtime};
    static constexpr char source[] = "var beforeNul = 1;//\0\nvar afterNul = 2;";
    Evaluate(loader, std::string{source, sizeof(source) - 1});
    loader.Dispatch([done](Napi::Env env) {
        const auto global = env.Global();
        done->set_value({"", "", global.Has("beforeNul") || global.Has("afterNul")});
    });

    ASSERT_EQ(completion.wait_for(std::chrono::seconds{30}), std::future_status::ready);
    const auto failure = completion.get();
    EXPECT_EQ(failure.name, "TypeError");
    EXPECT_NE(failure.message.find("Script source contains a NUL character"), std::string::npos);
    EXPECT_FALSE(failure.executed);
}

TEST_P(ScriptLoaderTest, PreservesOrdinaryScriptSemantics)
{
    auto done = std::make_shared<std::promise<int32_t>>();
    auto completion = done->get_future();
    Babylon::AppRuntime::Options options{};
    options.UnhandledExceptionHandler = [done](const Napi::Error& error) {
        done->set_exception(std::make_exception_ptr(std::runtime_error{error.Message()}));
    };

    Babylon::AppRuntime runtime{options};
    Babylon::ScriptLoader loader{runtime};
    Evaluate(loader, "let retainedValue = 41;");
    loader.Dispatch([done](Napi::Env env) {
        done->set_value(Napi::Eval(env, "retainedValue + 1", "check.js").As<Napi::Number>().Int32Value());
    });

    ASSERT_EQ(completion.wait_for(std::chrono::seconds{30}), std::future_status::ready);
    EXPECT_EQ(completion.get(), 42);
}

INSTANTIATE_TEST_SUITE_P(JavaScript, ScriptLoaderTest, testing::Values(false, true));

#ifdef HAS_NATIVE_MESHOPT
TEST(NativeMeshopt, LegacyEntryPointMatchesGroupedDecoder)
{
    auto done = std::make_shared<std::promise<void>>();
    auto completion = done->get_future();
    Babylon::AppRuntime runtime{};
    runtime.Dispatch([done](Napi::Env env) {
        try
        {
            Babylon::Plugins::NativeMeshopt::Initialize(env);
            Napi::Eval(env, R"(
                (function () {
                    function bytes(hex) {
                        return new Uint8Array(hex.match(/../g).map(function (byte) { return parseInt(byte, 16); }));
                    }
                    var encoded = bytes(
                        "a00000013ff000007fffa0606001380000007e0000013ff0000020ff9070480130800000800000013ff0000080ff" +
                        "a0606001320000007e012aa000000000000000000000000000000000000000000000000000000000800000000000beadde");
                    var expected = bytes(
                        "00000000000000800000000000beadde0000c03f000010c00000403f01beadde00004040000090c00000c03f02beadde" +
                        "000090400000d8c00000104003beadde0000c040000010c10000404004beadde0000f040000034c10000704005beadde");
                    [
                        { name: "_native.decodeMeshopt", decode: _native.decodeMeshopt },
                        { name: "_native.MeshoptCodec.Decode", decode: _native.MeshoptCodec.Decode }
                    ].forEach(function (entry) {
                        if (typeof entry.decode !== "function") {
                            throw new Error(entry.name + ": missing Meshopt entry point");
                        }
                        var result;
                        try {
                            result = entry.decode(encoded, 6, 16, "ATTRIBUTES");
                        } catch (error) {
                            throw new Error(entry.name + ": " + error.message);
                        }
                        if (!(result instanceof Uint8Array) || result.length !== expected.length ||
                            result.some(function (value, index) { return value !== expected[index]; })) {
                            throw new Error(entry.name + ": expected Uint8Array containing the byte-exact reference output");
                        }
                        var rejected = false;
                        try { entry.decode(encoded, 6, 16, "NOT_A_MODE"); } catch (error) { rejected = true; }
                        if (!rejected) {
                            throw new Error(entry.name + ": accepted an invalid mode");
                        }
                    });
                })();
            )", "meshopt-compatibility.js");
            done->set_value();
        }
        catch (...)
        {
            done->set_exception(std::current_exception());
        }
    });
    const auto status = completion.wait_for(std::chrono::seconds{30});
    EXPECT_EQ(status, std::future_status::ready);
    if (status == std::future_status::ready)
    {
        EXPECT_NO_THROW(completion.get());
    }
}
#endif

TEST(JavaScript, All)
{
    // Change this to true to wait for the JavaScript debugger to attach (only applies to V8)
    constexpr const bool waitForDebugger = false;

#ifdef HAS_NATIVE_IMAGE_LOADING
    const auto unregisterImageTestScheme = gsl::finally([] {
        UrlLib::UrlRequest::UnregisterSchemeResolver("image-reload-test");
    });
#endif

    Babylon::Graphics::Device device{g_deviceConfig};

    // Start a frame before loading tests so RAF-driven JS code can queue GPU
    // work immediately. The pump below advances frames until Mocha reports.
    device.StartRenderingCurrentFrame();

    std::optional<Babylon::Polyfills::Canvas> nativeCanvas;

    Babylon::AppRuntime::Options options{};

    options.UnhandledExceptionHandler = [](const Napi::Error& error) {
        std::cerr << "[Uncaught Error] " << Napi::GetErrorString(error) << std::endl;
        std::quick_exit(1);
    };

    if (waitForDebugger)
    {
        std::cout << "Waiting for debugger..." << std::endl;
        options.WaitForDebugger = true;
    }

    Babylon::AppRuntime runtime{options};

    std::promise<int32_t> exitCodePromise;

    runtime.Dispatch([&exitCodePromise, &device, &nativeCanvas](Napi::Env env) {
        device.AddToJavaScript(env);
#ifdef HAS_NATIVE_IMAGE_LOADING
        env.Global().Set("hasNativeImageLoading", true);
#else
        env.Global().Set("hasNativeImageLoading", false);
#endif
#ifdef USE_NOOP_METAL_DEVICE
        env.Global().Set("hasAttributeLessInstancing", false);
#else
        env.Global().Set("hasAttributeLessInstancing", true);
#endif
#ifdef USE_NOOP_METAL_DEVICE
        env.Global().Set("hasGpuRendering", false);
#else
        env.Global().Set("hasGpuRendering", true);
#endif
#if defined(SKIP_RENDER_TESTS) || defined(SKIP_EXTERNAL_TEXTURE_TESTS)
        env.Global().Set("skipCanvasGpuTests", true);
        env.Global().Set("hasGpuRendering", false);
#else
        env.Global().Set("skipCanvasGpuTests", false);
        env.Global().Set("hasGpuRendering", true);
#endif

        Babylon::Polyfills::XMLHttpRequest::Initialize(env);
        Babylon::Polyfills::Console::Initialize(env, [](const char* message, Babylon::Polyfills::Console::LogLevel logLevel) {
            std::cout << "[" << EnumToString(logLevel) << "] " << message << std::endl;
        });
        Babylon::Polyfills::Window::Initialize(env);
        Babylon::Polyfills::Streams::Initialize(env);
        Babylon::Polyfills::Blob::Initialize(env);
        Babylon::Polyfills::File::Initialize(env);
        Babylon::Polyfills::URL::Initialize(env);
        Babylon::Polyfills::TextDecoder::Initialize(env);
        Babylon::Polyfills::TextEncoder::Initialize(env);
        Babylon::Polyfills::Compression::Initialize(env);
        Babylon::Polyfills::Fetch::Initialize(env);
        nativeCanvas.emplace(Babylon::Polyfills::Canvas::Initialize(env));

#if defined(BABYLON_NATIVE_UNITTESTS_WITH_NATIVEENGINE)
        Babylon::Plugins::NativeEngine::Initialize(env);
#endif

#if defined(BABYLON_NATIVE_UNITTESTS_WITH_NATIVEENCODING)
        Babylon::Plugins::NativeEncoding::Initialize(env);
#endif

#if defined(HAS_NATIVE_DRACO)
        Babylon::Plugins::NativeDraco::Initialize(env);
#endif

#if defined(HAS_NATIVE_MESHOPT)
        Babylon::Plugins::NativeMeshopt::Initialize(env);
#endif
#ifdef HAS_NATIVE_OPTIMIZATIONS
        Babylon::Plugins::NativeOptimizations::Initialize(env);
#endif

#if defined(BABYLON_NATIVE_UNITTESTS_WITH_WEBGPU)
        Babylon::Plugins::NativeWgpu::Initialize(env);
#endif

        auto setExitCodeCallback = Napi::Function::New(
            env, [&exitCodePromise](const Napi::CallbackInfo& info) {
                Napi::Env env = info.Env();
                exitCodePromise.set_value(info[0].As<Napi::Number>().Int32Value());
            },
            "setExitCode");
        env.Global().Set("setExitCode", setExitCodeCallback);
#ifdef HAS_NATIVE_IMAGE_LOADING
        env.Global().Set("setImageReloadTestResponse", Napi::Function::New(env, [](const Napi::CallbackInfo& info) {
            const auto bytes = info[0].As<Napi::Uint8Array>();
            const auto begin = reinterpret_cast<const std::byte*>(bytes.Data());
            auto body = std::make_shared<const std::vector<std::byte>>(begin, begin + bytes.ElementLength());
            UrlLib::UrlRequest::RegisterSchemeResolver("image-reload-test", [body](const std::string&) {
                UrlLib::UrlSchemeResolverResult result;
                result.handled = true;
                result.statusCode = UrlLib::UrlStatusCode::Ok;
                result.contentType = "image/png";
                result.body = body;
                return result;
            });
        }));
#endif
    });

    Babylon::ScriptLoader loader{runtime};
    loader.Eval("location = { href: '' };", ""); // Required for Mocha.js as we do not have a location in Babylon Native

#if defined(BABYLON_NATIVE_UNITTESTS_WITH_NATIVEENGINE)
    loader.LoadScript("app:///Assets/babylon.max.js");
    loader.LoadScript("app:///Assets/babylonjs.materials.js");
    loader.LoadScript("app:///Assets/tests.javaScript.all.js");
#elif defined(BABYLON_NATIVE_UNITTESTS_WITH_WEBGPU)
    loader.LoadScript("app:///Assets/babylon.max.js");
    loader.LoadScript("app:///Assets/tests.wgpu.js");
#else
#error "UnitTests JavaScript suite requires NativeEngine or NativeWgpu."
#endif

    auto exitCodeFuture = exitCodePromise.get_future();
    while (exitCodeFuture.wait_for(16ms) != std::future_status::ready)
    {
        device.FinishRenderingCurrentFrame();
        device.StartRenderingCurrentFrame();
    }

    auto exitCode{exitCodeFuture.get()};
    EXPECT_EQ(exitCode, 0);

    // Runtime destructor joins the JS thread; drop the canvas first, then close
    // the frame that is still open from the last pump iteration.
    nativeCanvas.reset();
    device.FinishRenderingCurrentFrame();
}

TEST(JavaScript, WindowDocumentCreateEvent)
{
    Babylon::AppRuntime runtime{};

    runtime.Dispatch([](Napi::Env env) {
        env.Global().Set("document", Napi::Object::New(env));
        Babylon::Polyfills::Window::Initialize(env);
    });

    Babylon::ScriptLoader loader{runtime};
    EXPECT_NO_THROW(loader.Eval(R"JS(
        if (!globalThis.location || globalThis.location.href !== "app:///") {
            throw new Error("Window polyfill did not provide location.href.");
        }
        if (!globalThis.window || globalThis.window.location !== globalThis.location) {
            throw new Error("Window polyfill did not mirror location on window.");
        }
        if (!globalThis.document || typeof globalThis.document.createEvent !== "function") {
            throw new Error("Window polyfill did not provide document.createEvent.");
        }

        const event = document.createEvent("MouseEvents");
        if (event.type !== "" || event.bubbles !== false || event.cancelable !== false) {
            throw new Error("document.createEvent should return an uninitialized event.");
        }
        event.initEvent("click", true, false);
        if (event.type !== "click" || event.bubbles !== true || event.cancelable !== false) {
            throw new Error("event.initEvent did not preserve click event metadata.");
        }
    )JS", "window.document-create-event.test.js"));
}

TEST(JavaScript, WindowDimensionsFollowLogicalViewport)
{
    auto config = g_deviceConfig;
    config.Width = 1;
    config.Height = 1;
    Babylon::Graphics::Device device{config};
    std::promise<void> done;
    auto completed = done.get_future();
    Babylon::AppRuntime runtime{};
    runtime.Dispatch([&](Napi::Env env) {
        try
        {
            device.AddToJavaScript(env);
            Babylon::Polyfills::Window::Initialize(env);
            Napi::Eval(env, "if (innerWidth !== 1 || innerHeight !== 1) throw new Error('Incorrect initial viewport.');", "window.dimensions.test.js");
            device.UpdateSize(844, 390);
            Napi::Eval(env, "if (innerWidth !== 844 || innerHeight !== 390) throw new Error('Incorrect landscape viewport.');", "window.dimensions.test.js");
            device.SetHardwareScalingLevel(0.5f);
            Napi::Eval(env, "if (innerWidth !== 844 || innerHeight !== 390) throw new Error('Hardware scaling changed logical viewport.');", "window.dimensions.test.js");
            device.UpdateSize(390, 844);
            Napi::Eval(env, "if (innerWidth !== 390 || innerHeight !== 844) throw new Error('Incorrect portrait viewport.');", "window.dimensions.test.js");
            done.set_value();
        }
        catch (...)
        {
            done.set_exception(std::current_exception());
        }
    });
    ASSERT_EQ(completed.wait_for(10s), std::future_status::ready);
    EXPECT_NO_THROW(completed.get());
}

TEST(JavaScript, WindowDimensionsAreReplaceableWithoutResizingHost)
{
    auto config = g_deviceConfig;
    config.Width = 844;
    config.Height = 390;
    Babylon::Graphics::Device device{config};
    std::promise<void> done;
    auto completed = done.get_future();
    Babylon::AppRuntime runtime{};
    runtime.Dispatch([&](Napi::Env env) {
        try
        {
            device.AddToJavaScript(env);
            Babylon::Polyfills::Window::Initialize(env);
            Napi::Eval(env, R"JS(
                for (const name of ["innerWidth", "innerHeight"]) {
                    const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
                    if (!descriptor.enumerable || !descriptor.configurable || typeof descriptor.get !== "function" || typeof descriptor.set !== "function") {
                        throw new Error("Viewport property is not a replaceable accessor: " + name);
                    }
                    globalThis[name] = 37;
                    const replaced = Object.getOwnPropertyDescriptor(globalThis, name);
                    if (replaced.value !== 37 || !replaced.writable || !replaced.configurable || !replaced.enumerable) {
                        throw new Error("Viewport assignment did not replace the accessor: " + name);
                    }
                    delete globalThis[name];
                }
            )JS", "window.replaceable-dimensions.test.js");
            Babylon::Polyfills::Window::Initialize(env);
            Napi::Eval(env, "if (innerWidth !== 844 || innerHeight !== 390) throw new Error('Override resized the host.');", "window.replaceable-dimensions.test.js");
            done.set_value();
        }
        catch (...)
        {
            done.set_exception(std::current_exception());
        }
    });
    ASSERT_EQ(completed.wait_for(10s), std::future_status::ready);
    EXPECT_NO_THROW(completed.get());
}

TEST(JavaScript, WindowDimensionsPreserveHostProperties)
{
    std::promise<void> done;
    auto completed = done.get_future();
    Babylon::AppRuntime runtime{};
    runtime.Dispatch([&](Napi::Env env) {
        try
        {
            Napi::Eval(env, R"JS(
                Object.defineProperty(globalThis, "innerWidth", { value: undefined });
                Object.defineProperty(globalThis, "innerHeight", { get: () => 27 });
            )JS", "window.host-dimensions.test.js");
            Babylon::Polyfills::Window::Initialize(env);
            Napi::Eval(env, "if (innerWidth !== undefined || innerHeight !== 27) throw new Error('Host viewport was replaced.');", "window.host-dimensions.test.js");
            done.set_value();
        }
        catch (...)
        {
            done.set_exception(std::current_exception());
        }
    });
    ASSERT_EQ(completed.wait_for(10s), std::future_status::ready);
    EXPECT_NO_THROW(completed.get());
}

TEST(JavaScript, BrowserStreamResponseCompressionIntegration)
{
    Babylon::AppRuntime runtime{};
    std::promise<std::string> scriptDonePromise;

    runtime.Dispatch([&scriptDonePromise](Napi::Env env) {
        Babylon::Polyfills::Streams::Initialize(env);
        Babylon::Polyfills::Blob::Initialize(env);
        Babylon::Polyfills::File::Initialize(env);
        Babylon::Polyfills::TextDecoder::Initialize(env);
        Babylon::Polyfills::TextEncoder::Initialize(env);
        Babylon::Polyfills::Compression::Initialize(env);
        Babylon::Polyfills::Fetch::Initialize(env);
        env.Global().Set("__browserPolyfillTestDone", Napi::Function::New(env, [&scriptDonePromise](const Napi::CallbackInfo& info) {
            scriptDonePromise.set_value(info.Length() > 0 && info[0].IsString() ? info[0].As<Napi::String>().Utf8Value() : std::string{});
        }));
    });

    Babylon::ScriptLoader loader{runtime};
    loader.Eval(R"JS(
        (async () => {
            const prefix = new Uint8Array([110, 97, 116, 105, 118, 101, 32]);
            const blob = new Blob([prefix.subarray(1), "streams"], { type: "Text/Plain" });
            if (blob.type !== "text/plain" || blob.size !== 13) {
                throw new Error("Blob did not preserve browser-shaped type and size semantics.");
            }

            const compressedBody = blob.stream().pipeThrough(new CompressionStream("gzip"));
            const compressedResponse = new Response(compressedBody, {
                headers: [["X-Native-Test", " first "], ["x-native-test", "second"]]
            });
            if (compressedResponse.headers.get("X-NATIVE-TEST") !== "first, second") {
                throw new Error("Headers did not normalize and combine values.");
            }

            const compressedBytes = new Uint8Array(await compressedResponse.arrayBuffer());
            if (compressedBytes.length === 0 || !compressedResponse.bodyUsed) {
                throw new Error("Response did not consume the compressed stream.");
            }

            let secondReadRejected = false;
            try {
                await compressedResponse.arrayBuffer();
            } catch (error) {
                secondReadRejected = error instanceof TypeError;
            }
            if (!secondReadRejected) {
                throw new Error("A disturbed Response body was readable twice.");
            }

            const restoredResponse = new Response(
                new Blob([compressedBytes]).stream().pipeThrough(new DecompressionStream("gzip"))
            );
            if (await restoredResponse.text() !== "ative streams") {
                throw new Error("Compression stream round trip changed the payload.");
            }

            __browserPolyfillTestDone("");
        })().catch((error) => {
            __browserPolyfillTestDone(error && error.stack ? String(error.stack) : String(error));
        });
    )JS", "browser-polyfill.integration.test.js");

    auto scriptDoneFuture = scriptDonePromise.get_future();
    ASSERT_EQ(scriptDoneFuture.wait_for(30s), std::future_status::ready) << "Browser polyfill integration test timed out.";
    EXPECT_TRUE(scriptDoneFuture.get().empty());
}

#if defined(BABYLON_NATIVE_UNITTESTS_WITH_WEBGPU)
TEST(JavaScript, CanvasWgpuCreateImageBitmapDecodesBlob)
{
    Babylon::Graphics::Device device{g_deviceConfig};
    std::optional<Babylon::Polyfills::Canvas> nativeCanvas;
    std::promise<std::string> scriptDonePromise;

    Babylon::AppRuntime::Options options{};
    options.UnhandledExceptionHandler = [&scriptDonePromise](const Napi::Error& error) {
        scriptDonePromise.set_value(Napi::GetErrorString(error));
    };

    Babylon::AppRuntime runtime{options};
    runtime.Dispatch([&device, &nativeCanvas, &scriptDonePromise](Napi::Env env) {
        device.AddToJavaScript(env);
        Babylon::Polyfills::Window::Initialize(env);
        Babylon::Polyfills::Blob::Initialize(env);
        nativeCanvas.emplace(Babylon::Polyfills::Canvas::Initialize(env));
        env.Global().Set("__canvasWgpuImageBitmapTestDone", Napi::Function::New(env, [&scriptDonePromise](const Napi::CallbackInfo& info) {
            scriptDonePromise.set_value(info.Length() > 0 && info[0].IsString() ? info[0].As<Napi::String>().Utf8Value() : std::string{});
        }));
    });

    Babylon::ScriptLoader loader{runtime};
    loader.Eval(R"JS(
        (async () => {
            const png = new Uint8Array([
                137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82,
                0, 0, 0, 1, 0, 0, 0, 1, 8, 4, 0, 0, 0, 181, 28, 12, 2,
                0, 0, 0, 11, 73, 68, 65, 84, 120, 218, 99, 100, 248, 15, 0, 1,
                5, 1, 1, 39, 24, 227, 102, 0, 0, 0, 0, 73, 69, 78, 68, 174,
                66, 96, 130
            ]);
            const bitmap = await createImageBitmap(new Blob([png], { type: "image/png" }));
            if (bitmap.width !== 1 || bitmap.height !== 1) {
                throw new Error("Unexpected bitmap dimensions: " + bitmap.width + "x" + bitmap.height);
            }
            const payload = bitmap._getNativeImageData();
            if (!payload || payload.width !== 1 || payload.height !== 1 || payload.data.byteLength !== 4) {
                throw new Error("Decoded bitmap did not expose a 1x1 RGBA payload.");
            }
            bitmap.close();
            const padded = new Uint8Array(png.length + 8);
            padded.set(png, 3);
            const view = padded.subarray(3, 3 + png.length);
            let yielded = false;
            const pending = createImageBitmap(view).then(decoded => {
                if (!yielded) throw new Error("Encoded decode completed in the caller's JS turn.");
                if (decoded.width !== 1 || decoded.height !== 1 ||
                    decoded._getNativeImageData().data.byteLength !== 4) {
                    throw new Error("Decode failed to snapshot the supplied byte range.");
                }
                decoded.close();
            });
            view.fill(0);
            await Promise.resolve();
            yielded = true;
            await pending;
            const malformed = await createImageBitmap(view).then(() => "", error => String(error));
            if (!malformed.includes("could not decode")) throw new Error("Malformed input must reject: " + malformed);
            __canvasWgpuImageBitmapTestDone("");
        })().catch((error) => {
            __canvasWgpuImageBitmapTestDone(error && error.stack ? String(error.stack) : String(error));
        });
    )JS", "canvaswgpu.create-image-bitmap.test.js");

    auto scriptDoneFuture = scriptDonePromise.get_future();
    ASSERT_EQ(scriptDoneFuture.wait_for(30s), std::future_status::ready) << "CanvasWgpu createImageBitmap test timed out.";
    EXPECT_TRUE(scriptDoneFuture.get().empty());
}

TEST(JavaScript, CanvasWgpuLiveContextCanSurviveRuntimeTeardown)
{
    Babylon::Graphics::Device device{g_deviceConfig};
    std::optional<Babylon::Polyfills::Canvas> nativeCanvas;
    std::promise<void> scriptDonePromise;

    {
        Babylon::AppRuntime::Options options{};
        options.UnhandledExceptionHandler = [](const Napi::Error& error) {
            std::cerr << "[Uncaught Error] " << Napi::GetErrorString(error) << std::endl;
            std::quick_exit(1);
        };

        Babylon::AppRuntime runtime{options};
        runtime.Dispatch([&device, &nativeCanvas, &scriptDonePromise](Napi::Env env) {
            device.AddToJavaScript(env);
            Babylon::Polyfills::Console::Initialize(env, [](const char* message, Babylon::Polyfills::Console::LogLevel logLevel) {
                std::cout << "[" << EnumToString(logLevel) << "] " << message << std::endl;
            });
            Babylon::Polyfills::Window::Initialize(env);
            Babylon::Polyfills::Blob::Initialize(env);
            nativeCanvas.emplace(Babylon::Polyfills::Canvas::Initialize(env));

            env.Global().Set("__canvasWgpuTeardownTestDone", Napi::Function::New(env, [&scriptDonePromise](const Napi::CallbackInfo&) {
                scriptDonePromise.set_value();
            }));
        });

        Babylon::ScriptLoader loader{runtime};
        device.StartRenderingCurrentFrame();
        loader.Eval(R"JS(
            const canvas = new _native.Canvas();
            canvas.width = 16;
            canvas.height = 16;
            const context = canvas.getContext("2d");
            context.fillStyle = "#ff0000";
            context.fillRect(0, 0, 16, 16);
            context.flush();
            const payload = canvas.getCanvasTexture();
            if (!payload || !payload.nativeTexture) {
                throw new Error("CanvasWgpu teardown test did not produce a native texture payload.");
            }

            globalThis.__canvasWgpuLeakedCanvas = canvas;
            globalThis.__canvasWgpuLeakedContext = context;
            __canvasWgpuTeardownTestDone();
        )JS", "canvaswgpu.teardown.test.js");
        device.FinishRenderingCurrentFrame();

        auto scriptDoneFuture = scriptDonePromise.get_future();
        ASSERT_EQ(scriptDoneFuture.wait_for(30s), std::future_status::ready) << "CanvasWgpu teardown setup timed out.";
    }

    // The AppRuntime has been destroyed while JS still owned a Canvas and a 2D
    // context. This used to crash in NativeCanvas::~NativeCanvas by dereferencing
    // a persistent JS context reference during JavaScriptCore teardown.
    nativeCanvas.reset();
}
#endif
