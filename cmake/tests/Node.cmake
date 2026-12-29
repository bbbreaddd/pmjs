add_test(NAME node-prepared-tiles COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
  "${CMAKE_CURRENT_SOURCE_DIR}/test/node-prepared-tiles.cjs" $<TARGET_FILE:pmjs_native>)
add_test(NAME node-prepared-tiles-diagnostics-off COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
  "${CMAKE_CURRENT_SOURCE_DIR}/test/node-prepared-tiles.cjs" $<TARGET_FILE:pmjs_native> --diagnostics-off)
set_tests_properties(node-prepared-tiles node-prepared-tiles-diagnostics-off PROPERTIES ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")
add_test(NAME node-shared-prepared-pages COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
  "${CMAKE_CURRENT_SOURCE_DIR}/test/node-shared-prepared-pages.cjs" $<TARGET_FILE:pmjs_native>)
set_tests_properties(node-shared-prepared-pages PROPERTIES ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")
add_test(NAME node-packed-cache COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
  "${CMAKE_CURRENT_SOURCE_DIR}/test/node-packed-cache.cjs" $<TARGET_FILE:pmjs_native>)
set_tests_properties(node-packed-cache PROPERTIES
  ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")
add_test(NAME node-writable-filesystem COMMAND ${XVFB_RUN} -a ${CMAKE_COMMAND} -E env
  SDL_AUDIODRIVER=dummy LIBGL_ALWAYS_SOFTWARE=1
  PMJS_NATIVE_ADDON=$<TARGET_FILE:pmjs_native>
  ${NODE_EXECUTABLE} --test ${CMAKE_CURRENT_SOURCE_DIR}/test/node-writable-filesystem.cjs)
add_test(NAME node-async-loading COMMAND ${XVFB_RUN} -a ${CMAKE_COMMAND} -E env
  SDL_AUDIODRIVER=dummy LIBGL_ALWAYS_SOFTWARE=1
  PMJS_NATIVE_ADDON=$<TARGET_FILE:pmjs_native>
  ${NODE_EXECUTABLE} --expose-gc --test ${CMAKE_CURRENT_SOURCE_DIR}/test/node-async-loading.cjs)
add_test(NAME node-image-recovery COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
  "${CMAKE_CURRENT_SOURCE_DIR}/test/node-image-recovery.cjs" $<TARGET_FILE:pmjs_native>)
set_tests_properties(node-image-recovery PROPERTIES ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")
add_test(NAME node-encrypted-images COMMAND ${XVFB_RUN} -a ${NODE_EXECUTABLE}
  "${CMAKE_CURRENT_SOURCE_DIR}/test/node-encrypted-images.cjs" $<TARGET_FILE:pmjs_native>)
set_tests_properties(node-encrypted-images PROPERTIES ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")

pmjs_add_asset_test(NAME node-video-load-failure COMMAND ${XVFB_RUN} -a "${CMAKE_COMMAND}" -E env
  "LD_PRELOAD=$<TARGET_FILE:pmjs-video-load-fault>" "LIBGL_ALWAYS_SOFTWARE=1" "SDL_AUDIODRIVER=dummy"
  ${NODE_EXECUTABLE} "${CMAKE_CURRENT_SOURCE_DIR}/test/node-video-load-failure.cjs"
  $<TARGET_FILE:pmjs_native> "${CMAKE_CURRENT_BINARY_DIR}/test-assets")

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
foreach(mode disabled small-budget no-crop)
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
  ENVIRONMENT "LIBGL_ALWAYS_SOFTWARE=1;SDL_AUDIODRIVER=dummy")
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
