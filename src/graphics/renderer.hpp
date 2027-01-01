#pragma once

#include "resources.hpp"
#include "scene_packet.hpp"
#include "effects/effects.hpp"

#include <array>
#include <cstddef>
#include <cstdint>
#include <string>
#include <memory>
#include <map>
#include <unordered_map>
#include <vector>
#include <variant>
#include <utility>

namespace pmjs {

enum class BlendMode : std::uint8_t {
  normal = 0,
  additive = 1,
  multiply = 2,
  screen = 3,
};

constexpr bool isValidBlendMode(std::uint8_t value) {
  return value <= static_cast<std::uint8_t>(BlendMode::screen);
}

enum class AlphaMode { straight, premultiplied };
struct TexturedMeshMaterial {};
struct TriangleBitmapMaterial {
  enum class RasterRule { area, canvasFourSample };
  std::array<float, 30> coefficients{};
  std::vector<float> polygon;
  RasterRule rasterRule = RasterRule::area;
};
struct MvBitmapMaterial {
  std::array<float, 4> texelBounds{};
  AlphaMode alphaMode = AlphaMode::straight;
};
using MeshMaterial = std::variant<TexturedMeshMaterial, TriangleBitmapMaterial, MvBitmapMaterial>;

struct CustomFilterPass {
  struct Sampler { ImageHandle image = 0; std::uint32_t target = 0; bool nearest = false; bool mipmap = false; std::uint32_t wrap = 33071; };
  std::uint32_t program = 0, input = 0, output = 1;
  bool clear = false;
  BlendMode blend = BlendMode::normal;
  std::vector<double> uniforms;
  // Optional per-component classification: finite, NaN, positive or negative infinity.
  std::vector<std::uint8_t> uniformClasses;
  std::array<float, 6> transform{1, 0, 0, 1, 0, 0};
  std::vector<Sampler> samplers;
};
struct CustomFilterPlan {
  std::array<float, 4> frame{};
  std::array<float, 2> screenSize{};
  std::vector<float> resolutions;
  std::vector<CustomFilterPass> passes;
  ImageStore* images = nullptr;
  std::weak_ptr<int> lifetime;
  std::vector<ImageHandle> retainedImages;
  ~CustomFilterPlan() { if (!lifetime.expired()) for (auto image : retainedImages) images->endUse(image); }
};

struct RenderCommand {
  enum class Action : std::uint8_t { draw, filterBegin, filterEnd, clearRect };
  enum class Primitive : std::uint8_t {
    sprite, tilingSprite, screenFill, tileLayer, mesh, effect
  };

