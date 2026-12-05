FILE(GLOB REFERENCE_IMAGES CONFIGURE_DEPENDS RELATIVE "${CMAKE_CURRENT_SOURCE_DIR}" "ReferenceImages/*")
FILE(GLOB_RECURSE NATIVE_XR_PORTAL_ASSETS CONFIGURE_DEPENDS RELATIVE "${CMAKE_CURRENT_SOURCE_DIR}" "Scripts/native_xr_portal_assets/*")

set(BABYLON_SCRIPTS
    "../node_modules/@babylonjs/havok/lib/umd/HavokPhysics_umd.js"
    "../node_modules/@babylonjs/havok/lib/umd/HavokPhysics.wasm"
    "../node_modules/babylonjs-addons/babylonjs.addons.js"
    "../node_modules/babylonjs-loaders/babylonjs.loaders.js"
    "../node_modules/babylonjs/babylon.max.js"
    "../node_modules/babylonjs-materials/babylonjs.materials.js"
    "../node_modules/babylonjs-gui/babylon.gui.js"
    "../node_modules/babylonjs-serializers/babylonjs.serializers.js"
    "../node_modules/babylonjs-procedural-textures/babylonjs.proceduralTextures.js"
    "../node_modules/earcut/dist/earcut.min.js")

if(BABYLON_NATIVE_PLUGIN_NATIVEWGPU)
    list(APPEND BABYLON_SCRIPTS
        "../node_modules/babylonjs/babylon.native-build.json"
        "../node_modules/babylonjs/babylon.accessor-report.json")
endif()

set(DEPENDENCIES
    "../Dependencies/Arimo-Regular.ttf"
    "../Dependencies/Arimo-OFL.txt"
    "../Dependencies/Arimo-PROVENANCE.txt"
    "../Dependencies/DroidSans.ttf"
    "../Dependencies/DroidSans-APACHE-2.0.txt"
    "../Dependencies/DroidSans-PROVENANCE.txt"
    "../Dependencies/Tinos-Regular.ttf"
    "../Dependencies/Tinos-OFL.txt"
    "../Dependencies/Tinos-PROVENANCE.txt"
    "../Dependencies/ammo.js"
    "../Dependencies/meshwriter.min.js"
    "../Dependencies/recast.js")

