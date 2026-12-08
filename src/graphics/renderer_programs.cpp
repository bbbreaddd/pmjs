#include "core/log.hpp"
#include "renderer.hpp"
#include "renderer_shaders.hpp"
#include "renderer_identity_shader.hpp"
#ifdef PMJS_HAS_SKIA65
#include "skia65/pmjs_skia65.h"
#endif

#include <GLES3/gl3.h>

#include <algorithm>
#include <array>
#include <cctype>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <stdexcept>
#include <string>
#include <utility>

namespace pmjs {
namespace {

GLuint compileShader(GLenum type, const char* source) {
  const GLuint shader = glCreateShader(type);
  glShaderSource(shader, 1, &source, nullptr);
  glCompileShader(shader);
  GLint compiled = GL_FALSE;
  glGetShaderiv(shader, GL_COMPILE_STATUS, &compiled);
  if (compiled == GL_TRUE) return shader;

  std::array<char, 2048> log{};
  glGetShaderInfoLog(shader, static_cast<GLsizei>(log.size()), nullptr, log.data());
  glDeleteShader(shader);
  throw std::runtime_error(std::string("shader compilation failed: ") + log.data());
}

struct ShaderStage {
  GLuint handle;
  bool temporary;
  ShaderStage(GLuint shader, bool owned) : handle(shader), temporary(owned) {}
  ShaderStage(const ShaderStage&) = delete;
  ShaderStage(ShaderStage&& other) noexcept
      : handle(std::exchange(other.handle, 0)), temporary(other.temporary) {}
  ~ShaderStage() { if (temporary && handle) glDeleteShader(handle); }
};

constexpr std::uint32_t primitiveSurfaceTag = 0x40000000U;
constexpr std::uint32_t primitiveSurfaceIndexMask = 0x0000ffffU;
constexpr std::uint16_t primitiveSurfaceGenerationMask = 0x3fffU;

}  // namespace

std::uint32_t Renderer::linkProgram(const char* vertexSource, const char* fragmentSource) {
  constexpr std::array<ProgramAttributeBinding, 4> attributes{{
    {0, "position"}, {1, "uv"}, {0, "aVertexPosition"}, {1, "aTextureCoord"}}};
  auto& cache = images_.programCache();
  const auto cacheKey = cache.key(vertexSource, fragmentSource, attributes);
  GLuint program = cache.load(cacheKey);
  const bool binaryLoaded = program != 0;
  if (!program) {
    const auto stage = [this](GLenum type, const char* source) {
      auto key = std::make_pair(static_cast<std::uint32_t>(type), std::string(source));
      const auto found = shaderStages_.find(key);
      if (found != shaderStages_.end()) return ShaderStage(found->second, false);
      ShaderStage compiled(compileShader(type, source), true);
      constexpr std::size_t maxStages = 256, maxSourceBytes = 8 * 1024 * 1024;
      if (shaderStages_.size() < maxStages && key.second.size() <= maxSourceBytes - shaderStageSourceBytes_) {
        const auto bytes = key.second.size();
        shaderStages_.emplace(std::move(key), compiled.handle);
        shaderStageSourceBytes_ += bytes;
        compiled.temporary = false;
      }
      return compiled;
    };
    const auto vertex = stage(GL_VERTEX_SHADER, vertexSource);
    const auto fragment = stage(GL_FRAGMENT_SHADER, fragmentSource);
    program = glCreateProgram();
    cache.prepare(program, cacheKey);
    glAttachShader(program, vertex.handle);
    glAttachShader(program, fragment.handle);
    for (const auto& attribute : attributes)
      glBindAttribLocation(program, attribute.location, attribute.name);
    glLinkProgram(program);
    glDetachShader(program, vertex.handle);
    glDetachShader(program, fragment.handle);
  }

  GLint linked = GL_FALSE;
  glGetProgramiv(program, GL_LINK_STATUS, &linked);
  if (linked == GL_TRUE) {
    if (!binaryLoaded) cache.store(cacheKey, program);
    const GLint projection = glGetUniformLocation(program, "targetProjection");
    if (projection >= 0) {
      GLint previous = 0;
      glGetIntegerv(GL_CURRENT_PROGRAM, &previous);
      glUseProgram(program);
      constexpr std::array<float, 9> identity{1, 0, 0, 0, 1, 0, 0, 0, 1};
      glUniformMatrix3fv(projection, 1, GL_FALSE, identity.data());
      glUseProgram(previous);
    }
    return program;
  }
  std::array<char, 2048> log{};
  glGetProgramInfoLog(program, static_cast<GLsizei>(log.size()), nullptr, log.data());
  glDeleteProgram(program);
  throw std::runtime_error(std::string("shader program link failed: ") + log.data());
}

Renderer::Renderer(int width, int height, ImageStore& images)
    : width_(width), height_(height), queueWidth_(width), queueHeight_(height),
      images_(images) {
  struct GraphicsBindings {
    GLint program = 0, vertexArray = 0, arrayBuffer = 0, texture = 0;
    GLint renderbuffer = 0, readFramebuffer = 0, drawFramebuffer = 0, activeTexture = GL_TEXTURE0;
  } bindings;
  glGetIntegerv(GL_CURRENT_PROGRAM, &bindings.program);
  glGetIntegerv(GL_VERTEX_ARRAY_BINDING, &bindings.vertexArray);
  glGetIntegerv(GL_ARRAY_BUFFER_BINDING, &bindings.arrayBuffer);
  glGetIntegerv(GL_TEXTURE_BINDING_2D, &bindings.texture);
  glGetIntegerv(GL_RENDERBUFFER_BINDING, &bindings.renderbuffer);
  glGetIntegerv(GL_READ_FRAMEBUFFER_BINDING, &bindings.readFramebuffer);
  glGetIntegerv(GL_DRAW_FRAMEBUFFER_BINDING, &bindings.drawFramebuffer);
  glGetIntegerv(GL_ACTIVE_TEXTURE, &bindings.activeTexture);
  const auto cleanupOnFailure = [this, bindings] {
    releaseResources(true);
    glUseProgram(static_cast<GLuint>(bindings.program));
    glBindVertexArray(static_cast<GLuint>(bindings.vertexArray));
    glBindBuffer(GL_ARRAY_BUFFER, static_cast<GLuint>(bindings.arrayBuffer));
    glActiveTexture(static_cast<GLenum>(bindings.activeTexture));
    glBindTexture(GL_TEXTURE_2D, static_cast<GLuint>(bindings.texture));
    glBindRenderbuffer(GL_RENDERBUFFER, static_cast<GLuint>(bindings.renderbuffer));
    glBindFramebuffer(GL_READ_FRAMEBUFFER, static_cast<GLuint>(bindings.readFramebuffer));
    glBindFramebuffer(GL_DRAW_FRAMEBUFFER, static_cast<GLuint>(bindings.drawFramebuffer));
  };
  struct ConstructorGuard {
    decltype(cleanupOnFailure)& cleanup;
    bool active = true;
    ~ConstructorGuard() { if (active) cleanup(); }
  } guard{cleanupOnFailure};
  const auto* graphicsRenderer = reinterpret_cast<const char*>(glGetString(GL_RENDERER));
  softwareSceneDepth_ = graphicsRenderer && std::string(graphicsRenderer).find("llvmpipe") != std::string::npos;
  const char* tileTextures = std::getenv("PMJS_TILE_BATCH_TEXTURES");
  if (tileTextures && std::string(tileTextures) != "1" && std::string(tileTextures) != "2" && std::string(tileTextures) != "4")
    throw std::runtime_error("PMJS_TILE_BATCH_TEXTURES must be 1, 2 or 4");
  tileBatchTextureLimit_ = tileTextures ? std::stoi(tileTextures) : 2;
  fourTileTextures_ = tileBatchTextureLimit_ > 1;
  const char* nearestTile = std::getenv("PMJS_TILE_NEAREST_SHADER");
  if (nearestTile && std::string(nearestTile) != "0" && std::string(nearestTile) != "1")
    throw std::runtime_error("PMJS_TILE_NEAREST_SHADER must be 0 or 1");
  nearestTileShader_ = !(nearestTile && std::string(nearestTile) == "0");
  const char* diagnostics = std::getenv("PMJS_GRAPHICS_DIAGNOSTICS");
  diagnostics_ = diagnostics && std::string(diagnostics) == "1";
  const char* filterBounds = std::getenv("PMJS_FILTER_BOUNDS");
  filterBoundsEnabled_ = !(filterBounds && std::string(filterBounds) == "0");
  presentation_.scaleMode = presentScaleModeFromEnvironment();
  hasFilterOverride_ =
      presentFilterOverrideFromEnvironment(&filterOverride_);
  presentation_.drawableWidth = width;
  presentation_.drawableHeight = height;
  recomputePresentation();
  glGetIntegerv(GL_MAX_TEXTURE_SIZE, &maxTextureSize_);
  if (maxTextureSize_ <= 0) {
    throw std::runtime_error("cannot query GL_MAX_TEXTURE_SIZE");
  }
  bool bgraSupported = false;
  if (const auto* extensions = reinterpret_cast<const char*>(glGetString(GL_EXTENSIONS))) {
    std::string_view list(extensions);
    std::size_t pos = 0;
    while (pos < list.size()) {
      const auto end = list.find(' ', pos);
      const auto token = list.substr(pos, end == std::string_view::npos ? std::string_view::npos : end - pos);
      if (token == "GL_EXT_texture_format_BGRA8888") { bgraSupported = true; break; }
      if (end == std::string_view::npos) break;
      pos = end + 1;
    }
  }
  images_.setSupportsBgraUpload(bgraSupported);
  using namespace renderer_shaders;
  generatedTextureProgram_ = linkProgram(vertexSource,
                                          generatedTextureFragmentSource);
  generatedTexturePremultipliedUniform_ = glGetUniformLocation(
    generatedTextureProgram_, "preservePremultiplied");
  presentationProgram_ = linkProgram(presentationVertexSource,
                                     presentationFragmentSource);
  presentationLayerUniform_ = glGetUniformLocation(presentationProgram_, "presentationLayer");
  presentationSceneUniform_ =
    glGetUniformLocation(presentationProgram_, "sceneImage");
  presentationOverlayUniform_ =
    glGetUniformLocation(presentationProgram_, "overlayImage");
  presentationVideoUniform_ =
    glGetUniformLocation(presentationProgram_, "videoImage");
  presentationUpperCanvasUniform_ =
    glGetUniformLocation(presentationProgram_, "upperCanvasImage");
  presentationRectUniform_ =
    glGetUniformLocation(presentationProgram_, "presentationRect");
  presentationColorMatrixUniform_ =
    glGetUniformLocation(presentationProgram_, "colorMatrix");
  presentationColorMatrixAlphaUniform_ =
    glGetUniformLocation(presentationProgram_, "colorMatrixAlpha");
  presentationToneEnabledUniform_ =
    glGetUniformLocation(presentationProgram_, "toneEnabled");
  presentationOpaqueBackgroundUniform_ =
    glGetUniformLocation(presentationProgram_, "opaqueBackground");
  presentationCanvasOpacityUniform_ =
    glGetUniformLocation(presentationProgram_, "canvasOpacity");
  presentationVideoOpacityUniform_ =
    glGetUniformLocation(presentationProgram_, "videoOpacity");
  presentationUpperCanvasOpacityUniform_ =
    glGetUniformLocation(presentationProgram_, "upperCanvasOpacity");
  presentationVideoPremultipliedUniform_ =
    glGetUniformLocation(presentationProgram_, "videoPremultiplied");
  presentationUpperCanvasPremultipliedUniform_ =
    glGetUniformLocation(presentationProgram_, "upperCanvasPremultiplied");
  spriteEffect_.program = linkProgram(vertexSource, withBlockSpriteSampling(spriteEffectFragmentSource).c_str());
  bitmapRegion_.program = linkProgram(bitmapRegionVertexSource().c_str(), withBlockSpriteSampling(bitmapRegionFragmentSource()).c_str());
  plainBitmapRegion_.program = linkProgram(bitmapRegionVertexSource().c_str(), plainBitmapRegionFragmentSource().c_str());
  directSprite_.program = linkProgram(vertexSource, directSpriteFragmentSource);
  clampedTiling_.program = linkProgram(vertexSource, clampedTilingFragmentSource);
  directSpriteColor_.program = linkProgram(vertexSource, directSpriteColorFragmentSource().c_str());
  graySprite_.program = linkProgram(vertexSource, directSpriteColorFragmentSource(true).c_str());
  matrixSprite_.program = linkProgram(vertexSource, directColorMatrixFragmentSource().c_str());
  for (auto* entry : {&spriteEffect_, &bitmapRegion_, &plainBitmapRegion_, &directSprite_, &directSpriteColor_, &clampedTiling_, &graySprite_, &matrixSprite_}) {
    auto& effect = *entry;
    effect.targetYDown = glGetUniformLocation(effect.program, "targetYDown");
    effect.vertices = glGetUniformLocation(effect.program, "spriteWorldVertices");
    effect.projection = glGetUniformLocation(effect.program, "spriteProjection");
    effect.packing = glGetUniformLocation(effect.program, "pixiSpritePacking");
    effect.premultiplied = glGetUniformLocation(effect.program, "texturePremultiplied");
    effect.frame = glGetUniformLocation(effect.program, "spriteFrame");
    effect.standalone = glGetUniformLocation(effect.program, "standaloneBitmapRegion");
    effect.tilingClamp = glGetUniformLocation(effect.program, "clampedTilingSampling");
    effect.tilingAtlas = glGetUniformLocation(effect.program, "atlasTilingSampling");
    effect.tilingTransform = glGetUniformLocation(effect.program, "tilingUvTransform");
    effect.tilingMapping = glGetUniformLocation(effect.program, "tilingAtlasMapping");
    effect.tilingBounds = glGetUniformLocation(effect.program, "tilingAtlasBounds");
    effect.nearest = glGetUniformLocation(effect.program, "nearestSampling");
    effect.textureSize =
      glGetUniformLocation(effect.program, "imageDimensions");
    effect.palette = glGetUniformLocation(effect.program, "paletteImage");
    effect.derivedImage = glGetUniformLocation(effect.program, "derivedImage");
    effect.derivedUvTransform = glGetUniformLocation(effect.program, "derivedUvTransform");
    effect.derivedAtlasOffset = glGetUniformLocation(effect.program, "derivedAtlasOffset");
    effect.derivedSampleBounds = glGetUniformLocation(effect.program, "derivedSampleBounds");
    effect.block.enabled = glGetUniformLocation(effect.program, "blockImage");
    effect.block.nearest = glGetUniformLocation(effect.program, "blockNearest");
    effect.block.grid = glGetUniformLocation(effect.program, "blockGrid");
    effect.block.tableWidth = glGetUniformLocation(effect.program, "blockTableWidth");
    effect.block.planar = glGetUniformLocation(effect.program, "blockPlanar");
    glUseProgram(effect.program);
    glUniform1i(glGetUniformLocation(effect.program, "blockTable"), 2);
    glUniform1i(glGetUniformLocation(effect.program, "paletteTable"), 3);
    glUniform1i(glGetUniformLocation(effect.program, "paletteBlocks"), 4);
    glUniform1i(glGetUniformLocation(effect.program, "paletteResidual"), 5);
    effect.blur =
      glGetUniformLocation(effect.program, "blurRadius");
    effect.maskEnabled =
      glGetUniformLocation(effect.program, "maskEnabled");
    effect.maskImage =
      glGetUniformLocation(effect.program, "maskImage");
    effect.maskTransform =
      glGetUniformLocation(effect.program, "maskTransform");
    effect.maskTextureSize =
      glGetUniformLocation(effect.program, "maskTextureSize");
    effect.screenHeight =
      glGetUniformLocation(effect.program, "screenHeight");
    effect.colorEnabled =
      glGetUniformLocation(effect.program, "spriteColorEnabled");
    effect.colorTone =
      glGetUniformLocation(effect.program, "spriteColorTone");
    effect.blendColor =
      glGetUniformLocation(effect.program, "spriteBlendColor");
    effect.matrixEnabled =
      glGetUniformLocation(effect.program, "colorMatrixEnabled");
    effect.matrix =
      glGetUniformLocation(effect.program, "colorMatrix");
    effect.matrixAlpha =
      glGetUniformLocation(effect.program, "colorMatrixAlpha");
  }
  clearTriangleProgram_ = linkProgram(vertexSource, withTriangleClipCoverage(clearTriangleFragmentSource).c_str());
  clearTrianglePointsUniform_ = glGetUniformLocation(clearTriangleProgram_, "points");
  clearTriangleNormalsUniform_ = glGetUniformLocation(clearTriangleProgram_, "inward");
  clearTriangleRectangleUniform_ = glGetUniformLocation(clearTriangleProgram_, "clearRectangle");
  clearPolygonCoverageUniform_ = glGetUniformLocation(clearTriangleProgram_, "polygonCoverageEnabled");
  clearPolygonOriginUniform_ = glGetUniformLocation(clearTriangleProgram_, "polygonOrigin");
  glUseProgram(clearTriangleProgram_);
  glUniform1i(glGetUniformLocation(clearTriangleProgram_, "polygonCoverage"), 0);
  primitiveSurfaceProgram_ = linkProgram(vertexSource,
                                          primitiveSurfaceFragmentSource);
  primitiveSurfaceSizeUniform_ =
    glGetUniformLocation(primitiveSurfaceProgram_, "surfaceSize");
  primitiveSurfaceKindUniform_ =
    glGetUniformLocation(primitiveSurfaceProgram_, "primitiveKind");
  primitiveSurfaceCenterUniform_ =
    glGetUniformLocation(primitiveSurfaceProgram_, "center");
  primitiveSurfaceRadiiUniform_ =
    glGetUniformLocation(primitiveSurfaceProgram_, "radii");
  primitiveSurfaceStopCountUniform_ =
    glGetUniformLocation(primitiveSurfaceProgram_, "stopCount");
  primitiveSurfaceOffsetsUniform_ =
    glGetUniformLocation(primitiveSurfaceProgram_, "stopOffsets");
  primitiveSurfaceColorsUniform_ =
    glGetUniformLocation(primitiveSurfaceProgram_, "stopColors");

  glGenVertexArrays(1, &vertexArray_);
  glGenBuffers(1, &vertexBuffer_);
  glBindVertexArray(vertexArray_);
  glBindBuffer(GL_ARRAY_BUFFER, vertexBuffer_);
  glEnableVertexAttribArray(0);
  glVertexAttribPointer(0, 2, GL_FLOAT, GL_FALSE, 12 * sizeof(float), nullptr);
  glEnableVertexAttribArray(1);
  glVertexAttribPointer(1, 2, GL_FLOAT, GL_FALSE, 12 * sizeof(float),
                        reinterpret_cast<void*>(2 * sizeof(float)));
  glEnableVertexAttribArray(2);
  glVertexAttribPointer(2, 4, GL_FLOAT, GL_FALSE, 12 * sizeof(float),
                        reinterpret_cast<void*>(4 * sizeof(float)));
  glEnableVertexAttribArray(3);
  glVertexAttribPointer(3, 4, GL_FLOAT, GL_FALSE, 12 * sizeof(float),
                        reinterpret_cast<void*>(8 * sizeof(float)));
  glGenTextures(1, &whiteTexture_);
  glBindTexture(GL_TEXTURE_2D, whiteTexture_);
  constexpr std::uint32_t white = 0xffffffffU;
  glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA, 1, 1, 0, GL_RGBA,
               GL_UNSIGNED_BYTE, &white);
  glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_NEAREST);
  glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_NEAREST);
  glGenTextures(1, &blackTexture_);
  glBindTexture(GL_TEXTURE_2D, blackTexture_);
  constexpr std::uint8_t black[4] = {0, 0, 0, 255};
  glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA, 1, 1, 0, GL_RGBA,
               GL_UNSIGNED_BYTE, black);
  glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_NEAREST);
  glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_NEAREST);
  glGenFramebuffers(1, &blackFramebuffer_);
  glBindFramebuffer(GL_FRAMEBUFFER, blackFramebuffer_);
  glFramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0,
                         GL_TEXTURE_2D, blackTexture_, 0);
  if (glCheckFramebufferStatus(GL_FRAMEBUFFER) != GL_FRAMEBUFFER_COMPLETE) {
    throw std::runtime_error("letterbox framebuffer is incomplete");
  }

  ensureTarget(sceneTarget_, width_, height_);
  glBindFramebuffer(GL_FRAMEBUFFER, 0);
  glEnable(GL_BLEND);
  glBlendFunc(GL_SRC_ALPHA, GL_ONE_MINUS_SRC_ALPHA);
  guard.active = false;
}