  ImageHandle image = 0;
  std::array<float, 6> transform;
  std::array<float, 4> source;
  std::array<float, 2> destination;
  std::array<float, 4> color;
  BlendMode blendMode = BlendMode::normal;
  bool repeat = false;
  bool clipped = false;
  bool appliesColorMatrix = false;
  bool appliesSpriteColor = false;
  bool pixiSpritePacking = false;
  bool premultipliedSpriteTexture = false;
  bool packedSpriteColor = false;
  bool floatSpriteUv = false;
  bool spriteWorldVertices = false;
  bool standaloneBitmapRegion = false;
  bool appliesMeshPostTintOverlay = false;
  std::uint8_t textureRotation = 0;
  bool nearest = false;
  bool mipmap = false;
  bool roundPixels = false;
  Action action = Action::draw;
  Primitive primitive = Primitive::sprite;
  bool clampedTilingSampling = false;
  bool atlasTilingSampling = false;
  std::uint32_t tileLayer = 0;
  std::array<float, 2> tileAnimation{};
  std::array<int, 4> clip{};
  std::array<float, 4> clearRectangle{};
  float clearResolution = 1.0F;
  float blur = 0;
  ImageHandle maskImage = 0;
  std::array<float, 6> maskTransform{};
  std::array<float, 20> colorMatrix{};
  std::array<float, 4> colorTone{};
  std::array<float, 4> blendColor{};
  std::array<std::array<float, 2>, 4> spriteVertices{};
  scene_packet::FilterKind filterKind = scene_packet::FilterKind::blur;
  std::uint32_t filterProgram = 0;
  std::array<float, 21> filterParameters{};
  float filterResolution = 1.0F;
  EffectDraw effect{};
  std::array<float, 4> tilingUvTransform{};
  std::array<float, 4> tilingAtlasMapping{};
  std::array<float, 4> tilingAtlasBounds{};
  std::shared_ptr<const CustomFilterPlan> customFilterPlan{};
};

struct FramePacket {
  std::vector<RenderCommand> commands;
};

enum class PresentScaleMode : std::uint8_t { fit, integer, stretch, crop };

enum class PresentFilter : std::uint8_t { nearest, linear };

struct PresentationGeometry {
  int sourceWidth = 0;
  int sourceHeight = 0;
  int drawableWidth = 0;
  int drawableHeight = 0;
  int viewportX = 0;
  int viewportY = 0;
  int viewportWidth = 0;
  int viewportHeight = 0;
  PresentScaleMode scaleMode = PresentScaleMode::fit;
  PresentFilter filter = PresentFilter::nearest;
};

struct RendererStats {
  std::uint64_t duplicateSpriteDrawsSkipped = 0;
  std::uint64_t coveredCommandsSkipped = 0;
  static constexpr std::size_t filterKindCount =
    static_cast<std::size_t>(scene_packet::FilterKind::custom) + 1;
  std::uint64_t frames = 0;
  std::uint64_t retainedFrames = 0;
  std::uint64_t commands = 0;
  std::uint64_t drawCalls = 0;
  std::uint64_t bufferUploads = 0;
  std::uint64_t baseSpriteDrawCalls = 0;
  std::uint64_t clampedTilingDrawCalls = 0;
  std::uint64_t opaqueTilingDrawCalls = 0;
  std::uint64_t effectSpriteDrawCalls = 0;
  std::uint64_t colorMatrixSpriteDrawCalls = 0;
  std::uint64_t tileDrawCalls = 0;
  std::uint64_t twoTextureTileDrawCalls = 0;
  std::uint64_t tileBatchUniformUpdates = 0;
  std::uint64_t tileBatchUniformUpdatesSkipped = 0;
  std::uint64_t nearestTileShaderDrawCalls = 0;
  std::uint64_t nearestTileShaderFallbackDrawCalls = 0;
  std::uint64_t filterDrawCalls = 0;
  std::uint64_t identityFilterShaderDrawCalls = 0;
  std::uint64_t filterIntermediateCacheHits = 0;
  std::array<std::uint64_t, filterKindCount> filterApplications{};
  std::uint64_t filterTargetAcquires = 0;
  std::uint64_t filterTargetReuses = 0;
  std::uint64_t rendererTargetCreates = 0;
  std::uint64_t rendererTargetDestroys = 0;
  std::uint64_t rendererTargetBytes = 0;
  std::uint64_t rendererTargetPeakBytes = 0;
  std::uint64_t rendererTargetCacheBytes = 0;
  std::uint64_t rendererTargetCacheHits = 0;
  std::uint64_t rendererTargetCacheEvictions = 0;
  std::uint64_t filterTargetClears = 0;
  std::uint64_t clearRectsSkipped = 0;

  std::uint64_t filterBoundedApplications = 0;
  std::uint64_t framebufferChecks = 0;
  std::uint64_t framebufferCopies = 0;
  std::uint64_t toneAdjustDrawCalls = 0;
  std::uint64_t toneComposedPresentationFrames = 0;
  std::uint64_t scaledPresentationFrames = 0;
  std::uint64_t presentationLetterboxedFrames = 0;
  std::uint64_t spriteDrawCalls = 0;
  std::uint64_t spriteTextureChangesBatched = 0;
  std::uint64_t spriteBatchPreparedAccepted = 0, spriteBatchPreparedExcluded = 0;
  std::uint64_t spriteBatchEffectExcluded = 0, spriteBatchSamplingExcluded = 0;
  std::uint64_t spriteBatchSlotBreaks = 0, spriteBatchSamplingBreaks = 0, spriteBatchStateBreaks = 0;
  std::uint64_t spriteBatchTextureBindings = 0;
  double renderPreparationMs = 0, renderDrawingMs = 0;
  std::uint64_t tilingSpriteDrawCalls = 0;
  std::uint64_t screenFillDrawCalls = 0;
  std::uint64_t constantBlackGroups = 0;
  std::uint64_t constantBlackGroupsSkipped = 0;
  std::uint64_t constantBlackSourceDraws = 0;
  std::uint64_t constantBlackBorderDraws = 0;
  std::uint64_t meshDrawCalls = 0;
};

struct TileLayerTile {
  ImageHandle image = 0;
  std::array<float, 4> source{};
  std::array<float, 2> position{};
  std::array<float, 2> animation{};
};

using PrimitiveSurfaceHandle = std::uint32_t;

enum class PrimitiveComposition : std::uint8_t {
  sourceOver = 0,
  additive = 1,
};

struct PrimitiveSurfacePrimitive {
  enum class Kind : std::uint8_t {
    solidRect = 0,
    concentricRadialGradient = 1,
  };
  Kind kind = Kind::solidRect;
  std::array<float, 4> bounds{};
  std::array<float, 2> center{};
  std::array<float, 2> radii{};
  std::array<float, 3> offsets{};
  std::array<std::array<float, 4>, 3> colors{};
  std::uint8_t stopCount = 0;
  PrimitiveComposition composition = PrimitiveComposition::sourceOver;
};

class Renderer {
 public:
  Renderer(int width, int height, ImageStore& images);
  ~Renderer();
  void setEffects(Effects* effects) { effects_ = effects; }