set(SCRIPTS
    "Scripts/ar_cube.js"
    "Scripts/ar_cube_registration.js"
    "Scripts/native_env.js"
    "Scripts/experience.js"
    "Scripts/gltf-roundtrip-down.png"
    "Scripts/gltf-roundtrip-grass.jpg"
    "Scripts/gltf-roundtrip-palm.png"
    "Scripts/gltf-roundtrip-sample_uastc.ktx2"
    "Scripts/custom_render_target.js"
    "Scripts/depth_prepass_material_variants.js"
    "Scripts/babylon_lite_bootstrap.js"
    "Scripts/babylon_lite_validation.js"
    "Scripts/gltf_serializer_texture_roundtrip_native.js"
    "Scripts/playground_runner.js"
    "Scripts/validation_native.js"
    "Scripts/validation_webgpu_native.js"
    "Scripts/validation_dawn_webgpu.js"
    "Scripts/native_xr_babylon_portal_demo.js"
    "Scripts/native_xr_portal_external_capture.js"
    "Scripts/native_xr_portal_no_ao_validation.js"
    "Scripts/native_xr_portal_moving_benchmark.js"
    "Scripts/native_xr_portal_jsc_sampling.js"
    "Scripts/native_xr_portal_ao_ign_validation.js"
    "Scripts/native_xr_portal_ao_slope_blur_validation.js"
    "Scripts/native_xr_portal_resolution_validation.js"
    "Scripts/native_xr_portal_benchmark_bounded.js"
    "Scripts/native_xr_portal_sustained_benchmark.js"
    "Scripts/native_xr_portal_thermal_idle.js"
    "Scripts/native_xr_portal_moving_profile.js"
    "Scripts/native_xr_portal_fallback_validation.js"
    "Scripts/native_xr_portal_hillvalley_stress.js"
    "Scripts/native_xr_portal_manual_validation.js"
    "Scripts/native_xr_portal_profile.js"
    "Scripts/native_xr_portal_profile_calls.js"
    "Scripts/native_xr_portal_profile_ao.js"
    "Scripts/native_xr_portal_profile_workload.js"
    "Scripts/native_xr_portal_contact_strength.js"
    "Scripts/native_xr_portal_temporal_ao.js"
    "Scripts/native_xr_portal_profile_materials.js"
    "Scripts/native_xr_portal_profile_prepass.js"
    "Scripts/native_xr_portal_registration_validation.js"
    "Scripts/native_xr_portal_profile_gbuffer.js"
    "Scripts/native_xr_portal_profile_estimated_placement.js"
    "Scripts/native_xr_portal_ao_diagnostics.js"
    "Scripts/native_xr_portal_ao_projection_validation.js"
    "Scripts/native_xr_portal_gtvbao_validation.js"
    "Scripts/native_xr_portal_ao_bilinear_upsample.js"
    "Scripts/native_xr_portal_ao_full_precision.js"
    "Scripts/native_xr_portal_ao_layout_2x2.js"
    "Scripts/native_xr_portal_ao_layout_2x3.js"
    "Scripts/native_xr_portal_ao_layout_2x5.js"
    "Scripts/native_xr_portal_ao_layout_8x4.js"
    "Scripts/native_xr_portal_ao_multibounce.js"
    "Scripts/native_xr_portal_foliage_occlusion.js"
    "Scripts/native_xr_portal_fast_snapshot_validation.js"
    "Scripts/native_xr_portal_frozen_materials_validation.js"
    "Scripts/native_xr_portal_gtvbao_cosine_validation.js"
    "Scripts/native_xr_portal_stability_capture.js"
    "Scripts/native_xr_portal_gpu_comparison.js"
    "Scripts/native_xr_portal_f16_material_validation.js"
    "Scripts/native_xr_portal_prepass_varying_validation.js"
    "Scripts/native_xr_portal_world_normals_validation.js"
    "Scripts/native_xr_portal_uv_matrix_validation.js"
    "Scripts/native_xr_portal_ao_r8_validation.js"
    "Scripts/native_xr_portal_color_reuse_validation.js"
    "Scripts/native_xr_portal_ao_algebra_validation.js"
    "Scripts/native_xr_portal_ao_f16_validation.js"
    "Scripts/native_xr_portal_render_bundle_validation.js"
    "Scripts/webgpu_spill_probe.js"
    "Scripts/webgpu_direct_presentation_probe.js"
    "Scripts/webgpu_canvas_color_probe.js"
    "Scripts/webgpu_gtvbao_plane_probe.js"
    "Scripts/webgpu_ao_spatial_probe.js"
    "Scripts/native_xr_portal_shimmer_diagnostic.js"
    "Scripts/native_xr_portal_depth_precision_validation.js"
    "Scripts/native_xr_portal_ao_quality_validation.js"
    "Scripts/native_xr_portal_reverse_depth_validation.js"
    "Scripts/native_xr_portal_foliage_alpha_validation.js"
    "Scripts/native_xr_portal_irradiance_f16_validation.js"
    "Scripts/native_xr_portal_ao_contact_validation.js"
    "Scripts/native_xr_wgpu_capture.js"
    "Scripts/native_xr_wgpu_smoke.js"
    "Scripts/webgpu_smoke.js"
    "Scripts/RobotoSlab.ttf"
    "Scripts/dawn_playground.js"
    "Scripts/config.json"
    "Scripts/config.dawn-webgpu.json"
    "Scripts/config.dawn-webgpu.provenance.json"
    ${NATIVE_XR_PORTAL_ASSETS})

set(SOURCES
    "Shared/CommandLine.cpp"
    "Shared/CommandLine.h"
    "Shared/Diagnostics.cpp"
    "Shared/Diagnostics.h"
    "Shared/PlaygroundScripts.cpp"
    "Shared/PlaygroundScripts.h")

