if(NOT((WIN32 AND NOT WINDOWS_STORE) OR (APPLE AND NOT IOS) OR (UNIX AND NOT ANDROID)))
    message(FATAL_ERROR "Unsupported platform: ${CMAKE_SYSTEM_NAME}")
endif()

option(BABYLON_NATIVE_TESTS_USE_NOOP_METAL_DEVICE "Use a noop Metal device for Apple platforms." OFF)

set(BABYLONJS_ASSETS
    "../node_modules/babylonjs/babylon.max.js")

set(BABYLONJS_MATERIALS_ASSETS
    "../node_modules/babylonjs-materials/babylonjs.materials.js")

set(TEST_ASSETS
    "tests.externalTexture.deviceLoss.js"
    "tests.externalTexture.layerCount.js"
    "tests.externalTexture.msaa.js"
    "tests.externalTexture.render.js"
    "tests.javaScript.all.js"
    "tests.shaderCache.basicScene.js"
    "tests.shaderCompilation.comprehensiveGLSL.js"
    "tests.wgpu.js")
set(TEST_ASSET_DIRECTORY "${CMAKE_CURRENT_BINARY_DIR}/${CMAKE_CFG_INTDIR}/Assets")
list(TRANSFORM TEST_ASSETS PREPEND "${TEST_ASSET_DIRECTORY}/")

set(TEST_FONT_ASSETS
    "../Dependencies/Arimo-Regular.ttf"
    "../Dependencies/Arimo-OFL.txt"
    "../Dependencies/Arimo-PROVENANCE.txt")
set(PACKAGED_TEST_ASSETS
    "Assets/image-reload.png"
    "Assets/droidsans.ttf"
    "Assets/droidsans.LICENSE.txt")

file(GLOB TEST_SCRIPTS CONFIGURE_DEPENDS
    "${CMAKE_CURRENT_SOURCE_DIR}/JavaScript/src/*.ts"
    "${CMAKE_CURRENT_SOURCE_DIR}/JavaScript/src/*.js")
set_source_files_properties(${TEST_SCRIPTS} PROPERTIES HEADER_FILE_ONLY TRUE)

find_program(BABYLON_NATIVE_TESTS_NPM_EXECUTABLE NAMES npm.cmd npm REQUIRED)
add_custom_command(
    OUTPUT ${TEST_ASSETS}
    COMMAND "${BABYLON_NATIVE_TESTS_NPM_EXECUTABLE}" run build -- --output-path "${TEST_ASSET_DIRECTORY}" --no-output-compare-before-emit
    COMMAND ${CMAKE_COMMAND} -E copy_if_different
        "${CMAKE_CURRENT_SOURCE_DIR}/JavaScript/src/tests.wgpu.js"
        "${TEST_ASSET_DIRECTORY}/tests.wgpu.js"
    WORKING_DIRECTORY "${CMAKE_CURRENT_SOURCE_DIR}/JavaScript"
    MAIN_DEPENDENCY "${CMAKE_CURRENT_SOURCE_DIR}/JavaScript/src/tests.javaScript.all.ts"
    DEPENDS ${TEST_SCRIPTS}
        "${CMAKE_CURRENT_SOURCE_DIR}/JavaScript/webpack.config.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/JavaScript/.babelrc"
        "${CMAKE_CURRENT_SOURCE_DIR}/JavaScript/babel-plugin-replace-bigint.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/JavaScript/package.json"
        "${CMAKE_CURRENT_SOURCE_DIR}/../package.json"
        "${CMAKE_CURRENT_SOURCE_DIR}/../package-lock.json"
    VERBATIM)

set(SOURCES
    "Source/App.h"
    "Source/App.cpp"
    "Source/Tests.JavaScript.cpp"
    "Source/Tests.Embedding.AnimationFrameGate.cpp"
    "Source/Tests.NativeXr.Compositor.cpp"
    "Source/Tests.NativeXr.ControllerLocations.cpp"
    "Source/Tests.NativeXr.PlaneUpdates.cpp"
    "Source/Tests.NativeXr.FrameCallbackQueue.cpp"
    "Source/Tests.NativeXr.GamepadSnapshot.cpp"
    "Source/Tests.NativeXr.PointerEvent.cpp"
    "Source/Tests.NativeXr.VideoClock.cpp"
    "Source/Tests.NativeXr.VideoPixels.cpp"
    "Source/Tests.NativeXr.ReferenceSpace.cpp"
    "Source/Tests.NativeXr.ProjectionExtent.cpp"
    "Source/Tests.NativeXr.ControllerProfiles.cpp"
    "Source/Tests.NativeXr.SessionTeardown.cpp"
    "Source/Tests.NativeXr.ImageTracking.cpp")