  Renderer(const Renderer&) = delete;
  Renderer& operator=(const Renderer&) = delete;

  void setClearColor(float red, float green, float blue, float alpha);
  void clearScene(float red, float green, float blue, float alpha,
                  const std::optional<std::array<int, 4>>& clip = std::nullopt);
  void setClearBeforeRender(bool clear) { clearBeforeRender_ = clear; }
  void setSceneProjection(const std::array<float, 6>& transform);
  void setPresentationViewport(int width, int height, int filter);
  void configurePixiFragmentPrecision(const std::string& precision);
  struct FilterUniform {
    std::string name;
    std::uint32_t type;
    int location;
    int components;
    int count;
  };
  struct FilterProgram {
    std::uint32_t program;
    std::string source;
    bool pixiVertex = false;
    std::vector<FilterUniform> uniforms;
    bool identityColorMatrixContract = false;
    std::size_t identityVertexLength = 0;
    std::uint32_t identityProgram = 0;
    std::vector<int> identityUniformLocations{};
    // projectionMatrix, filterArea, filterClamp, uSampler
    std::array<int, 4> builtInUniformLocations{{-1, -1, -1, -1}};
    std::array<int, 4> identityBuiltInUniformLocations{{-1, -1, -1, -1}};
  };
  std::uint32_t createFilterProgram(const std::string& fragmentSource,
                                    const std::string& vertexSource = "");
  std::uint32_t registerFilterPlan(const std::shared_ptr<CustomFilterPlan>& plan);
  bool releaseFilterPlan(std::uint32_t handle);
  const FilterProgram& filterProgram(std::uint32_t handle) const;
  const std::string& pixiFragmentPrecision() const {
    return pixiFragmentPrecision_;
  }
  bool setPresentationLayers(float canvasOpacity, ImageHandle video,
                             float videoOpacity, ImageHandle upperCanvas,
                             float upperCanvasOpacity);
  bool setPresentationOverlay(ImageHandle image, float x, float y,
                              float width, float height, float opacity);
  bool setRuntimeOverlay(ImageHandle image);
  bool setRenderTargetSize(int width, int height);
  bool setScreenRenderSize(int width, int height);
  std::pair<int, int> screenRenderSize() const { return {width_, height_}; }
  void setDrawableSize(int width, int height);
  PresentationGeometry presentationGeometry() const { return presentation_; }
  void setPresentScaleMode(PresentScaleMode mode);
  void resetPresentScaleMode();
  void beginFrame();
  void queueQuad(float x, float y, float width, float height,
                 const std::array<float, 4>& color);
  bool queueImage(ImageHandle image, const std::array<float, 6>& transform,
                  const std::array<float, 4>& source, float alpha,
                  std::uint32_t tint, BlendMode blendMode);
  bool queueTiled(ImageHandle image, const std::array<float, 6>& transform,
                  const std::array<float, 4>& source,
                  const std::array<float, 2>& destination, float alpha,
                  std::uint32_t tint, BlendMode blendMode);
  std::uint32_t createTileLayer(std::vector<TileLayerTile> tiles);
  std::uint32_t createTileSource(std::vector<TileLayerTile> tiles, int columns, int rows, float tileWidth, float tileHeight);
  std::uint32_t createTileWindow(std::uint32_t source, int x, int y, int columns, int rows,
    std::optional<std::array<float, 2>> origin = std::nullopt);
  std::uint32_t createMesh(ImageHandle image,
                           const std::vector<float>& positions,
                           const std::vector<double>& uvs,
                           const std::vector<std::uint32_t>& indices,
                           bool triangleStrip,
                           const MeshMaterial& material = TexturedMeshMaterial{});
  bool queueTileLayer(std::uint32_t layer,
                      const std::array<float, 6>& transform,
                      const std::array<float, 2>& animation, float alpha,
                      std::uint32_t tint, BlendMode blendMode);
  bool retainTileLayer(std::uint32_t layer);
  bool releaseTileLayer(std::uint32_t layer);
  bool clearImageTriangles(ImageHandle image, const std::vector<float>& triangles,
    const std::vector<float>& rectangles = {}, const std::vector<float>& normals = {},
    const std::vector<std::uint32_t>& polygonSizes = {});
  struct PrimitiveSurfaceInfo {
    PrimitiveSurfaceHandle handle = 0;
    ImageInfo image;
  };
  std::optional<PrimitiveSurfaceInfo> createPrimitiveSurface(int width, int height);
  bool renderPrimitiveSurface(
      PrimitiveSurfaceHandle handle, const std::array<float, 4>& clearColor,
      const std::vector<PrimitiveSurfacePrimitive>& primitives);
  bool releasePrimitiveSurface(PrimitiveSurfaceHandle handle);
  bool queueScene(std::uint32_t version, const std::uint32_t* metadata,
                  std::size_t metadataCount,
                  const float* values, std::size_t valueCount,
                  std::size_t nodeCount);
  void render();
  void renderScene();
  void presentToDrawable();
  void presentModalOverlay(ImageHandle image);
  void drawPresentationOverlay();
  void drawOverlay(ImageHandle image, const std::array<float, 4>& rect, float opacity, bool fullDrawable = false);
  void finish();
  std::vector<std::uint8_t> captureSceneRgba(AlphaMode alphaMode = AlphaMode::straight);
  std::vector<std::uint8_t> captureSceneRawPremultiplied();
  // Window backbuffer readback, valid only before swap.
  std::vector<std::uint8_t> captureDrawableRgba(AlphaMode alphaMode = AlphaMode::straight);
  std::vector<std::uint8_t> renderToRgba(int width, int height, ImageHandle initialImage = 0, AlphaMode alphaMode = AlphaMode::straight);
  std::optional<ImageInfo> captureOffscreenImage();
  std::optional<ImageInfo> renderToImage(int width, int height, AlphaMode alphaMode = AlphaMode::straight);
  const RendererStats& stats() const { return stats_; }
  bool colorMatrixSpriteProgramReady() const { return matrixSprite_.program != 0; }
  bool diagnosticsEnabled() const { return diagnostics_; }
  void setDuplicateSpriteCulling(bool enabled) { duplicateSpriteCulling_ = enabled; }
  std::size_t renderTargetBytes() const;
  std::size_t tileGeometryGpuBytes() const;
  std::size_t tileGeometryCpuBytes() const;
  std::size_t commandCount() const;
  void discardCommandsFrom(std::size_t first);