if(APPLE)
    find_library(JAVASCRIPTCORE_LIBRARY JavaScriptCore)
    if(TVOS)
        set(PLIST_FILE
            "${CMAKE_CURRENT_LIST_DIR}/tvOS/Info.plist")
        set(STORYBOARD)
        set(RESOURCE_FILES ${SCRIPTS})
        set(ADDITIONAL_LIBRARIES
            PRIVATE z
            PRIVATE BabylonNativeEmbedding
            PRIVATE "-framework AVFoundation"
            PRIVATE "-framework AVKit"
            PRIVATE "-framework CoreMedia")
        set(SOURCES ${SOURCES}
            "iOS/AppDelegate.swift"
            "iOS/ViewController.swift"
            "iOS/Playground-Bridging-Header.h"
            "AppleShared/PlaygroundBootstrap.h"
            "AppleShared/PlaygroundBootstrap.mm"
            "AppleShared/GestureRecognizer.swift")
        set_source_files_properties(${SCRIPTS} ${BABYLON_SCRIPTS} ${DEPENDENCIES} PROPERTIES MACOSX_PACKAGE_LOCATION "Scripts")
        set_source_files_properties(${REFERENCE_IMAGES} PROPERTIES MACOSX_PACKAGE_LOCATION "ReferenceImages")
    elseif(IOS)
        set(PLIST_FILE
            "${CMAKE_CURRENT_LIST_DIR}/iOS/Info.plist")
        set(STORYBOARD
            "${CMAKE_CURRENT_LIST_DIR}/iOS/Base.lproj/Main.storyboard"
            "${CMAKE_CURRENT_LIST_DIR}/iOS/Base.lproj/LaunchScreen.storyboard")
        set(RESOURCE_FILES ${STORYBOARD} ${SCRIPTS})
        # NativeXr is consumed transitively through `BabylonNativeEmbedding`
        # (the Apple interop static lib); no need to link it directly.
        set(ADDITIONAL_LIBRARIES PRIVATE z BabylonNativeEmbedding)
        set(SOURCES ${SOURCES}
            "iOS/AppDelegate.swift"
            "iOS/ViewController.swift"
            "iOS/Playground-Bridging-Header.h"
            "AppleShared/PlaygroundBootstrap.h"
            "AppleShared/PlaygroundBootstrap.mm"
            "AppleShared/GestureRecognizer.swift")
        set_source_files_properties(${SCRIPTS} ${BABYLON_SCRIPTS} ${DEPENDENCIES} PROPERTIES MACOSX_PACKAGE_LOCATION "Scripts")
        set_source_files_properties(${REFERENCE_IMAGES} PROPERTIES MACOSX_PACKAGE_LOCATION "ReferenceImages")
    elseif(VISIONOS)
        set(PLIST_FILE
            "${CMAKE_CURRENT_LIST_DIR}/visionOS/Info.plist")
        set(RESOURCE_FILES ${SCRIPTS})
        # NativeXr is consumed transitively through `BabylonNativeEmbedding`
        # (the Apple interop static lib); no need to link it directly.
        set(ADDITIONAL_LIBRARIES PRIVATE z BabylonNativeEmbedding)
        set(SOURCES ${SOURCES}
            "visionOS/App.swift"
            "visionOS/Playground-Bridging-Header.h"
            "AppleShared/PlaygroundBootstrap.h"
            "AppleShared/PlaygroundBootstrap.mm"
            "AppleShared/GestureRecognizer.swift")
        set_source_files_properties(${SCRIPTS} ${BABYLON_SCRIPTS} ${DEPENDENCIES} PROPERTIES MACOSX_PACKAGE_LOCATION "Scripts")
        set_source_files_properties(${REFERENCE_IMAGES} PROPERTIES MACOSX_PACKAGE_LOCATION "ReferenceImages")
    else()
        set(PLIST_FILE "${CMAKE_CURRENT_LIST_DIR}/macOS/Info.plist")
        set(STORYBOARD "${CMAKE_CURRENT_LIST_DIR}/macOS/Base.lproj/Main.storyboard")
        set(RESOURCE_FILES ${STORYBOARD})
        set(ADDITIONAL_LIBRARIES
            PRIVATE BabylonNativeEmbedding
            PRIVATE "-framework AppKit")
        set(SOURCES ${SOURCES}
            "macOS/main.mm"
            "macOS/AppDelegate.h"
            "macOS/AppDelegate.mm"
            "macOS/ViewController.h"
            "macOS/ViewController.mm"
            "AppleShared/PlaygroundBootstrap.h"
            "AppleShared/PlaygroundBootstrap.mm")
        set_source_files_properties(${SCRIPTS} ${BABYLON_SCRIPTS} ${DEPENDENCIES} PROPERTIES MACOSX_PACKAGE_LOCATION "Resources/Scripts")
        set_source_files_properties(${REFERENCE_IMAGES} PROPERTIES MACOSX_PACKAGE_LOCATION "Resources/ReferenceImages")
    endif()
    set(ADDITIONAL_LIBRARIES ${ADDITIONAL_LIBRARIES} PRIVATE ${JAVASCRIPTCORE_LIBRARY})
    set(RESOURCE_FILES ${STORYBOARD})

    # Remove -Wall and -Werror from the debug flags to make simulators work.
    string(REPLACE "-Wall" "" CMAKE_CXX_FLAGS_DEBUG "${CMAKE_CXX_FLAGS_DEBUG}")
    string(REPLACE "-Werror" "" CMAKE_CXX_FLAGS_DEBUG "${CMAKE_CXX_FLAGS_DEBUG}")
