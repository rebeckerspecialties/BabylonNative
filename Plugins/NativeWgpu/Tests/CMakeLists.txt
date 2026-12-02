if(NOT TARGET gtest_main)
    include(FetchContent)
    FetchContent_Declare(googletest
        GIT_REPOSITORY https://github.com/google/googletest.git
        GIT_TAG v1.14.0
        EXCLUDE_FROM_ALL)
    FetchContent_MakeAvailable(googletest)
endif()

set(SOURCES
    "Source/Tests.ExternalImagePixels.cpp"
    "Source/Tests.AsyncBridge.cpp")

add_executable(NativeWgpuAsyncTests ${SOURCES})
if(BABYLON_NATIVE_WGPU_NATIVE_RLIB)
    target_sources(NativeWgpuAsyncTests PRIVATE "Source/Tests.NativeCAPI.cpp")
    target_include_directories(NativeWgpuAsyncTests PRIVATE
        "${wgpu_native_SOURCE_DIR}/ffi"
        "${webgpu_headers_SOURCE_DIR}")
endif()
set_property(TARGET NativeWgpuAsyncTests PROPERTY UNITY_BUILD false)
warnings_as_errors(NativeWgpuAsyncTests)
target_include_directories(NativeWgpuAsyncTests
    PRIVATE "${CMAKE_CURRENT_LIST_DIR}/../../../Core/GraphicsWgpu/InternalInclude")

target_link_libraries(NativeWgpuAsyncTests
    PRIVATE AppRuntime
    PRIVATE ScriptLoader
    PRIVATE Window
    PRIVATE NativeWgpu
    PRIVATE gtest_main)

if(APPLE)
    target_sources(NativeWgpuAsyncTests PRIVATE "Source/Tests.MetalInterop.mm")
    find_library(APPKIT_FRAMEWORK AppKit)
    find_library(COREFOUNDATION_FRAMEWORK CoreFoundation)
    find_library(FOUNDATION_FRAMEWORK Foundation)
    find_library(METAL_FRAMEWORK Metal)
    find_library(QUARTZCORE_FRAMEWORK QuartzCore)

    target_link_libraries(NativeWgpuAsyncTests
        PRIVATE ${APPKIT_FRAMEWORK}
        PRIVATE ${COREFOUNDATION_FRAMEWORK}
        PRIVATE ${FOUNDATION_FRAMEWORK}
        PRIVATE ${METAL_FRAMEWORK}
        PRIVATE ${QUARTZCORE_FRAMEWORK})
endif()

set_property(TARGET NativeWgpuAsyncTests PROPERTY FOLDER Plugins)
source_group(TREE ${CMAKE_CURRENT_SOURCE_DIR} FILES ${SOURCES})

# Headless CTS host: the bundle supplies upstream fixtures, not a browser DOM.
add_executable(NativeWgpuCtsRunner "Source/CTS.cpp")
set_property(TARGET NativeWgpuCtsRunner PROPERTY UNITY_BUILD false)
set_property(TARGET NativeWgpuCtsRunner PROPERTY FOLDER Plugins)
warnings_as_errors(NativeWgpuCtsRunner)
target_include_directories(NativeWgpuCtsRunner PRIVATE
    "${CMAKE_CURRENT_LIST_DIR}/../../../Core/GraphicsWgpu/InternalInclude")
target_link_libraries(NativeWgpuCtsRunner PRIVATE AppRuntime ScriptLoader Window NativeWgpu)
if(APPLE)
    target_link_libraries(NativeWgpuCtsRunner PRIVATE
        ${APPKIT_FRAMEWORK} ${COREFOUNDATION_FRAMEWORK} ${FOUNDATION_FRAMEWORK}
        ${METAL_FRAMEWORK} ${QUARTZCORE_FRAMEWORK})
endif()