 private:
  Effects* effects_ = nullptr;
  struct TileProgramUniforms {
    int tileFrameEnabled = -1;
    int targetYDown = -1;
    int world = -1;
    int screen = -1;
    int animation = -1;
    int tileOrigin = -1;
    int textureSize = -1;
    int color = -1;
    int overlayColor = -1;
    int trianglePaintEnabled = -1;
    int trianglePaint = -1;
    int triangleCoverageEnabled = -1;
    int triangleCoverage = -1;
    int triangleSourceMappingEnabled = -1;
    int triangleSourceMapping = -1;
    int mvBlendEnabled = -1;
    int mvBounds = -1;
    int nearestSampling = -1;
    int mvPremultipliedInput = -1;
    int texturePremultiplied = -1;
    int maskEnabled = -1;
    int maskImage = -1;
    int maskTransform = -1;
    int maskFrame = -1;
    int maskTextureSize = -1;
    int maskScreenHeight = -1;
  };
  struct TileBatch {
    std::uint32_t texture = 0;
    int textureWidth = 0;
    int textureHeight = 0;
    std::int32_t first = 0;
    std::int32_t count = 0;
    bool premultiplied = false;
    ImageHandle image = 0;
  };

  struct FourTileBatch {
    std::array<TileBatch, 4> textures{};
    int textureCount = 0;
    std::int32_t first = 0, count = 0;
  };