elseif(UNIX)
    set(SOURCES ${SOURCES}
        "X11/App.cpp")
elseif(WINDOWS_STORE)
    set(APPX_FILES "UWP/Package.appxmanifest" "UWP/TemporaryKey.pfx")
    set_property(SOURCE ${APPX_FILES} PROPERTY VS_DEPLOYMENT_CONTENT 1)
    set(APPX_ASSETS
        "UWP/Assets/LockScreenLogo.scale-200.png"
        "UWP/Assets/SplashScreen.scale-200.png"
        "UWP/Assets/Square44x44Logo.scale-200.png"
        "UWP/Assets/Square44x44Logo.targetsize-24_altform-unplated.png"
        "UWP/Assets/Square150x150Logo.scale-200.png"
        "UWP/Assets/StoreLogo.png"
        "UWP/Assets/Wide310x150Logo.scale-200.png")
    set_property(SOURCE ${APPX_ASSETS} PROPERTY VS_DEPLOYMENT_CONTENT 1)
    set_property(SOURCE ${APPX_ASSETS} PROPERTY VS_DEPLOYMENT_LOCATION "Assets")
    set(SOURCES ${SOURCES}
        ${APPX_FILES}
        ${APPX_ASSETS}
        "UWP/App.cpp"
        "UWP/App.h")
elseif(WIN32)
    set(SOURCES ${SOURCES}
        "Win32/App.cpp"
        "Win32/App.h"
        "Win32/App.ico"
        "Win32/App.rc"
        "Win32/Resource.h"
        "Win32/small.ico"
        "Win32/targetver.h")
endif()

if(WIN32)
    if(WINDOWS_STORE)
        # UWP requires SUBSYSTEM:WINDOWS.
        set(WIN32_EXECUTABLE TRUE)
        add_executable(Playground WIN32 ${REFERENCE_IMAGES} ${BABYLON_SCRIPTS} ${DEPENDENCIES} ${SCRIPTS} ${SOURCES} ${RESOURCE_FILES})
    else()
        # Win32 desktop: SUBSYSTEM:CONSOLE so stdout/stderr behave like a
        # normal console app. /ENTRY:wWinMainCRTStartup keeps the existing
        # wWinMain entry point and all GUI code intact.
        add_executable(Playground ${REFERENCE_IMAGES} ${BABYLON_SCRIPTS} ${DEPENDENCIES} ${SCRIPTS} ${SOURCES} ${RESOURCE_FILES})
        set_target_properties(Playground PROPERTIES
            LINK_FLAGS "/SUBSYSTEM:CONSOLE /ENTRY:wWinMainCRTStartup")
    endif()
else()
    add_executable(Playground ${REFERENCE_IMAGES} ${BABYLON_SCRIPTS} ${DEPENDENCIES} ${SCRIPTS} ${SOURCES} ${RESOURCE_FILES})
endif()

if(APPLE)
    set(_playground_bundle_inputs)
    foreach(_playground_bundle_input ${REFERENCE_IMAGES} ${BABYLON_SCRIPTS} ${DEPENDENCIES} ${SCRIPTS})
        list(APPEND _playground_bundle_inputs "${CMAKE_CURRENT_SOURCE_DIR}/${_playground_bundle_input}")
    endforeach()
    set_property(TARGET Playground APPEND PROPERTY LINK_DEPENDS ${_playground_bundle_inputs})
    unset(_playground_bundle_input)
    unset(_playground_bundle_inputs)
endif()

warnings_as_errors(Playground)
target_compile_definitions(Playground PRIVATE UNICODE)
target_compile_definitions(Playground PRIVATE _UNICODE)

if(WINDOWS_STORE)
    target_link_libraries(Playground PRIVATE windowsapp)
endif()

target_include_directories(Playground PRIVATE ".")

# The Embedding layer links and initializes the full canonical set of
# polyfills/plugins (Blob, Canvas, Console, File, GraphicsDevice, the
# Native* plugins — including NativeWebGPU when BABYLON_NATIVE_PLUGIN_NATIVEWEBGPU
# is ON — ScriptLoader, ShaderCache, the polyfills, etc.) and forwards them
# transitively, so the Playground only needs to list the libraries it consumes
# directly:
#   - Embedding : the Runtime + View API the host is built on.
#   - TestUtils : <Babylon/Plugins/TestUtils.h> used by Win32/X11 --test mode.
target_link_libraries(Playground
    PRIVATE Embedding
    PRIVATE CubeTexture
    PRIVATE TestUtils
    ${ADDITIONAL_LIBRARIES}
    ${BABYLON_NATIVE_PLAYGROUND_EXTENSION_LIBRARIES})

