#include "renderer.hpp"
#include <GLES3/gl3.h>
#include <algorithm>
#include <cmath>
#include <memory>
#include <limits>
#include <map>
#include <tuple>

namespace pmjs {
namespace {

void appendCellIndices(std::vector<std::uint32_t>& indices, std::uint32_t first) {
  indices.insert(indices.end(), {first, first + 1, first + 2, first, first + 2, first + 3});
}

}  // namespace

std::uint32_t Renderer::createTileSource(std::vector<TileLayerTile> tiles,
    int columns, int rows, float tileWidth, float tileHeight) {
  if (columns <= 0 || rows <= 0 || columns > 4096 || rows > 4096 ||
      static_cast<std::int64_t>(columns) * rows > 1048576 ||
      !std::isfinite(tileWidth) || !std::isfinite(tileHeight) || tileWidth <= 0 || tileHeight <= 0) return 0;
  std::vector<std::uint32_t> offsets(static_cast<std::size_t>(rows) * (columns + 1));
  std::size_t index = 0;
  for (int row = 0; row < rows; ++row) {
    for (int column = 0; column < columns; ++column) {
      offsets[static_cast<std::size_t>(row) * (columns + 1) + column] = static_cast<std::uint32_t>(index);
      if (index < tiles.size() && tiles[index].position == std::array<float, 2>{column * tileWidth, row * tileHeight}) {
        const auto& tile = tiles[index++];
        if (!std::isfinite(tile.source[0]) || !std::isfinite(tile.source[1]) || tile.source[2] != tileWidth || tile.source[3] != tileHeight ||
            tile.animation != std::array<float, 2>{}) return 0;
      }
    }
    offsets[static_cast<std::size_t>(row) * (columns + 1) + columns] = static_cast<std::uint32_t>(index);
  }
  if (index != tiles.size()) return 0;
  const auto handle = createMappedTileLayer(std::move(tiles), true);
  if (!handle) return 0;
  auto& layer = tileLayers_.at(handle);
  const auto cleanup = [this, handle](TileLayerResource*) { destroyTileLayer(handle); };
  std::unique_ptr<TileLayerResource, decltype(cleanup)> construction(&layer, cleanup);
  layer.rowOffsets = std::move(offsets);
  layer.gridColumns = columns; layer.gridRows = rows;
  layer.cellWidth = tileWidth; layer.cellHeight = tileHeight;
  // Each such quad occupies exactly one disjoint grid cell.
  layer.groupWindowTextures = tileWidth == std::floor(tileWidth) && tileHeight == std::floor(tileHeight) &&
    static_cast<double>(columns) * tileWidth < 8388608.0 && static_cast<double>(rows) * tileHeight < 8388608.0;
  layer.tileEpochs.resize(layer.tiles.size());
  // Native windows often contain many copies of the same atlas cell.
  // The sample is shared, while geometry and upload tracking remain per tile.
  std::map<std::tuple<ImageHandle, float, float>, std::uint32_t> samples;
  layer.tileSamples.reserve(layer.tiles.size());
  for (const auto& tile : layer.tiles) {
    const auto entry = samples.try_emplace(
      std::tuple{tile.image, tile.source[0], tile.source[1]},
      static_cast<std::uint32_t>(samples.size())).first;
    layer.tileSamples.push_back(entry->second);
  }
  layer.sampleMappings.resize(samples.size());
  glBindBuffer(GL_ARRAY_BUFFER, layer.vertexBuffer);
  while (glGetError() != GL_NO_ERROR) {}
  glBufferData(GL_ARRAY_BUFFER, static_cast<GLsizeiptr>(layer.tileVertices.size() * sizeof(float)),
    layer.tileVertices.data(), GL_DYNAMIC_DRAW);
  if (glGetError() != GL_NO_ERROR) { destroyTileLayer(handle); return 0; }
  layer.vertexBytes = layer.tileVertices.size() * sizeof(float);
  if (diagnostics_) ++stats_.bufferUploads;
  construction.release();
  return handle;
}

std::uint32_t Renderer::createTileWindow(std::uint32_t sourceHandle,
    int x, int y, int columns, int rows, std::optional<std::array<float, 2>> origin) {
  const auto found = tileLayers_.find(sourceHandle);
  if (found == tileLayers_.end() || !found->second.owners || !found->second.gridColumns ||
      columns <= 0 || rows <= 0 || columns > 4096 || rows > 4096 ||
      origin && (!std::isfinite((*origin)[0]) || !std::isfinite((*origin)[1]))) return 0;
  auto& source = found->second;
  TileLayerResource layer;
  const auto cleanup = [this](TileLayerResource* resource) { releaseTileLayerResource(*resource); };
  std::unique_ptr<TileLayerResource, decltype(cleanup)> construction(&layer, cleanup);
  layer.windowOrigin = origin.value_or(std::array<float, 2>{x * source.cellWidth, y * source.cellHeight});
  const auto left = std::clamp<std::int64_t>(x, 0, source.gridColumns);
  const auto right = std::clamp<std::int64_t>(static_cast<std::int64_t>(x) + columns, 0, source.gridColumns);
  const auto top = std::clamp<std::int64_t>(y, 0, source.gridRows);
  const auto bottom = std::clamp<std::int64_t>(static_cast<std::int64_t>(y) + rows, 0, source.gridRows);
  std::size_t selectedCount = 0;
  for (auto row = top; row < bottom; ++row) {
    const auto base = static_cast<std::size_t>(row) * (source.gridColumns + 1);
    selectedCount += source.rowOffsets[base + right] - source.rowOffsets[base + left];
  }
  if (!selectedCount || source.viewReferences == std::numeric_limits<std::uint32_t>::max()) return 0;
  layer.selectedTiles.reserve(selectedCount);
  layer.groupWindowTextures = source.groupWindowTextures;
  std::vector<std::uint32_t> indices;
  if (!layer.groupWindowTextures) indices.reserve(selectedCount * 6);
  for (auto row = top; row < bottom; ++row) {
    const auto base = static_cast<std::size_t>(row) * (source.gridColumns + 1);
    for (auto tile = source.rowOffsets[base + left]; tile < source.rowOffsets[base + right]; ++tile) {
      layer.selectedTiles.push_back(tile);
      if (!layer.groupWindowTextures)
        appendCellIndices(indices, tile * windowTileCorners);
    }
  }
  ++source.viewReferences; layer.sourceLayer = sourceHandle;
  layer.nearestTileGeometry = source.nearestTileGeometry;
  glGenVertexArrays(1, &layer.vertexArray); glGenBuffers(1, &layer.indexBuffer);
  glBindVertexArray(layer.vertexArray); glBindBuffer(GL_ARRAY_BUFFER, source.vertexBuffer);
  glEnableVertexAttribArray(0); glVertexAttribPointer(0, 2, GL_FLOAT, GL_FALSE, 14*sizeof(float), nullptr);
  glEnableVertexAttribArray(1); glVertexAttribPointer(1, 2, GL_FLOAT, GL_FALSE, 14*sizeof(float), reinterpret_cast<void*>(2*sizeof(float)));
  glEnableVertexAttribArray(2); glVertexAttribPointer(2, 2, GL_FLOAT, GL_FALSE, 14*sizeof(float), reinterpret_cast<void*>(4*sizeof(float)));
  glEnableVertexAttribArray(3); glVertexAttribPointer(3, 4, GL_FLOAT, GL_FALSE, 14*sizeof(float), reinterpret_cast<void*>(6*sizeof(float)));
  glEnableVertexAttribArray(4); glVertexAttribPointer(4, 4, GL_FLOAT, GL_FALSE, 14*sizeof(float), reinterpret_cast<void*>(10*sizeof(float)));
  glBindBuffer(GL_ELEMENT_ARRAY_BUFFER, layer.indexBuffer);
  GLenum error = GL_NO_ERROR;
  if (!indices.empty()) {
    while (glGetError() != GL_NO_ERROR) {}
    glBufferData(GL_ELEMENT_ARRAY_BUFFER, static_cast<GLsizeiptr>(indices.size()*sizeof(std::uint32_t)), indices.data(), GL_STATIC_DRAW);
    error = glGetError();
    if (diagnostics_) ++stats_.bufferUploads;
  }
  glBindVertexArray(vertexArray_);
  if (error != GL_NO_ERROR) return 0;
  layer.indexBytes = indices.size()*sizeof(std::uint32_t);
  const auto handle = nextTileLayer_++;
  const auto [entry, inserted] = tileLayers_.try_emplace(handle);
  if (!inserted) return 0;
  entry->second = std::move(layer); construction.release();
  return handle;
}

bool Renderer::prepareTileWindow(TileLayerResource& layer, bool nearest) {
  auto found = tileLayers_.find(layer.sourceLayer);
  if (found == tileLayers_.end()) return false;
  auto& source = found->second;
  if (!source.mappingGeneration || source.sourceEpoch != images_.textureEpoch() || source.sourceNearest != nearest) {
    ++source.mappingGeneration; source.sourceEpoch = images_.textureEpoch(); source.sourceNearest = nearest;
  }
  if (layer.mappedReady && layer.mappedNearest == nearest && layer.mappedEpoch == images_.textureEpoch() &&
      layer.parentMappingGeneration == source.mappingGeneration) return true;
  std::vector<TileBatch> batches;
  std::vector<std::vector<std::uint32_t>> textureTiles;
  std::vector<std::uint32_t> changed;
  constexpr auto floatsPerTile = windowTileCorners * mappedTileVertexSize;
  constexpr auto pendingUpload = std::numeric_limits<std::uint64_t>::max();
  bool nearestMapping = source.nearestTileGeometry;
  for (std::size_t selected = 0; selected < layer.selectedTiles.size(); ++selected) {
    const auto index = layer.selectedTiles[selected];
    const auto& tile = source.tiles[index];
    auto& sample = source.sampleMappings[source.tileSamples[index]];
    if (sample.generation != source.mappingGeneration) {
      std::optional<SpriteImageRegion> region;
      if (nearest && images_.hasTileBacking(tile.image))
        region = images_.resolveSpriteRegion(tile.image, tile.source[0], tile.source[1], tile.source[2], tile.source[3], true);
      else images_.notePreparedFallback(tile.image, "tile-linear-sampling");
      const auto image = region ? std::optional<ImageInfo>(region->image) : images_.lookupPremultiplied(tile.image);
      if (!image || !image->texture) return false;
      bool exact = true;
      if (region) {
        const auto& s = region->source; const auto& a = region->atlas;
        const float px = tile.source[0] + a[0] - s[0], py = tile.source[1] + a[1] - s[1];
        exact = s[2] == a[2] && s[3] == a[3] && tile.source[0] >= s[0] && tile.source[1] >= s[1] &&
          tile.source[0]+tile.source[2] <= s[0]+s[2] && tile.source[1]+tile.source[3] <= s[1]+s[3] &&
          tile.source[0] >= 0 && tile.source[1] >= 0 && tile.source[0]+tile.source[2] <= region->logicalWidth &&
          tile.source[1]+tile.source[3] <= region->logicalHeight && px == std::floor(px) && py == std::floor(py) &&
          px >= 0 && py >= 0 && px+tile.source[2] <= image->width && py+tile.source[3] <= image->height;
      } else {
        const auto logical = images_.inspect(tile.image);
        exact = logical && logical->width == image->width && logical->height == image->height;
      }
      sample.texelOffset = region ? std::array<float, 4>{
        region->atlas[0]-region->source[0], region->atlas[1]-region->source[1],
        static_cast<float>(region->logicalWidth), static_cast<float>(region->logicalHeight)} : std::array<float, 4>{};
      sample.batch = {image->texture, image->width, image->height, 0, 6, image->premultiplied, tile.image};
      sample.exact = exact;
      sample.generation = source.mappingGeneration;
    }
    if (source.tileEpochs[index] != source.mappingGeneration) {
      const auto& offset = sample.texelOffset;
      if (source.tileEpochs[index] == pendingUpload ||
          !std::equal(offset.begin(), offset.end(), source.tileVertices.begin() + index * floatsPerTile + 6)) {
        for (std::size_t vertex = 0; vertex < windowTileCorners; ++vertex)
          std::copy(offset.begin(), offset.end(), source.tileVertices.begin() +
            index * floatsPerTile + vertex * mappedTileVertexSize + 6);
        changed.push_back(index);
        source.tileEpochs[index] = pendingUpload;
      } else {
        source.tileEpochs[index] = source.mappingGeneration;
      }
    }
    nearestMapping = nearestMapping && sample.exact;
    auto batch = sample.batch;
    if (layer.groupWindowTextures) {
      const auto group = std::find_if(batches.begin(), batches.end(), [&](const TileBatch& other) {
        return other.texture == batch.texture && other.textureWidth == batch.textureWidth &&
          other.textureHeight == batch.textureHeight && other.premultiplied == batch.premultiplied;
      });
      const auto groupIndex = static_cast<std::size_t>(group - batches.begin());
      if (group == batches.end()) {
        batch.count = 0;
        batches.push_back(batch);
        textureTiles.emplace_back();
      }
      textureTiles[groupIndex].push_back(index);
    } else if (batches.empty() || batches.back().texture != batch.texture) {
      batch.first = static_cast<std::int32_t>(selected*6); batches.push_back(batch);
    } else batches.back().count += 6;
  }
  if (layer.groupWindowTextures) {
    std::vector<std::uint32_t> indices;
    indices.reserve(layer.selectedTiles.size() * 6);
    for (std::size_t group = 0; group < textureTiles.size(); ++group) {
      batches[group].first = static_cast<std::int32_t>(indices.size());
      for (const auto tile : textureTiles[group]) appendCellIndices(indices, tile * windowTileCorners);
      batches[group].count = static_cast<std::int32_t>(indices.size()) - batches[group].first;
    }
    glBindVertexArray(layer.vertexArray);
    while (glGetError() != GL_NO_ERROR) {}
    glBufferData(GL_ELEMENT_ARRAY_BUFFER, static_cast<GLsizeiptr>(indices.size()*sizeof(std::uint32_t)),
      indices.data(), GL_DYNAMIC_DRAW);
    if (glGetError() != GL_NO_ERROR) return false;
    layer.indexBytes = indices.size() * sizeof(std::uint32_t);
    if (diagnostics_) ++stats_.bufferUploads;
  }
  if (!changed.empty()) {
    glBindBuffer(GL_ARRAY_BUFFER, source.vertexBuffer);
    while (glGetError() != GL_NO_ERROR) {}
    for (std::size_t begin = 0; begin < changed.size();) {
      auto end = begin + 1;
      while (end < changed.size() && changed[end] == changed[end-1]+1) ++end;
      const auto first = changed[begin], count = changed[end-1]-first+1;
      glBufferSubData(GL_ARRAY_BUFFER, static_cast<GLintptr>(first * floatsPerTile * sizeof(float)),
        static_cast<GLsizeiptr>(count * floatsPerTile * sizeof(float)),
        source.tileVertices.data() + first * floatsPerTile);
      begin = end;
    }
    if (glGetError() != GL_NO_ERROR) return false;
    for (const auto index : changed) source.tileEpochs[index] = source.mappingGeneration;
    if (diagnostics_) ++stats_.bufferUploads;
  }
  layer.batchReady = false; layer.batches = std::move(batches);
  layer.mappedAnimation = {}; layer.mappedNearest = nearest;
  layer.mappedEpoch = source.sourceEpoch; layer.parentMappingGeneration = source.mappingGeneration;
  layer.mappedReady = true; layer.nearestTileMapping = nearestMapping;
  return true;
}

}  // namespace pmjs