  struct TileSampleMapping {
    std::array<float, 4> texelOffset{};
    TileBatch batch;
    std::uint64_t generation = 0;
    bool exact = false;
  };

  struct TileLayerResource {
    std::size_t batchBytes = 0;
    std::size_t indexBytes = 0;
    std::uint32_t indexBuffer = 0, sourceLayer = 0;
    int gridColumns = 0, gridRows = 0;
    float cellWidth = 0, cellHeight = 0;
    std::array<float, 2> windowOrigin{};
    std::vector<std::uint32_t> rowOffsets, selectedTiles;
    std::vector<std::uint64_t> tileEpochs;
    std::vector<std::uint32_t> tileSamples;
    std::vector<TileSampleMapping> sampleMappings;
    std::uint64_t mappingGeneration = 0, parentMappingGeneration = 0, sourceEpoch = 0;
    bool sourceNearest = true;
    bool hasAnimatedTexels = false;
    bool groupWindowTextures = false;
    std::size_t vertexBytes = 0;
    std::uint64_t mappedEpoch = 0;
    std::vector<FourTileBatch> fourBatches;
    std::vector<ImageHandle> images;
    std::vector<TileBatch> batches;
    std::vector<TileLayerTile> tiles;
    std::vector<float> tileVertices;
    // Typed material state is retained with the mesh; the scene packet carries dynamic color.
    MeshMaterial material;
    std::uint32_t batchBuffer = 0;
    std::uint32_t vertexArray = 0;
    std::uint32_t vertexBuffer = 0;
    ImageHandle triangleCoverage = 0;
    std::array<float, 4> triangleSourceMapping{};
    std::uint32_t viewReferences = 0;
    std::uint32_t owners = 1;
    std::uint32_t queuedReferences = 0;
    std::array<float, 2> mappedAnimation{};
    bool batchReady = false;
    bool triangleSourceMappingEnabled = false;
    bool mappedNearest = true, mappedReady = false;
    bool nearestTileGeometry = false, nearestTileMapping = false;
  };

  bool prepareFourTileBatches(TileLayerResource& layer);
  bool prepareTileWindow(TileLayerResource& layer, bool nearest);
  static constexpr std::size_t windowTileCorners = 4;
  static constexpr std::size_t mappedTileVertexSize = 14;
  std::uint32_t createMappedTileLayer(std::vector<TileLayerTile> tiles, bool windowSource = false);
  bool fourTileTextures_ = false;
  int tileBatchTextureLimit_ = 2;
  bool nearestTileShader_ = false;
  bool softwareSceneDepth_ = false;
  std::uint32_t fourTileProgram_ = 0;
  TileProgramUniforms fourTileUniforms_;
  std::uint32_t nearestTileProgram_ = 0, nearestFourTileProgram_ = 0;
  TileProgramUniforms nearestTileUniforms_, nearestFourTileUniforms_;

  std::uint32_t createOrdinaryTileLayer(std::vector<TileLayerTile> tiles);
  bool prepareTileLayer(TileLayerResource& layer, std::array<float, 2> animation, bool nearest);

  struct PrimitiveSurfaceResource {
    std::uint16_t generation = 1;
    ImageHandle image = 0;
    std::uint32_t framebuffer = 0;
    int width = 0;
    int height = 0;
    bool live = false;
  };

  struct RenderTarget {
    std::uint32_t texture = 0;
    std::uint32_t framebuffer = 0;
    std::uint32_t depth = 0;
    int width = 0;
    int height = 0;
  };

  static constexpr std::size_t customFilterTargetCapacity = 64;
  static constexpr std::size_t filterTargetCacheBudget = 32U * 1024U * 1024U;
  struct CachedFilterTarget {
    RenderTarget target;
    std::uint64_t lastUse = 0;
  };

  struct FilterContentBounds {
    bool bounded = false;
    bool regionsValid = false;
    std::array<int, 4> rect{};
    std::vector<std::array<int, 4>> regions;
  };