set(UNITTEST_LIBRARIES
    AppRuntime
    babylon_webxr_core
    Blob
    Canvas
    Compression
    Console
    Fetch
    File
    GraphicsDevice
    GraphicsDeviceContext
    ScriptLoader
    Streams
    TextDecoder
    TextEncoder
    URL
    Window
    XMLHttpRequest
    gtest_main)

if(TARGET OpenXR::openxr_loader)
    list(APPEND SOURCES "Source/Tests.NativeXr.Passthrough.cpp")
    list(APPEND UNITTEST_LIBRARIES OpenXR::openxr_loader)
endif()

# The bgfx NativeEngine tests and the NativeWgpu tests are alternatives: a build has one
# graphics backend. The NativeEngine branch tracks upstream's test list so a bgfx build of this
# tree keeps upstream's coverage; the NativeWgpu branch is this fork's.
if(TARGET NativeEngine)
    list(APPEND SOURCES
        "Source/Tests.BgfxCallback.cpp"
        "Source/Tests.Canvas.TextMetrics.cpp"
        "Source/Tests.Canvas.Readback.cpp"
        "Source/Tests.Device.FrameEncoder.cpp"
        "Source/Tests.Device.SwapChain.cpp"
        "Source/Tests.ExternalTexture.cpp"
        "Source/Tests.ExternalTexture.Lifecycle.cpp"
        "Source/Tests.ExternalTexture.DeviceLoss.cpp"
        "Source/Tests.ExternalTexture.LayerCount.cpp"
        "Source/Tests.ExternalTexture.Msaa.cpp"
        "Source/Tests.ExternalTexture.Render.cpp"
        "Source/Tests.NativeEngine.InstanceData.cpp"
        "Source/Tests.NativeEngine.ImageFormats.cpp"
        "Source/Tests.NativeEngine.IntegerClear.cpp"
        "Source/Tests.NativeEngine.StorageBuffer.cpp"
        "Source/Tests.NativeEngine.Compute.cpp"
        "Source/Tests.NativeEngine.Mipmaps.cpp"
        "Source/Tests.NativeEngine.PrimitiveModeExpansion.cpp"
        "Source/Tests.NativeEngine.DepthTextures.cpp"
        "Source/Tests.NativeEngine.CubeRenderTargets.cpp"
        "Source/Tests.NativeEngine.Msaa.cpp"
        "Source/Tests.NativeEngine.Teardown.cpp"
        "Source/Tests.NativeEngine.TransformFeedback.cpp"
        "Source/Tests.NativeEngine.TextureFormats.cpp"
        "Source/Tests.NativeEngine.Textures.cpp"
        "Source/Tests.NativeEngine.VertexArray.cpp"
        "Source/Tests.ShaderCache.cpp"
        "Source/Tests.ShaderCache.TransformFeedback.cpp"
        "Source/Tests.ShaderCompilation.cpp"
        "Source/Tests.ShaderCompilation.FragCoord.cpp"
        "Source/Tests.UniformPadding.cpp"
        "Source/DeviceImplTestAccess.h"
        "Source/Helpers.h"
        "Source/Helpers.${GRAPHICS_API}.${BABYLON_NATIVE_PLATFORM_IMPL_EXT}")
    list(APPEND UNITTEST_LIBRARIES
        ExternalTexture
        NativeEngine
        ShaderCache
        ShaderCacheInternal
        bimg_decode
        bimg_encode
        bimg)
    list(APPEND ADDITIONAL_COMPILE_DEFINITIONS BABYLON_NATIVE_UNITTESTS_WITH_NATIVEENGINE)

    if(TARGET NativeEncoding)
        list(APPEND UNITTEST_LIBRARIES NativeEncoding)
        list(APPEND ADDITIONAL_COMPILE_DEFINITIONS BABYLON_NATIVE_UNITTESTS_WITH_NATIVEENCODING)
    endif()

    if(BABYLON_NATIVE_PLUGIN_SHADERCOMPILER)
        list(APPEND UNITTEST_LIBRARIES ShaderCompilerInternal)
        list(APPEND ADDITIONAL_COMPILE_DEFINITIONS HAS_SHADER_COMPILER)
        if(BABYLON_NATIVE_DISABLE_WEBMIN)
            list(APPEND ADDITIONAL_COMPILE_DEFINITIONS HAS_SHADER_INTERFACE_BLOCKS)
        endif()
    endif()

    if(BABYLON_NATIVE_PLUGIN_NATIVECAPTURE)
        list(APPEND UNITTEST_LIBRARIES NativeCapture)
        list(APPEND ADDITIONAL_COMPILE_DEFINITIONS HAS_NATIVE_CAPTURE)
    endif()

    if(GRAPHICS_API STREQUAL "D3D11" OR GRAPHICS_API STREQUAL "D3D12")
        list(APPEND SOURCES
            "Source/Tests.Device.cpp")
    endif()

    if(GRAPHICS_API STREQUAL "D3D11")
        list(APPEND SOURCES
            "Source/Tests.Device.${GRAPHICS_API}.cpp"
            "Source/Tests.Device.D3D11.ExternalBackBuffer.cpp"
            "Source/Tests.ExternalTexture.BlitFormat.D3D11.cpp")
    endif()

    if(GRAPHICS_API STREQUAL "D3D12")
        list(APPEND SOURCES
            "Source/Tests.ExternalTexture.BlitFormat.D3D12.cpp")
    endif()

    if(GRAPHICS_API STREQUAL "Vulkan")
        # Vulkan packaging paths (e.g. the >16 sampler rejection) are gated on this define.
        # ExternalTexture / native-texture helpers are not implemented for Vulkan yet, so skip
        # those tests rather than failing at link or runtime.
        list(APPEND UNITTEST_LIBRARIES ShaderCompilerInternal spirv-cross-core glslang)
        list(APPEND ADDITIONAL_COMPILE_DEFINITIONS SKIP_EXTERNAL_TEXTURE_TESTS)
    endif()

    if(WIN32)
        list(APPEND SOURCES
            "Source/RenderDoc.h"
            "Source/RenderDoc.cpp")
        list(APPEND ADDITIONAL_COMPILE_DEFINITIONS HAS_RENDERDOC)
    endif()