void Renderer::queryFilterProgramUniforms() {
  textureSizeUniform_ = glGetUniformLocation(program_, "imageDimensions");
  blurUniform_ = glGetUniformLocation(program_, "blurRadius");
  blurDirectionUniform_ = glGetUniformLocation(program_, "blurDirection");
  displacementEnabledUniform_ =
    glGetUniformLocation(program_, "displacementEnabled");
  displacementImageUniform_ =
    glGetUniformLocation(program_, "displacementImage");
  displacementBoundsUniform_ =
    glGetUniformLocation(program_, "displacementBounds");
  displacementScaleUniform_ =
    glGetUniformLocation(program_, "displacementScale");
  noiseGlitchEnabledUniform_ =
    glGetUniformLocation(program_, "noiseGlitchEnabled");
  noiseGlitchParametersUniform_ =
    glGetUniformLocation(program_, "noiseGlitchParameters");
  pixiFilterKindUniform_ = glGetUniformLocation(program_, "pixiFilterKind");
  pixiFilterParametersUniform_ = glGetUniformLocation(program_, "pixiFilterParameters");
  bloomImageUniform_ = glGetUniformLocation(program_, "bloomImage");
  premultipliedInputUniform_ =
    glGetUniformLocation(program_, "premultipliedInput");
  maskEnabledUniform_ = glGetUniformLocation(program_, "maskEnabled");
  maskImageUniform_ = glGetUniformLocation(program_, "maskImage");
  maskTransformUniform_ = glGetUniformLocation(program_, "maskTransform");
  maskFrameUniform_ = glGetUniformLocation(program_, "maskFrame");
  maskTextureSizeUniform_ = glGetUniformLocation(program_, "maskTextureSize");
  maskScreenHeightUniform_ = glGetUniformLocation(program_, "screenHeight");
  maskAlphaUniform_ = glGetUniformLocation(program_, "maskAlpha");
  maskUsesRedUniform_ = glGetUniformLocation(program_, "maskUsesRed");
  maskRotationUniform_ = glGetUniformLocation(program_, "maskRotation");
  maskLocalSizeUniform_ = glGetUniformLocation(program_, "maskLocalSize");
  colorMatrixEnabledUniform_ = glGetUniformLocation(program_, "colorMatrixEnabled");
  colorMatrixUniform_ = glGetUniformLocation(program_, "colorMatrix");
  colorMatrixAlphaUniform_ = glGetUniformLocation(program_, "colorMatrixAlpha");
  spriteColorEnabledUniform_ = glGetUniformLocation(program_, "spriteColorEnabled");
  spriteColorToneUniform_ = glGetUniformLocation(program_, "spriteColorTone");
  spriteBlendColorUniform_ = glGetUniformLocation(program_, "spriteBlendColor");
}