  static int filterBoundsPadding(scene_packet::FilterKind kind,
                                 const std::array<float, 21>& parameters);
  void computeFilterContentBounds();
  bool filterBoundsRect(const RenderCommand* filterBegin,
                        std::array<int, 4>* rect) const;
  bool filterBoundsRegions(
      const RenderCommand* filterBegin,
      std::vector<std::array<int, 4>>* regions) const;
  void releaseTileLayerResource(TileLayerResource& resource);
  void destroyTileLayer(std::uint32_t handle);
  void queryFilterProgramUniforms();
  TileProgramUniforms queryTileProgramUniforms(std::uint32_t program);
  void createPixiPrograms(const std::string& precision);
  void ensureIdentityFilterProgram(std::uint32_t handle);
  std::uint32_t linkProgram(const char* vertexSource, const char* fragmentSource);
  std::map<std::pair<std::uint32_t, std::string>, std::uint32_t> shaderStages_;
  std::size_t shaderStageSourceBytes_ = 0;
  static PrimitiveSurfaceHandle makePrimitiveSurfaceHandle(
      std::size_t index, std::uint16_t generation);
  PrimitiveSurfaceResource* lookupPrimitiveSurface(PrimitiveSurfaceHandle handle);
  void resizeTargets(int width, int height);
  void ensureTarget(RenderTarget& target, int width, int height);
  bool ensureFilterTarget(RenderTarget& target, int width, int height);
  static std::size_t targetStorageBytes(const RenderTarget& target);
  void ensureDepthBuffer(RenderTarget& target);
  void destroyTarget(RenderTarget& target);
  void swapTargetColors(RenderTarget& left, RenderTarget& right);
  void drawToneComposition(std::uint32_t framebuffer, int viewportX,
                           int viewportY, int viewportWidth,
                           int viewportHeight, bool screenPresentation = false);
  void materializeToneComposition();
  void recomputePresentation();
  void releaseResources(bool constructorFailure = false);
  static PresentScaleMode presentScaleModeFromEnvironment();
  static bool presentFilterOverrideFromEnvironment(PresentFilter* filter);