if(TARGET Canvas)
    target_link_libraries(Playground PRIVATE Canvas)
    target_compile_definitions(Playground PRIVATE BABYLON_NATIVE_PLAYGROUND_HAS_CANVAS=1)
endif()

if(TARGET TestUtils)
    target_link_libraries(Playground PRIVATE TestUtils)
    target_compile_definitions(Playground PRIVATE BABYLON_NATIVE_PLAYGROUND_HAS_TESTUTILS=1)
endif()

if(TARGET NativeOptimizations)
    target_link_libraries(Playground PRIVATE NativeOptimizations)
    target_compile_definitions(Playground PRIVATE BABYLON_NATIVE_PLAYGROUND_HAS_NATIVEOPTIMIZATIONS=1)
endif()

if(TARGET NativeXr)
    target_link_libraries(Playground PRIVATE NativeXr)
    target_compile_definitions(Playground PRIVATE BABYLON_NATIVE_PLAYGROUND_HAS_NATIVEXR=1)
endif()

# See https://gitlab.kitware.com/cmake/cmake/-/issues/23543
# If we can set minimum required to 3.26+, then we can use the `copy -t` syntax instead.
add_custom_command(TARGET Playground POST_BUILD
    COMMAND ${CMAKE_COMMAND} -E $<IF:$<BOOL:$<TARGET_RUNTIME_DLLS:Playground>>,copy,true> $<TARGET_RUNTIME_DLLS:Playground> $<TARGET_FILE_DIR:Playground> COMMAND_EXPAND_LISTS)

if(APPLE)
    add_custom_command(TARGET Playground POST_BUILD
        COMMAND ${CMAKE_COMMAND} -E make_directory "$<TARGET_FILE_DIR:Playground>/../Resources/Scripts")
    add_custom_command(TARGET Playground POST_BUILD
        COMMAND ${CMAKE_COMMAND} -E make_directory "$<TARGET_FILE_DIR:Playground>/../Resources/ReferenceImages")

    foreach(SCRIPT_PATH ${SCRIPTS} ${BABYLON_SCRIPTS} ${DEPENDENCIES})
        get_filename_component(SCRIPT_NAME "${SCRIPT_PATH}" NAME)
        add_custom_command(TARGET Playground POST_BUILD
            COMMAND ${CMAKE_COMMAND} -E copy_if_different
                "${CMAKE_CURRENT_SOURCE_DIR}/${SCRIPT_PATH}"
                "$<TARGET_FILE_DIR:Playground>/../Resources/Scripts/${SCRIPT_NAME}")
    endforeach()

    foreach(REFERENCE_IMAGE_PATH ${REFERENCE_IMAGES})
        get_filename_component(REFERENCE_IMAGE_NAME "${REFERENCE_IMAGE_PATH}" NAME)
        add_custom_command(TARGET Playground POST_BUILD
            COMMAND ${CMAKE_COMMAND} -E copy_if_different
                "${CMAKE_CURRENT_SOURCE_DIR}/${REFERENCE_IMAGE_PATH}"
                "$<TARGET_FILE_DIR:Playground>/../Resources/ReferenceImages/${REFERENCE_IMAGE_NAME}")
    endforeach()

    if(NOT IOS AND NOT TVOS AND NOT VISIONOS AND NOT CMAKE_GENERATOR STREQUAL "Xcode")
        execute_process(
            COMMAND xcrun --find ibtool
            OUTPUT_VARIABLE PLAYGROUND_IBTOOL
            OUTPUT_STRIP_TRAILING_WHITESPACE
            COMMAND_ERROR_IS_FATAL ANY)
        add_custom_command(TARGET Playground POST_BUILD
            COMMAND "${PLAYGROUND_IBTOOL}"
                --errors
                --warnings
                --notices
                --target-device mac
                --minimum-deployment-target "${CMAKE_OSX_DEPLOYMENT_TARGET}"
                --compile "$<TARGET_FILE_DIR:Playground>/../Resources/Main.storyboardc"
                "${STORYBOARD}"
            VERBATIM)
    endif()
endif()