Renderer::TileProgramUniforms Renderer::queryTileProgramUniforms(std::uint32_t program) {
  TileProgramUniforms uniforms;
  uniforms.tileFrameEnabled = glGetUniformLocation(program, "tileFrameEnabled");
  uniforms.targetYDown = glGetUniformLocation(program, "targetYDown");
  uniforms.world = glGetUniformLocation(program, "world");
  uniforms.screen = glGetUniformLocation(program, "screenSize");
  uniforms.animation = glGetUniformLocation(program, "animationOffset");
  uniforms.tileOrigin = glGetUniformLocation(program, "tileOrigin");
  uniforms.textureSize = glGetUniformLocation(program, "imageDimensions");
  uniforms.color = glGetUniformLocation(program, "color");
  uniforms.overlayColor = glGetUniformLocation(program, "meshPostTintOverlayColor");
  uniforms.trianglePaintEnabled = glGetUniformLocation(program, "trianglePaintEnabled");
  uniforms.trianglePaint = glGetUniformLocation(program, "trianglePaint");
  uniforms.triangleCoverageEnabled = glGetUniformLocation(program, "triangleCoverageEnabled");
  uniforms.triangleCoverage = glGetUniformLocation(program, "triangleCoverage");
  uniforms.triangleSourceMappingEnabled = glGetUniformLocation(program, "triangleSourceMappingEnabled");
  uniforms.triangleSourceMapping = glGetUniformLocation(program, "triangleSourceMapping");
  uniforms.mvBlendEnabled = glGetUniformLocation(program, "mvBlendEnabled");
  uniforms.mvBounds = glGetUniformLocation(program, "mvBounds");
  uniforms.nearestSampling = glGetUniformLocation(program, "nearestSampling");
  uniforms.mvPremultipliedInput = glGetUniformLocation(program, "mvPremultipliedInput");
  uniforms.texturePremultiplied = glGetUniformLocation(program, "texturePremultiplied");
  uniforms.maskEnabled = glGetUniformLocation(program, "maskEnabled");
  uniforms.maskImage = glGetUniformLocation(program, "maskImage");
  uniforms.maskTransform = glGetUniformLocation(program, "maskTransform");
  uniforms.maskFrame = glGetUniformLocation(program, "maskFrame");
  uniforms.maskTextureSize = glGetUniformLocation(program, "maskTextureSize");
  uniforms.maskScreenHeight = glGetUniformLocation(program, "screenHeight");
  return uniforms;
}

