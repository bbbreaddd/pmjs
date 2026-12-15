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
