#include "texture_artifact.hpp"
#include "core/sha256.hpp"
#include "color_hash.hpp"
#include "prepared_page.hpp"
#include <algorithm>
#include <bit>
#include <cstring>
#include <cstdio>
#include <memory>
#include <stdexcept>
#include <unordered_map>
#include <lz4.h>
namespace pmjs {
namespace {
void put(std::span<std::uint8_t> out, std::size_t at, std::uint32_t v) {
  for (int i = 0; i < 4; ++i) out[at+i] = v >> (i*8);
}
std::uint32_t get(std::span<const std::uint8_t> in, std::size_t at) {
  std::uint32_t v = 0;
  for (int i = 0; i < 4; ++i) v |= std::uint32_t(in[at+i]) << (i*8);
  return v;
}
void plane(PreparedTexture& out, int width, int height, TextureFormat format, std::vector<std::uint8_t> bytes) {
  bytes.resize(std::size_t(width)*height*textureTexelBytes(format));
  out.layout.planes.push_back({std::uint32_t(width), std::uint32_t(height), format, {}});
  out.bytes.push_back(std::move(bytes));
}
template<std::size_t N> std::vector<std::uint8_t> words(const std::vector<std::array<std::uint32_t, N>>& values) {
  std::vector<std::uint8_t> bytes(values.size()*N*4);
  for (std::size_t i = 0; i < values.size(); ++i)
    for (std::size_t j = 0; j < N; ++j) put(bytes, (i*N+j)*4, values[i][j]);
  return bytes;
}
std::optional<PreparedTexture> dense(const ImagePixels& pixels, const ImageStorageDecision& decision) {
  const auto count = pixels.rgba.size()/4;
  const int channels = decision.channels.channels;
  if (channels == 1 || !decision.paletteBits) return {};
  const auto limit = decision.paletteBits == 8 ? 256 : 65536;
  std::unordered_map<std::uint32_t, std::uint16_t, ColorHash> colors;
  colors.reserve(4096);
  std::vector<std::uint8_t> entries, indices(count*(decision.paletteBits/8));
  for (std::size_t i = 0; i < count; ++i) {
    const auto color = get(pixels.rgba, i*4);
    auto found = colors.find(color);
    if (found == colors.end()) {
      if (colors.size() == std::size_t(limit)) return {};
      found = colors.emplace(color, colors.size()).first;
      entries.insert(entries.end(), pixels.rgba.begin()+i*4, pixels.rgba.begin()+i*4+4);
    }
    indices[i*(decision.paletteBits/8)] = found->second;
    if (decision.paletteBits == 16) indices[i*2+1] = found->second >> 8;
  }
  if (count*(channels-decision.paletteBits/8) <= ((colors.size()+255)/256)*1024) return {};
  PreparedTexture out; out.layout = {pixels.width, pixels.height,
    decision.paletteBits == 8 ? TextureKind::Dense8 : TextureKind::Dense16, {}};
  plane(out, pixels.width, pixels.height, decision.paletteBits == 8 ? TextureFormat::R8 : TextureFormat::RG8, std::move(indices));
  plane(out, 256, (colors.size()+255)/256, TextureFormat::RGBA8, std::move(entries));
  return out;
}
PreparedTexture sparse(SparsePalettePage page) {
  PreparedTexture out; out.layout = {page.width, page.height,
    page.indexBytes == 3 ? TextureKind::Sparse24 : TextureKind::Sparse16, {}};
  plane(out, page.width, page.height, TextureFormat::R8, std::move(page.base));
  const int height = (page.colors.size()/4+255)/256;
  plane(out, 256, height, TextureFormat::RGBA8, std::move(page.colors));
  plane(out, (page.width+7)/8, (page.height+7)/8, TextureFormat::RGB32UI, words(page.blocks));
  const auto count = page.residual.size()/(page.indexBytes == 3 ? 1 : 2);
  const int width = std::min<std::size_t>(page.indexBytes == 3 ? 2048 : 1024, count);
  plane(out, width, (count+width-1)/width, page.indexBytes == 3 ? TextureFormat::R8 : TextureFormat::RG8, std::move(page.residual));
  return out;
}
bool validLayout(const TextureLayout& l) {
  if (l.width <= 0 || l.height <= 0 || l.width > 16384 || l.height > 16384) return false;
  const auto kind = l.kind;
  if (kind < TextureKind::Dense8 || kind > TextureKind::FilteredTiles) return false;
  if (kind == TextureKind::FilteredTiles) {
    return l.planes.size() == 2U &&
      l.planes[0].format == TextureFormat::RGBA8 && l.planes[0].width <= 4096 && l.planes[0].height <= 4096 &&
      l.planes[1].format == TextureFormat::R32UI &&
      l.planes[1].width == std::uint32_t((l.width + 15) / 16) &&
      l.planes[1].height == std::uint32_t((l.height + 15) / 16);
  }
  const bool sp = kind == TextureKind::Sparse16 || kind == TextureKind::Sparse24;
  if (l.planes.size() != (sp ? 4U : 2U)) return false;
  for (const auto& p : l.planes)
    if (!p.width || !p.height || p.width > 8192 || p.height > 8192 || !textureTexelBytes(p.format)) return false;
  const auto& a = l.planes[0]; const auto& b = l.planes[1];
  if (a.width != std::uint32_t(l.width) || a.height != std::uint32_t(l.height) ||
      a.format != (kind == TextureKind::Dense16 ? TextureFormat::RG8 : TextureFormat::R8) ||
      b.width != 256 || b.height > (kind == TextureKind::Sparse24 ? 1024U : kind == TextureKind::Dense8 ? 1U : 256U) ||
      b.format != TextureFormat::RGBA8) return false;
  if (!sp) return true;
  const auto& c = l.planes[2]; const auto& d = l.planes[3];
  return c.width == std::uint32_t((l.width+7)/8) && c.height == std::uint32_t((l.height+7)/8) &&
    c.format == TextureFormat::RGB32UI && d.width <= (kind == TextureKind::Sparse24 ? 2048U : 1024U) &&
    d.format == (kind == TextureKind::Sparse24 ? TextureFormat::R8 : TextureFormat::RG8);
}
}
std::size_t textureTexelBytes(TextureFormat f) {
  switch(f) { case TextureFormat::R8:return 1; case TextureFormat::RG8:return 2; case TextureFormat::RGBA8:return 4;
    case TextureFormat::RGB32UI:return 12; case TextureFormat::RGBA32UI:return 16; case TextureFormat::R32UI:return 4; }
  return 0;
}
namespace {
std::optional<PreparedTexture> makeFilteredTilePage(int width, int height,
    std::span<const std::uint8_t> rgba, std::size_t retainedLimit, bool exportFilteredTilePlan = false) {
  if (width <= 0 || height <= 0 || width > 16384 || height > 16384) return std::nullopt;
  constexpr int tileSize = 16;
  constexpr int stride = tileSize + 2;
  constexpr int perRow = 4096 / stride;
  const int cols = (width + tileSize - 1) / tileSize;
  const int rows = (height + tileSize - 1) / tileSize;
  std::vector<std::uint8_t> premul(rgba.size());
  for (std::size_t i = 0; i < rgba.size(); i += 4) {
    const int a = rgba[i + 3];
    for (int c = 0; c < 3; ++c) premul[i + c] = static_cast<std::uint8_t>((rgba[i + c] * a + 127) / 255);
    premul[i + 3] = static_cast<std::uint8_t>(a);
  }
  struct PoolState {
    int bpp = 4;
    std::vector<std::vector<std::uint8_t>> tiles;
    std::vector<std::uint32_t> reps;
    std::unordered_map<std::uint64_t, std::vector<std::uint32_t>> byHash;
  };
  std::array<PoolState, 3> state{{{4, {}, {}, {}}, {1, {}, {}, {}}, {2, {}, {}, {}}}};
  struct TileRef { int pool = -1; std::uint32_t index = 0; };
  std::vector<TileRef> refs(static_cast<std::size_t>(cols) * rows);
  std::vector<std::uint8_t> patch(static_cast<std::size_t>(stride) * stride * 4);
  for (int ty = 0; ty < rows; ++ty) {
    for (int tx = 0; tx < cols; ++tx) {
      bool allZero = true, gray = true, opaque = true;
      const int x0 = tx * tileSize - 1;
      const int y0 = ty * tileSize - 1;
      if (x0 >= 0 && y0 >= 0 && x0 + stride <= width && y0 + stride <= height) {
        for (int ly = 0; ly < stride; ++ly) {
          const auto* srcRow = premul.data() + (static_cast<std::size_t>(y0 + ly) * width + x0) * 4;
          auto* dstRow = patch.data() + static_cast<std::size_t>(ly) * stride * 4;
          std::memcpy(dstRow, srcRow, static_cast<std::size_t>(stride) * 4);
          for (int lx = 0; lx < stride; ++lx) {
            const auto* src = srcRow + lx * 4;
            allZero &= (src[0] | src[1] | src[2] | src[3]) == 0;
            gray &= src[0] == src[1] && src[1] == src[2];
            opaque &= src[3] == 255;
          }
        }
      } else {
        for (int ly = 0; ly < stride; ++ly) {
          const int sy = std::clamp(y0 + ly, 0, height - 1);
          for (int lx = 0; lx < stride; ++lx) {
            const int sx = std::clamp(x0 + lx, 0, width - 1);
            const auto* src = premul.data() + (static_cast<std::size_t>(sy) * width + sx) * 4;
            auto* dst = patch.data() + (static_cast<std::size_t>(ly) * stride + lx) * 4;
            std::memcpy(dst, src, 4);
            allZero &= (src[0] | src[1] | src[2] | src[3]) == 0;
            gray &= src[0] == src[1] && src[1] == src[2];
            opaque &= src[3] == 255;
          }
        }
      }
      if (allZero) continue;
      const int poolIdx = gray ? (opaque ? 1 : 2) : 0;
      auto& pool = state[poolIdx];
      std::vector<std::uint8_t> packed(static_cast<std::size_t>(stride) * stride * pool.bpp);
      if (pool.bpp == 4) packed.assign(patch.begin(), patch.end());
      else if (pool.bpp == 1) {
        for (std::size_t i = 0; i < packed.size(); ++i) packed[i] = patch[i * 4];
      } else {
        for (std::size_t i = 0; i < packed.size() / 2; ++i) {
          packed[i * 2] = patch[i * 4];
          packed[i * 2 + 1] = patch[i * 4 + 3];
        }
      }
      std::uint64_t h = 14695981039346656037ULL;
      std::size_t offset = 0;
      for (; offset + 8 <= packed.size(); offset += 8) {
        std::uint64_t word = 0;
        std::memcpy(&word, packed.data() + offset, 8);
        h = (h ^ word) * 1099511628211ULL;
        h ^= h >> 32;
      }
      for (; offset < packed.size(); ++offset) {
        h = (h ^ packed[offset]) * 1099511628211ULL;
      }
      auto& bucket = pool.byHash[h];
      std::uint32_t tileIdx = UINT32_MAX;
      for (const auto idx : bucket) {
        if (std::memcmp(pool.tiles[idx].data(), packed.data(), packed.size()) == 0) {
          tileIdx = idx; break;
        }
      }
      if (tileIdx == UINT32_MAX) {
        tileIdx = static_cast<std::uint32_t>(pool.tiles.size());
        pool.tiles.push_back(std::move(packed));
        if (exportFilteredTilePlan)
          pool.reps.push_back(static_cast<std::uint32_t>(ty * cols + tx));
        bucket.push_back(tileIdx);
      }
      refs[static_cast<std::size_t>(ty) * cols + tx] = {poolIdx, tileIdx};
    }
  }
  const int rgbaSlots = static_cast<int>(state[0].tiles.size());
  const int rgSlots = (static_cast<int>(state[2].tiles.size()) + 1) / 2;
  const int rSlots = (static_cast<int>(state[1].tiles.size()) + 3) / 4;
  const int totalSlots = rgbaSlots + rgSlots + rSlots;
  const int atlasW = totalSlots == 0 ? 1 : std::min(totalSlots, perRow) * stride;
  const int atlasH = totalSlots == 0 ? 1 : ((totalSlots + perRow - 1) / perRow) * stride;
  if (atlasH > 4096) return std::nullopt;
  const std::size_t tableBytesCount = static_cast<std::size_t>(cols) * rows * 4U;
  const std::size_t atlasBytesCount = static_cast<std::size_t>(atlasW) * atlasH * 4U;
  if (retainedLimit > 0 && atlasBytesCount + tableBytesCount >= retainedLimit) return std::nullopt;
  std::vector<std::uint8_t> atlas(atlasBytesCount, 0);
  const auto slotOrigin = [&](int slot) -> std::array<int, 2> {
    return {(slot % perRow) * stride, (slot / perRow) * stride};
  };
  for (int i = 0; i < rgbaSlots; ++i) {
    const auto [ox, oy] = slotOrigin(i);
    for (int ly = 0; ly < stride; ++ly) {
      std::memcpy(atlas.data() + (static_cast<std::size_t>(oy + ly) * atlasW + ox) * 4,
        state[0].tiles[i].data() + static_cast<std::size_t>(ly) * stride * 4, stride * 4);
    }
  }
  for (std::size_t i = 0; i < state[2].tiles.size(); ++i) {
    const int slot = rgbaSlots + static_cast<int>(i / 2);
    const int chanOffset = static_cast<int>((i % 2) * 2);
    const auto [ox, oy] = slotOrigin(slot);
    for (int ly = 0; ly < stride; ++ly) {
      for (int lx = 0; lx < stride; ++lx) {
        const std::size_t src = (static_cast<std::size_t>(ly) * stride + lx) * 2;
        const std::size_t dst = (static_cast<std::size_t>(oy + ly) * atlasW + ox + lx) * 4 + chanOffset;
        atlas[dst] = state[2].tiles[i][src];
        atlas[dst + 1] = state[2].tiles[i][src + 1];
      }
    }
  }
  for (std::size_t i = 0; i < state[1].tiles.size(); ++i) {
    const int slot = rgbaSlots + rgSlots + static_cast<int>(i / 4);
    const int chan = static_cast<int>(i % 4);
    const auto [ox, oy] = slotOrigin(slot);
    for (int ly = 0; ly < stride; ++ly) {
      for (int lx = 0; lx < stride; ++lx) {
        const std::size_t src = static_cast<std::size_t>(ly) * stride + lx;
        const std::size_t dst = (static_cast<std::size_t>(oy + ly) * atlasW + ox + lx) * 4 + chan;
        atlas[dst] = state[1].tiles[i][src];
      }
    }
  }
  std::vector<std::uint32_t> table(static_cast<std::size_t>(cols) * rows, 0);
  for (std::size_t i = 0; i < refs.size(); ++i) {
    const auto& r = refs[i];
    if (r.pool < 0) continue;
    int slot = 0;
    std::uint32_t mode = 1;
    if (r.pool == 0) { slot = static_cast<int>(r.index); mode = 1; }
    else if (r.pool == 2) { slot = rgbaSlots + static_cast<int>(r.index / 2); mode = 6U + (r.index & 1U); }
    else { slot = rgbaSlots + rgSlots + static_cast<int>(r.index / 4); mode = 2U + (r.index & 3U); }
    const auto [ox, oy] = slotOrigin(slot);
    table[i] = (mode << 28U) | (static_cast<std::uint32_t>(oy + 1) << 12U) | static_cast<std::uint32_t>(ox + 1);
  }
  PreparedTexture out;
  out.layout = {width, height, TextureKind::FilteredTiles, {}};
  plane(out, atlasW, atlasH, TextureFormat::RGBA8, std::move(atlas));
  std::vector<std::uint8_t> tableBytes(tableBytesCount);
  std::memcpy(tableBytes.data(), table.data(), tableBytesCount);
  plane(out, cols, rows, TextureFormat::R32UI, std::move(tableBytes));
  if (exportFilteredTilePlan) {
    FilteredTilePlan plan;
    plan.width = width;
    plan.height = height;
    plan.rgbaCount = static_cast<std::uint32_t>(state[0].reps.size());
    plan.rCount = static_cast<std::uint32_t>(state[1].reps.size());
    plan.rgCount = static_cast<std::uint32_t>(state[2].reps.size());
    plan.repIndices.reserve(plan.rgbaCount + plan.rgCount + plan.rCount);
    plan.repIndices.insert(plan.repIndices.end(), state[0].reps.begin(), state[0].reps.end());
    plan.repIndices.insert(plan.repIndices.end(), state[2].reps.begin(), state[2].reps.end());
    plan.repIndices.insert(plan.repIndices.end(), state[1].reps.begin(), state[1].reps.end());
    plan.table = std::move(table);
    out.filteredTilePlan = std::move(plan);
  }
  return out;
}
}
std::optional<PreparedTexture> replayFilteredTilePage(int width, int height,
    std::span<const std::uint8_t> rgba, const FilteredTilePlan& plan, std::size_t retainedLimit) {
  if (width <= 0 || height <= 0 || width > 16384 || height > 16384 ||
      rgba.size() != static_cast<std::size_t>(width) * height * 4 ||
      plan.width != width || plan.height != height) return std::nullopt;
  constexpr int tileSize = 16;
  constexpr int stride = tileSize + 2;
  constexpr int perRow = 4096 / stride;
  const int cols = (width + tileSize - 1) / tileSize;
  const int rows = (height + tileSize - 1) / tileSize;
  const std::size_t tileCount = static_cast<std::size_t>(cols) * rows;
  const std::uint64_t expectedReps = static_cast<std::uint64_t>(plan.rgbaCount) + plan.rgCount + plan.rCount;
  if (plan.table.size() != tileCount || plan.repIndices.size() != expectedReps || expectedReps > tileCount)
    return std::nullopt;
  const int rgbaSlots = static_cast<int>(plan.rgbaCount);
  const int rgSlots = (static_cast<int>(plan.rgCount) + 1) / 2;
  const int rSlots = (static_cast<int>(plan.rCount) + 3) / 4;
  const int totalSlots = rgbaSlots + rgSlots + rSlots;
  const int atlasW = totalSlots == 0 ? 1 : std::min(totalSlots, perRow) * stride;
  const int atlasH = totalSlots == 0 ? 1 : ((totalSlots + perRow - 1) / perRow) * stride;
  if (atlasH > 4096) return std::nullopt;
  const std::size_t tableBytesCount = tileCount * 4U;
  const std::size_t atlasBytesCount = static_cast<std::size_t>(atlasW) * atlasH * 4U;
  if (retainedLimit > 0 && atlasBytesCount + tableBytesCount >= retainedLimit) return std::nullopt;
  for (const auto entry : plan.table) {
    if (entry == 0) continue;
    const std::uint32_t mode = entry >> 28U;
    const int oy = static_cast<int>((entry >> 12U) & 0xFFFFU) - 1;
    const int ox = static_cast<int>(entry & 0xFFFU) - 1;
    if (mode < 1 || mode > 7 || ox < 0 || oy < 0 || ox + stride > atlasW || oy + stride > atlasH ||
        (ox % stride) != 0 || (oy % stride) != 0)
      return std::nullopt;
    const int slot = (oy / stride) * perRow + (ox / stride);
    if (slot < 0 || slot >= totalSlots) return std::nullopt;
    if (mode == 1) {
      if (slot >= rgbaSlots) return std::nullopt;
    } else if (mode >= 6) {
      const std::uint32_t rgIdx = static_cast<std::uint32_t>(slot - rgbaSlots) * 2U + (mode - 6U);
      if (slot < rgbaSlots || slot >= rgbaSlots + rgSlots || rgIdx >= plan.rgCount) return std::nullopt;
    } else {
      const std::uint32_t rIdx = static_cast<std::uint32_t>(slot - rgbaSlots - rgSlots) * 4U + (mode - 2U);
      if (slot < rgbaSlots + rgSlots || rIdx >= plan.rCount) return std::nullopt;
    }
  }
  std::vector<std::uint8_t> atlas(atlasBytesCount, 0);
  const auto slotOrigin = [&](int slot) -> std::array<int, 2> {
    return {(slot % perRow) * stride, (slot / perRow) * stride};
  };
  const auto extractPremul = [&](std::uint32_t repIndex, int ox, int oy, int chanOffset, int channels) -> bool {
    if (repIndex >= tileCount) return false;
    const int tx = static_cast<int>(repIndex % cols);
    const int ty = static_cast<int>(repIndex / cols);
    bool allZero = true;
    for (int ly = 0; ly < stride; ++ly) {
      const int sy = std::clamp(ty * tileSize - 1 + ly, 0, height - 1);
      for (int lx = 0; lx < stride; ++lx) {
        const int sx = std::clamp(tx * tileSize - 1 + lx, 0, width - 1);
        const auto* src = rgba.data() + (static_cast<std::size_t>(sy) * width + sx) * 4;
        const std::uint8_t a = src[3];
        const std::uint8_t r = static_cast<std::uint8_t>((src[0] * a + 127) / 255);
        const std::uint8_t g = static_cast<std::uint8_t>((src[1] * a + 127) / 255);
        const std::uint8_t b = static_cast<std::uint8_t>((src[2] * a + 127) / 255);
        allZero &= (r | g | b | a) == 0;
        const std::size_t dst = (static_cast<std::size_t>(oy + ly) * atlasW + ox + lx) * 4 + chanOffset;
        if (channels == 4) {
          atlas[dst] = r; atlas[dst + 1] = g; atlas[dst + 2] = b; atlas[dst + 3] = a;
        } else if (channels == 1) {
          if (r != g || g != b || a != 255) return false;
          atlas[dst] = r;
        } else {
          if (r != g || g != b) return false;
          atlas[dst] = r; atlas[dst + 1] = a;
        }
      }
    }
    return !allZero;
  };
  std::size_t cursor = 0;
  for (std::uint32_t i = 0; i < plan.rgbaCount; ++i) {
    const auto [ox, oy] = slotOrigin(static_cast<int>(i));
    if (!extractPremul(plan.repIndices[cursor++], ox, oy, 0, 4)) return std::nullopt;
  }
  for (std::uint32_t i = 0; i < plan.rgCount; ++i) {
    const int slot = rgbaSlots + static_cast<int>(i / 2);
    const auto [ox, oy] = slotOrigin(slot);
    if (!extractPremul(plan.repIndices[cursor++], ox, oy, static_cast<int>((i % 2) * 2), 2)) return std::nullopt;
  }
  for (std::uint32_t i = 0; i < plan.rCount; ++i) {
    const int slot = rgbaSlots + rgSlots + static_cast<int>(i / 4);
    const auto [ox, oy] = slotOrigin(slot);
    if (!extractPremul(plan.repIndices[cursor++], ox, oy, static_cast<int>(i % 4), 1)) return std::nullopt;
  }
  // Verify every logical tile against the reconstructed atlas (or alpha-zero for empty entries).
  for (int ty = 0; ty < rows; ++ty) {
    for (int tx = 0; tx < cols; ++tx) {
      const auto logicalTile = static_cast<std::size_t>(ty) * cols + tx;
      const std::uint32_t entry = plan.table[logicalTile];
      if (entry == 0) {
        for (int ly = 0; ly < stride; ++ly) {
          const int sy = std::clamp(ty * tileSize - 1 + ly, 0, height - 1);
          for (int lx = 0; lx < stride; ++lx) {
            const int sx = std::clamp(tx * tileSize - 1 + lx, 0, width - 1);
            const auto* src = rgba.data() + (static_cast<std::size_t>(sy) * width + sx) * 4;
            if (src[3] != 0) return std::nullopt;
          }
        }
        continue;
      }
      const std::uint32_t mode = entry >> 28U;
      const int oy = static_cast<int>((entry >> 12U) & 0xFFFFU) - 1;
      const int ox = static_cast<int>(entry & 0xFFFU) - 1;
      const int slot = (oy / stride) * perRow + ox / stride;
      std::size_t rep = 0;
      if (mode == 1) {
        rep = static_cast<std::size_t>(slot);
      } else if (mode >= 6) {
        rep = static_cast<std::size_t>(plan.rgbaCount) + static_cast<std::size_t>(slot - rgbaSlots) * 2U + (mode - 6U);
      } else {
        rep = static_cast<std::size_t>(plan.rgbaCount) + plan.rgCount + static_cast<std::size_t>(slot - rgbaSlots - rgSlots) * 4U + (mode - 2U);
      }
      if (plan.repIndices[rep] == logicalTile) continue;
      for (int ly = 0; ly < stride; ++ly) {
        const int sy = std::clamp(ty * tileSize - 1 + ly, 0, height - 1);
        for (int lx = 0; lx < stride; ++lx) {
          const int sx = std::clamp(tx * tileSize - 1 + lx, 0, width - 1);
          const auto* src = rgba.data() + (static_cast<std::size_t>(sy) * width + sx) * 4;
          const std::uint8_t a = src[3];
          const std::uint8_t r = static_cast<std::uint8_t>((src[0] * a + 127) / 255);
          const std::uint8_t g = static_cast<std::uint8_t>((src[1] * a + 127) / 255);
          const std::uint8_t b = static_cast<std::uint8_t>((src[2] * a + 127) / 255);
          const std::size_t dst = (static_cast<std::size_t>(oy + ly) * atlasW + ox + lx) * 4;
          if (mode == 1) {
            if (atlas[dst] != r || atlas[dst + 1] != g || atlas[dst + 2] != b || atlas[dst + 3] != a)
              return std::nullopt;
          } else if (mode >= 6) {
            const int chanOffset = static_cast<int>((mode - 6U) * 2U);
            if (r != g || g != b || atlas[dst + chanOffset] != r || atlas[dst + chanOffset + 1] != a)
              return std::nullopt;
          } else {
            const int chan = static_cast<int>(mode - 2U);
            if (r != g || g != b || a != 255 || atlas[dst + chan] != r)
              return std::nullopt;
          }
        }
      }
    }
  }
  PreparedTexture out;
  out.layout = {width, height, TextureKind::FilteredTiles, {}};
  plane(out, atlasW, atlasH, TextureFormat::RGBA8, std::move(atlas));
  std::vector<std::uint8_t> tableBytes(tableBytesCount);
  std::memcpy(tableBytes.data(), plan.table.data(), tableBytesCount);
  plane(out, cols, rows, TextureFormat::R32UI, std::move(tableBytes));
  return out;
}

std::optional<PreparedTexture> makePreparedTexture(const ImagePixels& pixels, const ImageStorageDecision* known,
                                                  std::size_t retainedLimit, bool allowPalettes,
                                                  std::optional<TextureKind> preferredKind,
                                                  const FilteredTilePlan* filteredPlan,
                                                  bool exportFilteredTilePlan,
                                                  std::function<bool(const PreparedTexture&)> accept) {
  const auto classified = known ? *known : classifyImageStorage(pixels);
  auto accepted = [&](const PreparedTexture& candidate) -> bool {
    return !accept || accept(candidate);
  };
  bool triedFiltered = false;
  if (preferredKind) {
    if (*preferredKind == TextureKind::FilteredTiles) {
      triedFiltered = true;
      if (filteredPlan) {
        if (auto replayed = replayFilteredTilePage(pixels.width, pixels.height, pixels.rgba, *filteredPlan, retainedLimit)) {
          if (accepted(*replayed)) return replayed;
        }
      }
      if (auto result = makeFilteredTilePage(pixels.width, pixels.height, pixels.rgba, retainedLimit, exportFilteredTilePlan)) {
        if (accepted(*result)) return result;
      }
    } else if (allowPalettes) {
      if (*preferredKind == TextureKind::Sparse16 && classified.paletteBits == 16) {
        if (auto page = makeSparsePalettePage(pixels.width, pixels.height, pixels.rgba)) {
          auto out = sparse(std::move(*page));
          if (accepted(out)) return out;
        }
      }
      if (*preferredKind == TextureKind::Dense8 || *preferredKind == TextureKind::Dense16) {
        if (auto result = dense(pixels, classified); result && result->layout.kind == *preferredKind && validLayout(result->layout) && accepted(*result))
          return result;
      }
      if (*preferredKind == TextureKind::Sparse24) {
        if (auto page = makeSparsePalettePage(pixels.width, pixels.height, pixels.rgba, 262144)) {
          if (page->indexBytes == 3 && page->gpuBytes()+page->colors.size()*3 < pixels.rgba.size()) {
            auto out = sparse(std::move(*page));
            if (accepted(out)) return out;
          }
        }
      }
    }
  }
  if (allowPalettes) {
    if (classified.paletteBits == 16) {
      if (auto page = makeSparsePalettePage(pixels.width, pixels.height, pixels.rgba)) {
        auto out = sparse(std::move(*page));
        if (accepted(out)) return out;
      }
    }
    if (auto result = dense(pixels, classified); result && validLayout(result->layout) && accepted(*result)) return result;
    if (auto page = makeSparsePalettePage(pixels.width, pixels.height, pixels.rgba, 262144)) {
      if (page->indexBytes == 3 && page->gpuBytes()+page->colors.size()*3 < pixels.rgba.size()) {
        auto out = sparse(std::move(*page));
        if (accepted(out)) return out;
      }
    }
  }
  auto filtered = triedFiltered ? std::nullopt : makeFilteredTilePage(pixels.width, pixels.height, pixels.rgba, retainedLimit, exportFilteredTilePlan);
  if (filtered && accepted(*filtered)) return filtered;
  return std::nullopt;
}
std::uint64_t writeTextureArtifact(const std::filesystem::path& path, const PreparedTexture& texture) {
  auto l = texture.layout;
  if (!validLayout(l) || texture.bytes.size() != l.planes.size()) throw std::invalid_argument("invalid texture artifact");
  std::size_t chunks = 0;
  for (auto& p : l.planes) chunks += (p.height+(textureChunkLimit/(p.width*textureTexelBytes(p.format)))-1)/(textureChunkLimit/(p.width*textureTexelBytes(p.format)));
  std::vector<std::uint8_t> header(32+l.planes.size()*16+chunks*64);
  std::memcpy(header.data(), "PMTX", 4); put(header, 4, 1); put(header, 8, std::uint32_t(l.kind));
  put(header, 12, l.width); put(header, 16, l.height); put(header, 20, l.planes.size()); put(header, 24, chunks);
  std::unique_ptr<FILE, int(*)(FILE*)> file(std::fopen(path.c_str(), "wb"), &std::fclose);
  if (!file || std::fseek(file.get(), static_cast<long>(header.size()), SEEK_SET) != 0)
    throw std::runtime_error("texture artifact write failed");
  std::size_t record = 32+l.planes.size()*16, offset = header.size();
  for (std::size_t i = 0; i < l.planes.size(); ++i) {
    const auto& p = l.planes[i]; const auto stride = p.width*textureTexelBytes(p.format);
    if (texture.bytes[i].size() != stride*p.height) throw std::invalid_argument("invalid texture plane");
    put(header, 32+i*16, p.width); put(header, 36+i*16, p.height); put(header, 40+i*16, std::uint32_t(p.format));
    const auto rows = textureChunkLimit/stride; put(header, 44+i*16, (p.height+rows-1)/rows);
    for (std::size_t y = 0; y < p.height; y += rows) {
      const auto n = std::min<std::size_t>(rows, p.height-y);
      const auto raw = std::span(texture.bytes[i]).subspan(y*stride, n*stride);
      std::vector<std::uint8_t> encoded(LZ4_compressBound(raw.size()));
      const int size = LZ4_compress_default(reinterpret_cast<const char*>(raw.data()), reinterpret_cast<char*>(encoded.data()), raw.size(), encoded.size());
      if (!size) throw std::runtime_error("texture compression failed");
      put(header, record, y); put(header, record+4, n); put(header, record+8, offset);
      put(header, record+12, size); put(header, record+16, raw.size());
      const auto hash = sha256(raw); std::copy(hash.begin(), hash.end(), header.begin()+record+20);
      if (std::fwrite(encoded.data(), 1, size, file.get()) != static_cast<std::size_t>(size))
        throw std::runtime_error("texture artifact write failed");
      offset += size; record += 64;
    }
  }
  if (std::fseek(file.get(), 0, SEEK_SET) != 0 ||
      std::fwrite(header.data(), 1, header.size(), file.get()) != header.size())
    throw std::runtime_error("texture artifact write failed");
  if (std::fclose(file.release()) != 0) throw std::runtime_error("texture artifact write failed");
  return static_cast<std::uint64_t>(offset);
}
std::optional<TextureLayout> readTextureLayout(const TextureReader& read, std::size_t fileBytes) {
  std::array<std::uint8_t, 32> h{};
  if (fileBytes < h.size() || fileBytes > 256U*1024U*1024U || !read(0,h) || std::memcmp(h.data(),"PMTX",4) || get(h,4)!=1) return {};
  const auto planes = get(h,20), chunks = get(h,24);
  if (planes < 2 || planes > 4 || !chunks || chunks > 4096) return {};
  std::vector<std::uint8_t> meta(planes*16+chunks*64);
  if (32+meta.size() > fileBytes || !read(32,meta)) return {};
  TextureLayout l{int(get(h,12)), int(get(h,16)), TextureKind(get(h,8)), {}};
  std::size_t records = 0, at = planes*16, offset = 32+meta.size();
  for (std::size_t i = 0; i < planes; ++i) {
    TexturePlane p{get(meta,i*16), get(meta,i*16+4), TextureFormat(get(meta,i*16+8)), {}};
    const auto count = get(meta,i*16+12); std::size_t y = 0;
    const auto stride = std::uint64_t(p.width)*textureTexelBytes(p.format);
    if (!stride || stride > textureChunkLimit || !p.height || count > chunks-records) return {};
    for (std::size_t j = 0; j < count; ++j, at += 64) {
      TextureChunk c{get(meta,at),get(meta,at+4),get(meta,at+8),get(meta,at+12),get(meta,at+16),{}};
      std::copy_n(meta.begin()+at+20, 32, c.hash.begin());
      if (c.y != y || !c.rows || c.rows > p.height-y || c.decoded != c.rows*stride || c.decoded > textureChunkLimit ||
          !c.encoded || c.encoded > std::uint32_t(LZ4_compressBound(c.decoded)) || c.offset != offset ||
          c.encoded > fileBytes-offset) return {};
      y += c.rows; offset += c.encoded; p.chunks.push_back(c);
    }
    if (y != p.height) return {};
    records += count; l.planes.push_back(std::move(p));
  }
  if (records != chunks || offset != fileBytes || !validLayout(l)) return {};
  return l;
}
bool readTextureChunks(const TextureReader& read, const TextureLayout& layout, const TextureUpload& upload,
                       std::size_t& peakDecoded) {
  for (std::size_t i = 0; i < layout.planes.size(); ++i) for (const auto& c : layout.planes[i].chunks) {
    std::vector<std::uint8_t> encoded(c.encoded), decoded(c.decoded);
    peakDecoded = std::max(peakDecoded, decoded.size());
    if (!read(c.offset,encoded) || LZ4_decompress_safe(reinterpret_cast<const char*>(encoded.data()),
        reinterpret_cast<char*>(decoded.data()), encoded.size(), decoded.size()) != int(decoded.size()) ||
        sha256(decoded) != c.hash) return false;
    if constexpr (std::endian::native == std::endian::big) {
      if (textureTexelBytes(layout.planes[i].format) >= 12)
        for (std::size_t j = 0; j < decoded.size(); j += 4) std::reverse(decoded.begin()+j,decoded.begin()+j+4);
    }
    if (!upload(i,c,decoded)) return false;
  }
  return true;
}
}