void Renderer::createPixiPrograms(const std::string& precision) {
  targetProjectionLocations_.clear();
  using namespace renderer_shaders;
  const auto linkPixiProgram = [this, &precision](const char* vertex, const char* fragment) {
    const auto source = withBlockSpriteSampling(pixiFragmentSourceWithPrecision(fragment, precision));
    return linkProgram(vertex, source.c_str());
  };
  GLuint filter = 0;
  GLuint displacement = 0;
  GLuint simple = 0;
  GLuint multiTextureSprite = 0;
  GLuint compact = 0, compactFill = 0;
  GLuint tile = 0, fourTile = 0;
  GLuint nearestTile = 0, nearestFourTile = 0;
  GLuint meshOverlay = 0;
  GLuint canvasTriangleBitmap = 0;
  try {
    filter = linkPixiProgram(vertexSource, fragmentSource);
    try {
      displacement = linkPixiProgram(vertexSource, displacementFragmentSource);
    } catch (const std::exception& error) {
      displacement = 0;
      Log(LogLevel::Warning) << "[pmjs-renderer] displacement shader unavailable: " << error.what();
    }
    simple = linkPixiProgram(vertexSource, simpleFragmentSource);
    multiTextureSprite = linkPixiProgram(vertexSource,
      multiTextureSpriteFragmentSource);
    compact = linkPixiProgram(vertexSource, compactSpriteFragmentSource);
    std::string fillSource(compactSpriteFragmentSource);
    fillSource.insert(fillSource.find('\n') + 1, "#define PMJS_COMPACT_FILL\n");
    compactFill = linkPixiProgram(vertexSource, fillSource.c_str());
    tile = linkPixiProgram(tileVertexSource, tileFragmentSource);
    if (fourTileTextures_) {
      std::string vertex(tileVertexSource), fragment(tileFragmentSource);
      vertex.insert(vertex.find('\n') + 1, "#define PMJS_FOUR_TILE_TEXTURES\n");
      fragment.insert(fragment.find('\n') + 1, "#define PMJS_FOUR_TILE_TEXTURES\n");
      if (tileBatchTextureLimit_ == 2) fragment.insert(fragment.find('\n') + 1, "#define PMJS_TWO_TILE_TEXTURES\n");
      fourTile = linkPixiProgram(vertex.c_str(), fragment.c_str());
    }
    if (nearestTileShader_) {
      try {
        std::string vertex(tileVertexSource);
        vertex.insert(vertex.find('\n') + 1, "#define PMJS_NEAREST_TILE\n");
        nearestTile = linkPixiProgram(vertex.c_str(), nearestTileFragmentSource);
        if (fourTileTextures_) {
          std::string fragment(nearestTileFragmentSource);
          vertex.insert(vertex.find('\n') + 1, "#define PMJS_FOUR_TILE_TEXTURES\n");
          fragment.insert(fragment.find('\n') + 1, "#define PMJS_FOUR_TILE_TEXTURES\n");
          if (tileBatchTextureLimit_ == 2) fragment.insert(fragment.find('\n') + 1, "#define PMJS_TWO_TILE_TEXTURES\n");
          nearestFourTile = linkPixiProgram(vertex.c_str(), fragment.c_str());
        }
      } catch (const std::exception& error) {
        if (nearestTile) glDeleteProgram(nearestTile);
        if (nearestFourTile) glDeleteProgram(nearestFourTile);
        nearestTile = nearestFourTile = 0;
        Log(LogLevel::Warning) << "[pmjs-renderer] nearest tile shader unavailable: " << error.what();
      }
    }
    const auto overlaySource = meshPostTintOverlayFragmentSourceWithPrecision("mediump");
    meshOverlay = linkPixiProgram(tileVertexSource, overlaySource.c_str());
    const auto bitmapSource = meshPostTintOverlayFragmentSourceWithPrecision("mediump", true);
    canvasTriangleBitmap = linkPixiProgram(tileVertexSource, bitmapSource.c_str());
  } catch (...) {
    if (filter) glDeleteProgram(filter);
    if (displacement) glDeleteProgram(displacement);
    if (simple) glDeleteProgram(simple);
    if (multiTextureSprite) glDeleteProgram(multiTextureSprite);
    if (compact) glDeleteProgram(compact);
    if (compactFill) glDeleteProgram(compactFill);
    if (tile) glDeleteProgram(tile);
    if (fourTile) glDeleteProgram(fourTile);
    if (nearestTile) glDeleteProgram(nearestTile);
    if (nearestFourTile) glDeleteProgram(nearestFourTile);
    if (meshOverlay) glDeleteProgram(meshOverlay);
    if (canvasTriangleBitmap) glDeleteProgram(canvasTriangleBitmap);
    throw;
  }
  if (program_) glDeleteProgram(program_);
  if (displacement_.program) glDeleteProgram(displacement_.program);
  if (simpleProgram_) glDeleteProgram(simpleProgram_);
  if (multiTextureSprite_.program) glDeleteProgram(multiTextureSprite_.program);
  if (compactSprite_.program) glDeleteProgram(compactSprite_.program);
  if (compactFill_.program) glDeleteProgram(compactFill_.program);
  if (tileProgram_) glDeleteProgram(tileProgram_);
  if (fourTileProgram_) glDeleteProgram(fourTileProgram_);
  if (nearestTileProgram_) glDeleteProgram(nearestTileProgram_);
  if (nearestFourTileProgram_) glDeleteProgram(nearestFourTileProgram_);
  if (meshPostTintOverlayProgram_) glDeleteProgram(meshPostTintOverlayProgram_);
  if (canvasTriangleBitmapProgram_) glDeleteProgram(canvasTriangleBitmapProgram_);
  program_ = filter;
  displacement_.program = displacement;
  if (displacement) {
    displacement_.targetYDown = glGetUniformLocation(displacement, "targetYDown");
    displacement_.imageYDown = glGetUniformLocation(displacement, "imageYDown");
    displacement_.textureSize = glGetUniformLocation(displacement, "imageDimensions");
    displacement_.displacementImage = glGetUniformLocation(displacement, "displacementImage");
    displacement_.bounds = glGetUniformLocation(displacement, "displacementBounds");
    displacement_.scale = glGetUniformLocation(displacement, "displacementScale");
    glUseProgram(displacement);
    glUniform1i(glGetUniformLocation(displacement, "image"), 0);
    glUniform1i(displacement_.displacementImage, 2);
  } else {
    displacement_.targetYDown = displacement_.imageYDown = displacement_.textureSize = -1;
    displacement_.displacementImage = displacement_.bounds = displacement_.scale = -1;
  }
  simpleProgram_ = simple;
  multiTextureSprite_.program = multiTextureSprite;
  multiTextureSprite_.projection = glGetUniformLocation(multiTextureSprite, "spriteProjection");
  multiTextureSprite_.targetYDown = glGetUniformLocation(multiTextureSprite, "targetYDown");
  multiTextureSprite_.vertices = glGetUniformLocation(multiTextureSprite, "spriteWorldVertices");
  multiTextureSprite_.packing = glGetUniformLocation(multiTextureSprite, "pixiSpritePacking");
  glUseProgram(multiTextureSprite);
  for (std::size_t slot = 0; slot < multiTextureSprite_.images.size(); ++slot) {
    const std::string name = "image" + std::to_string(slot);
    multiTextureSprite_.images[slot] = glGetUniformLocation(multiTextureSprite, name.c_str());
    glUniform1i(multiTextureSprite_.images[slot], static_cast<GLint>(slot));
  }
  const auto compactUniforms = [](GLuint program) {
    CompactSpriteProgram result;
    result.program = program;
    result.projection = glGetUniformLocation(program, "spriteProjection");
    result.targetYDown = glGetUniformLocation(program, "targetYDown");
    result.vertices = glGetUniformLocation(program, "spriteWorldVertices");
    result.packing = glGetUniformLocation(program, "pixiSpritePacking");
    result.premultiplied = glGetUniformLocation(program, "texturePremultiplied");
    result.logicalSize = glGetUniformLocation(program, "logicalSize");
    result.atlasSize = glGetUniformLocation(program, "atlasSize");
    result.atlasOffset = glGetUniformLocation(program, "atlasOffset");
    result.contentBounds = glGetUniformLocation(program, "contentBounds");
    result.fill = glGetUniformLocation(program, "fillColor");
    glUseProgram(program);
    glUniform1i(glGetUniformLocation(program, "image"), 0);
    for (const auto& [name, unit] : std::array<std::pair<const char*, int>, 4>{
        {{"indexX", 2}, {"indexY", 3}, {"phaseX", 4}, {"phaseY", 5}}})
      glUniform1i(glGetUniformLocation(program, name), unit);
    return result;
  };
  compactSprite_ = compactUniforms(compact);
  compactFill_ = compactUniforms(compactFill);
  filterTargetYDownUniform_ = glGetUniformLocation(program_, "targetYDown");
  filterImageYDownUniform_ = glGetUniformLocation(program_, "imageYDown");
  simpleTargetYDownUniform_ = glGetUniformLocation(simpleProgram_, "targetYDown");
  simpleSpriteVerticesUniform_ = glGetUniformLocation(simpleProgram_, "spriteWorldVertices");
  simpleSpriteProjectionUniform_ = glGetUniformLocation(simpleProgram_, "spriteProjection");
  simpleSpritePackingUniform_ = glGetUniformLocation(simpleProgram_, "pixiSpritePacking");
  simpleSpritePremultipliedUniform_ = glGetUniformLocation(simpleProgram_, "texturePremultiplied");
  simpleTilingClampUniform_ = glGetUniformLocation(simpleProgram_, "clampedTilingSampling");
  simpleTilingAtlasUniform_ = glGetUniformLocation(simpleProgram_, "atlasTilingSampling");
  simpleTilingTransformUniform_ = glGetUniformLocation(simpleProgram_, "tilingUvTransform");
  simpleTilingMappingUniform_ = glGetUniformLocation(simpleProgram_, "tilingAtlasMapping");
  simpleTilingBoundsUniform_ = glGetUniformLocation(simpleProgram_, "tilingAtlasBounds");
  simpleTextureSizeUniform_ = glGetUniformLocation(simpleProgram_, "imageDimensions");
  simplePaletteUniform_ = glGetUniformLocation(simpleProgram_, "paletteImage");
  simpleDerivedImageUniform_ = glGetUniformLocation(simpleProgram_, "derivedImage");
  simpleDerivedNearestUniform_ = glGetUniformLocation(simpleProgram_, "derivedNearest");
  simpleDerivedAtlasOffsetUniform_ = glGetUniformLocation(simpleProgram_, "derivedAtlasOffset");
  simpleDerivedUvTransformUniform_ = glGetUniformLocation(simpleProgram_, "derivedUvTransform");
  simpleDerivedSampleBoundsUniform_ = glGetUniformLocation(simpleProgram_, "derivedSampleBounds");
  simpleBlock_.enabled = glGetUniformLocation(simpleProgram_, "blockImage");
  simpleBlock_.nearest = glGetUniformLocation(simpleProgram_, "blockNearest");
  simpleBlock_.grid = glGetUniformLocation(simpleProgram_, "blockGrid");
  simpleBlock_.tableWidth = glGetUniformLocation(simpleProgram_, "blockTableWidth");
  simpleBlock_.planar = glGetUniformLocation(simpleProgram_, "blockPlanar");
  glUseProgram(simpleProgram_);
  glUniform1i(glGetUniformLocation(simpleProgram_, "blockTable"), 2);
  glUniform1i(glGetUniformLocation(simpleProgram_, "paletteTable"), 3);
  glUniform1i(glGetUniformLocation(simpleProgram_, "paletteBlocks"), 4);
  glUniform1i(glGetUniformLocation(simpleProgram_, "paletteResidual"), 5);
  tileProgram_ = tile;
  fourTileProgram_ = fourTile;
  nearestTileProgram_ = nearestTile;
  nearestFourTileProgram_ = nearestFourTile;
  if (nearestTileProgram_) nearestTileUniforms_ = queryTileProgramUniforms(nearestTileProgram_);
  if (nearestFourTileProgram_) {
    nearestFourTileUniforms_ = queryTileProgramUniforms(nearestFourTileProgram_);
    glUseProgram(nearestFourTileProgram_);
    for (int slot = 0; slot < tileBatchTextureLimit_; ++slot)
      glUniform1i(glGetUniformLocation(nearestFourTileProgram_, ("tileImage" + std::to_string(slot)).c_str()), slot);
  }
  if (fourTileProgram_) {
    fourTileUniforms_ = queryTileProgramUniforms(fourTileProgram_);
    glUseProgram(fourTileProgram_);
    for (int slot = 0; slot < tileBatchTextureLimit_; ++slot)
      glUniform1i(glGetUniformLocation(fourTileProgram_, ("tileImage" + std::to_string(slot)).c_str()), slot);
  }
  meshPostTintOverlayProgram_ = meshOverlay;
  canvasTriangleBitmapProgram_ = canvasTriangleBitmap;
  queryFilterProgramUniforms();
  tileUniforms_ = queryTileProgramUniforms(tileProgram_);
  meshPostTintOverlayUniforms_ = queryTileProgramUniforms(meshPostTintOverlayProgram_);
  canvasTriangleBitmapUniforms_ = queryTileProgramUniforms(canvasTriangleBitmapProgram_);
}

