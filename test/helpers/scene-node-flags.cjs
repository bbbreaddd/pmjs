'use strict';

// Protocol 30 wire values, independent of the installed add-on.
module.exports = Object.freeze({
  hasClipRectangle: 1 << 0,
  hasBlurFilter: 1 << 1,
  hasAlphaMask: 1 << 2,
  nearestSampling: 1 << 3,
  hasSpriteColor: 1 << 4,
  textureRotationMask: 7 << 5,
  textureRotationShift: 5,
  roundPixels: 1 << 8,
  hasMeshPostTintOverlay: 1 << 9,
  premultipliedSpriteTexture: 1 << 10,
  packedSpriteColor: 1 << 11,
  spriteWorldVertices: 1 << 12,
  standaloneBitmapRegion: 1 << 13,
  hasMvBitmapBlend: 1 << 14,
  clampedTilingSampling: 1 << 15,
  mipmapSampling: 1 << 16,
  floatSpriteUv: 1 << 17,
  repeatSpriteSampling: 1 << 18,
  preparedWorldState: 1 << 19,
  atlasTilingSampling: 1 << 20,
});
