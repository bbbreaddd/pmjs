cmake_minimum_required(VERSION 3.20)
if(POLICY CMP0135)
  cmake_policy(SET CMP0135 NEW)
endif()
project(pmjs_native_runtime LANGUAGES C CXX)

set(CMAKE_C_STANDARD 11)
set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)
set(PMJS_DEPENDENCY_PREFIX "" CACHE PATH "Prefix containing target runtime dependencies")
set(PMJS_DEPENDENCY_LOCK "" CACHE FILEPATH "CMake file with exact target pkg-config versions")
set(PMJS_PKG_CONFIG_DIRS "" CACHE STRING "Explicit target pkg-config directories, separated by semicolons")
option(BUILD_TESTING "Configure native and JavaScript tests" OFF)
option(PMJS_OFFLINE "Require prepared third-party inputs without downloads" OFF)
message(STATUS "PMJS compiler: ${CMAKE_CXX_COMPILER} (${CMAKE_CXX_COMPILER_ID} ${CMAKE_CXX_COMPILER_VERSION})")
message(STATUS "PMJS target: ${CMAKE_SYSTEM_NAME}/${CMAKE_SYSTEM_PROCESSOR}; cross=${CMAKE_CROSSCOMPILING}; sysroot=${CMAKE_SYSROOT}")
message(STATUS "PMJS dependencies: prefix=${PMJS_DEPENDENCY_PREFIX}; lock=${PMJS_DEPENDENCY_LOCK}")
find_path(PMJS_NODE_API_HEADERS NAMES node_api.h PATH_SUFFIXES node nodejs/src)
if(NOT PMJS_NODE_API_HEADERS OR NOT EXISTS "${PMJS_NODE_API_HEADERS}/node_api.h")
  message(FATAL_ERROR "Set PMJS_NODE_API_HEADERS to the selected Node SDK's include/node directory (Node-API 8 or newer)")
endif()
message(STATUS "PMJS Node-API headers: ${PMJS_NODE_API_HEADERS}; addon ABI=8")

if(PMJS_DEPENDENCY_PREFIX AND NOT PMJS_DEPENDENCY_LOCK)
  message(FATAL_ERROR "PMJS_DEPENDENCY_PREFIX requires PMJS_DEPENDENCY_LOCK")
endif()

if(PMJS_LINUX_ARM64_BUILD)
  find_package(Python3 REQUIRED COMPONENTS Interpreter)
  foreach(component IN ITEMS sdk node)
    if(component STREQUAL "sdk")
      set(verify_args --sdk "${PMJS_SDK_ROOT}")
    else()
      set(verify_args --output "${PMJS_NODE_ROOT}")
    endif()
    execute_process(COMMAND "${Python3_EXECUTABLE}"
      "${CMAKE_CURRENT_SOURCE_DIR}/tools/linux-arm64/prepare-${component}.py" ${verify_args} --verify
      RESULT_VARIABLE verify_status ERROR_VARIABLE verify_error)
    if(NOT verify_status EQUAL 0)
      message(FATAL_ERROR "Target ${component} verification failed: ${verify_error}")
    endif()
  endforeach()
endif()
find_package(PkgConfig REQUIRED)
if(PMJS_DEPENDENCY_PREFIX)
  if(NOT IS_DIRECTORY "${PMJS_DEPENDENCY_PREFIX}")
    message(FATAL_ERROR "PMJS_DEPENDENCY_PREFIX does not exist: ${PMJS_DEPENDENCY_PREFIX}")
  endif()
  set(ENV{PKG_CONFIG_PATH} "")
  if(NOT PMJS_PKG_CONFIG_DIRS)
    set(PMJS_PKG_CONFIG_DIRS "${PMJS_DEPENDENCY_PREFIX}/lib/pkgconfig;${PMJS_DEPENDENCY_PREFIX}/share/pkgconfig")
  endif()
  list(JOIN PMJS_PKG_CONFIG_DIRS ":" pmjs_pkg_config_libdir)
  set(ENV{PKG_CONFIG_LIBDIR} "${pmjs_pkg_config_libdir}")
endif()
message(STATUS "PMJS pkg-config: ${PKG_CONFIG_EXECUTABLE}; directories=$ENV{PKG_CONFIG_LIBDIR}")
pkg_check_modules(SDL2 REQUIRED IMPORTED_TARGET sdl2)
pkg_check_modules(EGL REQUIRED IMPORTED_TARGET egl)
pkg_check_modules(GLES REQUIRED IMPORTED_TARGET glesv2)
pkg_check_modules(PNG REQUIRED IMPORTED_TARGET libpng)
pkg_check_modules(WEBP REQUIRED IMPORTED_TARGET libwebp)
pkg_check_modules(ZLIB REQUIRED IMPORTED_TARGET zlib)
pkg_check_modules(JPEG REQUIRED IMPORTED_TARGET libjpeg)
pkg_check_modules(FREETYPE REQUIRED IMPORTED_TARGET freetype2)
pkg_check_modules(HARFBUZZ REQUIRED IMPORTED_TARGET harfbuzz)
pkg_check_modules(AVFORMAT REQUIRED IMPORTED_TARGET libavformat)
pkg_check_modules(AVCODEC REQUIRED IMPORTED_TARGET libavcodec)
pkg_check_modules(AVUTIL REQUIRED IMPORTED_TARGET libavutil)
pkg_check_modules(SWRESAMPLE REQUIRED IMPORTED_TARGET libswresample)
pkg_check_modules(SWSCALE REQUIRED IMPORTED_TARGET libswscale)

if(PMJS_DEPENDENCY_LOCK)
  if(NOT EXISTS "${PMJS_DEPENDENCY_LOCK}")
    message(FATAL_ERROR "PMJS_DEPENDENCY_LOCK does not exist: ${PMJS_DEPENDENCY_LOCK}")
  endif()
  include("${PMJS_DEPENDENCY_LOCK}")
  foreach(dependency IN ITEMS SDL2 EGL GLES PNG WEBP ZLIB JPEG FREETYPE HARFBUZZ AVFORMAT AVCODEC AVUTIL SWRESAMPLE SWSCALE)
    set(lockVariable "PMJS_LOCK_${dependency}")
    if(NOT DEFINED ${lockVariable} OR NOT "${${lockVariable}}" STREQUAL "${${dependency}_VERSION}")
      message(FATAL_ERROR "${dependency} pkg-config version ${${dependency}_VERSION} does not match ${lockVariable}=${${lockVariable}}")
    endif()
  endforeach()
endif()
if(PMJS_LINUX_ARM64_BUILD)
  foreach(dependency IN ITEMS SDL2 EGL GLES PNG WEBP ZLIB JPEG FREETYPE HARFBUZZ AVFORMAT AVCODEC AVUTIL SWRESAMPLE SWSCALE)
    foreach(input IN LISTS ${dependency}_INCLUDE_DIRS ${dependency}_LIBRARY_DIRS ${dependency}_LINK_LIBRARIES)
      if(IS_ABSOLUTE "${input}")
        file(REAL_PATH "${input}" resolved_input)
        string(FIND "${resolved_input}" "${PMJS_SDK_ROOT}/" input_prefix)
        if(NOT input_prefix EQUAL 0)
          message(FATAL_ERROR "${dependency} resolved outside the target SDK: ${input}")
        endif()
      endif()
    endforeach()
  endforeach()
endif()

message(STATUS "PMJS dependency versions: SDL2=${SDL2_VERSION} EGL=${EGL_VERSION} GLES=${GLES_VERSION} PNG=${PNG_VERSION} WEBP=${WEBP_VERSION} JPEG=${JPEG_VERSION} FREETYPE=${FREETYPE_VERSION} HARFBUZZ=${HARFBUZZ_VERSION} AVFORMAT=${AVFORMAT_VERSION} AVCODEC=${AVCODEC_VERSION} AVUTIL=${AVUTIL_VERSION} SWRESAMPLE=${SWRESAMPLE_VERSION} SWSCALE=${SWSCALE_VERSION}")

set(PMJS_PLATFORM_LIBS PkgConfig::SDL2 PkgConfig::EGL PkgConfig::GLES ${CMAKE_DL_LIBS})
set(PMJS_MEDIA_LIBS PkgConfig::AVFORMAT PkgConfig::AVCODEC PkgConfig::AVUTIL PkgConfig::SWRESAMPLE PkgConfig::SWSCALE)
include(cmake/Effekseer.cmake)
include(cmake/Skia65.cmake)
include(cmake/Lz4.cmake)
include(cmake/Astcenc.cmake)
set(PMJS_RUNTIME_SOURCES
  src/runtime_core.cpp
  src/platform/platform.cpp
  src/platform/dialog.cpp
  src/graphics/renderer_core.cpp
  src/graphics/renderer_tile_windows.cpp
  src/graphics/renderer_draw.cpp
  src/graphics/renderer_custom_filters.cpp
  src/graphics/program_binary_cache.cpp
  src/graphics/renderer_programs.cpp
  src/graphics/renderer_scene.cpp
  src/graphics/resources.cpp
  src/graphics/rgba.cpp
  src/assets/png_recovery.cpp
  src/assets/psd_decoder.cpp
  src/graphics/resources_tiles.cpp
  $<TARGET_OBJECTS:pmjs_asset_processor_objects>
  $<TARGET_OBJECTS:pmjs_prepared_page_objects>
  src/assets/tile_assets.cpp
  src/canvas/canvas.cpp
  src/canvas/canvas_composite.cpp
  src/canvas/canvas_paint.cpp
  src/canvas/text_backend.cpp
  src/canvas/text_layout.cpp
  $<TARGET_OBJECTS:pmjs_vfs_objects>
  src/media/media_decoder.cpp
  src/media/encrypted_audio_file.cpp
  src/media/media_service.cpp
  src/effects/effects.cpp)