elseif(TARGET NativeWgpu)
    list(APPEND SOURCES
        "Source/Tests.GraphicsWgpu.ScreenShot.cpp"
        "Source/Tests.GraphicsWgpu.FrameCompletion.cpp")
    if(APPLE)
        list(APPEND SOURCES
            "Source/Tests.GraphicsWgpu.Resolution.mm"
            "Source/MetalCppImplementation.cpp")
    endif()
    list(APPEND UNITTEST_LIBRARIES NativeWgpu)
    list(APPEND ADDITIONAL_COMPILE_DEFINITIONS BABYLON_NATIVE_UNITTESTS_WITH_WEBGPU)
else()
    message(FATAL_ERROR "UnitTests requires either NativeEngine or NativeWgpu.")
endif()

if(GRAPHICS_API STREQUAL "Metal")
    set(SOURCES ${SOURCES}
        "Source/Tests.ExternalTexture.Metal.cpp")
endif()

if(APPLE)
    set(SOURCES ${SOURCES} "Source/App.Apple.mm" "Source/Tests.NativeXr.CameraTexture.mm")
    set_source_files_properties("Source/Tests.NativeXr.CameraTexture.mm" PROPERTIES COMPILE_OPTIONS "-fobjc-arc")
    if(BABYLON_NATIVE_TESTS_USE_NOOP_METAL_DEVICE)
        list(APPEND ADDITIONAL_COMPILE_DEFINITIONS
            USE_NOOP_METAL_DEVICE
            SKIP_EXTERNAL_TEXTURE_TESTS)
    endif()
    find_library(JAVASCRIPTCORE_LIBRARY JavaScriptCore)
    set(ADDITIONAL_LIBRARIES ${JAVASCRIPTCORE_LIBRARY} "-framework CoreGraphics" "-framework CoreVideo" "-framework Metal")
