add_custom_target(pmjs-test-fixtures
  COMMAND "${NODE_EXECUTABLE}" "${CMAKE_CURRENT_SOURCE_DIR}/test/prepare-fixtures.cjs"
    "${CMAKE_CURRENT_BINARY_DIR}/test-assets"
  VERBATIM)
add_test(NAME test-fixtures COMMAND "${NODE_EXECUTABLE}"
  "${CMAKE_CURRENT_SOURCE_DIR}/test/prepare-fixtures.cjs" "${CMAKE_CURRENT_BINARY_DIR}/test-assets")
set_tests_properties(test-fixtures PROPERTIES FIXTURES_SETUP pmjs_assets LABELS setup)

function(pmjs_add_asset_test)
  cmake_parse_arguments(TEST "" "NAME" "COMMAND" ${ARGN})
  add_test(NAME ${TEST_NAME} COMMAND ${TEST_COMMAND})
  set_tests_properties(${TEST_NAME} PROPERTIES FIXTURES_REQUIRED pmjs_assets)
endfunction()