option(PMJS_ENABLE_WERROR "Treat compiler warnings as errors" OFF)
option(PMJS_ENABLE_SANITIZERS "Build with AddressSanitizer and UndefinedBehaviorSanitizer" OFF)

set(PMJS_BASE_COMPILE_OPTIONS -Wall -Wextra -Wpedantic -Wshadow)
if(PMJS_ENABLE_WERROR)
  list(APPEND PMJS_BASE_COMPILE_OPTIONS -Werror)
endif()

add_library(pmjs_vfs_objects OBJECT
  src/platform/vfs.cpp
  src/platform/file_identity.cpp)
add_library(pmjs_prepared_page_objects OBJECT src/core/sha256.cpp src/assets/prepared_page.cpp src/assets/image_storage.cpp src/assets/texture_artifact.cpp)
add_library(pmjs_asset_processor_objects OBJECT
  src/assets/asset_processor.cpp
  src/assets/astc_encoder.cpp)

foreach(PMJS_OBJECT_TARGET pmjs_vfs_objects pmjs_prepared_page_objects pmjs_asset_processor_objects)
  target_include_directories(${PMJS_OBJECT_TARGET} PRIVATE src)
  target_compile_options(${PMJS_OBJECT_TARGET} PRIVATE ${PMJS_BASE_COMPILE_OPTIONS})
endforeach()
target_link_libraries(pmjs_vfs_objects PRIVATE PkgConfig::AVUTIL)
target_link_libraries(pmjs_prepared_page_objects PRIVATE pmjs_lz4 PkgConfig::ZLIB PkgConfig::AVUTIL)
target_link_libraries(pmjs_asset_processor_objects PRIVATE PkgConfig::PNG PkgConfig::ZLIB pmjs_lz4 pmjs_astcenc)

file(READ "${CMAKE_CURRENT_SOURCE_DIR}/js/pmjs-web/fallback-font.js" PMJS_FALLBACK_FONT_SOURCE)
set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS
  "${CMAKE_CURRENT_SOURCE_DIR}/js/pmjs-web/fallback-font.js")
string(REGEX MATCH "var glyphs = \\[([^;]+)\\];" PMJS_FALLBACK_GLYPH_MATCH "${PMJS_FALLBACK_FONT_SOURCE}")
if(NOT PMJS_FALLBACK_GLYPH_MATCH)
  message(FATAL_ERROR "Fallback font glyph table is missing")
endif()
string(REPLACE "[" "{" PMJS_FALLBACK_GLYPHS "${CMAKE_MATCH_1}")
string(REPLACE "]" "}" PMJS_FALLBACK_GLYPHS "${PMJS_FALLBACK_GLYPHS}")
configure_file(src/fallback_font.hpp.in generated/fallback_font.hpp @ONLY)

add_library(pmjs_runtime STATIC ${PMJS_RUNTIME_SOURCES})
target_include_directories(pmjs_runtime PUBLIC src PRIVATE "${CMAKE_CURRENT_BINARY_DIR}/generated")
target_compile_options(pmjs_runtime PRIVATE ${PMJS_BASE_COMPILE_OPTIONS})
target_link_libraries(pmjs_runtime PUBLIC ${PMJS_PLATFORM_LIBS} PkgConfig::PNG PkgConfig::WEBP PkgConfig::ZLIB pmjs_lz4 pmjs_astcenc
  PkgConfig::JPEG PkgConfig::FREETYPE PkgConfig::HARFBUZZ ${PMJS_MEDIA_LIBS} EffekseerRendererGL m dl pthread)
if(PMJS_ENABLE_SKIA65)
  target_compile_definitions(pmjs_runtime PRIVATE PMJS_HAS_SKIA65)
  target_compile_definitions(pmjs_asset_processor_objects PRIVATE PMJS_HAS_SKIA65)
  target_link_libraries(pmjs_asset_processor_objects PRIVATE pmjs_skia65)
  target_link_libraries(pmjs_runtime PRIVATE pmjs_skia65)
endif()

add_library(pmjs_native MODULE
  src/node/node_addon.cpp
  src/node/node_addon_compression.cpp
  src/node/node_addon_canvas.cpp
  src/node/node_addon_dialog.cpp
  src/node/node_addon_common.cpp
  src/node/node_addon_effects.cpp
  src/node/node_addon_graphics.cpp
  src/node/node_addon_media.cpp
  src/node/node_addon_video.cpp
  src/node/node_addon_platform.cpp
  src/node/node_addon_resources.cpp
  src/node/node_addon_assets.cpp
  src/node/node_addon_runtime.cpp)
file(READ "${CMAKE_CURRENT_SOURCE_DIR}/third_party/effekseer.LICENSE" PMJS_EFFECTS_LICENSE)
set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS
  "${CMAKE_CURRENT_SOURCE_DIR}/third_party/effekseer.LICENSE")
configure_file(src/effects/effects_license.hpp.in generated/effects_license.hpp @ONLY)
if(PMJS_ENABLE_SKIA65)
  target_compile_definitions(pmjs_native PRIVATE PMJS_HAS_SKIA65)
endif()
target_include_directories(pmjs_native PRIVATE "${CMAKE_CURRENT_BINARY_DIR}/generated")
target_include_directories(pmjs_native PRIVATE src)
target_include_directories(pmjs_native SYSTEM PRIVATE "${PMJS_NODE_API_HEADERS}")
target_compile_definitions(pmjs_native PRIVATE NODE_GYP_MODULE_NAME=pmjs_native NAPI_VERSION=8)
target_compile_options(pmjs_native PRIVATE ${PMJS_BASE_COMPILE_OPTIONS})
target_link_libraries(pmjs_native PRIVATE pmjs_runtime)
set_target_properties(pmjs_native PROPERTIES PREFIX "" SUFFIX ".node")
set_target_properties(pmjs_native PROPERTIES INSTALL_RPATH "$ORIGIN" INSTALL_RPATH_USE_LINK_PATH FALSE)

if(PMJS_ENABLE_SANITIZERS)
  set(PMJS_SANITIZER_FLAGS -fsanitize=address,undefined -fno-omit-frame-pointer)
  target_compile_options(pmjs_runtime PRIVATE ${PMJS_SANITIZER_FLAGS})
  foreach(PMJS_OBJECT_TARGET pmjs_vfs_objects pmjs_prepared_page_objects pmjs_asset_processor_objects)
    target_compile_options(${PMJS_OBJECT_TARGET} PRIVATE ${PMJS_SANITIZER_FLAGS})
  endforeach()
  target_link_options(pmjs_runtime PUBLIC ${PMJS_SANITIZER_FLAGS})
  target_compile_options(pmjs_native PRIVATE ${PMJS_SANITIZER_FLAGS})
  target_link_options(pmjs_native PUBLIC ${PMJS_SANITIZER_FLAGS})
endif()