elseif(UNIX AND NOT ANDROID)
    set(SOURCES ${SOURCES} "Source/App.X11.cpp")
elseif(WIN32)
    set(SOURCES ${SOURCES} "Source/App.Win32.cpp")
endif()

add_executable(UnitTests ${BABYLONJS_ASSETS} ${BABYLONJS_MATERIALS_ASSETS} ${TEST_ASSETS} ${TEST_FONT_ASSETS} ${PACKAGED_TEST_ASSETS} ${TEST_SCRIPTS} ${SOURCES})
if(BABYLON_NATIVE_PLUGIN_NATIVEWEBGPU AND BABYLON_NATIVE_PLUGIN_TESTUTILS AND WIN32 AND NOT WINDOWS_STORE)
    target_sources(UnitTests PRIVATE "Source/Tests.NativeWebGPU.cpp")
    target_link_libraries(UnitTests PRIVATE NativeWebGPU)
endif()
if(BABYLON_NATIVE_PLUGIN_NATIVEENGINE_LOAD_IMAGES)
    target_compile_definitions(UnitTests PRIVATE HAS_NATIVE_IMAGE_LOADING)
    target_link_libraries(UnitTests PRIVATE UrlLib)
endif()
target_include_directories(UnitTests PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}/../../Plugins/NativeEngine/Source"
    "${CMAKE_CURRENT_SOURCE_DIR}/../../Dependencies/xr/Include")
if(TARGET NativeEngine)
    target_include_directories(UnitTests PRIVATE "${BGFX_DIR}/3rdparty")
endif()
target_link_libraries(UnitTests
    PRIVATE ${UNITTEST_LIBRARIES}
    ${ADDITIONAL_LIBRARIES})

target_compile_definitions(UnitTests PRIVATE ${ADDITIONAL_COMPILE_DEFINITIONS})

if(TARGET NativeXr AND TARGET NativeWgpu)
    target_sources(UnitTests PRIVATE "Source/Tests.NativeXr.SubImage.cpp")
    target_link_libraries(UnitTests PRIVATE NativeXr)
endif()

if(BABYLON_NATIVE_PLUGIN_TESTUTILS)
    target_link_libraries(UnitTests PRIVATE TestUtils)
    target_compile_definitions(UnitTests PRIVATE HAS_TEST_UTILS)
endif()

# NativeDraco and NativeMeshopt default to OFF, so link and exercise them only when the
# consuming build opted in. CI turns both on for the jobs that run UnitTests.
if(BABYLON_NATIVE_PLUGIN_NATIVEDRACO)
    target_link_libraries(UnitTests PRIVATE NativeDraco)
    target_compile_definitions(UnitTests PRIVATE HAS_NATIVE_DRACO)
endif()

if(BABYLON_NATIVE_PLUGIN_NATIVEMESHOPT)
    target_link_libraries(UnitTests PRIVATE NativeMeshopt)
    target_compile_definitions(UnitTests PRIVATE HAS_NATIVE_MESHOPT)
endif()

if(BABYLON_NATIVE_PLUGIN_NATIVEOPTIMIZATIONS)
    target_sources(UnitTests PRIVATE "Source/Tests.NativeOptimizations.cpp")
    target_link_libraries(UnitTests PRIVATE NativeOptimizations)
    target_compile_definitions(UnitTests PRIVATE HAS_NATIVE_OPTIMIZATIONS)
endif()

if(GRAPHICS_API STREQUAL "D3D12")
    target_compile_definitions(UnitTests PRIVATE SKIP_RENDER_TESTS BABYLON_NATIVE_GRAPHICS_API_D3D12)
endif()

if(GRAPHICS_API STREQUAL "D3D11")
    target_compile_definitions(UnitTests PRIVATE BABYLON_NATIVE_GRAPHICS_API_D3D11)
endif()

if(GRAPHICS_API STREQUAL "Vulkan")
    target_compile_definitions(UnitTests PRIVATE BABYLON_NATIVE_GRAPHICS_API_VULKAN)
endif()