if(BABYLON_NATIVE_PLUGIN_NATIVEWEBGPU AND WIN32 AND EXISTS "$ENV{SystemRoot}/System32/d3dcompiler_47.dll")
    # Dawn's D3D12 backend dynamically loads d3dcompiler_47.dll (FXC). The
    # Windows SDK ships a stub placeholder on PATH, so copy the real System32 DLL
    # beside the exe to guarantee RequestDevice succeeds.
    add_custom_command(TARGET Playground POST_BUILD
        COMMAND ${CMAKE_COMMAND} -E copy_if_different "$ENV{SystemRoot}/System32/d3dcompiler_47.dll" "$<TARGET_FILE_DIR:Playground>"
        COMMENT "Copying d3dcompiler_47.dll for Dawn")
endif()

if(ANGLE_LIBEGL)
    add_custom_command(TARGET Playground POST_BUILD
        COMMAND ${CMAKE_COMMAND} -E copy_if_different "${ANGLE_LIBEGL}" "$<TARGET_FILE_DIR:Playground>"
        COMMAND ${CMAKE_COMMAND} -E copy_if_different "${ANGLE_LIBGLESV2}" "$<TARGET_FILE_DIR:Playground>"
        COMMENT "Copying ANGLE libraries to Playground output directory"
    )
endif()

if (UNIX AND NOT APPLE AND NOT ANDROID)
    # Ubuntu mixes old experimental header and new runtime libraries
    # Resulting in crash at runtime for std::filesystem
    # https://stackoverflow.com/questions/56738708/c-stdbad-alloc-on-stdfilesystempath-append
    target_link_libraries(Playground
        PRIVATE stdc++fs)
endif()