void Renderer::configurePixiFragmentPrecision(const std::string& precision) {
  if (precision != "highp" && precision != "mediump" && precision != "lowp") {
    throw std::invalid_argument("Pixi fragment precision requires highp, mediump, or lowp");
  }
  if (pixiPrecisionConfigured_) {
    if (precision != pixiFragmentPrecision_) {
      throw std::runtime_error("Pixi fragment precision is already configured");
    }
    return;
  }
  if (!program_ || precision != pixiFragmentPrecision_) {
    createPixiPrograms(precision);
    pixiFragmentPrecision_ = precision;
  }
  pixiPrecisionConfigured_ = true;
}

const Renderer::FilterProgram& Renderer::filterProgram(std::uint32_t handle) const {
  if (handle == 0 || handle > filterPrograms_.size()) {
    throw std::invalid_argument("invalid filter program handle");
  }
  return filterPrograms_[handle - 1];
}

std::uint32_t Renderer::createFilterProgram(const std::string& fragmentSource, const std::string& vertexSource) {
  if (fragmentSource.empty() || fragmentSource.size() > 65536 ||
      fragmentSource.find('\0') != std::string::npos) {
    throw std::invalid_argument("invalid filter fragment source");
  }
  std::string source = fragmentSource;
  const auto first = source.find_first_not_of(" \t\r\n\f\v");
  if (first == std::string::npos || source.compare(first, 9, "precision") != 0) {
    // Implicit desktop-GL mediump arithmetic retains full float precision.
    // Use full precision here as well; explicit shader declarations stay intact.
    const auto precision = pixiFragmentPrecision_ == "mediump" ? "highp" : pixiFragmentPrecision_;
    source = "precision " + precision + " float;\n" + source;
  }
  source = "precision highp sampler2D;\n" + source;

  for (std::size_t index = 0; index < filterPrograms_.size(); ++index) {
    if (filterPrograms_[index].source == vertexSource + "\n" + source) return index + 1;
  }
  if (filterPrograms_.size() >= 128) {
    throw std::runtime_error("custom filter program budget exhausted");
  }
  constexpr const char* vertex = R"(
    attribute vec2 position;
    attribute vec2 uv;
    uniform bool pmjsTargetYDown;
    uniform vec2 pmjsScreenSize;
    uniform vec4 pmjsFilterFrame;
    uniform vec2 pmjsFilterTextureSize;
    varying vec2 vTextureCoord;
    void main() {
      gl_Position = vec4(position.x, pmjsTargetYDown ? -position.y : position.y, 0.0, 1.0);
      vec2 screen = vec2(uv.x, 1.0 - uv.y) * pmjsScreenSize;
      vTextureCoord = (screen - pmjsFilterFrame.xy) / pmjsFilterTextureSize;
    }
  )";
  if (vertexSource.size() > 65536 || vertexSource.find('\0') != std::string::npos)
    throw std::invalid_argument("invalid filter vertex source");
  const GLuint program = linkProgram(vertexSource.empty() ? vertex : vertexSource.c_str(), source.c_str());
  try {
    FilterProgram result{program, vertexSource + "\n" + source, !vertexSource.empty(), {}};
    constexpr std::array<const char*, 4> builtInUniformNames{
      "projectionMatrix", "filterArea", "filterClamp", "uSampler"};
    for (std::size_t index = 0; index < builtInUniformNames.size(); ++index) {
      result.builtInUniformLocations[index] =
        glGetUniformLocation(program, builtInUniformNames[index]);
    }
    const auto normalizeLines = [](const std::string& text) {
      std::string normalized;
      normalized.reserve(text.size());
      for (std::size_t index = 0; index < text.size(); ++index) {
        if (text[index] == '\r' && index + 1 < text.size() && text[index + 1] == '\n') continue;
        normalized.push_back(text[index]);
      }
      return normalized;
    };
    result.identityColorMatrixContract =
        normalizeLines(vertexSource) == shaders::colorMatrixVertex &&
        normalizeLines(source) == std::string("precision highp sampler2D;\nprecision highp float;\n") +
            shaders::colorMatrixFragment;
    GLint uniformCount = 0;
    GLint uniformNameSize = 0;
    glGetProgramiv(program, GL_ACTIVE_UNIFORMS, &uniformCount);
    glGetProgramiv(program, GL_ACTIVE_UNIFORM_MAX_LENGTH, &uniformNameSize);
    int total = 0;
    for (GLint index = 0; index < uniformCount; ++index) {
      std::vector<char> name(std::max(1, uniformNameSize));
      GLint count = 0;
      GLenum type = 0;
      GLsizei length = 0;
      glGetActiveUniform(program, index, name.size(), &length, &count, &type, name.data());
      const std::string key(name.data(), length);
      if (key == "pmjsScreenSize" || key == "pmjsFilterFrame" ||
          key == "pmjsFilterTextureSize" || key == "pmjsTargetYDown") continue;
      if (key == "projectionMatrix") {
        if (type != GL_FLOAT_MAT3 || count != 1) throw std::invalid_argument("filter projection must be mat3");
        continue;
      }
      if (key == "filterArea" || key == "filterClamp") {
        if (type != GL_FLOAT_VEC4 || count != 1) {
          throw std::invalid_argument("custom filter built-in must be vec4: " + key);
        }
        continue;
      }
      if (key == "uSampler") {
        if (type != GL_SAMPLER_2D || count != 1) {
          throw std::invalid_argument("custom filter uSampler must be sampler2D");
        }
        continue;
      }
      int components = 0;
      switch (type) {
        case GL_FLOAT: case GL_INT: case GL_BOOL: case GL_SAMPLER_2D: components = 1; break;
        case GL_FLOAT_VEC2: case GL_INT_VEC2: case GL_BOOL_VEC2: components = 2; break;
        case GL_FLOAT_VEC3: case GL_INT_VEC3: case GL_BOOL_VEC3: components = 3; break;
        case GL_FLOAT_VEC4: case GL_INT_VEC4: case GL_BOOL_VEC4: components = 4; break;
        case GL_FLOAT_MAT2: components = 4; break;
        case GL_FLOAT_MAT3: components = 9; break;
        case GL_FLOAT_MAT4: components = 16; break;
        default: throw std::invalid_argument("unsupported custom filter uniform: " + key);
      }
      if (count < 1 || count > (4096 - total) / components) {
        throw std::invalid_argument("custom filter uniform capacity exceeded");
      }
      total += components * count;
      result.uniforms.push_back({key, type, glGetUniformLocation(program, key.c_str()),
        components, count});
    }
    if (result.identityColorMatrixContract) result.identityVertexLength = vertexSource.size();
    filterPrograms_.push_back(std::move(result));
    return filterPrograms_.size();
  } catch (...) {
    glDeleteProgram(program);
    throw;
  }
}

std::uint32_t Renderer::registerFilterPlan(const std::shared_ptr<CustomFilterPlan>& plan) {
  if (!plan || plan->passes.empty())
    throw std::invalid_argument("custom filter plan requires at least one pass");
  ++filterPlanRegistrations_;
  if ((filterPlanRegistrations_ & 63U) == 0 || filterPlans_.size() >= 4096) {
    std::erase_if(filterPlans_, [](const auto& entry) { return entry.second.expired(); });
  }
  if (filterPlans_.size() >= 4096 || nextFilterPlan_ == 0xffffffffU)
    throw std::runtime_error("custom filter plan budget exhausted");
  for (float resolution : plan->resolutions) {
    if (plan->frame[2] * resolution > maxTextureSize_ || plan->frame[3] * resolution > maxTextureSize_)
      throw std::invalid_argument("custom filter target exceeds texture size");
  }
  std::size_t retainedCount = 0;
  for (const auto& pass : plan->passes) for (const auto& sampler : pass.samplers)
    retainedCount += sampler.image != 0;
  plan->retainedImages.reserve(retainedCount);
  plan->images = &images_;
  plan->lifetime = filterPlanLifetime_;
  for (const auto& pass : plan->passes) for (const auto& sampler : pass.samplers) {
    if (!sampler.image) continue;
    if (!images_.beginUse(sampler.image)) throw std::invalid_argument("cannot retain filter sampler");
    plan->retainedImages.push_back(sampler.image);
  }
  const auto handle = nextFilterPlan_++;
  filterPlans_[handle] = plan;
  return handle;
}

void Renderer::ensureIdentityFilterProgram(std::uint32_t handle) {
  auto& result = filterPrograms_.at(handle - 1);
  if (result.identityProgram) return;
  const auto vertexSource = result.source.substr(0, result.identityVertexLength);
  const auto source = result.source.substr(result.identityVertexLength + 1);
  constexpr std::array<const char*, 4> builtInUniformNames{
    "projectionMatrix", "filterArea", "filterClamp", "uSampler"};
  std::array<int, 4> builtInLocations{};
  auto identitySource = source;
  constexpr std::array<float, 20> identity{1, 0, 0, 0, 0, 0, 1, 0, 0, 0,
                                           0, 0, 1, 0, 0, 0, 0, 0, 1, 0};
  for (std::size_t index = 0; index < identity.size(); ++index) {
    const auto coefficient = "m[" + std::to_string(index) + "]";
    for (auto at = identitySource.find(coefficient); at != std::string::npos;
         at = identitySource.find(coefficient, at + 3)) {
      identitySource.replace(at, coefficient.size(), identity[index] == 1 ? "1.0" : "0.0");
    }
  }
  // Keep un-premultiplication, mixing and re-premultiplication, as well as
  // the original vertex program and sampling. Only exact matrix constants fold.
  std::vector<int> locations;
  locations.reserve(result.uniforms.size());
  const auto program = linkProgram(vertexSource.c_str(), identitySource.c_str());
  try {
    for (std::size_t index = 0; index < builtInUniformNames.size(); ++index)
      builtInLocations[index] = glGetUniformLocation(program, builtInUniformNames[index]);
    for (const auto& uniform : result.uniforms)
      locations.push_back(glGetUniformLocation(program, uniform.name.c_str()));
    result.identityUniformLocations = std::move(locations);
    result.identityBuiltInUniformLocations = builtInLocations;
    result.identityProgram = program;
  } catch (...) {
    glDeleteProgram(program);
    throw;
  }
}

