file(GLOB_RECURSE PMJS_JS_TESTS CONFIGURE_DEPENDS RELATIVE "${CMAKE_CURRENT_SOURCE_DIR}/test"
  "${CMAKE_CURRENT_SOURCE_DIR}/test/*.test.cjs")
foreach(PMJS_JS_TEST IN LISTS PMJS_JS_TESTS)
  string(REGEX REPLACE "[.]test[.]cjs$" "" PMJS_TEST_NAME "${PMJS_JS_TEST}")
  add_test(NAME "js-${PMJS_TEST_NAME}" COMMAND ${NODE_EXECUTABLE} --test
    "${CMAKE_CURRENT_SOURCE_DIR}/test/${PMJS_JS_TEST}")
endforeach()

foreach(PMJS_NATIVE_JS_TEST yanfly-core-text srd-shaking-text)
  add_test(NAME native-${PMJS_NATIVE_JS_TEST} COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE} --test --test-name-pattern=^native
    "${CMAKE_CURRENT_SOURCE_DIR}/test/${PMJS_NATIVE_JS_TEST}.test.cjs")
  set_tests_properties(native-${PMJS_NATIVE_JS_TEST} PROPERTIES
    ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy;PMJS_NATIVE_ADDON=$<TARGET_FILE:pmjs_native>")
endforeach()
