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
if(PMJS_LINUX_ARM64_BUILD)
  target_compile_definitions(pmjs_runtime PRIVATE PMJS_DEFAULT_FULLSCREEN)
endif()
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
  src/node/node_addon_catalog.cpp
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
  find_program(XVFB_RUN xvfb-run REQUIRED)
  find_program(NODE_EXECUTABLE node REQUIRED)
  find_package(Python3 REQUIRED COMPONENTS Interpreter)

  add_test(NAME build-sdk-cache COMMAND "${Python3_EXECUTABLE}" "${CMAKE_CURRENT_SOURCE_DIR}/test/sdk-cache.py")
  add_test(NAME build-node-sdk COMMAND "${Python3_EXECUTABLE}" "${CMAKE_CURRENT_SOURCE_DIR}/test/node-sdk.py")
  add_test(NAME build-arm64-abi COMMAND "${Python3_EXECUTABLE}" "${CMAKE_CURRENT_SOURCE_DIR}/test/arm64-abi.py")
  add_test(NAME build-provenance COMMAND "${Python3_EXECUTABLE}" "${CMAKE_CURRENT_SOURCE_DIR}/test/build-provenance.py")

  include(cmake/tests/Fixtures.cmake)
  include(cmake/tests/Native.cmake)
  include(cmake/tests/JavaScript.cmake)
  include(cmake/tests/Node.cmake)
  include(cmake/tests/Rendering.cmake)
  include(cmake/tests/Suites.cmake)
endif()
include(cmake/Install.cmake)