bool Renderer::releaseFilterPlan(std::uint32_t handle) {
  return filterPlans_.erase(handle) != 0;
}

Renderer::~Renderer() { releaseResources(); }

void Renderer::releaseResources(bool constructorFailure) {
  if (constructorFailure) {
    glUseProgram(0);
    glBindVertexArray(0);
    glBindBuffer(GL_ARRAY_BUFFER, 0);
    glBindTexture(GL_TEXTURE_2D, 0);
    glBindRenderbuffer(GL_RENDERBUFFER, 0);
    glBindFramebuffer(GL_FRAMEBUFFER, 0);
  }
  discardCommandsFrom(0);
  filterPlanLifetime_.reset();
  glDeleteVertexArrays(1, &customFilterVertexArray_);
  glDeleteBuffers(1, &customFilterVertexBuffer_);
  for (auto& target : customPassTargets_) destroyTarget(target);
  destroyTarget(filterIntermediateTarget_);
  for (auto& cached : filterTargetCache_) destroyTarget(cached.target);
  stats_.rendererTargetCacheBytes = 0;
  for (const auto& filter : filterPrograms_) {
    glDeleteProgram(filter.program);
    if (filter.identityProgram) glDeleteProgram(filter.identityProgram);
  }
  if (presentationVideo_) images_.release(presentationVideo_);
  if (presentationUpperCanvas_) images_.release(presentationUpperCanvas_);
  if (presentationOverlay_) images_.release(presentationOverlay_);
  if (runtimeOverlay_) images_.release(runtimeOverlay_);
  while (!tileLayers_.empty()) destroyTileLayer(tileLayers_.begin()->first);
  for (std::size_t index = 0; index < primitiveSurfaces_.size(); ++index) {
    auto& surface = primitiveSurfaces_[index];
    if (surface.live) releasePrimitiveSurface(
      makePrimitiveSurfaceHandle(index, surface.generation));
  }
  destroyTarget(sceneTarget_);
  destroyTarget(offscreenTarget_);
  destroyTarget(effectTarget_);
  destroyTarget(filterTarget_);
  destroyTarget(toneOverlayTarget_);
  destroyTarget(bloomTarget_);
  for (auto& target : groupTargets_) destroyTarget(target);
  for (auto& target : customFilterTargets_) destroyTarget(target);
  if (whiteTexture_) glDeleteTextures(1, &whiteTexture_);
  if (blackFramebuffer_) glDeleteFramebuffers(1, &blackFramebuffer_);
  if (blackTexture_) glDeleteTextures(1, &blackTexture_);
  if (vertexBuffer_) glDeleteBuffers(1, &vertexBuffer_);
  if (vertexArray_) glDeleteVertexArrays(1, &vertexArray_);
  if (program_) glDeleteProgram(program_);
  if (displacement_.program) glDeleteProgram(displacement_.program);
  if (simpleProgram_) glDeleteProgram(simpleProgram_);
  if (multiTextureSprite_.program) glDeleteProgram(multiTextureSprite_.program);
  if (compactSprite_.program) glDeleteProgram(compactSprite_.program);
  if (compactFill_.program) glDeleteProgram(compactFill_.program);
  if (generatedTextureProgram_) glDeleteProgram(generatedTextureProgram_);
  if (presentationProgram_) glDeleteProgram(presentationProgram_);
  if (spriteEffect_.program) glDeleteProgram(spriteEffect_.program);
  if (bitmapRegion_.program) glDeleteProgram(bitmapRegion_.program);
  if (plainBitmapRegion_.program) glDeleteProgram(plainBitmapRegion_.program);
  if (directSprite_.program) glDeleteProgram(directSprite_.program);
  if (clampedTiling_.program) glDeleteProgram(clampedTiling_.program);
  if (directSpriteColor_.program) glDeleteProgram(directSpriteColor_.program);
  if (graySprite_.program) glDeleteProgram(graySprite_.program);
  if (matrixSprite_.program) glDeleteProgram(matrixSprite_.program);
  if (tileProgram_) glDeleteProgram(tileProgram_);
  if (fourTileProgram_) glDeleteProgram(fourTileProgram_);
  if (nearestTileProgram_) glDeleteProgram(nearestTileProgram_);
  if (nearestFourTileProgram_) glDeleteProgram(nearestFourTileProgram_);
  if (meshPostTintOverlayProgram_) glDeleteProgram(meshPostTintOverlayProgram_);
  if (canvasTriangleBitmapProgram_) glDeleteProgram(canvasTriangleBitmapProgram_);
  if (clearTriangleProgram_) glDeleteProgram(clearTriangleProgram_);
  if (primitiveSurfaceProgram_) glDeleteProgram(primitiveSurfaceProgram_);
  for (const auto& [key, shader] : shaderStages_) glDeleteShader(shader);
  shaderStages_.clear();
  shaderStageSourceBytes_ = 0;
}

PrimitiveSurfaceHandle Renderer::makePrimitiveSurfaceHandle(
    std::size_t index, std::uint16_t generation) {
  return primitiveSurfaceTag |
    (static_cast<std::uint32_t>(generation & primitiveSurfaceGenerationMask) << 16U) |
    static_cast<std::uint32_t>(index + 1U);
}

Renderer::PrimitiveSurfaceResource* Renderer::lookupPrimitiveSurface(
    PrimitiveSurfaceHandle handle) {
  if ((handle & 0xc0000000U) != primitiveSurfaceTag) return nullptr;
  const std::uint32_t encodedIndex = handle & primitiveSurfaceIndexMask;
  if (encodedIndex == 0) return nullptr;
  const std::size_t index = encodedIndex - 1U;
  const auto generation = static_cast<std::uint16_t>(
    (handle >> 16U) & primitiveSurfaceGenerationMask);
  if (index >= primitiveSurfaces_.size()) return nullptr;
  auto& surface = primitiveSurfaces_[index];
  return surface.live && surface.generation == generation ? &surface : nullptr;
}

std::optional<Renderer::PrimitiveSurfaceInfo> Renderer::createPrimitiveSurface(
    int width, int height) {
  if (width <= 0 || height <= 0 || width > maxTextureSize_ ||
      height > maxTextureSize_) return std::nullopt;
  const std::uint64_t byteCount = static_cast<std::uint64_t>(width) * height * 4U;
  if (byteCount > 64U * 1024U * 1024U) return std::nullopt;
  GLint previousTexture = 0;
  GLint previousUnpackAlignment = 0;
  glGetIntegerv(GL_TEXTURE_BINDING_2D, &previousTexture);
  glGetIntegerv(GL_UNPACK_ALIGNMENT, &previousUnpackAlignment);
  auto image = images_.createRenderTarget(width, height);
  if (!image) {
    glBindTexture(GL_TEXTURE_2D, static_cast<GLuint>(previousTexture));
    glPixelStorei(GL_UNPACK_ALIGNMENT, previousUnpackAlignment);
    return std::nullopt;
  }
  GLint previousFramebuffer = 0;
  glGetIntegerv(GL_FRAMEBUFFER_BINDING, &previousFramebuffer);
  std::uint32_t framebuffer = 0;
  glGenFramebuffers(1, &framebuffer);
  glBindFramebuffer(GL_FRAMEBUFFER, framebuffer);
  glFramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D,
                         image->texture, 0);
  if (diagnostics_) ++stats_.framebufferChecks;
  if (!framebuffer ||
      glCheckFramebufferStatus(GL_FRAMEBUFFER) != GL_FRAMEBUFFER_COMPLETE) {
    if (framebuffer) glDeleteFramebuffers(1, &framebuffer);
    images_.release(image->handle);
    glBindFramebuffer(GL_FRAMEBUFFER, previousFramebuffer);
    glBindTexture(GL_TEXTURE_2D, static_cast<GLuint>(previousTexture));
    glPixelStorei(GL_UNPACK_ALIGNMENT, previousUnpackAlignment);
    return std::nullopt;
  }
  std::size_t index = 0;
  while (index < primitiveSurfaces_.size() && primitiveSurfaces_[index].live) ++index;
  if (index >= primitiveSurfaceIndexMask) {
    glDeleteFramebuffers(1, &framebuffer);
    images_.release(image->handle);
    glBindFramebuffer(GL_FRAMEBUFFER, previousFramebuffer);
    glBindTexture(GL_TEXTURE_2D, static_cast<GLuint>(previousTexture));
    glPixelStorei(GL_UNPACK_ALIGNMENT, previousUnpackAlignment);
    return std::nullopt;
  }
  if (index == primitiveSurfaces_.size()) primitiveSurfaces_.emplace_back();
  auto& surface = primitiveSurfaces_[index];
  surface.image = image->handle;
  surface.framebuffer = framebuffer;
  surface.width = width;
  surface.height = height;
  surface.live = true;
  const auto handle = makePrimitiveSurfaceHandle(index, surface.generation);
  glBindFramebuffer(GL_FRAMEBUFFER, previousFramebuffer);
  glBindTexture(GL_TEXTURE_2D, static_cast<GLuint>(previousTexture));
  glPixelStorei(GL_UNPACK_ALIGNMENT, previousUnpackAlignment);
  return PrimitiveSurfaceInfo{handle, *image};
}