if(GRAPHICS_API STREQUAL "OpenGL")
    # Multisample: bgfx backs an MSAA render target with a renderbuffer it allocates itself,
    # so an imported texture never receives the resolved pixels. Rendering into the caller's
    # texture instead needs GL_TEXTURE_2D_MULTISAMPLE, which is ES 3.1, while Babylon Native
    # pins bgfx to ES 3.0 (BGFX_CONFIG_RENDERER_OPENGLES=30).
    # See https://github.com/BabylonJS/BabylonNative/issues/1809.
    #
    # Device loss: the test creates textures on a device handle while bgfx is torn down. On
    # OpenGL the "device" is a context bgfx created, and a bare context carries no display or
    # surface, so Helpers::CreateDevice cannot make one current to allocate against.
    # See https://github.com/BabylonJS/BabylonNative/issues/1810.
    #
    # Flipped sampling: the sampler and texture row flips these tests cover only run on
    # top-left-origin backends; GLSL samples in GL's native bottom-left orientation.
    target_compile_definitions(UnitTests PRIVATE
        SKIP_MULTISAMPLE_TESTS
        SKIP_DEVICE_LOSS_TESTS
        SKIP_FLIPPED_SAMPLING_TESTS)
endif()

add_test(NAME UnitTests COMMAND UnitTests)

# See https://gitlab.kitware.com/cmake/cmake/-/issues/23543
# If we can set minimum required to 3.26+, then we can use the `copy -t` syntax instead.
add_custom_command(TARGET UnitTests POST_BUILD
    COMMAND ${CMAKE_COMMAND} -E $<IF:$<BOOL:$<TARGET_RUNTIME_DLLS:UnitTests>>,copy,true> $<TARGET_RUNTIME_DLLS:UnitTests> $<TARGET_FILE_DIR:UnitTests> COMMAND_EXPAND_LISTS)

if(ANGLE_LIBEGL)
    add_custom_command(TARGET UnitTests POST_BUILD
        COMMAND ${CMAKE_COMMAND} -E copy_if_different "${ANGLE_LIBEGL}" "$<TARGET_FILE_DIR:UnitTests>"
        COMMAND ${CMAKE_COMMAND} -E copy_if_different "${ANGLE_LIBGLESV2}" "$<TARGET_FILE_DIR:UnitTests>"
        COMMENT "Copying ANGLE libraries to UnitTests output directory"
    )
endif()

foreach(ASSET ${BABYLONJS_ASSETS} ${BABYLONJS_MATERIALS_ASSETS} ${TEST_FONT_ASSETS} ${PACKAGED_TEST_ASSETS})
    get_filename_component(ASSET_NAME "${ASSET}" NAME)
    add_custom_command(
        OUTPUT "${CMAKE_CFG_INTDIR}/Assets/${ASSET_NAME}"
        COMMAND "${CMAKE_COMMAND}" -E copy "${CMAKE_CURRENT_SOURCE_DIR}/${ASSET}" "${CMAKE_CURRENT_BINARY_DIR}/${CMAKE_CFG_INTDIR}/Assets/${ASSET_NAME}"
        COMMENT "Copying ${ASSET_NAME}"
        MAIN_DEPENDENCY "${CMAKE_CURRENT_SOURCE_DIR}/${ASSET}")
endforeach()

set_property(TARGET UnitTests PROPERTY FOLDER Apps)
source_group(TREE ${CMAKE_CURRENT_SOURCE_DIR} FILES ${SOURCES})
source_group(TREE ${CMAKE_CURRENT_SOURCE_DIR}/../node_modules/babylonjs PREFIX Assets FILES ${BABYLONJS_ASSETS})
source_group(TREE ${CMAKE_CURRENT_SOURCE_DIR}/../node_modules/babylonjs-materials PREFIX Assets FILES ${BABYLONJS_MATERIALS_ASSETS})
source_group("Assets" FILES ${TEST_ASSETS})
source_group(TREE ${CMAKE_CURRENT_SOURCE_DIR}/../Dependencies PREFIX Assets FILES ${TEST_FONT_ASSETS})
source_group(TREE ${CMAKE_CURRENT_SOURCE_DIR}/Assets PREFIX Assets FILES ${PACKAGED_TEST_ASSETS})
source_group(TREE ${CMAKE_CURRENT_SOURCE_DIR}/JavaScript/src PREFIX TypeScript FILES ${TEST_SCRIPTS})
