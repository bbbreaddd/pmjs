#include "renderer.hpp"
#include <GLES3/gl3.h>
#include <algorithm>
#include <cmath>
#include <memory>
#include <limits>

namespace pmjs {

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
  const auto handle = createMappedTileLayer(std::move(tiles));
  if (!handle) return 0;
  auto& layer = tileLayers_.at(handle);
  const auto cleanup = [this, handle](TileLayerResource*) { destroyTileLayer(handle); };
  std::unique_ptr<TileLayerResource, decltype(cleanup)> construction(&layer, cleanup);
  layer.rowOffsets = std::move(offsets);
  layer.gridColumns = columns; layer.gridRows = rows;
  layer.cellWidth = tileWidth; layer.cellHeight = tileHeight;
  layer.tileEpochs.resize(layer.tiles.size());
  layer.resolvedTiles.resize(layer.tiles.size());
  layer.resolvedNearest.resize(layer.tiles.size());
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
  std::vector<std::uint32_t> indices;
  indices.reserve(selectedCount * 6);
  for (auto row = top; row < bottom; ++row) {
    const auto base = static_cast<std::size_t>(row) * (source.gridColumns + 1);
    for (auto tile = source.rowOffsets[base + left]; tile < source.rowOffsets[base + right]; ++tile) {
      layer.selectedTiles.push_back(tile);
      for (std::uint32_t vertex = 0; vertex < 6; ++vertex) indices.push_back(tile * 6 + vertex);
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
  while (glGetError() != GL_NO_ERROR) {}
  glBufferData(GL_ELEMENT_ARRAY_BUFFER, static_cast<GLsizeiptr>(indices.size()*sizeof(std::uint32_t)), indices.data(), GL_STATIC_DRAW);
  const auto error = glGetError();
  glBindVertexArray(vertexArray_);
  if (error != GL_NO_ERROR) return 0;
  layer.indexBytes = indices.size()*sizeof(std::uint32_t);
  if (diagnostics_) ++stats_.bufferUploads;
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
  std::vector<std::uint32_t> changed;
  bool nearestMapping = source.nearestTileGeometry;
  for (std::size_t selected = 0; selected < layer.selectedTiles.size(); ++selected) {
    const auto index = layer.selectedTiles[selected];
    const auto& tile = source.tiles[index];
    if (source.tileEpochs[index] != source.mappingGeneration) {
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
      const std::array<float, 4> mapping = region ? std::array<float, 4>{
        region->atlas[0]-region->source[0], region->atlas[1]-region->source[1],
        static_cast<float>(region->logicalWidth), static_cast<float>(region->logicalHeight)} : std::array<float, 4>{};
      if (!std::equal(mapping.begin(), mapping.end(), source.tileVertices.begin()+index*84+6)) {
        for (std::size_t vertex = 0; vertex < 6; ++vertex)
          std::copy(mapping.begin(), mapping.end(), source.tileVertices.begin()+index*84+vertex*14+6);
        changed.push_back(index);
      }
      source.resolvedTiles[index] = {image->texture, image->width, image->height, 0, 6, image->premultiplied, tile.image};
      source.resolvedNearest[index] = exact;
      source.tileEpochs[index] = source.mappingGeneration;
    }
    nearestMapping = nearestMapping && source.resolvedNearest[index];
    auto batch = source.resolvedTiles[index];
    if (batches.empty() || batches.back().texture != batch.texture) {
      batch.first = static_cast<std::int32_t>(selected*6); batches.push_back(batch);
    } else batches.back().count += 6;
  }
  if (!changed.empty()) {
    glBindBuffer(GL_ARRAY_BUFFER, source.vertexBuffer);
    while (glGetError() != GL_NO_ERROR) {}
    for (std::size_t begin = 0; begin < changed.size();) {
      auto end = begin + 1;
      while (end < changed.size() && changed[end] == changed[end-1]+1) ++end;
      const auto first = changed[begin], count = changed[end-1]-first+1;
      glBufferSubData(GL_ARRAY_BUFFER, static_cast<GLintptr>(first*84*sizeof(float)),
        static_cast<GLsizeiptr>(count*84*sizeof(float)), source.tileVertices.data()+first*84);
      begin = end;
    }
    if (glGetError() != GL_NO_ERROR) return false;
    if (diagnostics_) ++stats_.bufferUploads;
  }
  layer.batchReady = false; layer.batches = std::move(batches);
  layer.mappedAnimation = {}; layer.mappedNearest = nearest;
  layer.mappedEpoch = source.sourceEpoch; layer.parentMappingGeneration = source.mappingGeneration;
  layer.mappedReady = true; layer.nearestTileMapping = nearestMapping;
  return true;
}

}  // namespace pmjs