if(APPLE)
    if(TVOS)
        if(PLATFORM MATCHES "SIMULATOR")
            set(PLAYGROUND_TVOS_SDKROOT "appletvsimulator")
        else()
            set(PLAYGROUND_TVOS_SDKROOT "appletvos")
        endif()

        set_target_properties(Playground PROPERTIES
            MACOSX_BUNDLE true
            MACOSX_BUNDLE_INFO_PLIST "${PLIST_FILE}"
            RESOURCE "${RESOURCE_FILES}"

            XCODE_ATTRIBUTE_TVOS_DEPLOYMENT_TARGET ${DEPLOYMENT_TARGET}
            XCODE_ATTRIBUTE_PRODUCT_BUNDLE_IDENTIFIER "com.BabylonNative.Playground.tvOS"

            XCODE_ATTRIBUTE_SWIFT_VERSION "5.0"
            XCODE_ATTRIBUTE_SWIFT_OBJC_BRIDGING_HEADER "${CMAKE_CURRENT_LIST_DIR}/iOS/Playground-Bridging-Header.h"
            XCODE_ATTRIBUTE_LD_RUNPATH_SEARCH_PATHS "@executable_path/Frameworks"
            XCODE_ATTRIBUTE_FRAMEWORK_SEARCH_PATHS "$(inherited) $(SDKROOT)$(SYSTEM_LIBRARY_DIR)/Frameworks"
            XCODE_ATTRIBUTE_LIBRARY_SEARCH_PATHS "$(inherited) $(SDKROOT)/usr/lib $(SDKROOT)/usr/lib/swift"
            XCODE_ATTRIBUTE_SUPPORTED_PLATFORMS "appletvos appletvsimulator"
            XCODE_ATTRIBUTE_SDKROOT "${PLAYGROUND_TVOS_SDKROOT}"
            XCODE_ATTRIBUTE_TARGETED_DEVICE_FAMILY "3"
            XCODE_ATTRIBUTE_ALWAYS_EMBED_SWIFT_STANDARD_LIBRARIES YES
            XCODE_ATTRIBUTE_OTHER_SWIFT_FLAGS "")

        set(CMAKE_Swift_COMPILER_FORCED TRUE)
        set(CMAKE_Swift_LANGUAGE_VERSION 5.0)
        enable_language(Swift)
    elseif(IOS)
        if(PLATFORM MATCHES "SIMULATOR")
            set(PLAYGROUND_IOS_SDKROOT "iphonesimulator")
        else()
            set(PLAYGROUND_IOS_SDKROOT "iphoneos")
        endif()

        set_target_properties(Playground PROPERTIES
            MACOSX_BUNDLE true
            MACOSX_BUNDLE_INFO_PLIST "${PLIST_FILE}"
            RESOURCE "${RESOURCE_FILES}"

            XCODE_ATTRIBUTE_IPHONEOS_DEPLOYMENT_TARGET ${DEPLOYMENT_TARGET}
            XCODE_ATTRIBUTE_PRODUCT_BUNDLE_IDENTIFIER "com.BabylonNative.Playground.iOS"

            XCODE_ATTRIBUTE_SWIFT_VERSION "4.0"
            XCODE_ATTRIBUTE_SWIFT_OBJC_BRIDGING_HEADER "${CMAKE_CURRENT_LIST_DIR}/iOS/Playground-Bridging-Header.h"
            XCODE_ATTRIBUTE_LD_RUNPATH_SEARCH_PATHS "@executable_path/Frameworks"
            XCODE_ATTRIBUTE_FRAMEWORK_SEARCH_PATHS "$(inherited) $(SDKROOT)$(SYSTEM_LIBRARY_DIR)/Frameworks"
            XCODE_ATTRIBUTE_LIBRARY_SEARCH_PATHS "$(inherited) $(SDKROOT)/usr/lib $(SDKROOT)/usr/lib/swift"
            XCODE_ATTRIBUTE_SUPPORTED_PLATFORMS "iphoneos iphonesimulator"
            XCODE_ATTRIBUTE_SDKROOT "${PLAYGROUND_IOS_SDKROOT}"
            XCODE_ATTRIBUTE_ALWAYS_EMBED_SWIFT_STANDARD_LIBRARIES YES

            # CMake seems to add a custom flag "-Wno-unknown-pragmas" to the Swift compiler. That flag is used for Clang,
            # So we need to make sure we override it with nothing here in order to compile Swift.
            XCODE_ATTRIBUTE_OTHER_SWIFT_FLAGS "")

        # Swift support
        set(CMAKE_Swift_COMPILER_FORCED TRUE)
        set(CMAKE_Swift_LANGUAGE_VERSION 4.0)
        enable_language(Swift)
    elseif(VISIONOS)
        set_target_properties(Playground PROPERTIES
            MACOSX_BUNDLE true
            MACOSX_BUNDLE_INFO_PLIST "${PLIST_FILE}"
            RESOURCE "${RESOURCE_FILES}"

            XCODE_ATTRIBUTE_XROS_DEPLOYMENT_TARGET ${DEPLOYMENT_TARGET}
            XCODE_ATTRIBUTE_PRODUCT_BUNDLE_IDENTIFIER "com.BabylonNative.Playground.visionOS"

            XCODE_ATTRIBUTE_SWIFT_VERSION "5.0"
            XCODE_ATTRIBUTE_SWIFT_OBJC_BRIDGING_HEADER "${CMAKE_CURRENT_LIST_DIR}/visionOS/Playground-Bridging-Header.h"
            XCODE_ATTRIBUTE_LD_RUNPATH_SEARCH_PATHS "@executable_path/Frameworks"
            XCODE_ATTRIBUTE_FRAMEWORK_SEARCH_PATHS "$(inherited) $(SDKROOT)$(SYSTEM_LIBRARY_DIR)/Frameworks"
            XCODE_ATTRIBUTE_ALWAYS_EMBED_SWIFT_STANDARD_LIBRARIES YES
            XCODE_ATTRIBUTE_SWIFT_OBJC_INTEROP_MODE "objcxx"

            # CMake seems to add a custom flag "-Wno-unknown-pragmas" to the Swift compiler. That flag is used for Clang,
            # So we need to make sure we override it with nothing here in order to compile Swift.
            XCODE_ATTRIBUTE_OTHER_SWIFT_FLAGS "")

        # Swift support
        set(CMAKE_Swift_COMPILER_FORCED TRUE)
        set(CMAKE_Swift_LANGUAGE_VERSION 5.0)
        enable_language(Swift)
    else()
        target_link_libraries(Playground PUBLIC "-framework MetalKit")

        set_target_properties(Playground PROPERTIES
            MACOSX_BUNDLE true
            MACOSX_BUNDLE_INFO_PLIST "${PLIST_FILE}"
            RESOURCE "${RESOURCE_FILES}"
            MACOSX_BUNDLE_GUI_IDENTIFIER "com.BabylonNative.Playground"
            MACOSX_BUNDLE_BUNDLE_NAME "Playground"
            FOLDER "Playground")
    endif()
    enable_objc_arc(Playground)
    set(BABYLON_NATIVE_PLAYGROUND_BUNDLE_IDENTIFIER "" CACHE STRING "Optional Apple Playground bundle identifier override")
    if(BABYLON_NATIVE_PLAYGROUND_BUNDLE_IDENTIFIER)
        set_target_properties(Playground PROPERTIES
            XCODE_ATTRIBUTE_PRODUCT_BUNDLE_IDENTIFIER "${BABYLON_NATIVE_PLAYGROUND_BUNDLE_IDENTIFIER}"
            MACOSX_BUNDLE_GUI_IDENTIFIER "${BABYLON_NATIVE_PLAYGROUND_BUNDLE_IDENTIFIER}")
    endif()
    set_property(TARGET Playground PROPERTY XCODE_ATTRIBUTE_CODE_SIGNING_ALLOWED YES)