bool Renderer::renderPrimitiveSurface(
    PrimitiveSurfaceHandle handle, const std::array<float, 4>& clearColor,
    const std::vector<PrimitiveSurfacePrimitive>& primitives) {
  auto* surface = lookupPrimitiveSurface(handle);
  if (!surface || primitives.size() > 4096) return false;
  for (const float channel : clearColor) {
    if (!std::isfinite(channel) || channel < 0 || channel > 1) return false;
  }
  for (const auto& primitive : primitives) {
    if (primitive.stopCount == 0 || primitive.stopCount > 3 ||
        static_cast<std::uint8_t>(primitive.kind) > 1 ||
        static_cast<std::uint8_t>(primitive.composition) > 1) return false;
    for (const float value : primitive.bounds) if (!std::isfinite(value)) return false;
    for (const float value : primitive.center) if (!std::isfinite(value)) return false;
    for (const float value : primitive.radii) if (!std::isfinite(value)) return false;
    float previousOffset = -1.0F;
    for (std::size_t stop = 0; stop < primitive.stopCount; ++stop) {
      const float offset = primitive.offsets[stop];
      if (!std::isfinite(offset) || offset < 0 || offset > 1 ||
          offset < previousOffset) return false;
      previousOffset = offset;
      for (const float channel : primitive.colors[stop]) {
        if (!std::isfinite(channel) || channel < 0 || channel > 1) return false;
      }
    }
    if (primitive.kind == PrimitiveSurfacePrimitive::Kind::concentricRadialGradient &&
        (primitive.radii[0] < 0 || primitive.radii[1] <= primitive.radii[0])) {
      return false;
    }
  }
  if (!images_.preservePixelReads(surface->image)) return false;
  GLint previousFramebuffer = 0;
  GLint previousViewport[4]{};
  GLint previousProgram = 0;
  GLint previousVertexArray = 0;
  GLint previousArrayBuffer = 0;
  GLint previousBlendSourceRgb = 0, previousBlendDestinationRgb = 0;
  GLint previousBlendSourceAlpha = 0, previousBlendDestinationAlpha = 0;
  GLfloat previousClearColor[4]{};
  const GLboolean scissorWasEnabled = glIsEnabled(GL_SCISSOR_TEST);
  const GLboolean blendWasEnabled = glIsEnabled(GL_BLEND);
  glGetIntegerv(GL_FRAMEBUFFER_BINDING, &previousFramebuffer);
  glGetIntegerv(GL_VIEWPORT, previousViewport);
  glGetIntegerv(GL_CURRENT_PROGRAM, &previousProgram);
  glGetIntegerv(GL_VERTEX_ARRAY_BINDING, &previousVertexArray);
  glGetIntegerv(GL_ARRAY_BUFFER_BINDING, &previousArrayBuffer);
  glGetIntegerv(GL_BLEND_SRC_RGB, &previousBlendSourceRgb);
  glGetIntegerv(GL_BLEND_DST_RGB, &previousBlendDestinationRgb);
  glGetIntegerv(GL_BLEND_SRC_ALPHA, &previousBlendSourceAlpha);
  glGetIntegerv(GL_BLEND_DST_ALPHA, &previousBlendDestinationAlpha);
  glGetFloatv(GL_COLOR_CLEAR_VALUE, previousClearColor);
  glBindFramebuffer(GL_FRAMEBUFFER, surface->framebuffer);
  glViewport(0, 0, surface->width, surface->height);
  glDisable(GL_SCISSOR_TEST);
  glClearColor(clearColor[0], clearColor[1], clearColor[2], clearColor[3]);
  glClear(GL_COLOR_BUFFER_BIT);
  glUseProgram(primitiveSurfaceProgram_);
  glBindVertexArray(vertexArray_);
  glUniform2f(primitiveSurfaceSizeUniform_, static_cast<float>(surface->width),
              static_cast<float>(surface->height));

  for (const auto& primitive : primitives) {
    const float x0 = primitive.bounds[0];
    const float y0 = primitive.bounds[1];
    const float x1 = x0 + primitive.bounds[2];
    const float y1 = y0 + primitive.bounds[3];
    if (!std::isfinite(x0) || !std::isfinite(y0) || !std::isfinite(x1) ||
        !std::isfinite(y1) || x1 <= x0 || y1 <= y0) continue;
    const auto clipX = [&](float x) { return x / surface->width * 2.0F - 1.0F; };
    const auto clipY = [&](float y) { return 1.0F - y / surface->height * 2.0F; };
    const float left = clipX(x0), right = clipX(x1);
    const float top = clipY(y0), bottom = clipY(y1);
    const std::array<float, 72> vertices = {
      left, top, 0, 0, 1, 1, 1, 1, 0, 0, 1, 1,
      right, top, 1, 0, 1, 1, 1, 1, 0, 0, 1, 1,
      right, bottom, 1, 1, 1, 1, 1, 1, 0, 0, 1, 1,
      left, top, 0, 0, 1, 1, 1, 1, 0, 0, 1, 1,
      right, bottom, 1, 1, 1, 1, 1, 1, 0, 0, 1, 1,
      left, bottom, 0, 1, 1, 1, 1, 1, 0, 0, 1, 1,
    };
    glBindBuffer(GL_ARRAY_BUFFER, vertexBuffer_);
    glBufferData(GL_ARRAY_BUFFER, sizeof(vertices), vertices.data(), GL_STREAM_DRAW);
    if (diagnostics_) ++stats_.bufferUploads;
    glUniform1i(primitiveSurfaceKindUniform_,
      primitive.kind ==
        PrimitiveSurfacePrimitive::Kind::concentricRadialGradient ? 1 : 0);
    glUniform2fv(primitiveSurfaceCenterUniform_, 1, primitive.center.data());
    glUniform2fv(primitiveSurfaceRadiiUniform_, 1, primitive.radii.data());
    glUniform1i(primitiveSurfaceStopCountUniform_, primitive.stopCount);
    glUniform1fv(primitiveSurfaceOffsetsUniform_, 3, primitive.offsets.data());
    glUniform4fv(primitiveSurfaceColorsUniform_, 3, primitive.colors[0].data());
    switch (primitive.composition) {
      case PrimitiveComposition::sourceOver:
        glBlendFuncSeparate(GL_ONE, GL_ONE_MINUS_SRC_ALPHA,
                            GL_ONE, GL_ONE_MINUS_SRC_ALPHA);
        break;
      case PrimitiveComposition::additive:
        glBlendFuncSeparate(GL_ONE, GL_ONE, GL_ONE, GL_ONE);
        break;
    }
    glEnable(GL_BLEND);
    glDrawArrays(GL_TRIANGLES, 0, 6);
    if (diagnostics_) ++stats_.drawCalls;
  }
  glBindFramebuffer(GL_FRAMEBUFFER, previousFramebuffer);
  glViewport(previousViewport[0], previousViewport[1], previousViewport[2],
             previousViewport[3]);
  glUseProgram(static_cast<GLuint>(previousProgram));
  glBindVertexArray(static_cast<GLuint>(previousVertexArray));
  glBindBuffer(GL_ARRAY_BUFFER, static_cast<GLuint>(previousArrayBuffer));
  glBlendFuncSeparate(previousBlendSourceRgb, previousBlendDestinationRgb,
                      previousBlendSourceAlpha, previousBlendDestinationAlpha);
  if (blendWasEnabled) glEnable(GL_BLEND); else glDisable(GL_BLEND);
  if (scissorWasEnabled) glEnable(GL_SCISSOR_TEST); else glDisable(GL_SCISSOR_TEST);
  glClearColor(previousClearColor[0], previousClearColor[1],
               previousClearColor[2], previousClearColor[3]);
  return true;
}