  int width_;
  int height_;
  PresentationGeometry presentation_;
  bool userPresentScale_ = false;
  std::array<int, 2> authoredPresentationSize_{0, 0};
  int authoredPresentationFilter_ = 0;
  bool hasFilterOverride_ = false;
  PresentFilter filterOverride_ = PresentFilter::nearest;
  int queueWidth_;
  int queueHeight_;
  int maxTextureSize_ = 0;
  std::string pixiFragmentPrecision_ = "mediump";
  std::vector<FilterProgram> filterPrograms_;
  std::unordered_map<std::uint32_t, std::weak_ptr<const CustomFilterPlan>> filterPlans_;
  std::unordered_map<std::uint32_t, int> targetProjectionLocations_;
  std::shared_ptr<int> filterPlanLifetime_ = std::make_shared<int>(0);
  std::uint32_t nextFilterPlan_ = 0x80000000U;
  std::uint32_t filterPlanRegistrations_ = 0;
  static void applyBlendMode(BlendMode mode);
  bool isIdentityColorMatrixPlan(const CustomFilterPlan& plan) const;
  bool matchesColorMatrixPlan(const CustomFilterPlan& plan,
                             const std::array<double, 20>& matrix) const;
  void reduceConstantBlackGroups();
  std::array<int, 2> customFilterTargetSize(const CustomFilterPlan& plan, float resolution) const;
  void drawCustomFilterPlan(const CustomFilterPlan& plan, RenderTarget& source,
                            const RenderTarget& output, const RenderCommand& command,
                            float sourceResolution, float outputResolution, bool outputYDown,
                            const std::array<float, 4>& outputFrame, bool sourcePaddingKnownZero, const std::string& cacheKey = {});
  std::string filterIntermediateKey(const RenderCommand& command) const;
  std::uint32_t customFilterVertexArray_ = 0, customFilterVertexBuffer_ = 0;
  std::vector<RenderTarget> customPassTargets_;
  RenderTarget filterIntermediateTarget_;
  std::string filterIntermediateSignature_;
  bool filterIntermediateUsed_ = false;
  std::array<CachedFilterTarget, customFilterTargetCapacity + scene_packet::maxFilterDepth> filterTargetCache_{};
  std::uint64_t filterTargetCacheClock_ = 0;
  // Native rendering is shared across facades; the first Pixi renderer fixes precision.
  bool pixiPrecisionConfigured_ = false;
  ImageStore& images_;
  std::array<float, 4> clearColor_{0.0F, 0.0F, 0.0F, 1.0F};
  bool clearBeforeRender_ = true;
  std::array<float, 6> sceneProjection_{1, 0, 0, 1, 0, 0};
  bool sceneSubmittedThisFrame_ = false;
  bool hasValidSceneFrame_ = false;
  FramePacket frame_;
  std::vector<float> vertices_;
  RendererStats stats_;
  bool diagnostics_ = false;
  bool duplicateSpriteCulling_ = true;
  std::vector<FilterContentBounds> filterBounds_;
  bool filterBoundsEnabled_ = true;
  std::uint32_t program_ = 0;
  struct {
    std::uint32_t program = 0;
    int targetYDown = -1, imageYDown = -1, textureSize = -1;
    int displacementImage = -1, bounds = -1, scale = -1;
  } displacement_;
  std::uint32_t simpleProgram_ = 0;
  struct MultiTextureSpriteProgram {
    std::uint32_t program = 0;
    int projection = -1, targetYDown = -1, vertices = -1;
    int packing = -1;
    std::array<int, 4> images{-1, -1, -1, -1};
  };
  MultiTextureSpriteProgram multiTextureSprite_, multiBlend_;
  int simplePaletteUniform_ = -1;
  int simpleDerivedImageUniform_ = -1;
  int simpleDerivedNearestUniform_ = -1;
  int simpleDerivedAtlasOffsetUniform_ = -1;
  int simpleDerivedUvTransformUniform_ = -1;
  int simpleDerivedSampleBoundsUniform_ = -1;
  struct BlockSpriteUniforms {
    int enabled = -1, nearest = -1, grid = -1, tableWidth = -1, planar = -1;
  };
  BlockSpriteUniforms simpleBlock_;
  struct SpriteEffectProgram {
    std::uint32_t program = 0;
    int targetYDown = -1;
    int vertices = -1;
    int projection = -1;
    int packing = -1;
    int premultiplied = -1;
    int frame = -1;
    int standalone = -1;
    int tilingClamp = -1;
    int tilingAtlas = -1;
    int tilingTransform = -1;
    int tilingMapping = -1;
    int tilingBounds = -1;
    int nearest = -1;
    int textureSize = -1;
    int palette = -1;
    int derivedImage = -1;
    int derivedUvTransform = -1;
    int derivedAtlasOffset = -1;
    int derivedSampleBounds = -1;
    BlockSpriteUniforms block;
    int blur = -1;
    int maskEnabled = -1;
    int maskImage = -1;
    int maskTransform = -1;
    int maskTextureSize = -1;
    int screenHeight = -1;
    int colorEnabled = -1;
    int colorTone = -1;
    int blendColor = -1;
    int matrixEnabled = -1;
    int matrix = -1;
    int matrixAlpha = -1;
  };
  SpriteEffectProgram spriteEffect_, bitmapRegion_, directSprite_, directSpriteColor_, clampedTiling_;
  SpriteEffectProgram plainBitmapRegion_, graySprite_, matrixSprite_;
  std::uint32_t clearTriangleProgram_ = 0;
  int clearTrianglePointsUniform_ = -1;
  int clearTriangleNormalsUniform_ = -1;
  int clearTriangleRectangleUniform_ = -1;
  int clearPolygonCoverageUniform_ = -1;
  int clearPolygonOriginUniform_ = -1;
  std::uint32_t generatedTextureProgram_ = 0;
  int generatedTexturePremultipliedUniform_ = -1;
  std::uint32_t presentationProgram_ = 0;
  int presentationSceneUniform_ = -1;
  int presentationLayerUniform_ = -1;
  int presentationRectUniform_ = -1;
  int presentationOverlayUniform_ = -1;
  int presentationVideoUniform_ = -1;
  int presentationUpperCanvasUniform_ = -1;
  int presentationColorMatrixUniform_ = -1;
  int presentationColorMatrixAlphaUniform_ = -1;
  int presentationToneEnabledUniform_ = -1;
  int presentationOpaqueBackgroundUniform_ = -1;
  int presentationCanvasOpacityUniform_ = -1;
  int presentationVideoOpacityUniform_ = -1;
  int presentationUpperCanvasOpacityUniform_ = -1;
  int presentationVideoPremultipliedUniform_ = -1;
  int presentationUpperCanvasPremultipliedUniform_ = -1;
  int filterTargetYDownUniform_ = -1;
  int filterImageYDownUniform_ = -1;
  int simpleTargetYDownUniform_ = -1;
  int simpleSpriteVerticesUniform_ = -1;
  int simpleSpriteProjectionUniform_ = -1;
  int simpleSpritePackingUniform_ = -1;
  int simpleSpritePremultipliedUniform_ = -1;
  int simpleTilingClampUniform_ = -1;
  int simpleTilingAtlasUniform_ = -1;
  int simpleTilingTransformUniform_ = -1;
  int simpleTilingMappingUniform_ = -1;
  int simpleTilingBoundsUniform_ = -1;
  int simpleTextureSizeUniform_ = -1;
  int textureSizeUniform_ = -1;
  int blurUniform_ = -1;
  int blurDirectionUniform_ = -1;
  int displacementEnabledUniform_ = -1;
  int displacementImageUniform_ = -1;
  int displacementBoundsUniform_ = -1;
  int displacementScaleUniform_ = -1;
  int noiseGlitchEnabledUniform_ = -1;
  int noiseGlitchParametersUniform_ = -1;
  int pixiFilterKindUniform_ = -1;
  int pixiFilterParametersUniform_ = -1;
  int bloomImageUniform_ = -1;
  int premultipliedInputUniform_ = -1;
  int maskEnabledUniform_ = -1;
  int maskImageUniform_ = -1;
  int maskTransformUniform_ = -1;
  int maskFrameUniform_ = -1;
  int maskTextureSizeUniform_ = -1;
  int maskScreenHeightUniform_ = -1;
  int maskAlphaUniform_ = -1;
  int maskUsesRedUniform_ = -1;
  int maskRotationUniform_ = -1;
  int maskLocalSizeUniform_ = -1;
  int colorMatrixEnabledUniform_ = -1;
  int colorMatrixUniform_ = -1;
  int colorMatrixAlphaUniform_ = -1;
  int spriteColorEnabledUniform_ = -1;
  int spriteColorToneUniform_ = -1;
  int spriteBlendColorUniform_ = -1;
  std::uint32_t tileProgram_ = 0;
  std::uint32_t meshPostTintOverlayProgram_ = 0;
  std::uint32_t canvasTriangleBitmapProgram_ = 0;
  TileProgramUniforms tileUniforms_;
  TileProgramUniforms meshPostTintOverlayUniforms_;
  TileProgramUniforms canvasTriangleBitmapUniforms_;
  std::uint32_t primitiveSurfaceProgram_ = 0;
  int primitiveSurfaceSizeUniform_ = -1;
  int primitiveSurfaceKindUniform_ = -1;
  int primitiveSurfaceCenterUniform_ = -1;
  int primitiveSurfaceRadiiUniform_ = -1;
  int primitiveSurfaceStopCountUniform_ = -1;
  int primitiveSurfaceOffsetsUniform_ = -1;
  int primitiveSurfaceColorsUniform_ = -1;
  std::uint32_t vertexArray_ = 0;
  std::uint32_t vertexBuffer_ = 0;
  std::uint32_t whiteTexture_ = 0;
  std::uint32_t blackTexture_ = 0;
  std::uint32_t blackFramebuffer_ = 0;
  RenderTarget sceneTarget_;
  RenderTarget offscreenTarget_;
  RenderTarget effectTarget_;
  RenderTarget filterTarget_;
  RenderTarget toneOverlayTarget_;
  RenderTarget bloomTarget_;
  std::array<RenderTarget, scene_packet::maxFilterDepth> groupTargets_{};
  std::array<RenderTarget, scene_packet::maxFilterDepth> customFilterTargets_{};
  bool offscreenRender_ = false;
  bool toneCompositionActive_ = false;
  ImageHandle presentationVideo_ = 0;
  ImageHandle presentationUpperCanvas_ = 0;
  ImageHandle presentationOverlay_ = 0;
  ImageHandle runtimeOverlay_ = 0;
  std::array<float, 4> presentationOverlayRect_{};
  float presentationOverlayOpacity_ = 0.0F;
  float presentationCanvasOpacity_ = 1.0F;
  float presentationVideoOpacity_ = 0.0F;
  float presentationUpperCanvasOpacity_ = 0.0F;
  std::array<float, 20> presentationColorMatrix_{};
  float presentationColorMatrixAlpha_ = 1.0F;
  std::uint32_t nextTileLayer_ = 1;
  std::unordered_map<std::uint32_t, TileLayerResource> tileLayers_;
  std::vector<PrimitiveSurfaceResource> primitiveSurfaces_;
  std::unordered_map<std::uint32_t, bool> textureRepeatState_;
  std::unordered_map<std::uint32_t, bool> textureNearestState_;
  std::uint64_t imageTextureEpoch_ = 0;
};

}  // namespace pmjs