endif()

if(WINDOWS_STORE)
    set_property(SOURCE ${SCRIPTS} ${BABYLON_SCRIPTS} ${DEPENDENCIES} PROPERTY VS_DEPLOYMENT_CONTENT 1)
    set_property(SOURCE ${SCRIPTS} ${BABYLON_SCRIPTS} ${DEPENDENCIES} PROPERTY VS_DEPLOYMENT_LOCATION "Scripts")
        set_property(SOURCE ${REFERENCE_IMAGES} PROPERTY VS_DEPLOYMENT_LOCATION "ReferenceImages")
else()
    foreach(SCRIPT ${SCRIPTS} ${BABYLON_SCRIPTS} ${DEPENDENCIES})
        get_filename_component(SCRIPT_NAME "${SCRIPT}" NAME)
        add_custom_command(
            OUTPUT "${CMAKE_CFG_INTDIR}/Scripts/${SCRIPT_NAME}"
            COMMAND "${CMAKE_COMMAND}" -E copy "${CMAKE_CURRENT_SOURCE_DIR}/${SCRIPT}" "${CMAKE_CURRENT_BINARY_DIR}/${CMAKE_CFG_INTDIR}/Scripts/${SCRIPT_NAME}"
            COMMENT "Copying ${SCRIPT_NAME}"
            MAIN_DEPENDENCY "${CMAKE_CURRENT_SOURCE_DIR}/${SCRIPT}")
    endforeach()
    foreach(IMAGE ${REFERENCE_IMAGES})
        get_filename_component(IMAGE_NAME "${IMAGE}" NAME)
        add_custom_command(
            OUTPUT "${CMAKE_CFG_INTDIR}/ReferenceImages/${IMAGE_NAME}"
            COMMAND "${CMAKE_COMMAND}" -E copy "${CMAKE_CURRENT_SOURCE_DIR}/${IMAGE}" "${CMAKE_CURRENT_BINARY_DIR}/${CMAKE_CFG_INTDIR}/ReferenceImages/${IMAGE_NAME}"
            COMMENT "Copying ${IMAGE_NAME}"
            MAIN_DEPENDENCY "${CMAKE_CURRENT_SOURCE_DIR}/${IMAGE}")
    endforeach()
endif()

set_property(TARGET Playground PROPERTY FOLDER Apps)
source_group(TREE ${CMAKE_CURRENT_SOURCE_DIR}/../node_modules PREFIX Scripts FILES ${BABYLON_SCRIPTS})
source_group(TREE ${CMAKE_CURRENT_SOURCE_DIR}/../Dependencies PREFIX Scripts FILES ${DEPENDENCIES})
source_group(TREE ${CMAKE_CURRENT_SOURCE_DIR} FILES ${REFERENCE_IMAGES})
source_group(TREE ${CMAKE_CURRENT_SOURCE_DIR} FILES ${SCRIPTS})
source_group(TREE ${CMAKE_CURRENT_SOURCE_DIR} FILES ${SOURCES})
set_property(DIRECTORY ${CMAKE_SOURCE_DIR} PROPERTY VS_STARTUP_PROJECT Playground)

if(APPLE AND TARGET BabylonBundleVerified)
    if(CMAKE_GENERATOR STREQUAL "Xcode")
        set(BABYLON_NATIVE_PACKAGED_SCRIPTS "--xcode-resources")
    elseif(IOS OR VISIONOS)
        set(BABYLON_NATIVE_PACKAGED_SCRIPTS "$<TARGET_BUNDLE_DIR:Playground>/Scripts")
    else()
        set(BABYLON_NATIVE_PACKAGED_SCRIPTS "$<TARGET_BUNDLE_DIR:Playground>/Contents/Resources/Scripts")
    endif()
    add_custom_command(TARGET Playground POST_BUILD
        COMMAND "${BABYLON_NATIVE_BUNDLE_NODE_EXECUTABLE}"
            "${CMAKE_CURRENT_SOURCE_DIR}/../scripts/verifyBabylonBundle.mjs"
            "${BABYLON_NATIVE_PACKAGED_SCRIPTS}"
            "${BABYLON_NATIVE_BABYLON_BUNDLE_VARIANT}" --packaged
        VERBATIM)
endif()
