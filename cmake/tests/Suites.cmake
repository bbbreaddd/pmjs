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