include(CTest)
if(BUILD_TESTING)
  add_executable(pmjs-rgba-test test/rgba.cpp src/graphics/rgba.cpp)
  target_include_directories(pmjs-rgba-test PRIVATE src)
  target_compile_options(pmjs-rgba-test PRIVATE -Wall -Wextra -Wpedantic)
  add_test(NAME native-rgba COMMAND pmjs-rgba-test)
  add_executable(pmjs-sha256-test test/sha256.cpp src/core/sha256.cpp)
  target_include_directories(pmjs-sha256-test PRIVATE src)
  target_link_libraries(pmjs-sha256-test PRIVATE PkgConfig::AVUTIL)
  add_test(NAME native-sha256 COMMAND pmjs-sha256-test)
  find_program(XVFB_RUN xvfb-run REQUIRED)
  find_program(NODE_EXECUTABLE node REQUIRED)
  find_package(Python3 REQUIRED COMPONENTS Interpreter)
  function(pmjs_add_asset_test)
    cmake_parse_arguments(TEST "" "NAME" "COMMAND" ${ARGN})
    add_test(NAME ${TEST_NAME} COMMAND ${TEST_COMMAND})
    set_tests_properties(${TEST_NAME} PROPERTIES FIXTURES_REQUIRED pmjs_assets)
  endfunction()

  add_test(NAME build-sdk-cache COMMAND "${Python3_EXECUTABLE}" "${CMAKE_CURRENT_SOURCE_DIR}/test/sdk-cache.py")
  add_test(NAME build-node-sdk COMMAND "${Python3_EXECUTABLE}" "${CMAKE_CURRENT_SOURCE_DIR}/test/node-sdk.py")
  add_test(NAME build-arm64-abi COMMAND "${Python3_EXECUTABLE}" "${CMAKE_CURRENT_SOURCE_DIR}/test/arm64-abi.py")
  add_test(NAME build-provenance COMMAND "${Python3_EXECUTABLE}" "${CMAKE_CURRENT_SOURCE_DIR}/test/build-provenance.py")

  foreach(PMJS_NATIVE_JS_TEST yanfly-core-text srd-shaking-text)
    add_test(NAME native-${PMJS_NATIVE_JS_TEST} COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE} --test --test-name-pattern=^native
      "${CMAKE_CURRENT_SOURCE_DIR}/test/${PMJS_NATIVE_JS_TEST}.test.cjs")
    set_tests_properties(native-${PMJS_NATIVE_JS_TEST} PROPERTIES
      ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy;PMJS_NATIVE_ADDON=$<TARGET_FILE:pmjs_native>")
  endforeach()

  function(pmjs_add_cpp_test TARGET TEST_NAME)
    add_executable(${TARGET} ${ARGN})
    target_include_directories(${TARGET} PRIVATE src)
    target_compile_options(${TARGET} PRIVATE -Wall -Wextra -Wpedantic)
    add_test(NAME ${TEST_NAME} COMMAND $<TARGET_FILE:${TARGET}>)
  endfunction()

  pmjs_add_cpp_test(pmjs-vfs-test native-vfs test/vfs.cpp $<TARGET_OBJECTS:pmjs_vfs_objects>)
  pmjs_add_cpp_test(pmjs-log-test native-log test/log.cpp)
  target_link_libraries(pmjs-log-test PRIVATE pthread)
  target_link_libraries(pmjs-vfs-test PRIVATE PkgConfig::AVUTIL)
  pmjs_add_cpp_test(pmjs-asset-processor-test native-asset-processor test/asset-processor.cpp
    $<TARGET_OBJECTS:pmjs_asset_processor_objects> $<TARGET_OBJECTS:pmjs_prepared_page_objects>)
  pmjs_add_cpp_test(pmjs-prepared-page-test native-prepared-page test/prepared-page.cpp
    $<TARGET_OBJECTS:pmjs_prepared_page_objects>)
  target_link_libraries(pmjs-prepared-page-test PRIVATE pmjs_lz4 PkgConfig::ZLIB PkgConfig::AVUTIL)
  if(CMAKE_SYSTEM_NAME STREQUAL "Linux" AND CMAKE_SYSTEM_PROCESSOR STREQUAL "aarch64")
    pmjs_add_cpp_test(pmjs-prepared-page-no-sha2-test native-prepared-page-no-sha2
      test/prepared-page.cpp test/helpers/without-arm-sha2.cpp $<TARGET_OBJECTS:pmjs_prepared_page_objects>)
    target_link_libraries(pmjs-prepared-page-no-sha2-test PRIVATE pmjs_lz4 PkgConfig::ZLIB PkgConfig::AVUTIL ${CMAKE_DL_LIBS})
  endif()
  target_link_libraries(pmjs-asset-processor-test PRIVATE PkgConfig::PNG PkgConfig::ZLIB PkgConfig::AVUTIL pmjs_lz4 pmjs_astcenc pthread)
  if(PMJS_ENABLE_SKIA65)
    target_compile_definitions(pmjs-asset-processor-test PRIVATE PMJS_HAS_SKIA65)
    target_link_libraries(pmjs-asset-processor-test PRIVATE pmjs_skia65)
  endif()
  pmjs_add_cpp_test(pmjs-tile-assets-test native-tile-assets test/tile-assets.cpp)
  target_link_libraries(pmjs-tile-assets-test PRIVATE pmjs_runtime)
  add_test(NAME node-prepared-tiles COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-prepared-tiles.cjs" $<TARGET_FILE:pmjs_native>)
  add_test(NAME node-prepared-tiles-diagnostics-off COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-prepared-tiles.cjs" $<TARGET_FILE:pmjs_native> --diagnostics-off)
  set_tests_properties(node-prepared-tiles node-prepared-tiles-diagnostics-off PROPERTIES ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")
  add_executable(pmjs-derived-images-test test/derived-images.cpp)
  target_link_libraries(pmjs-derived-images-test PRIVATE pmjs_runtime)
  add_test(NAME native-derived-images COMMAND ${XVFB_RUN} -a $<TARGET_FILE:pmjs-derived-images-test>)
  set_tests_properties(native-derived-images PROPERTIES ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")
  add_executable(pmjs-shared-prepared-pages-test test/shared-prepared-pages.cpp)
  target_link_libraries(pmjs-shared-prepared-pages-test PRIVATE pmjs_runtime)
  add_test(NAME native-shared-prepared-pages COMMAND ${XVFB_RUN} -a $<TARGET_FILE:pmjs-shared-prepared-pages-test>)
  set_tests_properties(native-shared-prepared-pages PROPERTIES ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")
  add_test(NAME node-shared-prepared-pages COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-shared-prepared-pages.cjs" $<TARGET_FILE:pmjs_native>)
  set_tests_properties(node-shared-prepared-pages PROPERTIES ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")
  add_test(NAME node-packed-cache COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-packed-cache.cjs" $<TARGET_FILE:pmjs_native>)
  set_tests_properties(node-packed-cache PROPERTIES
    ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")
  add_executable(pmjs-astc-images-test test/astc-images.cpp)
  target_link_libraries(pmjs-astc-images-test PRIVATE pmjs_runtime)
  pmjs_add_asset_test(NAME native-astc-images COMMAND ${XVFB_RUN} -a $<TARGET_FILE:pmjs-astc-images-test> "${CMAKE_CURRENT_BINARY_DIR}/test-assets")
  set_tests_properties(native-astc-images PROPERTIES FIXTURES_REQUIRED pmjs_assets ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")
  pmjs_add_asset_test(NAME native-astc-fallback COMMAND ${XVFB_RUN} -a $<TARGET_FILE:pmjs-astc-images-test> "${CMAKE_CURRENT_BINARY_DIR}/test-assets" --unsupported)
  set_tests_properties(native-astc-fallback PROPERTIES FIXTURES_REQUIRED pmjs_assets ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy;MESA_GLES_VERSION_OVERRIDE=3.0;MESA_EXTENSION_OVERRIDE=-GL_KHR_texture_compression_astc_ldr -GL_KHR_texture_compression_astc_hdr")
  add_executable(pmjs-grayscale-images-test test/grayscale-images.cpp)
  target_compile_options(pmjs-grayscale-images-test PRIVATE -Wall -Wextra -Wpedantic)
  target_link_libraries(pmjs-grayscale-images-test PRIVATE pmjs_runtime)
  add_test(NAME native-grayscale-images COMMAND ${XVFB_RUN} -a $<TARGET_FILE:pmjs-grayscale-images-test>)
  set_tests_properties(native-grayscale-images PROPERTIES ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")
  add_test(NAME native-grayscale-images-four-textures COMMAND ${XVFB_RUN} -a $<TARGET_FILE:pmjs-grayscale-images-test>)
  set_tests_properties(native-grayscale-images-four-textures PROPERTIES ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy;PMJS_TILE_BATCH_TEXTURES=4")
  add_executable(pmjs-tile-lifetime-test test/tile-lifetime.cpp)
  target_compile_options(pmjs-tile-lifetime-test PRIVATE -Wall -Wextra -Wpedantic)
  target_link_libraries(pmjs-tile-lifetime-test PRIVATE pmjs_runtime)
  add_test(NAME native-tile-lifetime COMMAND ${XVFB_RUN} -a $<TARGET_FILE:pmjs-tile-lifetime-test>)
  set_tests_properties(native-tile-lifetime PROPERTIES ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")
  if(CMAKE_SYSTEM_NAME STREQUAL "Linux")
    add_executable(pmjs-compact-allocation-failure-test test/compact-allocation-failure.cpp)
    target_link_libraries(pmjs-compact-allocation-failure-test PRIVATE pmjs_runtime)
    target_link_options(pmjs-compact-allocation-failure-test PRIVATE
      "-Wl,--wrap=glTexImage2D" "-Wl,--wrap=glGetError")
    add_test(NAME native-compact-allocation-failure COMMAND ${XVFB_RUN} -a $<TARGET_FILE:pmjs-compact-allocation-failure-test>)
    set_tests_properties(native-compact-allocation-failure PROPERTIES ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")
    add_executable(pmjs-tile-allocation-failure-test test/tile-allocation-failure.cpp)
    target_link_libraries(pmjs-tile-allocation-failure-test PRIVATE pmjs_runtime)
    target_link_options(pmjs-tile-allocation-failure-test PRIVATE
      "-Wl,--wrap=glTexImage2D" "-Wl,--wrap=glBufferData" "-Wl,--wrap=glGetError")
    add_test(NAME native-tile-allocation-failure COMMAND ${XVFB_RUN} -a $<TARGET_FILE:pmjs-tile-allocation-failure-test>)
    set_tests_properties(native-tile-allocation-failure PROPERTIES ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")
    add_executable(pmjs-program-binary-cache-test test/program-binary-cache.cpp)
    target_link_libraries(pmjs-program-binary-cache-test PRIVATE pmjs_runtime)
    target_compile_options(pmjs-program-binary-cache-test PRIVATE -UNDEBUG)
    add_test(NAME native-program-binary-cache COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
      "${CMAKE_CURRENT_SOURCE_DIR}/test/node-program-binary-cache.cjs" $<TARGET_FILE:pmjs-program-binary-cache-test>)
    set_tests_properties(native-program-binary-cache PROPERTIES
      ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")
    add_executable(pmjs-renderer-shader-cache-test test/renderer-shader-cache.cpp)
    target_link_libraries(pmjs-renderer-shader-cache-test PRIVATE pmjs_runtime)
    target_compile_options(pmjs-renderer-shader-cache-test PRIVATE -UNDEBUG)
    target_link_options(pmjs-renderer-shader-cache-test PRIVATE
      "-Wl,--wrap=glCreateShader" "-Wl,--wrap=glDeleteShader"
      "-Wl,--wrap=glCompileShader" "-Wl,--wrap=glLinkProgram"
      "-Wl,--wrap=glGetShaderiv" "-Wl,--wrap=glGetProgramiv"
      "-Wl,--wrap=glCreateProgram" "-Wl,--wrap=glDeleteProgram")
    add_test(NAME native-renderer-shader-cache COMMAND ${XVFB_RUN} -a $<TARGET_FILE:pmjs-renderer-shader-cache-test>)
    set_tests_properties(native-renderer-shader-cache PROPERTIES ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")
    add_executable(pmjs-renderer-precision-test test/renderer-precision.cpp)
    target_link_libraries(pmjs-renderer-precision-test PRIVATE pmjs_runtime)
    target_compile_options(pmjs-renderer-precision-test PRIVATE -UNDEBUG)
    target_link_options(pmjs-renderer-precision-test PRIVATE "-Wl,--wrap=glLinkProgram")
    add_test(NAME native-renderer-precision COMMAND ${XVFB_RUN} -a $<TARGET_FILE:pmjs-renderer-precision-test>)
    set_tests_properties(native-renderer-precision PROPERTIES ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")
    add_executable(pmjs-renderer-video-coverage-test test/renderer-video-coverage.cpp)
    target_link_libraries(pmjs-renderer-video-coverage-test PRIVATE pmjs_runtime)
    target_compile_options(pmjs-renderer-video-coverage-test PRIVATE -UNDEBUG)
    add_test(NAME native-renderer-video-coverage COMMAND ${XVFB_RUN} -a $<TARGET_FILE:pmjs-renderer-video-coverage-test>)
    set_tests_properties(native-renderer-video-coverage PROPERTIES ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy;PMJS_GRAPHICS_DIAGNOSTICS=1")
    add_executable(pmjs-renderer-opaque-blend-test test/renderer-opaque-blend.cpp)
    target_link_libraries(pmjs-renderer-opaque-blend-test PRIVATE pmjs_runtime)
    target_compile_options(pmjs-renderer-opaque-blend-test PRIVATE -UNDEBUG)
    target_link_options(pmjs-renderer-opaque-blend-test PRIVATE "-Wl,--wrap=glDrawArrays")
    add_test(NAME native-renderer-opaque-blend COMMAND ${XVFB_RUN} -a $<TARGET_FILE:pmjs-renderer-opaque-blend-test>)
    set_tests_properties(native-renderer-opaque-blend PROPERTIES ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")
    add_executable(pmjs-renderer-duplicate-sprites-test test/renderer-duplicate-sprites.cpp)
    target_link_libraries(pmjs-renderer-duplicate-sprites-test PRIVATE pmjs_runtime)
    target_compile_options(pmjs-renderer-duplicate-sprites-test PRIVATE -UNDEBUG)
    target_link_options(pmjs-renderer-duplicate-sprites-test PRIVATE "-Wl,--wrap=glReadPixels")
    add_test(NAME native-renderer-duplicate-sprites COMMAND ${XVFB_RUN} -a $<TARGET_FILE:pmjs-renderer-duplicate-sprites-test>)
    set_tests_properties(native-renderer-duplicate-sprites PROPERTIES ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy;PMJS_GRAPHICS_DIAGNOSTICS=1")
  endif()
  if(PMJS_ENABLE_SKIA65)
    pmjs_add_cpp_test(pmjs-text-backend-default-test native-text-backend-default test/text-backend-default.cpp)
    target_link_libraries(pmjs-text-backend-default-test PRIVATE pmjs_runtime)
    target_compile_definitions(pmjs-text-backend-default-test PRIVATE
      PMJS_TEST_FONT="${CMAKE_CURRENT_SOURCE_DIR}/test/assets/text-shaping.ttf")
  endif()
  add_executable(pmjs-text-backend-unavailable-test test/text-backend-unavailable.cpp src/canvas/text_backend.cpp)
  target_include_directories(pmjs-text-backend-unavailable-test PRIVATE src)
  add_test(NAME native-text-backend-unavailable COMMAND pmjs-text-backend-unavailable-test)
  add_test(NAME node-writable-filesystem COMMAND ${XVFB_RUN} -a ${CMAKE_COMMAND} -E env
    SDL_AUDIODRIVER=dummy LIBGL_ALWAYS_SOFTWARE=1
    PMJS_NATIVE_ADDON=$<TARGET_FILE:pmjs_native>
    ${NODE_EXECUTABLE} --test ${CMAKE_CURRENT_SOURCE_DIR}/test/node-writable-filesystem.cjs)
  add_test(NAME node-async-loading COMMAND ${XVFB_RUN} -a ${CMAKE_COMMAND} -E env
    SDL_AUDIODRIVER=dummy LIBGL_ALWAYS_SOFTWARE=1
    PMJS_NATIVE_ADDON=$<TARGET_FILE:pmjs_native>
    ${NODE_EXECUTABLE} --expose-gc --test ${CMAKE_CURRENT_SOURCE_DIR}/test/node-async-loading.cjs)
  pmjs_add_cpp_test(pmjs-checked-bounds-test native-checked-bounds test/checked-bounds.cpp)
  add_test(NAME node-image-recovery COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-image-recovery.cjs" $<TARGET_FILE:pmjs_native>)
  set_tests_properties(node-image-recovery PROPERTIES ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")
  add_test(NAME node-encrypted-images COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-encrypted-images.cjs" $<TARGET_FILE:pmjs_native>)
  set_tests_properties(node-encrypted-images PROPERTIES ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")
  pmjs_add_cpp_test(pmjs-filter-precision-test native-filter-precision test/filter-precision.cpp)
  add_executable(pmjs-renderer-clear-test test/renderer-clear.cpp)
  target_link_libraries(pmjs-renderer-clear-test PRIVATE pmjs_runtime)
  target_compile_options(pmjs-renderer-clear-test PRIVATE -UNDEBUG)
  add_test(NAME native-renderer-clear COMMAND ${XVFB_RUN} -a $<TARGET_FILE:pmjs-renderer-clear-test>)
  set_tests_properties(native-renderer-clear PROPERTIES ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1")
  pmjs_add_cpp_test(pmjs-media-mix-test native-audio-mix-unit test/media-mix.cpp)
  pmjs_add_cpp_test(pmjs-stream-pcm-buffer-test native-stream-pcm-buffer test/stream-pcm-buffer.cpp)
  target_link_options(pmjs-stream-pcm-buffer-test PRIVATE "-Wl,--wrap=_Znwm")
  add_executable(pmjs-audio-streaming-test test/audio-streaming.cpp)
  target_include_directories(pmjs-audio-streaming-test PRIVATE src)
  target_link_libraries(pmjs-audio-streaming-test PRIVATE pmjs_runtime)
  target_compile_options(pmjs-audio-streaming-test PRIVATE -Wall -Wextra -Wpedantic)
  target_link_options(pmjs-audio-streaming-test PRIVATE
    "-Wl,--wrap=SDL_OpenAudioDevice" "-Wl,--wrap=SDL_PauseAudioDevice" "-Wl,--wrap=SDL_CloseAudioDevice"
    "-Wl,--wrap=av_read_frame" "-Wl,--wrap=_Znwm" "-Wl,--wrap=_ZdlPv" "-Wl,--wrap=_ZdlPvm")
  add_test(NAME native-audio-streaming COMMAND pmjs-audio-streaming-test)
  set_tests_properties(native-audio-streaming PROPERTIES TIMEOUT 30)
  target_compile_definitions(pmjs-media-mix-test PRIVATE
    PMJS_EFFECT_AUDIO_REFERENCE="${CMAKE_CURRENT_SOURCE_DIR}/test/assets/reference/mz-effects/audio.tsv"
    PMJS_MZ_AUDIO_REFERENCE="${CMAKE_CURRENT_SOURCE_DIR}/test/assets/reference/mz-pan.tsv"
    PMJS_GAIN_AUDIO_REFERENCE="${CMAKE_CURRENT_SOURCE_DIR}/test/assets/reference/gain-automation.tsv")
  add_executable(pmjs-image-capabilities-test test/image-capabilities.cpp)
  target_include_directories(pmjs-image-capabilities-test PRIVATE src)
  target_compile_options(pmjs-image-capabilities-test PRIVATE -Wall -Wextra -Wpedantic)
  target_link_libraries(pmjs-image-capabilities-test PRIVATE pmjs_runtime)
  target_link_options(pmjs-image-capabilities-test PRIVATE "-Wl,--wrap=glReadPixels")
  add_test(NAME native-image-capabilities COMMAND ${XVFB_RUN} -a $<TARGET_FILE:pmjs-image-capabilities-test>)
  add_executable(pmjs-audio-assets-test test/audio-assets.cpp)
  target_include_directories(pmjs-audio-assets-test PRIVATE src)
  target_link_libraries(pmjs-audio-assets-test PRIVATE pmjs_runtime)
  target_compile_options(pmjs-audio-assets-test PRIVATE -Wall -Wextra -Wpedantic)
  add_test(NAME native-audio-assets COMMAND pmjs-audio-assets-test)
  add_executable(pmjs-effects-gl-state-test test/effects-gl-state.cpp)
  target_include_directories(pmjs-effects-gl-state-test PRIVATE src)
  target_compile_options(pmjs-effects-gl-state-test PRIVATE -Wall -Wextra -Wpedantic)
  target_link_libraries(pmjs-effects-gl-state-test PRIVATE pmjs_runtime Effekseer)
  pmjs_add_asset_test(NAME native-effects-gl-state COMMAND ${XVFB_RUN} -a $<TARGET_FILE:pmjs-effects-gl-state-test>
    "${CMAKE_CURRENT_BINARY_DIR}/test-assets" 3)
  set_tests_properties(native-effects-gl-state PROPERTIES
    ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1" RESOURCE_LOCK pmjs_effect_fixtures)
  pmjs_add_asset_test(NAME native-effects-gl-state-es2 COMMAND ${XVFB_RUN} -a $<TARGET_FILE:pmjs-effects-gl-state-test>
    "${CMAKE_CURRENT_BINARY_DIR}/test-assets" 2)
  set_tests_properties(native-effects-gl-state-es2 PROPERTIES
    ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;MESA_GLES_VERSION_OVERRIDE=2.0" RESOURCE_LOCK pmjs_effect_fixtures)
  add_executable(pmjs-video-color-test test/video-color.cpp)
  target_include_directories(pmjs-video-color-test PRIVATE src)
  add_test(NAME native-video-color COMMAND pmjs-video-color-test)
  add_executable(pmjs-media-decoder-test test/media-decoder.cpp)
  add_executable(pmjs-encrypted-audio-test test/encrypted-audio.cpp)
  target_include_directories(pmjs-encrypted-audio-test PRIVATE src)
  target_link_libraries(pmjs-encrypted-audio-test PRIVATE pmjs_runtime)
  target_compile_options(pmjs-encrypted-audio-test PRIVATE -Wall -Wextra -Wpedantic)
  add_test(NAME native-encrypted-audio COMMAND ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/encrypted-audio.cjs" $<TARGET_FILE:pmjs-encrypted-audio-test>)
  target_include_directories(pmjs-media-decoder-test PRIVATE src)
  target_compile_options(pmjs-media-decoder-test PRIVATE -Wall -Wextra -Wpedantic)
  target_link_libraries(pmjs-media-decoder-test PRIVATE pmjs_runtime)
  add_executable(pmjs-video-failure-test test/video-failure.cpp src/node/node_addon_video.cpp)
  target_include_directories(pmjs-video-failure-test PRIVATE src)
  target_compile_options(pmjs-video-failure-test PRIVATE -Wall -Wextra -Wpedantic)
  target_link_options(pmjs-video-failure-test PRIVATE "-Wl,--wrap=sws_scale" "-Wl,--wrap=av_read_frame")
  target_link_libraries(pmjs-video-failure-test PRIVATE pmjs_runtime)
  add_library(pmjs-video-load-fault SHARED test/video-load-fault.cpp)
  target_link_libraries(pmjs-video-load-fault PRIVATE ${CMAKE_DL_LIBS})
  target_compile_options(pmjs-video-load-fault PRIVATE -Wall -Wextra -Wpedantic)
  add_library(pmjs-image-load-fault SHARED test/image-load-fault.cpp)
  target_link_libraries(pmjs-image-load-fault PRIVATE PkgConfig::SDL2 ${CMAKE_DL_LIBS})
  target_compile_options(pmjs-image-load-fault PRIVATE -Wall -Wextra -Wpedantic)
  add_executable(pmjs-image-install-failure-test test/image-install-failure.cpp)
  target_include_directories(pmjs-image-install-failure-test PRIVATE src)
  target_link_libraries(pmjs-image-install-failure-test PRIVATE pmjs_runtime)
  target_link_options(pmjs-image-install-failure-test PRIVATE "-Wl,--wrap=_Znwm")
  pmjs_add_asset_test(NAME native-image-install-failure COMMAND ${XVFB_RUN} -a
    $<TARGET_FILE:pmjs-image-install-failure-test> "${CMAKE_CURRENT_BINARY_DIR}/test-assets")
  set_tests_properties(native-image-install-failure PROPERTIES
    FIXTURES_REQUIRED pmjs_assets ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")
  add_executable(pmjs-audio-failure-test test/audio-failure.cpp)
  target_include_directories(pmjs-audio-failure-test PRIVATE src)
  target_link_libraries(pmjs-audio-failure-test PRIVATE pmjs_runtime)
  target_link_options(pmjs-audio-failure-test PRIVATE "-Wl,--wrap=av_read_frame" "-Wl,--wrap=_Znwm")
  target_compile_options(pmjs-audio-failure-test PRIVATE -Wall -Wextra -Wpedantic)
  add_executable(pmjs-audio-seek-test test/audio-seek.cpp)
  target_include_directories(pmjs-audio-seek-test PRIVATE src)
  target_compile_options(pmjs-audio-seek-test PRIVATE -Wall -Wextra -Wpedantic)
  target_link_libraries(pmjs-audio-seek-test PRIVATE pmjs_runtime)
  add_executable(pmjs-platform-input-test test/platform-input.cpp src/platform/platform.cpp)
  add_executable(pmjs-dialog-modal-test test/dialog-modal.cpp)
  target_include_directories(pmjs-dialog-modal-test PRIVATE src)
  target_compile_options(pmjs-dialog-modal-test PRIVATE -Wall -Wextra -Wpedantic)
  target_link_libraries(pmjs-dialog-modal-test PRIVATE pmjs_runtime)
  add_test(NAME native-dialog-modal COMMAND
    ${XVFB_RUN} -a $<TARGET_FILE:pmjs-dialog-modal-test>)
  set_tests_properties(native-dialog-modal PROPERTIES ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;PMJS_WINDOW_SIZE=816x624")
  target_include_directories(pmjs-platform-input-test PRIVATE src)
  target_compile_options(pmjs-platform-input-test PRIVATE -Wall -Wextra -Wpedantic)
  target_link_libraries(pmjs-platform-input-test PRIVATE ${PMJS_PLATFORM_LIBS})
  add_test(NAME native-input COMMAND
    ${XVFB_RUN} -a $<TARGET_FILE:pmjs-platform-input-test>)
  add_test(NAME native-input-no-exit-hotkey COMMAND
    ${XVFB_RUN} -a $<TARGET_FILE:pmjs-platform-input-test> --no-exit-hotkey)
  set_tests_properties(native-input-no-exit-hotkey PROPERTIES ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1")
  add_test(NAME native-input-exit-back COMMAND
    ${XVFB_RUN} -a $<TARGET_FILE:pmjs-platform-input-test> --exit-back)
  set_tests_properties(native-input-exit-back PROPERTIES ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1")
  set_tests_properties(native-input PROPERTIES ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1")
  file(GLOB PMJS_JS_TESTS CONFIGURE_DEPENDS RELATIVE "${CMAKE_CURRENT_SOURCE_DIR}"
    "${CMAKE_CURRENT_SOURCE_DIR}/test/*.test.cjs")
  list(SORT PMJS_JS_TESTS)
  foreach(PMJS_JS_TEST IN LISTS PMJS_JS_TESTS)
    get_filename_component(PMJS_TEST_NAME "${PMJS_JS_TEST}" NAME_WE)
    add_test(NAME "js-${PMJS_TEST_NAME}" COMMAND ${NODE_EXECUTABLE} --test
      "${CMAKE_CURRENT_SOURCE_DIR}/${PMJS_JS_TEST}")
  endforeach()
  add_custom_target(pmjs-test-fixtures
    COMMAND "${NODE_EXECUTABLE}" "${CMAKE_CURRENT_SOURCE_DIR}/test/prepare-fixtures.cjs"
      "${CMAKE_CURRENT_BINARY_DIR}/test-assets"
    VERBATIM)
  add_test(NAME test-fixtures COMMAND "${NODE_EXECUTABLE}"
    "${CMAKE_CURRENT_SOURCE_DIR}/test/prepare-fixtures.cjs" "${CMAKE_CURRENT_BINARY_DIR}/test-assets")
  set_tests_properties(test-fixtures PROPERTIES FIXTURES_SETUP pmjs_assets LABELS setup)
  pmjs_add_asset_test(NAME native-media-decoder COMMAND pmjs-media-decoder-test
    "${CMAKE_CURRENT_BINARY_DIR}/test-assets/fixture-video.mp4"
    "${CMAKE_CURRENT_BINARY_DIR}/test-assets/empty-packet.ogg")
  pmjs_add_asset_test(NAME native-video-failure COMMAND pmjs-video-failure-test
    "${CMAKE_CURRENT_BINARY_DIR}/test-assets/fixture-video.mp4")
  set_tests_properties(native-video-failure PROPERTIES FIXTURES_REQUIRED pmjs_assets)
  pmjs_add_asset_test(NAME node-video-load-failure COMMAND ${XVFB_RUN} -a "${CMAKE_COMMAND}" -E env
    "LD_PRELOAD=$<TARGET_FILE:pmjs-video-load-fault>" "LIBGL_ALWAYS_SOFTWARE=1" "SDL_AUDIODRIVER=dummy"
    ${NODE_EXECUTABLE} "${CMAKE_CURRENT_SOURCE_DIR}/test/node-video-load-failure.cjs"
    $<TARGET_FILE:pmjs_native> "${CMAKE_CURRENT_BINARY_DIR}/test-assets")
  pmjs_add_asset_test(NAME native-audio-seek COMMAND pmjs-audio-seek-test
    "${CMAKE_CURRENT_BINARY_DIR}/test-assets/short-audio.flac"
    "${CMAKE_CURRENT_BINARY_DIR}/test-assets/delayed-audio.mkv"
    "${CMAKE_CURRENT_BINARY_DIR}/test-assets/gapped-audio.mkv")
  pmjs_add_asset_test(NAME native-audio-failure COMMAND pmjs-audio-failure-test
    "${CMAKE_CURRENT_BINARY_DIR}/test-assets/short-audio.flac")
  set_tests_properties(native-audio-failure PROPERTIES FIXTURES_REQUIRED pmjs_assets TIMEOUT 15)
  pmjs_add_asset_test(NAME node-image-load-failure COMMAND ${XVFB_RUN} -a "${CMAKE_COMMAND}" -E env
    "LD_PRELOAD=$<TARGET_FILE:pmjs-image-load-fault>" "LIBGL_ALWAYS_SOFTWARE=1" "SDL_AUDIODRIVER=dummy"
    ${NODE_EXECUTABLE} "${CMAKE_CURRENT_SOURCE_DIR}/test/node-image-load-failure.cjs"
    $<TARGET_FILE:pmjs_native> "${CMAKE_CURRENT_BINARY_DIR}/test-assets")
  set_tests_properties(node-image-load-failure PROPERTIES TIMEOUT 20)
  pmjs_add_asset_test(NAME node-video-eof COMMAND ${XVFB_RUN} -a "${CMAKE_COMMAND}" -E env
    "LIBGL_ALWAYS_SOFTWARE=1" "SDL_AUDIODRIVER=dummy"
    ${NODE_EXECUTABLE} "${CMAKE_CURRENT_SOURCE_DIR}/test/node-video-eof.cjs"
    $<TARGET_FILE:pmjs_native> "${CMAKE_CURRENT_BINARY_DIR}/test-assets")
  set_tests_properties(node-video-eof PROPERTIES TIMEOUT 10)
  pmjs_add_asset_test(NAME node-video-clock COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-video-clock.cjs"
    $<TARGET_FILE:pmjs_native> "${CMAKE_CURRENT_BINARY_DIR}/test-assets")
  set_tests_properties(node-video-clock PROPERTIES TIMEOUT 10
    ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")
  add_test(NAME node-compression COMMAND ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-compression.cjs" $<TARGET_FILE:pmjs_native>)
  add_test(NAME node-preparation-lock COMMAND ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-preparation-lock.cjs" $<TARGET_FILE:pmjs_native>)
  set_tests_properties(node-preparation-lock PROPERTIES TIMEOUT 15)
  add_executable(pmjs-canvas-pixels-test test/canvas-pixels.cpp)
  target_include_directories(pmjs-canvas-pixels-test PRIVATE src)
  target_compile_options(pmjs-canvas-pixels-test PRIVATE -UNDEBUG)
  add_test(NAME native-canvas-pixels COMMAND pmjs-canvas-pixels-test)
  add_executable(pmjs-canvas-upload-test test/canvas-upload.cpp)
  target_link_libraries(pmjs-canvas-upload-test PRIVATE pmjs_runtime)
  target_compile_options(pmjs-canvas-upload-test PRIVATE -UNDEBUG)
  add_test(NAME native-canvas-upload COMMAND pmjs-canvas-upload-test)
  foreach(PMJS_NODE_TEST IN ITEMS
    # Rendering
    node-filter-intermediate-cache
    node-identity-filter-shader
    node-nearest-tile-shader
    node-scene
    node-resident-scenery-tiles
    node-image-storage-index
    node-image-preparation-only
    node-prepared-palette-metadata
    node-preparation-install
    node-sprite-byte-precision
    node-sprite-gray-tone
    node-sprite-effect-cache
    node-sprite-blend-cache
    node-pixi4-clear
    node-window-layer-clears
    node-mask-pixels
    node-renderer-stats
    node-binding-errors
    node-empty-sprite
    node-derived-sprite
    node-compact-sprite
    node-uniform-inline-matrix
    node-filter-coordinates
    node-filter-input
    node-filter-target-pool
    node-bitmap-region-batching
    node-bitmap-region-flash
    node-mv-bitmap-filtering
    node-tile-edge-filtering
    node-four-texture-tiles
    node-linear-tiling-palette
    node-linear-sprite-palette
    node-prepared-linear-palette
    node-prepared-tall-image
    node-yed-retained-tiles
    node-tile-windows
    node-omori-animated-tile-windows
    node-presentation-byte-precision
    node-render-to-image
    node-allocator-reclamation
    node-render-target-filters
    node-primitive-surface
    node-filter-bounds
    node-tone-boundary-pixels
    node-mz-color-pixels
    node-pixi5-zoom-pixels
    node-pixi5-tiling-pixels
    node-pixi5-sprite-rounding-pixels
    node-mz-sampling-pixels
    node-mesh-post-tint-overlay
    # Canvas and text
    node-render-to-canvas
    node-canvas-deferred
    node-canvas-image-batch
    node-canvas-pixels
    node-canvas-webp
    node-canvas-radial-gradient
    node-mz-canvas-pixels
    node-glyph-cache
    node-text-layout-cache
    node-text-upload
    node-freetype-facade
    node-primitive-canvas
    # Resources and preparation
    node-preparation-progress
    node-image-coalesce
    node-readonly-overlay
    node-omori-v1-compatibility
    node-image-retention
    node-image-warm-cache
    node-image-no-warm-cache
    node-image-fallback
    node-image-bytes
    # Audio and video
    node-audio-bytes
    node-video-texture
    node-video-color
    # Platform
    node-desktop
    node-platform-signals
    node-mv-error-overlay
    node-mz-host-contracts)
    if(NOT PMJS_ENABLE_SKIA65 AND PMJS_NODE_TEST STREQUAL "node-mz-canvas-pixels")
      continue()
    endif()
    pmjs_add_asset_test(NAME ${PMJS_NODE_TEST} COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
      "${CMAKE_CURRENT_SOURCE_DIR}/test/${PMJS_NODE_TEST}.cjs" $<TARGET_FILE:pmjs_native> "${CMAKE_CURRENT_BINARY_DIR}/test-assets")
    set_tests_properties(${PMJS_NODE_TEST} PROPERTIES ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1")
  endforeach()
  foreach(PMJS_FRAME_BUDGET 0 64 8000 32000 262144)
    add_test(NAME node-prepared-animation-pressure-${PMJS_FRAME_BUDGET} COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
      "${CMAKE_CURRENT_SOURCE_DIR}/test/node-prepared-animation-pressure.cjs" $<TARGET_FILE:pmjs_native> ${PMJS_FRAME_BUDGET})
    set_tests_properties(node-prepared-animation-pressure-${PMJS_FRAME_BUDGET} PROPERTIES
      ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")
  endforeach()
  add_test(NAME node-image-preparation-only-palettes COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-image-preparation-only.cjs" $<TARGET_FILE:pmjs_native> --palettes)
  set_tests_properties(node-image-preparation-only-palettes PROPERTIES
    ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")
  add_test(NAME node-prepared-palette-warm-aliases COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-prepared-palette-frame-cache.cjs" $<TARGET_FILE:pmjs_native> --warm-aliases)
  set_tests_properties(node-prepared-palette-warm-aliases PROPERTIES
    ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")
  pmjs_add_asset_test(NAME node-prepared-frame-cache COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-prepared-frame-cache.cjs" $<TARGET_FILE:pmjs_native>
    "${CMAKE_CURRENT_BINARY_DIR}/test-assets")
  add_test(NAME node-prepared-palette-frame-cache COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-prepared-palette-frame-cache.cjs" $<TARGET_FILE:pmjs_native>)
  set_tests_properties(node-prepared-palette-frame-cache PROPERTIES
    ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")
  add_test(NAME node-prepared-channel-frames COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-prepared-channel-frames.cjs" $<TARGET_FILE:pmjs_native> 4194304)
  set_tests_properties(node-prepared-channel-frames PROPERTIES
    ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")
  add_test(NAME node-prepared-packed-frame-crops COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-prepared-channel-frames.cjs" $<TARGET_FILE:pmjs_native> 4194304 packed)
  set_tests_properties(node-prepared-packed-frame-crops PROPERTIES
    ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")

  pmjs_add_asset_test(NAME node-prepared-frame-cache-disabled COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-prepared-frame-cache.cjs" $<TARGET_FILE:pmjs_native>
    "${CMAKE_CURRENT_BINARY_DIR}/test-assets" --disabled)
  pmjs_add_asset_test(NAME node-prepared-frame-cache-default COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-prepared-frame-cache.cjs" $<TARGET_FILE:pmjs_native>
    "${CMAKE_CURRENT_BINARY_DIR}/test-assets" --default)
  set_tests_properties(node-prepared-frame-cache node-prepared-frame-cache-disabled
    node-prepared-frame-cache-default
    PROPERTIES ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")
  add_test(NAME node-sparse-palette COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-sparse-palette.cjs" $<TARGET_FILE:pmjs_native>)
  add_test(NAME node-sparse-palette-disabled COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-sparse-palette.cjs" $<TARGET_FILE:pmjs_native> --disabled)
  set_tests_properties(node-sparse-palette node-sparse-palette-disabled PROPERTIES ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")
  add_test(NAME node-prepared-frame-effects COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-prepared-frame-effects.cjs" $<TARGET_FILE:pmjs_native>)
  add_test(NAME node-large-prepared-frame COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-large-prepared-frame.cjs" $<TARGET_FILE:pmjs_native>)
  add_test(NAME node-block-sprite COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-block-sprite.cjs" $<TARGET_FILE:pmjs_native>)
  add_test(NAME node-trimmed-atlas COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-trimmed-atlas.cjs" $<TARGET_FILE:pmjs_native>)
  set_tests_properties(node-trimmed-atlas PROPERTIES ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")
  add_test(NAME node-block-sprite-legacy-index COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-block-sprite.cjs" $<TARGET_FILE:pmjs_native> --legacy-index)
  add_test(NAME node-compact-sprite-legacy-index COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-compact-sprite.cjs" $<TARGET_FILE:pmjs_native> --legacy-index)
  add_test(NAME node-compact-sprite-multi-row COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-compact-sprite.cjs" $<TARGET_FILE:pmjs_native> --multi-row)
  foreach(mode disabled small-budget)
    add_test(NAME node-prepared-linear-palette-${mode} COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
      "${CMAKE_CURRENT_SOURCE_DIR}/test/node-prepared-linear-palette.cjs" $<TARGET_FILE:pmjs_native> --${mode})
    set_tests_properties(node-prepared-linear-palette-${mode} PROPERTIES ENVIRONMENT
      "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")
  endforeach()
  set(PMJS_TEST_PIXI4_SOURCE "" CACHE FILEPATH "Pixi 4 source for RenderTexture pixel validation")
  if(PMJS_TEST_PIXI4_SOURCE)
    add_test(NAME node-pixi4-render-texture COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
      "${CMAKE_CURRENT_SOURCE_DIR}/test/node-pixi4-render-texture.cjs" $<TARGET_FILE:pmjs_native>
      "${CMAKE_CURRENT_SOURCE_DIR}/test/assets" "${PMJS_TEST_PIXI4_SOURCE}")
    set_tests_properties(node-pixi4-render-texture PROPERTIES ENVIRONMENT
      "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy;PMJS_WINDOW_SIZE=32x24")
    add_test(NAME node-video-coverage COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
      "${CMAKE_CURRENT_SOURCE_DIR}/test/node-video-coverage.cjs" $<TARGET_FILE:pmjs_native>
      "${CMAKE_CURRENT_SOURCE_DIR}/test/assets" "${PMJS_TEST_PIXI4_SOURCE}")
    set_tests_properties(node-video-coverage PROPERTIES ENVIRONMENT
      "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy;PMJS_WINDOW_SIZE=32x24;PMJS_GRAPHICS_DIAGNOSTICS=1")
    add_test(NAME node-duplicate-sprites COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
      "${CMAKE_CURRENT_SOURCE_DIR}/test/node-duplicate-sprites.cjs" $<TARGET_FILE:pmjs_native>
      "${CMAKE_CURRENT_SOURCE_DIR}/test/assets" "${PMJS_TEST_PIXI4_SOURCE}")
    set_tests_properties(node-duplicate-sprites PROPERTIES ENVIRONMENT
      "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy;PMJS_WINDOW_SIZE=32x24;PMJS_GRAPHICS_DIAGNOSTICS=1")
  endif()
  set(PMJS_TEST_PIXI5_SOURCE "" CACHE FILEPATH "Pixi 5 source for rendering contract validation")
  if(PMJS_TEST_PIXI5_SOURCE)
    add_test(NAME node-video-coverage-pixi5 COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
      "${CMAKE_CURRENT_SOURCE_DIR}/test/node-video-coverage.cjs" $<TARGET_FILE:pmjs_native>
      "${CMAKE_CURRENT_SOURCE_DIR}/test/assets" "${PMJS_TEST_PIXI5_SOURCE}")
    set_tests_properties(node-video-coverage-pixi5 PROPERTIES ENVIRONMENT
      "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy;PMJS_WINDOW_SIZE=32x24;PMJS_GRAPHICS_DIAGNOSTICS=1")
  endif()
  add_test(NAME node-resident-images COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-resident-images.cjs" $<TARGET_FILE:pmjs_native>)
  set_tests_properties(node-resident-images PROPERTIES ENVIRONMENT
    "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")
  add_test(NAME node-image-cpu-cache COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-image-cpu-cache.cjs" $<TARGET_FILE:pmjs_native>)
  set_tests_properties(node-image-cpu-cache PROPERTIES ENVIRONMENT
    "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")
  add_test(NAME node-canvas-raster-cache COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-canvas-raster-cache.cjs" $<TARGET_FILE:pmjs_native>)
  set_tests_properties(node-canvas-raster-cache PROPERTIES ENVIRONMENT
    "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")
  foreach(codec png lz4)
    add_test(NAME node-frame-pages-${codec} COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
      "${CMAKE_CURRENT_SOURCE_DIR}/test/node-frame-pages.cjs" $<TARGET_FILE:pmjs_native> ${codec})
    set_tests_properties(node-frame-pages-${codec} PROPERTIES ENVIRONMENT
      "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")
    add_test(NAME node-frame-pages-${codec}-palette COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
      "${CMAKE_CURRENT_SOURCE_DIR}/test/node-frame-pages.cjs" $<TARGET_FILE:pmjs_native> ${codec} palette)
    set_tests_properties(node-frame-pages-${codec}-palette PROPERTIES ENVIRONMENT
      "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")
  endforeach()
  add_test(NAME node-block-sprite-disabled COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-block-sprite.cjs" $<TARGET_FILE:pmjs_native> --disabled)
  pmjs_add_asset_test(NAME node-identity-filter-shader-full-resolution COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-identity-filter-shader.cjs" $<TARGET_FILE:pmjs_native>
    "${CMAKE_CURRENT_BINARY_DIR}/test-assets" 816x624)
  set_tests_properties(node-presentation-byte-precision PROPERTIES ENVIRONMENT
    "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy;PMJS_WINDOW_SIZE=256x256")
  set_tests_properties(node-prepared-frame-effects node-large-prepared-frame
    node-block-sprite node-block-sprite-disabled node-block-sprite-legacy-index
    node-compact-sprite-legacy-index node-compact-sprite-multi-row node-identity-filter-shader-full-resolution
    node-derived-sprite node-compact-sprite node-uniform-inline-matrix node-audio-bytes
    PROPERTIES ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")
  pmjs_add_asset_test(NAME node-pixi4-tiling-pixels COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-pixi4-tiling-pixels.cjs" $<TARGET_FILE:pmjs_native> "${CMAKE_CURRENT_BINARY_DIR}/test-assets")
  set_tests_properties(node-pixi4-tiling-pixels PROPERTIES ENVIRONMENT
    "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy;PMJS_WINDOW_SIZE=32x24")
  if(PMJS_ENABLE_SKIA65)
    pmjs_add_asset_test(NAME node-canvas-composite COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
      "${CMAKE_CURRENT_SOURCE_DIR}/test/node-canvas-composite.cjs" $<TARGET_FILE:pmjs_native> "${CMAKE_CURRENT_BINARY_DIR}/test-assets")
    set_tests_properties(node-canvas-composite PROPERTIES ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")
  endif()
  pmjs_add_asset_test(NAME node-bitmap-color COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-bitmap-color.cjs" $<TARGET_FILE:pmjs_native> "${CMAKE_CURRENT_BINARY_DIR}/test-assets")
  set_tests_properties(node-bitmap-color PROPERTIES
    ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy"
    FIXTURES_REQUIRED pmjs_assets)
  pmjs_add_asset_test(NAME node-mv-blur COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-mv-blur.cjs" $<TARGET_FILE:pmjs_native> "${CMAKE_CURRENT_BINARY_DIR}/test-assets")
  set_tests_properties(node-mv-blur PROPERTIES ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")
  add_test(NAME node-prepared-media COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-prepared-media.cjs" $<TARGET_FILE:pmjs_native>)
  set_tests_properties(node-prepared-media PROPERTIES ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")
  add_test(NAME node-encrypted-audio COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-encrypted-audio.cjs" $<TARGET_FILE:pmjs_native>)
  set_tests_properties(node-encrypted-audio PROPERTIES ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")
  add_test(NAME node-prepared-media-mv COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-prepared-media.cjs" $<TARGET_FILE:pmjs_native> MV)
  set_tests_properties(node-prepared-media-mv PROPERTIES ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")
  foreach(engine IN ITEMS MV MZ)
    add_test(NAME node-prepared-media-lz4-${engine} COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
      "${CMAKE_CURRENT_SOURCE_DIR}/test/node-prepared-media.cjs" $<TARGET_FILE:pmjs_native> ${engine} lz4)
    set_tests_properties(node-prepared-media-lz4-${engine} PROPERTIES ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")
  endforeach()
  add_test(NAME node-prepared-image-load COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-prepared-image-load.cjs" $<TARGET_FILE:pmjs_native>)
  add_test(NAME node-preparation-catalog COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-preparation-catalog.cjs" $<TARGET_FILE:pmjs_native>)
  set_tests_properties(node-preparation-catalog PROPERTIES ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")
  set_tests_properties(node-prepared-image-load PROPERTIES ENVIRONMENT
    "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy;UV_THREADPOOL_SIZE=1")
  add_test(NAME node-failed-tile-ownership COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-failed-tile-ownership.cjs" $<TARGET_FILE:pmjs_native>)
  add_test(NAME node-failed-tile-ownership-quit COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-failed-tile-ownership.cjs" $<TARGET_FILE:pmjs_native> --quit-pending)
  set_tests_properties(node-failed-tile-ownership node-failed-tile-ownership-quit PROPERTIES
    TIMEOUT 90 ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy;UV_THREADPOOL_SIZE=1")
  pmjs_add_asset_test(NAME node-custom-filters COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE} --expose-gc
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-custom-filters.cjs" $<TARGET_FILE:pmjs_native> "${CMAKE_CURRENT_BINARY_DIR}/test-assets")
  set_tests_properties(node-custom-filters PROPERTIES ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")
  pmjs_add_asset_test(NAME node-filter-target-cache COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-filter-target-cache.cjs" $<TARGET_FILE:pmjs_native> "${CMAKE_CURRENT_BINARY_DIR}/test-assets")
  set_tests_properties(node-filter-target-cache PROPERTIES ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")
  add_executable(pmjs-renderer-construction-test test/renderer-construction.cpp)
  target_link_libraries(pmjs-renderer-construction-test PRIVATE pmjs_runtime)
  target_compile_options(pmjs-renderer-construction-test PRIVATE -UNDEBUG)
  add_test(NAME native-renderer-construction COMMAND ${XVFB_RUN} -a $<TARGET_FILE:pmjs-renderer-construction-test>)
  set_tests_properties(native-renderer-construction PROPERTIES ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")

  add_executable(pmjs-filter-target-lifetime-test test/filter-target-lifetime.cpp)
  target_link_libraries(pmjs-filter-target-lifetime-test PRIVATE pmjs_runtime)
  target_compile_options(pmjs-filter-target-lifetime-test PRIVATE -UNDEBUG)
  add_test(NAME native-filter-target-lifetime COMMAND ${XVFB_RUN} -a $<TARGET_FILE:pmjs-filter-target-lifetime-test>)
  set_tests_properties(native-filter-target-lifetime PROPERTIES ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")
  pmjs_add_asset_test(NAME node-text-layout COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-text-layout.cjs" $<TARGET_FILE:pmjs_native> "${CMAKE_CURRENT_BINARY_DIR}/test-assets" --reference)
  set_tests_properties(node-text-layout PROPERTIES ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;PMJS_TEXT_BACKEND=freetype")
  if(PMJS_ENABLE_SKIA65)
    pmjs_add_asset_test(NAME node-text-layout-skia65 COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
      "${CMAKE_CURRENT_SOURCE_DIR}/test/node-text-layout.cjs" $<TARGET_FILE:pmjs_native> "${CMAKE_CURRENT_BINARY_DIR}/test-assets")
    set_tests_properties(node-text-layout-skia65 PROPERTIES ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;PMJS_TEXT_BACKEND=skia65")
  endif()
  set_tests_properties(node-glyph-cache node-text-layout-cache PROPERTIES ENVIRONMENT
    "LIBGL_ALWAYS_SOFTWARE=1;PMJS_TEXT_BACKEND=freetype")
  if(PMJS_ENABLE_SKIA65)
    add_executable(pmjs-skia65-strided-test test/skia65-strided.cpp)
    target_include_directories(pmjs-skia65-strided-test PRIVATE src)
    target_compile_options(pmjs-skia65-strided-test PRIVATE -UNDEBUG)
    target_link_libraries(pmjs-skia65-strided-test PRIVATE pmjs_skia65)
    add_test(NAME native-skia65-strided COMMAND pmjs-skia65-strided-test)
    foreach(PMJS_SKIA_TEST IN ITEMS node-skia65-text node-skia65-canvas node-skia65-cache node-skia65-primitives node-bitmap-text node-canvas-deferred-paints)
      pmjs_add_asset_test(NAME ${PMJS_SKIA_TEST} COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
        "${CMAKE_CURRENT_SOURCE_DIR}/test/${PMJS_SKIA_TEST}.cjs" $<TARGET_FILE:pmjs_native> "${CMAKE_CURRENT_BINARY_DIR}/test-assets")
      set_tests_properties(${PMJS_SKIA_TEST} PROPERTIES ENVIRONMENT
        "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy;PMJS_TEXT_BACKEND=skia65")
    endforeach()
  endif()
  set_tests_properties(node-tone-boundary-pixels PROPERTIES ENVIRONMENT
    "LIBGL_ALWAYS_SOFTWARE=1;PMJS_WINDOW_SIZE=64x64")
  pmjs_add_asset_test(NAME node-filter-bounds-fullscreen COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-filter-bounds.cjs" $<TARGET_FILE:pmjs_native> "${CMAKE_CURRENT_BINARY_DIR}/test-assets")
  set_tests_properties(node-filter-bounds-fullscreen PROPERTIES ENVIRONMENT
    "LIBGL_ALWAYS_SOFTWARE=1;PMJS_FILTER_BOUNDS=0")
  pmjs_add_asset_test(NAME node-pixi-precision COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-pixi-precision.cjs" $<TARGET_FILE:pmjs_native> "${CMAKE_CURRENT_BINARY_DIR}/test-assets")
  set_tests_properties(node-pixi-precision PROPERTIES ENVIRONMENT
    "LIBGL_ALWAYS_SOFTWARE=1")
  pmjs_add_asset_test(NAME node-multitexture-sprite-pixels COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-multitexture-sprite-pixels.cjs"
    $<TARGET_FILE:pmjs_native> "${CMAKE_CURRENT_BINARY_DIR}/test-assets")
  set_tests_properties(node-multitexture-sprite-pixels PROPERTIES ENVIRONMENT
    "LIBGL_ALWAYS_SOFTWARE=1")
  pmjs_add_asset_test(NAME node-multitexture-prepared-pixels COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-multitexture-prepared-pixels.cjs"
    $<TARGET_FILE:pmjs_native>)
  set_tests_properties(node-multitexture-prepared-pixels PROPERTIES ENVIRONMENT
    "LIBGL_ALWAYS_SOFTWARE=1")
  function(pmjs_add_presentation_test name game window scale expect)
    pmjs_add_asset_test(NAME ${name} COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
      "${CMAKE_CURRENT_SOURCE_DIR}/test/node-presentation.cjs" $<TARGET_FILE:pmjs_native> "${CMAKE_CURRENT_BINARY_DIR}/test-assets")
    set_tests_properties(${name} PROPERTIES ENVIRONMENT
      "LIBGL_ALWAYS_SOFTWARE=1;PMJS_TEST_GAME=${game};PMJS_WINDOW_SIZE=${window};PMJS_PRESENT_SCALE=${scale};PMJS_TEST_EXPECT=${expect}")
  endfunction()
  pmjs_add_presentation_test(node-presentation-identity 640x480 640x480 "" "640,480,0,0,nearest,0")
  pmjs_add_presentation_test(node-presentation-fit 816x624 640x480 "" "628,480,6,0,linear,1")
  pmjs_add_presentation_test(node-presentation-integer-downscale 816x624 640x480 "integer" "408,312,116,84,nearest,1")
  pmjs_add_presentation_test(node-presentation-integer-upscale 320x240 640x480 "integer" "640,480,0,0,nearest,0")
  pmjs_add_presentation_test(node-presentation-display 64x64 "" "" "auto")
  pmjs_add_presentation_test(node-presentation-awkward 500x333 640x480 "" "640,426,0,27,linear,1")
  pmjs_add_asset_test(NAME node-presentation-scaling COMMAND ${XVFB_RUN} -a -s "-screen 0 640x480x24" ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-presentation-scaling.cjs" $<TARGET_FILE:pmjs_native> "${CMAKE_CURRENT_BINARY_DIR}/test-assets")
  set_tests_properties(node-presentation-scaling PROPERTIES ENVIRONMENT
    "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy;PMJS_WINDOW_SIZE=640x480")

  foreach(PMJS_OVERLAY_WINDOW IN ITEMS 192x96 384x240 96x48)
    pmjs_add_asset_test(NAME node-presentation-overlay-${PMJS_OVERLAY_WINDOW}
      COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
      "${CMAKE_CURRENT_SOURCE_DIR}/test/node-presentation-overlay.cjs"
      $<TARGET_FILE:pmjs_native> "${CMAKE_CURRENT_BINARY_DIR}/test-assets")
    set_tests_properties(node-presentation-overlay-${PMJS_OVERLAY_WINDOW} PROPERTIES
      ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy;PMJS_WINDOW_SIZE=${PMJS_OVERLAY_WINDOW}")
  endforeach()

  pmjs_add_asset_test(NAME node-presentation-pixels COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-presentation-pixels.cjs" $<TARGET_FILE:pmjs_native> "${CMAKE_CURRENT_BINARY_DIR}/test-assets")
  set_tests_properties(node-presentation-pixels PROPERTIES ENVIRONMENT
    "LIBGL_ALWAYS_SOFTWARE=1;PMJS_TEST_GAME=816x624;PMJS_WINDOW_SIZE=640x480")
  foreach(PMJS_ORIENTATION_WINDOW IN ITEMS 32x24 53x47)
    pmjs_add_asset_test(NAME node-presentation-orientation-${PMJS_ORIENTATION_WINDOW}
      COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
      "${CMAKE_CURRENT_SOURCE_DIR}/test/node-presentation-orientation.cjs"
      $<TARGET_FILE:pmjs_native> "${CMAKE_CURRENT_BINARY_DIR}/test-assets")
    set_tests_properties(node-presentation-orientation-${PMJS_ORIENTATION_WINDOW}
      PROPERTIES ENVIRONMENT
      "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy;PMJS_WINDOW_SIZE=${PMJS_ORIENTATION_WINDOW}")
  endforeach()
  pmjs_add_asset_test(NAME node-presentation-orientation-816x624
    COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
    "${CMAKE_CURRENT_SOURCE_DIR}/test/node-presentation-orientation.cjs"
    $<TARGET_FILE:pmjs_native> "${CMAKE_CURRENT_BINARY_DIR}/test-assets")
  set_tests_properties(node-presentation-orientation-816x624 PROPERTIES ENVIRONMENT
    "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy;PMJS_TEST_GAME=816x624;PMJS_WINDOW_SIZE=816x624")
  foreach(PMJS_EFFECT_TEST node-effects node-mz-effects node-mz-effect-pixels)
    pmjs_add_asset_test(NAME ${PMJS_EFFECT_TEST} COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
      "${CMAKE_CURRENT_SOURCE_DIR}/test/${PMJS_EFFECT_TEST}.cjs" $<TARGET_FILE:pmjs_native> "${CMAKE_CURRENT_BINARY_DIR}/test-assets")
    set_tests_properties(${PMJS_EFFECT_TEST} PROPERTIES
      ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy;PMJS_WINDOW_SIZE=64x64")
  endforeach()
  get_property(pmjs_tests DIRECTORY PROPERTY TESTS)
  foreach(pmjs_test IN LISTS pmjs_tests)
    if(pmjs_test STREQUAL "test-fixtures")
      continue()
    endif()
    if(pmjs_test MATCHES "^build-")
      set_tests_properties(${pmjs_test} PROPERTIES LABELS build)
    elseif(pmjs_test MATCHES "^js-")
      set_tests_properties(${pmjs_test} PROPERTIES LABELS js)
    else()
      set_tests_properties(${pmjs_test} PROPERTIES LABELS native)
    endif()
  endforeach()
  set_property(TEST
    native-log native-checked-bounds native-filter-precision
    native-audio-mix-unit native-stream-pcm-buffer native-prepared-page
    APPEND PROPERTY LABELS backend-independent)
  set_property(TEST
    native-yanfly-core-text native-srd-shaking-text native-filter-target-lifetime
    native-vfs native-canvas-pixels native-canvas-upload node-packed-cache
    node-pixi-precision node-filter-bounds node-render-to-canvas node-binding-errors
    node-image-retention node-text-layout node-preparation-progress node-bitmap-color
    APPEND PROPERTY LABELS smoke)
  add_custom_target(pmjs-native-smoke DEPENDS
    pmjs_native pmjs-filter-target-lifetime-test pmjs-vfs-test
    pmjs-canvas-pixels-test pmjs-canvas-upload-test)
  if(TARGET pmjs-renderer-precision-test)
    set_property(TEST native-renderer-precision native-renderer-shader-cache APPEND PROPERTY LABELS smoke)
    add_dependencies(pmjs-native-smoke pmjs-renderer-precision-test pmjs-renderer-shader-cache-test)
  endif()
  if(PMJS_ENABLE_SANITIZERS)
    get_property(pmjs_test_targets DIRECTORY PROPERTY BUILDSYSTEM_TARGETS)
    foreach(pmjs_test_target IN LISTS pmjs_test_targets)
      get_target_property(pmjs_test_target_type ${pmjs_test_target} TYPE)
      if(pmjs_test_target_type STREQUAL "EXECUTABLE")
        target_compile_options(${pmjs_test_target} PRIVATE ${PMJS_SANITIZER_FLAGS})
        target_link_options(${pmjs_test_target} PRIVATE ${PMJS_SANITIZER_FLAGS})
      endif()
    endforeach()
  endif()
endif()
include(cmake/Install.cmake)