bool Renderer::clearImageTriangles(ImageHandle handle, const std::vector<float>& triangles,
    const std::vector<float>& rectangles, const std::vector<float>& suppliedNormals,
    const std::vector<std::uint32_t>& polygonSizes) {
  const auto image = images_.lookup(handle);
  const bool polygons = !polygonSizes.empty();
#ifndef PMJS_HAS_SKIA65
  if (polygons) return false;
#endif
  std::size_t coordinateCount = 0;
  for (auto size : polygonSizes) {
    if (size < 3 || size > 32) return false;
    coordinateCount += size * 2;
  }
  const auto count = polygons ? polygonSizes.size() : triangles.size() / 6;
  if (!image || !images_.isRenderTarget(handle) || count > 4096 ||
      (polygons ? coordinateCount != triangles.size() : triangles.size() % 6 != 0)) return false;
  for (const float value : triangles) if (!std::isfinite(value)) return false;
  if (!rectangles.empty() && rectangles.size() != count * 4) return false;
  for (std::size_t index = 0; index < rectangles.size(); ++index) {
    if (!std::isfinite(rectangles[index]) || (index % 4 >= 2 && rectangles[index] < 0)) return false;
  }
  for (std::size_t index = 0; index < rectangles.size(); index += 4) {
    if (!std::isfinite(rectangles[index] + rectangles[index + 2]) ||
        !std::isfinite(rectangles[index + 1] + rectangles[index + 3])) return false;
  }
  if (!suppliedNormals.empty() && suppliedNormals.size() != triangles.size()) return false;
  for (float normal : suppliedNormals) if (!std::isfinite(normal)) return false;
  // Validate the whole batch before modifying any target pixels.
  for (std::size_t offset = 0; !polygons && offset < triangles.size(); offset += 6) {
    const auto* p = triangles.data() + offset;
    const float area = (p[2] - p[0]) * (p[5] - p[1]) - (p[4] - p[0]) * (p[3] - p[1]);
    if (!std::isfinite(area)) return false;
    for (std::size_t edge = 0; edge < 3; ++edge) {
      const auto next = (edge + 1) % 3;
      const float dx = p[next * 2] - p[edge * 2];
      const float dy = p[next * 2 + 1] - p[edge * 2 + 1];
      if (!std::isfinite(dx * dx + dy * dy)) return false;
    }
  }
  if (triangles.empty()) return true;
  if (!images_.preservePixelReads(handle)) return false;

  struct SavedState {
    GLint framebuffer, viewport[4], program, vao, buffer, activeTexture, texture;
    GLint blendRgbSource, blendRgbDestination, blendAlphaSource, blendAlphaDestination;
    GLint equationRgb, equationAlpha;
    GLboolean blend, scissor, depth, stencil, cull, colorMask[4];
    GLuint target = 0, coverage = 0;
    SavedState() {
      glGetIntegerv(GL_ACTIVE_TEXTURE, &activeTexture);
      glActiveTexture(GL_TEXTURE0);
      glGetIntegerv(GL_TEXTURE_BINDING_2D, &texture);
      glGetIntegerv(GL_DRAW_FRAMEBUFFER_BINDING, &framebuffer);
      glGetIntegerv(GL_VIEWPORT, viewport);
      glGetIntegerv(GL_CURRENT_PROGRAM, &program);
      glGetIntegerv(GL_VERTEX_ARRAY_BINDING, &vao);
      glGetIntegerv(GL_ARRAY_BUFFER_BINDING, &buffer);
      glGetIntegerv(GL_BLEND_SRC_RGB, &blendRgbSource);
      glGetIntegerv(GL_BLEND_DST_RGB, &blendRgbDestination);
      glGetIntegerv(GL_BLEND_SRC_ALPHA, &blendAlphaSource);
      glGetIntegerv(GL_BLEND_DST_ALPHA, &blendAlphaDestination);
      glGetIntegerv(GL_BLEND_EQUATION_RGB, &equationRgb);
      glGetIntegerv(GL_BLEND_EQUATION_ALPHA, &equationAlpha);
      glGetBooleanv(GL_COLOR_WRITEMASK, colorMask);
      blend = glIsEnabled(GL_BLEND); scissor = glIsEnabled(GL_SCISSOR_TEST);
      depth = glIsEnabled(GL_DEPTH_TEST); stencil = glIsEnabled(GL_STENCIL_TEST);
      cull = glIsEnabled(GL_CULL_FACE);
    }
    ~SavedState() {
      if (coverage) glDeleteTextures(1, &coverage);
      glActiveTexture(GL_TEXTURE0);
      glBindTexture(GL_TEXTURE_2D, texture);
      glActiveTexture(activeTexture);
      glBindFramebuffer(GL_DRAW_FRAMEBUFFER, framebuffer);
      if (target) glDeleteFramebuffers(1, &target);
      glViewport(viewport[0], viewport[1], viewport[2], viewport[3]);
      glUseProgram(program); glBindVertexArray(vao); glBindBuffer(GL_ARRAY_BUFFER, buffer);
      glBlendFuncSeparate(blendRgbSource, blendRgbDestination, blendAlphaSource, blendAlphaDestination);
      glBlendEquationSeparate(equationRgb, equationAlpha);
      glColorMask(colorMask[0], colorMask[1], colorMask[2], colorMask[3]);
      for (const auto& [capability, enabled] : std::array<std::pair<GLenum, GLboolean>, 5>{{
          {GL_BLEND, blend}, {GL_SCISSOR_TEST, scissor}, {GL_DEPTH_TEST, depth},
          {GL_STENCIL_TEST, stencil}, {GL_CULL_FACE, cull}}}) {
        if (enabled) glEnable(capability); else glDisable(capability);
      }
    }
  } saved;
  glGenFramebuffers(1, &saved.target);
  glBindFramebuffer(GL_DRAW_FRAMEBUFFER, saved.target);
  glFramebufferTexture2D(GL_DRAW_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, image->texture, 0);
  if (diagnostics_) ++stats_.framebufferChecks;
  if (!saved.target || glCheckFramebufferStatus(GL_DRAW_FRAMEBUFFER) != GL_FRAMEBUFFER_COMPLETE) return false;
  glViewport(0, 0, image->width, image->height);
  glDisable(GL_SCISSOR_TEST); glDisable(GL_DEPTH_TEST); glDisable(GL_STENCIL_TEST); glDisable(GL_CULL_FACE);
  glEnable(GL_BLEND); glColorMask(GL_TRUE, GL_TRUE, GL_TRUE, GL_TRUE);
  glBlendEquationSeparate(GL_FUNC_ADD, GL_FUNC_ADD);
  glBlendFuncSeparate(GL_ZERO, GL_ONE_MINUS_SRC_ALPHA, GL_ZERO, GL_ONE_MINUS_SRC_ALPHA);
  glUseProgram(clearTriangleProgram_); glBindVertexArray(vertexArray_);
  glBindBuffer(GL_ARRAY_BUFFER, vertexBuffer_);
  glUniform1i(clearPolygonCoverageUniform_, polygons);
  if (polygons) glGenTextures(1, &saved.coverage);
  for (std::size_t item = 0, offset = 0; item < count; ++item) {
    const auto* points = triangles.data() + offset;
    const auto size = polygons ? polygonSizes[item] : 3U;
    const auto normalsOffset = offset;
    offset += size * 2;
    const float area = (points[2] - points[0]) * (points[5] - points[1]) -
        (points[4] - points[0]) * (points[3] - points[1]);
    if (!polygons && area == 0) continue;
    float minX = points[0], maxX = points[0], minY = points[1], maxY = points[1];
    for (std::size_t i = 1; i < size; ++i) {
      minX = std::min(minX, points[i * 2]); maxX = std::max(maxX, points[i * 2]);
      minY = std::min(minY, points[i * 2 + 1]); maxY = std::max(maxY, points[i * 2 + 1]);
    }
    const float x0 = std::max(0.0F, std::floor(minX)), y0 = std::max(0.0F, std::floor(minY));
    const float x1 = std::min(static_cast<float>(image->width), std::ceil(maxX));
    const float y1 = std::min(static_cast<float>(image->height), std::ceil(maxY));
    if (x1 <= x0 || y1 <= y0) continue;
#ifdef PMJS_HAS_SKIA65
    if (polygons) {
      const int width = static_cast<int>(x1 - x0), height = static_cast<int>(y1 - y0);
      std::vector<std::uint8_t> coverage(static_cast<std::size_t>(width) * height * 4);
      if (!pmjs_skia65_polygon_coverage(points, size, 0, 10, 0, x0, y0, width, height,
          coverage.data())) return false;
      glActiveTexture(GL_TEXTURE0);
      glBindTexture(GL_TEXTURE_2D, saved.coverage);
      glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA, width, height, 0, GL_RGBA, GL_UNSIGNED_BYTE, coverage.data());
      glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_NEAREST);
      glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_NEAREST);
      glUniform2f(clearPolygonOriginUniform_, x0, y0);
    }
#endif
    const float left = x0 / image->width * 2 - 1, right = x1 / image->width * 2 - 1;
    // Generated images store logical top-left row zero at texture row zero.
    const float top = y0 / image->height * 2 - 1, bottom = y1 / image->height * 2 - 1;
    const std::array<float, 72> vertices = {
      left, top, 0, 0, 1, 1, 1, 1, 0, 0, 1, 1,
      right, top, 0, 0, 1, 1, 1, 1, 0, 0, 1, 1,
      right, bottom, 0, 0, 1, 1, 1, 1, 0, 0, 1, 1,
      left, top, 0, 0, 1, 1, 1, 1, 0, 0, 1, 1,
      right, bottom, 0, 0, 1, 1, 1, 1, 0, 0, 1, 1,
      left, bottom, 0, 0, 1, 1, 1, 1, 0, 0, 1, 1};
    glBufferData(GL_ARRAY_BUFFER, sizeof(vertices), vertices.data(), GL_STREAM_DRAW);
    std::array<float, 6> normals;
    for (std::size_t edge = 0; !polygons && suppliedNormals.empty() && edge < 3; ++edge) {
      const auto next = (edge + 1) % 3;
      const double dx = double(points[next * 2]) - points[edge * 2];
      const double dy = double(points[next * 2 + 1]) - points[edge * 2 + 1];
      const double length = std::hypot(dx, dy);
      const double winding = area >= 0 ? 1 : -1;
      normals[edge * 2] = static_cast<float>(-dy * winding / length);
      normals[edge * 2 + 1] = static_cast<float>(dx * winding / length);
    }
    if (!polygons) {
      glUniform2fv(clearTrianglePointsUniform_, 3, points);
      glUniform2fv(clearTriangleNormalsUniform_, 3, suppliedNormals.empty() ? normals.data() : suppliedNormals.data() + normalsOffset);
    }
    if (rectangles.empty()) glUniform4f(clearTriangleRectangleUniform_, 0, 0, image->width, image->height);
    else {
      const auto* rect = rectangles.data() + item * 4;
      glUniform4f(clearTriangleRectangleUniform_, rect[0], rect[1], rect[0] + rect[2], rect[1] + rect[3]);
    }
    glDrawArrays(GL_TRIANGLES, 0, 6);
    if (diagnostics_) {
      ++stats_.bufferUploads;
      ++stats_.drawCalls;
    }
  }
  return true;
}

bool Renderer::releasePrimitiveSurface(PrimitiveSurfaceHandle handle) {
  auto* surface = lookupPrimitiveSurface(handle);
  if (!surface) return false;
  if (surface->framebuffer) glDeleteFramebuffers(1, &surface->framebuffer);
  images_.release(surface->image);
  surface->image = 0;
  surface->framebuffer = 0;
  surface->width = 0;
  surface->height = 0;
  surface->live = false;
  surface->generation = static_cast<std::uint16_t>(
    (surface->generation + 1U) & primitiveSurfaceGenerationMask);
  if (surface->generation == 0) surface->generation = 1;
  return true;
}


}  // namespace pmjs
