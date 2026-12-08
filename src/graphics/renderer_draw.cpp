#include "renderer.hpp"
#include <deque>

#include <GLES3/gl3.h>

#include <algorithm>
#include <array>
#include <cmath>
#include <chrono>
#include <limits>

namespace pmjs {
namespace {
bool duplicateSprite(const RenderCommand& left, const RenderCommand& right, ImageStore& images,
                     bool unscaledProjection) {
  const auto baseMipLevel = [&](const RenderCommand& command) {
    if (!command.mipmap) return true;
    if (!unscaledProjection || command.roundPixels || command.textureRotation) return false;
    const auto info = images.inspect(command.image);
    if (!info || command.source != std::array<float, 4>{0, 0, float(info->width), float(info->height)}) return false;
    float width, height;
    if (command.spriteWorldVertices) {
      const auto& p = command.spriteVertices;
      if (p[0][1] != p[1][1] || p[1][0] != p[2][0] || p[2][1] != p[3][1] || p[3][0] != p[0][0]) return false;
      width = p[1][0] - p[0][0]; height = p[3][1] - p[0][1];
    } else {
      if (command.transform[1] != 0 || command.transform[2] != 0) return false;
      width = command.transform[0] * command.destination[0];
      height = command.transform[3] * command.destination[1];
    }
    return width >= info->width && height >= info->height;
  };
  const auto eligible = [&](const RenderCommand& command) {
    return command.action == RenderCommand::Action::draw &&
      command.primitive == RenderCommand::Primitive::sprite && command.image &&
      command.blendMode == BlendMode::normal && command.color[3] == 1 && command.nearest &&
      baseMipLevel(command) && !command.repeat && !command.maskImage && command.blur == 0 &&
      !command.appliesColorMatrix && !command.appliesSpriteColor &&
      !command.appliesMeshPostTintOverlay && !command.clampedTilingSampling &&
      !command.atlasTilingSampling && !command.standaloneBitmapRegion;
  };
  return eligible(left) && eligible(right) && left.image == right.image &&
    left.transform == right.transform && left.source == right.source &&
    left.destination == right.destination && left.color == right.color &&
    left.clipped == right.clipped && (!left.clipped || left.clip == right.clip) &&
    left.pixiSpritePacking == right.pixiSpritePacking &&
    left.premultipliedSpriteTexture == right.premultipliedSpriteTexture &&
    left.packedSpriteColor == right.packedSpriteColor && left.floatSpriteUv == right.floatSpriteUv &&
    left.spriteWorldVertices == right.spriteWorldVertices &&
    (!left.spriteWorldVertices || left.spriteVertices == right.spriteVertices) &&
    left.textureRotation == right.textureRotation && left.roundPixels == right.roundPixels &&
    left.mipmap == right.mipmap &&
    images.hasBinaryAlpha(right.image).value_or(false);
}

std::size_t coveredPrefix(const FramePacket& frame, ImageStore& images, int width, int height) {
  for (const auto& command : frame.commands) {
    if (command.action == RenderCommand::Action::clearRect ||
        command.primitive == RenderCommand::Primitive::effect ||
        command.primitive == RenderCommand::Primitive::mesh) return 0;
  }
  std::size_t depth = 0;
  for (std::size_t index = frame.commands.size(); index > 1; --index) {
    const auto& command = frame.commands[index - 1];
    if (command.action == RenderCommand::Action::filterEnd) { ++depth; continue; }
    if (command.action == RenderCommand::Action::filterBegin) {
      if (!depth) return 0;
      --depth; continue;
    }
    if (depth) continue;
    if (command.primitive != RenderCommand::Primitive::sprite ||
        command.blendMode != BlendMode::normal || command.color[3] != 1 ||
        command.maskImage || command.blur != 0 || command.appliesColorMatrix ||
        command.appliesSpriteColor || command.appliesMeshPostTintOverlay ||
        command.repeat || (command.mipmap && !command.nearest) || command.textureRotation ||
        command.clampedTilingSampling || command.atlasTilingSampling ||
        command.standaloneBitmapRegion) continue;
    if (command.clipped && (command.clip[0] > 0 || command.clip[1] > 0 ||
        command.clip[2] < width || command.clip[3] < height)) continue;
    const auto point = [&](float x, float y, std::size_t corner) {
      const auto& t = command.transform;
      auto p = command.spriteWorldVertices ? command.spriteVertices[corner] :
        std::array<float, 2>{t[0] * x + t[2] * y + t[4], t[1] * x + t[3] * y + t[5]};
      if (command.roundPixels) { p[0] = std::trunc(p[0]); p[1] = std::trunc(p[1]); }
      return p;
    };
    const auto p0 = point(0, 0, 0), p1 = point(command.destination[0], 0, 1);
    const auto p2 = point(command.destination[0], command.destination[1], 2);
    const auto p3 = point(0, command.destination[1], 3);
    if (p0 != std::array<float, 2>{0, 0} || p1 != std::array<float, 2>{float(width), 0} ||
        p2 != std::array<float, 2>{float(width), float(height)} ||
        p3 != std::array<float, 2>{0, float(height)}) continue;
    const auto image = images.inspect(command.image);
    if (!image || command.source[2] <= 0 || command.source[3] <= 0 ||
        command.source[0] < 0 || command.source[1] < 0 ||
        command.source[0] + command.source[2] > float(image->width) ||
        command.source[1] + command.source[3] > float(image->height)) continue;
    if (command.mipmap && (width < command.source[2] || height < command.source[3])) continue;
    // Uncached fallback opacity excludes compressed and prepared storage.
    if (images.isOpaque(command.image, false).value_or(false)) return index - 1;
  }
  return 0;
}

float packSpriteUv(double coordinate) {
  double packed = std::fmod(std::trunc(coordinate * 65535.0), 65536.0);
  if (packed < 0) packed += 65536.0;
  return static_cast<float>(packed / 65535.0);
}
std::array<int, 4> effectFrame(const RenderCommand* filter, int width, int height) {
  if (!filter || !filter->clipped) return {0, 0, width, height};
  return {std::clamp(filter->clip[0], 0, width),
          std::clamp(filter->clip[1], 0, height),
          std::clamp(filter->clip[2], 0, width),
          std::clamp(filter->clip[3], 0, height)};
}

}  // namespace

void Renderer::applyBlendMode(BlendMode mode) {
  switch (mode) {
    case BlendMode::normal:
      glBlendFuncSeparate(GL_ONE, GL_ONE_MINUS_SRC_ALPHA,
                          GL_ONE, GL_ONE_MINUS_SRC_ALPHA);
      break;
    case BlendMode::additive:
      glBlendFuncSeparate(GL_ONE, GL_ONE, GL_ONE, GL_ONE);
      break;
    case BlendMode::multiply:
      glBlendFuncSeparate(GL_DST_COLOR, GL_ONE_MINUS_SRC_ALPHA,
                          GL_ONE, GL_ONE_MINUS_SRC_ALPHA);
      break;
    case BlendMode::screen:
      glBlendFuncSeparate(GL_ONE, GL_ONE_MINUS_SRC_COLOR,
                          GL_ONE, GL_ONE_MINUS_SRC_ALPHA);
      break;
  }
}

void Renderer::render() {
  renderScene();
  presentToDrawable();
}

int Renderer::filterBoundsPadding(scene_packet::FilterKind kind,
                                  const std::array<float, 21>& parameters) {
  using scene_packet::FilterKind;
  switch (kind) {
    case FilterKind::colorMatrix:
      return parameters[19] == 0.0F ? 0 : -1;
    case FilterKind::mzColor:
    case FilterKind::adjustment:
    case FilterKind::alpha:
    case FilterKind::alphaMask:
      return 0;
    default:
      return -1;
  }
}

void Renderer::computeFilterContentBounds() {
  constexpr std::size_t maxRegions = 8;
  filterBounds_.clear();
  filterBounds_.resize(frame_.commands.size());
  struct Accumulator {
    std::size_t beginIndex = 0;
    bool hasContent = false;
    bool unbounded = false;
    float minX = 0.0F;
    float minY = 0.0F;
    float maxX = 0.0F;
    float maxY = 0.0F;
    std::vector<std::array<float, 4>> regions;
  };
  std::vector<Accumulator> stack;
  const auto unite = [](Accumulator& acc, float x0, float y0, float x1,
                        float y1) {
    if (!acc.hasContent) {
      acc.minX = x0;
      acc.minY = y0;
      acc.maxX = x1;
      acc.maxY = y1;
      acc.hasContent = true;
    } else {
      acc.minX = std::min(acc.minX, x0);
      acc.minY = std::min(acc.minY, y0);
      acc.maxX = std::max(acc.maxX, x1);
      acc.maxY = std::max(acc.maxY, y1);
    }
    if (x0 < x1 && y0 < y1) acc.regions.push_back({x0, y0, x1, y1});
  };
  const auto compactRegions = [](std::vector<std::array<float, 4>>& regions) {
    const auto overlapsOrTouches = [](const auto& a, const auto& b) {
      return a[0] <= b[2] && b[0] <= a[2] &&
             a[1] <= b[3] && b[1] <= a[3];
    };
    const auto merge = [](const auto& a, const auto& b) {
      return std::array<float, 4>{std::min(a[0], b[0]),
                                  std::min(a[1], b[1]),
                                  std::max(a[2], b[2]),
                                  std::max(a[3], b[3])};
    };
    bool changed = true;
    while (changed) {
      changed = false;
      for (std::size_t left = 0; left < regions.size() && !changed; ++left) {
        for (std::size_t right = left + 1; right < regions.size(); ++right) {
          if (!overlapsOrTouches(regions[left], regions[right])) continue;
          regions[left] = merge(regions[left], regions[right]);
          regions.erase(regions.begin() + static_cast<std::ptrdiff_t>(right));
          changed = true;
          break;
        }
      }
    }
    while (regions.size() > maxRegions) {
      std::size_t bestLeft = 0;
      std::size_t bestRight = 1;
      float bestWaste = std::numeric_limits<float>::infinity();
      for (std::size_t left = 0; left < regions.size(); ++left) {
        for (std::size_t right = left + 1; right < regions.size(); ++right) {
          const auto joined = merge(regions[left], regions[right]);
          const auto area = [](const auto& rect) {
            return (rect[2] - rect[0]) * (rect[3] - rect[1]);
          };
          const float waste = area(joined) - area(regions[left]) -
                              area(regions[right]);
          if (waste < bestWaste) {
            bestWaste = waste;
            bestLeft = left;
            bestRight = right;
          }
        }
      }
      regions[bestLeft] = merge(regions[bestLeft], regions[bestRight]);
      regions.erase(regions.begin() +
                    static_cast<std::ptrdiff_t>(bestRight));
      changed = true;
      while (changed) {
        changed = false;
        for (std::size_t left = 0; left < regions.size() && !changed; ++left) {
          for (std::size_t right = left + 1; right < regions.size(); ++right) {
            if (!overlapsOrTouches(regions[left], regions[right])) continue;
            regions[left] = merge(regions[left], regions[right]);
            regions.erase(regions.begin() +
                          static_cast<std::ptrdiff_t>(right));
            changed = true;
            break;
          }
        }
      }
    }
  };
  for (std::size_t index = 0; index < frame_.commands.size(); ++index) {
    const RenderCommand& command = frame_.commands[index];
    if (command.action == RenderCommand::Action::filterBegin) {
      Accumulator level;
      level.beginIndex = index;
      if (stack.size() >= scene_packet::maxFilterDepth) level.unbounded = true;
      stack.push_back(level);
      continue;
    }
    if (command.action == RenderCommand::Action::filterEnd) {
      if (stack.empty()) continue;
      const Accumulator level = stack.back();
      stack.pop_back();
      const RenderCommand& begun = frame_.commands[level.beginIndex];
      FilterContentBounds& out = filterBounds_[level.beginIndex];
      float ex0 = 0.0F;
      float ey0 = 0.0F;
      float ex1 = 0.0F;
      float ey1 = 0.0F;
      bool effective = false;
      const bool regionsValid = !level.unbounded &&
          filterBoundsPadding(begun.filterKind, begun.filterParameters) == 0;
      if (begun.customFilterPlan) {
        const auto& frame = begun.customFilterPlan->frame;
        ex0 = frame[0]; ey0 = frame[1];
        ex1 = frame[0] + frame[2]; ey1 = frame[1] + frame[3];
        effective = true;
      } else if (begun.filterKind == scene_packet::FilterKind::custom && level.hasContent &&
          !level.unbounded) {
        const float padding = begun.filterParameters[0];
        ex0 = level.minX - padding;
        ey0 = level.minY - padding;
        ex1 = level.maxX + padding;
        ey1 = level.maxY + padding;
        effective = true;
      } else if (!level.hasContent && !level.unbounded) {
        effective = true;
      } else if (!level.unbounded &&
                 filterBoundsPadding(begun.filterKind,
                                     begun.filterParameters) == 0) {
        ex0 = level.minX;
        ey0 = level.minY;
        ex1 = level.maxX;
        ey1 = level.maxY;
        effective = true;
      } else if (begun.clipped) {
        ex0 = static_cast<float>(begun.clip[0]);
        ey0 = static_cast<float>(begun.clip[1]);
        ex1 = static_cast<float>(begun.clip[2]);
        ey1 = static_cast<float>(begun.clip[3]);
        effective = true;
      }
      if (effective && begun.clipped) {
        ex0 = std::max(ex0, static_cast<float>(begun.clip[0]));
        ey0 = std::max(ey0, static_cast<float>(begun.clip[1]));
        ex1 = std::min(ex1, static_cast<float>(begun.clip[2]));
        ey1 = std::min(ey1, static_cast<float>(begun.clip[3]));
      }
      if (!effective) {
        out.bounded = false;
      } else {
        out.bounded = true;
        out.regionsValid = regionsValid;
        const float loX = std::clamp(ex0, -1000000.0F, 1000000.0F);
        const float loY = std::clamp(ey0, -1000000.0F, 1000000.0F);
        const float hiX = std::clamp(ex1, -1000000.0F, 1000000.0F);
        const float hiY = std::clamp(ey1, -1000000.0F, 1000000.0F);
        out.rect = {static_cast<int>(std::floor(loX)),
                    static_cast<int>(std::floor(loY)),
                    static_cast<int>(std::ceil(hiX)),
                    static_cast<int>(std::ceil(hiY))};
        auto regions = regionsValid ? level.regions :
                                      std::vector<std::array<float, 4>>{};
        compactRegions(regions);
        for (const auto& region : regions) {
          int left = static_cast<int>(std::floor(region[0]));
          int top = static_cast<int>(std::floor(region[1]));
          int right = static_cast<int>(std::ceil(region[2]));
          int bottom = static_cast<int>(std::ceil(region[3]));
          if (begun.clipped) {
            left = std::max(left, begun.clip[0]);
            top = std::max(top, begun.clip[1]);
            right = std::min(right, begun.clip[2]);
            bottom = std::min(bottom, begun.clip[3]);
          }
          left = std::clamp(left, 0, width_);
          top = std::clamp(top, 0, height_);
          right = std::clamp(right, 0, width_);
          bottom = std::clamp(bottom, 0, height_);
          if (left < right && top < bottom) {
            out.regions.push_back({left, top, right, bottom});
          }
        }
      }
      if (!stack.empty()) {
        Accumulator& parent = stack.back();
        if (!effective) {
          parent.unbounded = true;
        } else if (ex0 < ex1 && ey0 < ey1) {
          unite(parent, ex0, ey0, ex1, ey1);
        }
      }
      continue;
    }
    if (stack.empty()) continue;
    Accumulator& top = stack.back();
    if (top.unbounded) continue;
    if (command.action == RenderCommand::Action::clearRect || command.appliesColorMatrix) {
      top.unbounded = true;
      continue;
    }
    if (command.tileLayer != 0 ||
        command.primitive == RenderCommand::Primitive::tileLayer ||
        command.primitive == RenderCommand::Primitive::mesh ||
        command.primitive == RenderCommand::Primitive::effect) {
      top.unbounded = true;
      continue;
    }
    if (command.primitive == RenderCommand::Primitive::screenFill) {
      unite(top, 0.0F, 0.0F, static_cast<float>(width_),
            static_cast<float>(height_));
      continue;
    }
    const float dw = command.destination[0];
    const float dh = command.destination[1];
    if (!(dw > 0.0F) || !(dh > 0.0F)) continue;
    const auto& t = command.transform;
    const auto point = [&](std::size_t corner, float x, float y) {
      return command.spriteWorldVertices ? command.spriteVertices[corner] :
        std::array<float, 2>{t[0] * x + t[2] * y + t[4], t[1] * x + t[3] * y + t[5]};
    };
    const auto [x0, y0] = point(0, 0, 0);
    const auto [x1, y1] = point(1, dw, 0);
    const auto [x2, y2] = point(2, dw, dh);
    const auto [x3, y3] = point(3, 0, dh);
    if (!std::isfinite(x0) || !std::isfinite(y0) || !std::isfinite(x1) ||
        !std::isfinite(y1) || !std::isfinite(x2) || !std::isfinite(y2) ||
        !std::isfinite(x3) || !std::isfinite(y3)) {
      top.unbounded = true;
      continue;
    }
    unite(top, std::min(std::min(x0, x1), std::min(x2, x3)),
          std::min(std::min(y0, y1), std::min(y2, y3)),
          std::max(std::max(x0, x1), std::max(x2, x3)),
          std::max(std::max(y0, y1), std::max(y2, y3)));
  }
  for (const auto& level : stack) {
    filterBounds_[level.beginIndex].bounded = false;
  }
}

bool Renderer::filterBoundsRegions(
    const RenderCommand* filterBegin,
    std::vector<std::array<int, 4>>* regions) const {
  if (regions == nullptr || filterBegin == nullptr ||
      filterBegin->filterKind != scene_packet::FilterKind::colorMatrix ||
      filterBoundsPadding(filterBegin->filterKind,
                          filterBegin->filterParameters) != 0) {
    return false;
  }
  std::array<int, 4> aabb{};
  if (!filterBoundsRect(filterBegin, &aabb)) return false;
  const std::size_t index = static_cast<std::size_t>(
      filterBegin - frame_.commands.data());
  if (index >= filterBounds_.size() ||
      !filterBounds_[index].regionsValid ||
      filterBounds_[index].regions.size() < 2) return false;
  std::uint64_t regionArea = 0;
  for (const auto& region : filterBounds_[index].regions) {
    regionArea += static_cast<std::uint64_t>(region[2] - region[0]) *
                  static_cast<std::uint64_t>(region[3] - region[1]);
  }
  const std::uint64_t aabbArea =
      static_cast<std::uint64_t>(std::max(0, aabb[2] - aabb[0])) *
      static_cast<std::uint64_t>(std::max(0, aabb[3] - aabb[1]));
  if (aabbArea == 0 || regionArea * 4 >= aabbArea * 3) return false;
  *regions = filterBounds_[index].regions;
  return true;
}

bool Renderer::filterBoundsRect(const RenderCommand* filterBegin,
                                std::array<int, 4>* rect) const {
  if (!filterBoundsEnabled_ || filterBegin == nullptr || rect == nullptr) {
    return false;
  }
  if (sceneProjection_ != std::array<float, 6>{1, 0, 0, 1, 0, 0}) return false;
  if (filterBegin < frame_.commands.data() ||
      filterBegin >= frame_.commands.data() + frame_.commands.size()) {
    return false;
  }
  const std::size_t index =
      static_cast<std::size_t>(filterBegin - frame_.commands.data());
  if (index >= filterBounds_.size() || !filterBounds_[index].bounded) {
    return false;
  }
  const int pad = filterBoundsPadding(filterBegin->filterKind,
                                        filterBegin->filterParameters);
  if (pad < 0) return false;
  int left = filterBounds_[index].rect[0] - pad;
  int top = filterBounds_[index].rect[1] - pad;
  int right = filterBounds_[index].rect[2] + pad;
  int bottom = filterBounds_[index].rect[3] + pad;
  left = std::clamp(left, 0, width_);
  top = std::clamp(top, 0, height_);
  right = std::clamp(right, 0, width_);
  bottom = std::clamp(bottom, 0, height_);
  if (filterBegin->clipped) {
    left = std::max(left, filterBegin->clip[0]);
    top = std::max(top, filterBegin->clip[1]);
    right = std::min(right, filterBegin->clip[2]);
    bottom = std::min(bottom, filterBegin->clip[3]);
  }
  *rect = {left, top, right, bottom};
  return true;
}

void Renderer::renderScene() {
  const auto preparationStarted = diagnostics_ ? std::chrono::steady_clock::now() : std::chrono::steady_clock::time_point{};
  const auto ensurePixiPrograms = [this] {
    if (program_) return;
    GLint previous = 0;
    glGetIntegerv(GL_CURRENT_PROGRAM, &previous);
    createPixiPrograms(pixiFragmentPrecision_);
    glUseProgram(static_cast<GLuint>(previous));
  };
  struct RestoreReadContext {
    bool& rendering;
    bool previous;
    ~RestoreReadContext() { rendering = previous; }
  } restoreReadContext{images_.rendering_, images_.rendering_};
  images_.rendering_ = true;
  RenderTarget& rootTarget = offscreenRender_ ? offscreenTarget_ : sceneTarget_;
  ensureTarget(rootTarget, width_, height_);
  std::uint32_t& rootFramebuffer = rootTarget.framebuffer;
  std::uint32_t& rootTexture = rootTarget.texture;
  const bool shouldRenderScene =
      sceneSubmittedThisFrame_ || offscreenRender_ || !hasValidSceneFrame_;
  if (shouldRenderScene) {
    reduceConstantBlackGroups();
    bool hasEffect = false;
    bool hasFilterGroups = false;
    bool hasCustomFilter = false;
    for (const auto& command : frame_.commands) {
      hasEffect |= command.primitive == RenderCommand::Primitive::effect;
      hasFilterGroups |= command.action == RenderCommand::Action::filterBegin;
      hasCustomFilter |= command.filterKind == scene_packet::FilterKind::custom;
    }
    if (!offscreenRender_) filterIntermediateUsed_ = false;
    // llvmpipe changes interpolation when depth is first attached; keep its scene storage stable.
    if (!offscreenRender_ && (softwareSceneDepth_ || hasEffect)) ensureDepthBuffer(rootTarget);
    if (!offscreenRender_) toneCompositionActive_ = false;
    glBindFramebuffer(GL_FRAMEBUFFER, rootFramebuffer);
    glViewport(0, 0, width_, height_);
    glClearColor(clearColor_[0], clearColor_[1], clearColor_[2], clearColor_[3]);
    glDepthMask(GL_TRUE);
    glClearDepthf(1);
    const bool clearColor = clearBeforeRender_ || (!offscreenRender_ && !hasValidSceneFrame_);
    glClear((clearColor ? GL_COLOR_BUFFER_BIT : 0) | (rootTarget.depth ? GL_DEPTH_BUFFER_BIT : 0));

    vertices_.clear();
    vertices_.reserve(frame_.commands.size() * 72);
    if (hasFilterGroups && (filterBoundsEnabled_ || hasCustomFilter)) {
      computeFilterContentBounds();
    } else {
      filterBounds_.clear();
    }
  const auto filterCommandCount = hasFilterGroups ? frame_.commands.size() : 0;
  std::vector<bool> inlineFilterBoundary(filterCommandCount, false);
  std::vector<const RenderCommand*> inlineFilterMatrix(
      filterCommandCount, nullptr);
  std::vector<bool> inlineFilterClipped(filterCommandCount, false);
  std::vector<std::array<int, 4>> inlineFilterClip(filterCommandCount);
  std::vector<std::size_t> filterDepthBefore(filterCommandCount, 0);
  std::size_t scannedFilterDepth = 0;
  for (std::size_t index = 0; index < filterCommandCount; ++index) {
    const RenderCommand& command = frame_.commands[index];
    if (command.action == RenderCommand::Action::filterEnd &&
        scannedFilterDepth > 0) --scannedFilterDepth;
    filterDepthBefore[index] = scannedFilterDepth;
    if (command.action == RenderCommand::Action::filterBegin) {
      ++scannedFilterDepth;
    }
  }
  const auto preservesAlpha = [](const std::array<float, 21>& matrix) {
    constexpr float epsilon = 0.000001F;
    return std::abs(matrix[15]) <= epsilon &&
           std::abs(matrix[16]) <= epsilon &&
           std::abs(matrix[17]) <= epsilon &&
           std::abs(matrix[18] - 1.0F) <= epsilon &&
           std::abs(matrix[19]) <= epsilon;
  };
  const auto distributesOverSourceOver = [&](const std::array<float, 21>& matrix) {
    constexpr float epsilon = 0.000001F;
    return preservesAlpha(matrix) &&
           std::abs(matrix[3]) <= epsilon &&
           std::abs(matrix[4]) <= epsilon &&
           std::abs(matrix[8]) <= epsilon &&
           std::abs(matrix[9]) <= epsilon &&
           std::abs(matrix[13]) <= epsilon &&
           std::abs(matrix[14]) <= epsilon;
  };
  for (std::size_t begin = 0; begin < filterCommandCount; ++begin) {
    const RenderCommand& filter = frame_.commands[begin];
    if (filter.action != RenderCommand::Action::filterBegin ||
        sceneProjection_ != std::array<float, 6>{1, 0, 0, 1, 0, 0} ||
        filter.blendMode != BlendMode::normal ||
        filterDepthBefore[begin] != 0 ||
        filter.filterKind != scene_packet::FilterKind::colorMatrix ||
        !preservesAlpha(filter.filterParameters)) continue;
    std::size_t depth = 1;
    std::size_t end = begin;
    std::vector<std::size_t> drawIndices;
    bool eligible = true;
    for (std::size_t index = begin + 1;
         index < frame_.commands.size() && depth > 0; ++index) {
      const RenderCommand& command = frame_.commands[index];
      if (command.action == RenderCommand::Action::filterBegin) {
        eligible = false;
        ++depth;
      } else if (command.action == RenderCommand::Action::filterEnd) {
        --depth;
        if (depth == 0) end = index;
      } else if (depth == 1) {
        const bool drawable = !command.appliesColorMatrix &&
            command.tileLayer == 0 && command.image != 0 &&
            (command.primitive == RenderCommand::Primitive::sprite ||
             command.primitive == RenderCommand::Primitive::tilingSprite) &&
            command.blendMode == BlendMode::normal;
        if (!drawable) {
          eligible = false;
        } else {
          drawIndices.push_back(index);
        }
      }
    }
    if (!eligible || end == begin || drawIndices.empty() ||
        (drawIndices.size() > 1 &&
         !distributesOverSourceOver(filter.filterParameters))) {
      continue;
    }
    inlineFilterBoundary[begin] = true;
    inlineFilterBoundary[end] = true;
    for (const std::size_t drawIndex : drawIndices) {
      inlineFilterMatrix[drawIndex] = &filter;
      const RenderCommand& draw = frame_.commands[drawIndex];
      if (filter.clipped && draw.clipped) {
        inlineFilterClipped[drawIndex] = true;
        inlineFilterClip[drawIndex] = {
          std::max(filter.clip[0], draw.clip[0]),
          std::max(filter.clip[1], draw.clip[1]),
          std::min(filter.clip[2], draw.clip[2]),
          std::min(filter.clip[3], draw.clip[3]),
        };
      } else if (filter.clipped) {
        inlineFilterClipped[drawIndex] = true;
        inlineFilterClip[drawIndex] = filter.clip;
      } else if (draw.clipped) {
        inlineFilterClipped[drawIndex] = true;
        inlineFilterClip[drawIndex] = draw.clip;
      }
    }
    begin = end;
  }
  const RenderCommand* composedToneCommand = nullptr;
  if (!offscreenRender_) {
    std::size_t toneIndex = frame_.commands.size();
    std::size_t toneCount = 0;
    std::size_t filterDepthAtTone = 0;
    std::size_t filterDepth = 0;
    for (std::size_t index = 0; index < frame_.commands.size(); ++index) {
      const RenderCommand& command = frame_.commands[index];
      if (command.action == RenderCommand::Action::filterBegin) ++filterDepth;
      if (command.appliesColorMatrix) {
        toneIndex = index;
        filterDepthAtTone = filterDepth;
        ++toneCount;
      }
      if (command.action == RenderCommand::Action::filterEnd && filterDepth > 0) {
        --filterDepth;
      }
    }
    bool cleanTail = toneCount == 1 && filterDepthAtTone == 0;
    for (std::size_t index = toneIndex + 1;
         cleanTail && index < frame_.commands.size(); ++index) {
      const RenderCommand& command = frame_.commands[index];
      cleanTail = command.action == RenderCommand::Action::draw &&
                  command.primitive != RenderCommand::Primitive::effect &&
                  !command.appliesColorMatrix &&
                  command.blendMode == BlendMode::normal;
    }
    if (cleanTail) composedToneCommand = &frame_.commands[toneIndex];
  }
  struct DrawOperation {
    std::uint32_t tileLayer = 0;
    std::uint32_t texture;
    BlendMode blendMode;
    bool repeat;
    bool nearest;
    GLsizei first;
    GLsizei count;
    const RenderCommand* command = nullptr;
    std::array<int, 4> clip{};
    bool clipped = false;
    float textureWidth = 1;
    float textureHeight = 1;
    float blur = 0;
    ImageHandle maskImage = 0;
    std::array<float, 6> maskTransform{};
    std::uint32_t lastTexture = 0;
    const RenderCommand* matrixCommand = nullptr;
    RenderCommand::Action action = RenderCommand::Action::draw;
    bool appliesSpriteColor = false;
    bool pixiSpritePacking = false;
    bool standaloneBitmapRegion = false;
    bool multiTextureSprite = false;
    std::array<std::uint32_t, 4> textures{};
    std::array<bool, 4> textureNearest{};
    bool mixedPremultiplication = false;
    std::uint8_t textureCount = 0;
    bool spriteWorldVertices = false;
    bool premultipliedSpriteTexture = false;
    bool clampedTilingSampling = false;
    bool atlasTilingSampling = false;
    std::array<float, 4> tilingUvTransform{};
    std::array<float, 4> tilingAtlasMapping{};
    std::array<float, 4> tilingAtlasBounds{};
    bool mipmap = false;
    std::array<float, 4> spriteFrame{};
    std::array<float, 4> colorTone{};
    std::array<float, 4> blendColor{};
    const RenderCommand* inlineMatrix = nullptr;
    RenderCommand::Primitive primitive = RenderCommand::Primitive::sprite;
    std::array<float, 4> viewportMapping{1, 1, 0, 0};
    bool derivedImage = false;
    std::array<float, 4> derivedUvTransform{};
    std::array<float, 4> derivedSampleBounds{};
    std::array<float, 2> derivedAtlasOffset{};
    std::optional<CompactImageRegion> compact{};
    std::optional<BlockImageRegion> block{};
    std::array<float, 4> compactBounds{};
    std::uint32_t paletteTable = 0, paletteBlocks = 0, paletteResidual = 0;
  };
  std::vector<DrawOperation> operations;
  std::size_t preparingFilterDepth = 0;
  std::array<const RenderCommand*, scene_packet::maxFilterDepth> preparingFilters{};
  bool rootAlphaIsolation = false;
  std::array<float, 4> viewportMapping{1, 1, 0, 0};
  std::deque<RenderCommand> splitCommands;
  std::unordered_map<const RenderCommand*,std::array<float,4>> splitUvs;
  std::vector<std::pair<std::size_t,const RenderCommand*>> drawCommands;
  const std::size_t firstDraw = sceneProjection_ == std::array<float, 6>{1, 0, 0, 1, 0, 0} &&
    queueWidth_ == width_ && queueHeight_ == height_ ? coveredPrefix(frame_, images_, width_, height_) : 0;
  if (diagnostics_) stats_.coveredCommandsSkipped += firstDraw;
  for (std::size_t i=firstDraw;i<frame_.commands.size();++i) {
    const auto& original = frame_.commands[i];
    const bool eligible = original.action==RenderCommand::Action::draw &&
      original.primitive==RenderCommand::Primitive::sprite && !original.nearest &&
      !original.repeat && !original.mipmap && !original.roundPixels && !original.clampedTilingSampling &&
      !original.appliesColorMatrix && !original.appliesMeshPostTintOverlay &&
      !original.standaloneBitmapRegion && original.blur<=0 && !original.maskImage && !original.textureRotation &&
      (!hasFilterGroups || !inlineFilterMatrix[i]);
    const auto parts = eligible ? images_.preparedSpriteParts(original.image,original.source) :
      std::vector<std::array<float,4>>{};
    if (parts.empty()) { drawCommands.emplace_back(i,&original); continue; }
    for (const auto& part : parts) {
      auto& tile = splitCommands.emplace_back(original);
      const float x=(part[0]-original.source[0])/original.source[2];
      const float y=(part[1]-original.source[1])/original.source[3];
      const float w=part[2]/original.source[2], h=part[3]/original.source[3];
      tile.source=part;
      tile.destination={original.destination[0]*w,original.destination[1]*h};
      tile.transform[4]+=original.transform[0]*original.destination[0]*x+original.transform[2]*original.destination[1]*y;
      tile.transform[5]+=original.transform[1]*original.destination[0]*x+original.transform[3]*original.destination[1]*y;
      if (original.spriteWorldVertices) {
        const auto point = [&](float u,float v) {
          std::array<float,2> p{};
          for(int axis=0;axis<2;++axis) p[axis]=original.spriteVertices[0][axis]*(1-u)*(1-v)+
            original.spriteVertices[1][axis]*u*(1-v)+original.spriteVertices[2][axis]*u*v+original.spriteVertices[3][axis]*(1-u)*v;
          return p;
        };
        tile.spriteVertices={point(x,y),point(x+w,y),point(x+w,y+h),point(x,y+h)};
      }
      if (original.pixiSpritePacking && !original.floatSpriteUv) {
        const auto info = images_.inspect(original.image);
        const float u0=packSpriteUv(double(original.source[0])/info->width);
        const float v0=packSpriteUv(double(original.source[1])/info->height);
        const float u1=packSpriteUv((double(original.source[0])+original.source[2])/info->width);
        const float v1=packSpriteUv((double(original.source[1])+original.source[3])/info->height);
        splitUvs.emplace(&tile,std::array<float,4>{u0+(u1-u0)*x,v0+(v1-v0)*y,
          u0+(u1-u0)*(x+w),v0+(v1-v0)*(y+h)});
      }
      drawCommands.emplace_back(i,&tile);
    }
  }
  const RenderCommand* previousDraw = nullptr;
  std::size_t previousVertexCount = 0;
  std::size_t duplicateFilterDepth = 0;
  for (const auto& [commandIndex, commandPointer] : drawCommands) {
    const RenderCommand& command = *commandPointer;
    if (command.action != RenderCommand::Action::draw) {
      previousDraw = nullptr;
      if (command.action == RenderCommand::Action::filterBegin) ++duplicateFilterDepth;
      else if (command.action == RenderCommand::Action::filterEnd && duplicateFilterDepth) --duplicateFilterDepth;
    } else {
      if (previousDraw && vertices_.size() == previousVertexCount) previousDraw = nullptr;
      if (duplicateSpriteCulling_ && !duplicateFilterDepth && previousDraw &&
          duplicateSprite(*previousDraw, command, images_,
            sceneProjection_ == std::array<float, 6>{1, 0, 0, 1, 0, 0} &&
            queueWidth_ == width_ && queueHeight_ == height_)) {
        if (diagnostics_) ++stats_.duplicateSpriteDrawsSkipped;
        continue;
      }
      previousDraw = &command;
      previousVertexCount = vertices_.size();
    }
    if (hasFilterGroups && inlineFilterBoundary[commandIndex]) continue;
    const auto* inlineMatrix = hasFilterGroups ? inlineFilterMatrix[commandIndex] : nullptr;
    if (command.action != RenderCommand::Action::draw) {
      viewportMapping = {1, 1, 0, 0};
      if (command.action == RenderCommand::Action::filterBegin) {
        preparingFilters[preparingFilterDepth] = &command;
        if (preparingFilterDepth == 0) {
          rootAlphaIsolation = !offscreenRender_ && !command.customFilterPlan &&
            command.filterKind == scene_packet::FilterKind::alpha &&
            command.filterParameters[0] == 1.0F &&
            command.blendMode == BlendMode::normal &&
            command.filterResolution == 1.0F;
        }
      }
      if (command.action == RenderCommand::Action::filterEnd &&
          preparingFilterDepth > 0) --preparingFilterDepth;
      DrawOperation operation{};
      operation.command = &command;
      operation.action = command.action;
      if (command.action == RenderCommand::Action::filterEnd) {
        const std::array<float, 72> vertices = {
          -1,  1, 0, 1, 1, 1, 1, 1, 0, 0, 1, 1,
           1,  1, 1, 1, 1, 1, 1, 1, 0, 0, 1, 1,
           1, -1, 1, 0, 1, 1, 1, 1, 0, 0, 1, 1,
          -1,  1, 0, 1, 1, 1, 1, 1, 0, 0, 1, 1,
           1, -1, 1, 0, 1, 1, 1, 1, 0, 0, 1, 1,
          -1, -1, 0, 0, 1, 1, 1, 1, 0, 0, 1, 1,
        };
        operation.first = static_cast<GLsizei>(vertices_.size() / 12U);
        operation.count = 6;
        vertices_.insert(vertices_.end(), vertices.begin(), vertices.end());
      }
      operations.push_back(operation);
      if (command.action == RenderCommand::Action::filterBegin) {
        ++preparingFilterDepth;
      }
      continue;
    }
    if (command.appliesColorMatrix) {
      const std::array<float, 72> vertices = {
        -1,  1, 0, 1, 1, 1, 1, 1, 0, 0, 1, 1,
         1,  1, 1, 1, 1, 1, 1, 1, 0, 0, 1, 1,
         1, -1, 1, 0, 1, 1, 1, 1, 0, 0, 1, 1,
        -1,  1, 0, 1, 1, 1, 1, 1, 0, 0, 1, 1,
         1, -1, 1, 0, 1, 1, 1, 1, 0, 0, 1, 1,
        -1, -1, 0, 0, 1, 1, 1, 1, 0, 0, 1, 1,
      };
      DrawOperation operation{};
      operation.first = static_cast<GLsizei>(vertices_.size() / 12U);
      operation.count = 6;
      operation.matrixCommand = &command;
      operations.push_back(operation);
      vertices_.insert(vertices_.end(), vertices.begin(), vertices.end());
      continue;
    }
    if (command.primitive == RenderCommand::Primitive::effect) {
      DrawOperation operation{};
      operation.command = &command;
      operation.primitive = command.primitive;
      operation.clip = command.clip;
      operation.clipped = command.clipped;
      operations.push_back(operation);
      const auto* filter = preparingFilterDepth ? preparingFilters[preparingFilterDepth - 1] : nullptr;
      const auto frame = effectFrame(filter, width_, height_);
      const float sx = command.effect.resetViewport[0] / std::max(1, frame[2] - frame[0]);
      const float sy = command.effect.resetViewport[1] / std::max(1, frame[3] - frame[1]);
      // Keep fractional projection offsets; rounding a virtual GL viewport changes edge pixels.
      viewportMapping = {sx, sy, frame[0] * (1 - sx), frame[1] * (1 - sy)};
      continue;
    }
    if (command.tileLayer != 0) {
      operations.push_back({command.tileLayer, 0, command.blendMode,
                            false, command.nearest, 0, 0, &command, command.clip,
                            command.clipped, 1, 1, 0, 0, {}, {}});
      operations.back().primitive = command.primitive;
      operations.back().viewportMapping = viewportMapping;
      continue;
    }
    const auto& t = command.transform;
    const auto point = [&](float x, float y, std::size_t corner) {
      float px = t[0] * x + t[2] * y + t[4];
      float py = t[1] * x + t[3] * y + t[5];
      if (command.spriteWorldVertices) { px = command.spriteVertices[corner][0]; py = command.spriteVertices[corner][1]; }
      if (command.roundPixels) {
        px = std::trunc(px);
        py = std::trunc(py);
      }
      px = px * viewportMapping[0] + viewportMapping[2];
      py = py * viewportMapping[1] + viewportMapping[3];
      return std::array<float, 2>{px, py};
    };
    const float localWidth = command.destination[0];
    const float localHeight = command.destination[1];
    const auto p0 = point(0, 0, 0);
    const auto p1 = point(localWidth, 0, 1);
    const auto p2 = point(localWidth, localHeight, 2);
    const auto p3 = point(0, localHeight, 3);
    const bool fullSceneRaster = preparingFilterDepth == 0 ||
      (preparingFilterDepth == 1 && rootAlphaIsolation &&
       (command.primitive == RenderCommand::Primitive::sprite ||
        command.primitive == RenderCommand::Primitive::tilingSprite));
    if (fullSceneRaster &&
        sceneProjection_ == std::array<float, 6>{1, 0, 0, 1, 0, 0}) {
      const bool left = p0[0] <= 0 && p1[0] <= 0 &&
                        p2[0] <= 0 && p3[0] <= 0;
      const bool right = p0[0] >= width_ && p1[0] >= width_ &&
                         p2[0] >= width_ && p3[0] >= width_;
      const bool above = p0[1] <= 0 && p1[1] <= 0 &&
                         p2[1] <= 0 && p3[1] <= 0;
      const bool below = p0[1] >= height_ && p1[1] >= height_ &&
                         p2[1] >= height_ && p3[1] >= height_;
      if (left || right || above || below) continue;
    }
    const auto logicalInfo = images_.inspect(command.image);
    const bool uniformPrepared = images_.hasUniformPreparedBacking(command.image);
    // Tiling keeps hardware filtering; sprites can sample decoded palette colors.
    const bool paletteEligible = !uniformPrepared && !command.mipmap && command.blur <= 0 &&
      (command.nearest || command.primitive != RenderCommand::Primitive::tilingSprite) &&
      (command.primitive == RenderCommand::Primitive::sprite ||
       command.primitive == RenderCommand::Primitive::tilingSprite);
    const bool exactNearestDimensions = logicalInfo && logicalInfo->width > 0 &&
      logicalInfo->height > 0 && (logicalInfo->width & (logicalInfo->width - 1)) == 0 &&
      (logicalInfo->height & (logicalInfo->height - 1)) == 0;
    const bool grayFrame = command.appliesSpriteColor && command.colorTone[3] == 1 &&
      command.colorTone[0] == command.colorTone[1] && command.colorTone[1] == command.colorTone[2] &&
      command.colorTone[0] <= 0 && command.blendColor[3] == 0 && command.standaloneBitmapRegion;
    const bool blendFrame = command.appliesSpriteColor &&
      command.colorTone == std::array<float,4>{0,0,0,0} && command.blendColor[3] > 0 &&
      std::all_of(command.blendColor.begin(), command.blendColor.end(),
        [](float value) { return std::isfinite(value) && value >= 0 && value <= 1; });
    const bool colorFrame = grayFrame || blendFrame;
    std::optional<SpriteColorEffect> colorEffect;
    if (grayFrame) colorEffect = SpriteColorEffect{SpriteColorEffect::Kind::grayscale,
      {int(std::round(command.colorTone[0] * 255)),0,0,0}};
    else if (blendFrame) colorEffect = SpriteColorEffect{SpriteColorEffect::Kind::blend,
      {int(std::round(command.blendColor[0] * 255)), int(std::round(command.blendColor[1] * 255)),
       int(std::round(command.blendColor[2] * 255)), 255 * int(std::floor(command.blendColor[3] * 256 + .5f)) / 256}};
    const bool derivedSampling = colorFrame || uniformPrepared || !command.nearest ||
      (command.nearest && exactNearestDimensions);
    const bool frameEligible = command.primitive == RenderCommand::Primitive::sprite &&
      !command.repeat && !command.mipmap && !command.clampedTilingSampling &&
      !command.appliesColorMatrix &&
      !command.appliesMeshPostTintOverlay && (!command.standaloneBitmapRegion || colorFrame) &&
      command.blur <= 0 && command.maskImage == 0 && command.textureRotation == 0 &&
      // A constant texture needs no UV remapping in the inline effect sampler.
      (inlineMatrix == nullptr || uniformPrepared);
    const bool derivedEligible = frameEligible && derivedSampling && (!command.appliesSpriteColor || !command.nearest || colorFrame);
    const bool wholeSource = logicalInfo && command.source[0] == 0 && command.source[1] == 0 &&
      command.source[2] == logicalInfo->width && command.source[3] == logicalInfo->height;
    auto derived = (!wholeSource || colorFrame) && (!command.nearest || colorFrame) && frameEligible &&
      (colorEffect || (paletteEligible && images_.hasPaletteStorage(command.image)) ||
       images_.hasBlockStorage(command.image)) ? images_.resolveSpriteRegion(command.image,
        command.source[0], command.source[1], command.source[2], command.source[3],
        colorFrame || (command.pixiSpritePacking && !command.premultipliedSpriteTexture), false, colorEffect) :
      std::optional<SpriteImageRegion>{};
    if (!derived && colorEffect && frameEligible) {
      derived = images_.resolveSpriteRegion(command.image,
        command.source[0], command.source[1], command.source[2], command.source[3],
        command.pixiSpritePacking && !command.premultipliedSpriteTexture, false);
    }
    auto palette = !derived && paletteEligible ? images_.resolvePaletteImage(command.image,
      command.atlasTilingSampling || (command.pixiSpritePacking && !command.premultipliedSpriteTexture)) :
      std::optional<PaletteImageRegion>{};
    const auto block = !palette && !derived && frameEligible ? images_.resolveBlockRegion(command.image,
      command.pixiSpritePacking && !command.premultipliedSpriteTexture) :
      std::optional<BlockImageRegion>{};
    if (!palette && !block && !derived && derivedEligible) {
      derived = images_.resolveSpriteRegion(command.image,
        command.source[0], command.source[1], command.source[2], command.source[3],
        colorFrame || (command.pixiSpritePacking && !command.premultipliedSpriteTexture),
        !command.nearest && !uniformPrepared && !colorFrame, colorEffect);
    }
    const bool appliesSpriteColor = command.appliesSpriteColor && !(derived && derived->colorApplied);
    const bool privateColorFrame = derived && derived->colorApplied && derived->source == command.source &&
      derived->atlas[0] == 0 && derived->atlas[1] == 0 &&
      derived->atlas[2] == derived->image.width && derived->atlas[3] == derived->image.height;
    const bool standaloneBitmapRegion = command.standaloneBitmapRegion && !privateColorFrame;
    const bool derivedImage = derived.has_value() && !privateColorFrame;
    const std::uint32_t paletteTable = palette ? palette->table : derived ? derived->paletteTable : 0U;
    const std::uint32_t paletteBlocks = palette ? palette->blocks : derived ? derived->paletteBlocks : 0U,
      paletteResidual = palette ? palette->residual : derived ? derived->paletteResidual : 0U;
    const bool compactEligible = logicalInfo && !palette && !block && !derived && !command.nearest &&
      command.primitive == RenderCommand::Primitive::sprite &&
      command.source[2] > 0 && localWidth > 0 && localHeight > 0 &&
      !command.repeat && !command.mipmap && !command.clampedTilingSampling &&
      !command.appliesColorMatrix && !appliesSpriteColor &&
      !command.appliesMeshPostTintOverlay && !standaloneBitmapRegion &&
      command.blur <= 0 && command.maskImage == 0 && command.textureRotation == 0 &&
      inlineMatrix == nullptr &&
      sceneProjection_ == std::array<float, 6>{1, 0, 0, 1, 0, 0} &&
      viewportMapping == std::array<float, 4>{1, 1, 0, 0} &&
      p1[0] > p0[0] && p3[1] > p0[1] && p1[1] == p0[1] && p3[0] == p0[0] &&
      p2[0] == p1[0] && p2[1] == p3[1];
    const auto compact = compactEligible ? images_.resolveCompactRegion(command.image,
      command.source[0], command.source[1], command.source[2], command.source[3]) :
      std::optional<CompactImageRegion>{};
    if (!palette && !block && !derived && !compact && images_.hasPreparedBacking(command.image)) {
      const char* reason = derivedEligible ? "unsupported-crop" :
        command.primitive != RenderCommand::Primitive::sprite ? "non-sprite" :
        command.mipmap ? "mipmaps" : command.repeat ? "repetition" :
        command.maskImage ? "mask" : command.blur > 0 ? "blur" :
        command.textureRotation ? "texture-rotation" :
        command.appliesColorMatrix || appliesSpriteColor ||
          command.appliesMeshPostTintOverlay || standaloneBitmapRegion ||
          inlineMatrix ? "effects-or-sampler" :
        !derivedSampling ? (command.nearest ? "non-power-of-two-sampling" : "linear-sampling") :
        "unsupported-crop";
      images_.notePreparedFallback(command.image, reason);
    }
    const auto info = palette ? std::optional<ImageInfo>{palette->image} : block ? std::optional<ImageInfo>{block->image} :
      compact ? std::optional<ImageInfo>{compact->image} :
      derived ? std::optional<ImageInfo>{derived->image} :
      command.image == 0 ? std::optional<ImageInfo>{} :
      (command.atlasTilingSampling || (command.pixiSpritePacking && !command.premultipliedSpriteTexture) ?
        images_.lookupPremultiplied(command.image, "scene-draw") :
        images_.lookup(command.image, "scene-draw"));
    if (command.image != 0 && !info) continue;
    // Raw premultiplied pixels can contain RGB even with zero alpha.
    // Preserve scene commands and filter bounds; omit only a proven no-op draw.
    if (info && info->knownAllZero &&
        (command.primitive == RenderCommand::Primitive::sprite ||
         command.primitive == RenderCommand::Primitive::tilingSprite) &&
        command.blendMode == BlendMode::normal && preparingFilterDepth == 0 &&
        inlineMatrix == nullptr && command.blur <= 0 &&
        command.maskImage == 0 && !appliesSpriteColor &&
        !standaloneBitmapRegion && !command.appliesMeshPostTintOverlay) {
      continue;
    }
    const float textureWidth = privateColorFrame ? derived->image.width : (block || derived || compact) && logicalInfo ? static_cast<float>(logicalInfo->width) :
      info ? static_cast<float>(info->width) : 1.0F;
    const float textureHeight = privateColorFrame ? derived->image.height : (block || derived || compact) && logicalInfo ? static_cast<float>(logicalInfo->height) :
      info ? static_cast<float>(info->height) : 1.0F;
    std::array<float, 4> derivedUvTransform{}, derivedSampleBounds{};
    std::array<float, 2> derivedAtlasOffset{};
    if (derived) {
      const auto& region = *derived;
      derivedAtlasOffset = {region.atlas[0] - region.source[0], region.atlas[1] - region.source[1]};
      derivedUvTransform = {textureWidth / region.image.width,
        textureHeight / region.image.height,
        (region.atlas[0] - region.source[0]) / region.image.width,
        (region.atlas[1] - region.source[1]) / region.image.height};
      const float halo = static_cast<float>(region.halo);
      derivedSampleBounds = {(region.source[0] - halo) / textureWidth,
        (region.source[1] - halo) / textureHeight,
        (region.source[0] + region.source[2] + halo) / textureWidth,
        (region.source[1] + region.source[3] + halo) / textureHeight};
      if (region.image.width == 1 && region.image.height == 1) {
        derivedUvTransform = {0, 0, 0.5F, 0.5F};
        derivedSampleBounds = {-1, -1, 2, 2};
      }
    }
    const std::uint32_t texture = info ? info->texture : whiteTexture_;
    const bool texturePremultiplied = command.premultipliedSpriteTexture || (info && info->premultiplied);
    const bool mipmap = command.mipmap && info && images_.ensureMipmaps(command.image, info->premultiplied);
    const float uvWidth = command.atlasTilingSampling ? 1.0F : textureWidth;
    const float uvHeight = command.atlasTilingSampling ? 1.0F : textureHeight;
    const float u0 = command.source[0] / uvWidth;
    const float v0 = command.source[1] / uvHeight;
    const float u1 = command.atlasTilingSampling ? command.source[2] :
      (command.source[0] + command.source[2]) / uvWidth;
    const float v1 = command.atlasTilingSampling ? command.source[3] :
      (command.source[1] + command.source[3]) / uvHeight;
    std::array<std::array<float, 2>, 4> sourceCorners = {
      std::array<float, 2>{u0, v0}, {u1, v0}, {u1, v1}, {u0, v1}
    };
    if (standaloneBitmapRegion || privateColorFrame) {
      sourceCorners = {{{0, 0}, {1, 0}, {1, 1}, {0, 1}}};
    }
    // GPU Bitmap views replace private textures; their storage atlas must not
    // introduce the atlas-wide uint16 UV rounding of an authored spritesheet.
    if (command.pixiSpritePacking && !standaloneBitmapRegion && !privateColorFrame && !command.floatSpriteUv) {
      const float packedU0 = packSpriteUv(double(command.source[0]) / textureWidth);
      const float packedV0 = packSpriteUv(double(command.source[1]) / textureHeight);
      const float packedU1 = packSpriteUv((double(command.source[0]) + command.source[2]) / textureWidth);
      const float packedV1 = packSpriteUv((double(command.source[1]) + command.source[3]) / textureHeight);
      sourceCorners = {{{packedU0, packedV0}, {packedU1, packedV0},
                        {packedU1, packedV1}, {packedU0, packedV1}}};
    }
    if (const auto it=splitUvs.find(&command);it!=splitUvs.end()) {
      const auto& uv=it->second;
      sourceCorners={{{uv[0],uv[1]},{uv[2],uv[1]},{uv[2],uv[3]},{uv[0],uv[3]}}};
    }
    constexpr std::array<std::array<std::uint8_t, 4>, 8> rotatedCorners = {{
      {{0, 1, 2, 3}}, {{1, 2, 3, 0}}, {{2, 3, 0, 1}}, {{3, 0, 1, 2}},
      {{3, 2, 1, 0}}, {{0, 3, 2, 1}}, {{1, 0, 3, 2}}, {{2, 1, 0, 3}}
    }};
    const auto& uvOrder = rotatedCorners[command.textureRotation];
    const auto& uv0 = sourceCorners[uvOrder[0]];
    const auto& uv1 = sourceCorners[uvOrder[1]];
    const auto& uv2 = sourceCorners[uvOrder[2]];
    const auto& uv3 = sourceCorners[uvOrder[3]];
    auto color = command.color;
    if (command.pixiSpritePacking && !command.packedSpriteColor) {
      const float alpha = std::clamp(color[3], 0.0F, 1.0F);
      for (std::size_t channel = 0; channel < 3; ++channel) {
        color[channel] = std::floor(color[channel] * 255.0F * alpha + 0.5F) / 255.0F;
      }
      color[3] = std::floor(alpha * 255.0F) / 255.0F;
    }
    // Tiling retains GPU projection so texel-boundary interpolation uses the
    // same arithmetic as the sprite vertex transform.
    const bool worldVertices = command.primitive != RenderCommand::Primitive::screenFill &&
                              (command.spriteWorldVertices || command.pixiSpritePacking ||
                               command.primitive == RenderCommand::Primitive::tilingSprite) &&
                               viewportMapping == std::array<float, 4>{1, 1, 0, 0};
    const auto project = [&](const std::array<float, 2>& pixel) {
      if (worldVertices) return pixel;
      return std::array<float, 2>{pixel[0] / static_cast<float>(width_) * 2.0F - 1.0F,
                                 1.0F - pixel[1] / static_cast<float>(height_) * 2.0F};
    };
    const auto vertex0 = project(p0);
    const auto vertex1 = project(p1);
    const auto vertex2 = project(p2);
    const auto vertex3 = project(p3);
    // Unblurred bitmap regions use the existing clamp attribute for texel bounds.
    // A flat shader input preserves each quad's frame while adjacent views batch.
    const bool vertexBitmapFrame = standaloneBitmapRegion && command.blur <= 0 && !appliesSpriteColor;
    const auto sampleBounds = vertexBitmapFrame ? std::array<float, 4>{
      command.source[0], command.source[1], command.source[0] + command.source[2] - 1,
      command.source[1] + command.source[3] - 1} : std::array<float, 4>{u0, v0, u1, v1};
    const bool multiTextureSprite = command.primitive == RenderCommand::Primitive::sprite &&
        !command.repeat && !command.mipmap && !command.clampedTilingSampling &&
        !command.atlasTilingSampling && !command.maskImage && command.blur <= 0 &&
        !appliesSpriteColor && !command.appliesColorMatrix &&
        !command.appliesMeshPostTintOverlay && !standaloneBitmapRegion &&
        !inlineMatrix && !paletteTable && !derivedImage && !block && !compact;
    if (diagnostics_ && command.primitive == RenderCommand::Primitive::sprite) {
      if (multiTextureSprite) {
        if (derived) ++stats_.spriteBatchPreparedAccepted;
      } else if (paletteTable || derivedImage || block || compact) ++stats_.spriteBatchPreparedExcluded;
      else if (appliesSpriteColor || command.appliesColorMatrix || command.appliesMeshPostTintOverlay ||
          inlineMatrix || command.maskImage || command.blur > 0) ++stats_.spriteBatchEffectExcluded;
      else ++stats_.spriteBatchSamplingExcluded;
    }
    const std::array<float, 72> vertices = {
      vertex0[0], vertex0[1], uv0[0], uv0[1], color[0], color[1], color[2], color[3], sampleBounds[0], sampleBounds[1], sampleBounds[2], sampleBounds[3],
      vertex1[0], vertex1[1], uv1[0], uv1[1], color[0], color[1], color[2], color[3], sampleBounds[0], sampleBounds[1], sampleBounds[2], sampleBounds[3],
      vertex2[0], vertex2[1], uv2[0], uv2[1], color[0], color[1], color[2], color[3], sampleBounds[0], sampleBounds[1], sampleBounds[2], sampleBounds[3],
      vertex0[0], vertex0[1], uv0[0], uv0[1], color[0], color[1], color[2], color[3], sampleBounds[0], sampleBounds[1], sampleBounds[2], sampleBounds[3],
      vertex2[0], vertex2[1], uv2[0], uv2[1], color[0], color[1], color[2], color[3], sampleBounds[0], sampleBounds[1], sampleBounds[2], sampleBounds[3],
      vertex3[0], vertex3[1], uv3[0], uv3[1], color[0], color[1], color[2], color[3], sampleBounds[0], sampleBounds[1], sampleBounds[2], sampleBounds[3],
    };
    vertices_.insert(vertices_.end(), vertices.begin(), vertices.end());
    const bool operationClipped = inlineMatrix ?
        inlineFilterClipped[commandIndex] : command.clipped;
    const std::array<int, 4>& operationClip =
        inlineMatrix ? inlineFilterClip[commandIndex] :
                                           command.clip;
    const bool multiTextureStateMatches = multiTextureSprite && !operations.empty() &&
        operations.back().multiTextureSprite &&
        operations.back().blendMode == command.blendMode &&
        operations.back().pixiSpritePacking == command.pixiSpritePacking &&
        operations.back().spriteWorldVertices == worldVertices &&
        operations.back().clipped == operationClipped &&
        (!operationClipped || operations.back().clip == operationClip);
    const bool operationStateMatches = multiTextureStateMatches || (!operations.empty() &&
        operations.back().paletteTable == paletteTable &&
        operations.back().paletteBlocks == paletteBlocks && operations.back().paletteResidual == paletteResidual &&
        !block && !operations.back().block && !compact && !operations.back().compact &&
        operations.back().tileLayer == 0 &&
        operations.back().derivedImage == derivedImage &&
        operations.back().derivedUvTransform == derivedUvTransform &&
        operations.back().derivedSampleBounds == derivedSampleBounds &&
        operations.back().derivedAtlasOffset == derivedAtlasOffset &&
        operations.back().blendMode == command.blendMode &&
        operations.back().repeat == command.repeat &&
        operations.back().nearest == command.nearest &&
        operations.back().mipmap == mipmap &&
        operations.back().clampedTilingSampling == command.clampedTilingSampling &&
        operations.back().atlasTilingSampling == command.atlasTilingSampling &&
        operations.back().tilingUvTransform == command.tilingUvTransform &&
        operations.back().tilingAtlasMapping == command.tilingAtlasMapping &&
        operations.back().tilingAtlasBounds == command.tilingAtlasBounds &&
        operations.back().blur == command.blur &&
        operations.back().maskImage == command.maskImage &&
        operations.back().maskTransform == command.maskTransform &&
        operations.back().appliesSpriteColor == appliesSpriteColor &&
        operations.back().pixiSpritePacking == command.pixiSpritePacking &&
        operations.back().standaloneBitmapRegion == standaloneBitmapRegion &&
        operations.back().multiTextureSprite == multiTextureSprite &&
        operations.back().spriteWorldVertices == worldVertices &&
        operations.back().premultipliedSpriteTexture == texturePremultiplied &&
        !((appliesSpriteColor || standaloneBitmapRegion) && !vertexBitmapFrame &&
          operations.back().spriteFrame != command.source) &&
        operations.back().colorTone == command.colorTone &&
        operations.back().blendColor == command.blendColor &&
        operations.back().inlineMatrix == inlineMatrix &&
        operations.back().primitive == command.primitive &&
        operations.back().clipped == operationClipped &&
        (!operationClipped || operations.back().clip == operationClip));
    std::uint8_t multiTextureSlot = 0;
    bool canAppendTexture = false;
    bool samplingConflict = false;
    if (multiTextureStateMatches) {
      const auto& previous = operations.back();
      for (std::uint8_t slot = 0; slot < previous.textureCount; ++slot)
        if (previous.textures[slot] == texture && previous.textureNearest[slot] != command.nearest)
          samplingConflict = true;
      while (multiTextureSlot < previous.textureCount &&
          previous.textures[multiTextureSlot] != texture) {
        ++multiTextureSlot;
      }
      canAppendTexture = !samplingConflict && (multiTextureSlot < previous.textureCount ||
          previous.textureCount < previous.textures.size());
    }
    const bool textureChangeBatched = operationStateMatches && canAppendTexture &&
        operations.back().lastTexture != texture;
    if (diagnostics_ && multiTextureSprite && !operations.empty()) {
      if (!multiTextureStateMatches) ++stats_.spriteBatchStateBreaks;
      else if (samplingConflict) ++stats_.spriteBatchSamplingBreaks;
      else if (!canAppendTexture) ++stats_.spriteBatchSlotBreaks;
    }
    if (!operationStateMatches || samplingConflict ||
        (multiTextureStateMatches && !canAppendTexture) ||
        (operations.back().texture != texture && !canAppendTexture)) {
      operations.push_back({0, texture, command.blendMode,
        command.repeat,
        command.nearest,
        static_cast<GLsizei>(vertices_.size() / 12U - 6U), 6, &command,
        operationClip, operationClipped, textureWidth, textureHeight,
        command.blur, command.maskImage, command.maskTransform});
      operations.back().appliesSpriteColor = appliesSpriteColor;
      operations.back().pixiSpritePacking = command.pixiSpritePacking;
      operations.back().standaloneBitmapRegion = standaloneBitmapRegion;
      operations.back().multiTextureSprite = multiTextureSprite;
      operations.back().textures[0] = texture;
      operations.back().textureNearest[0] = command.nearest;
      operations.back().textureCount = 1;
      operations.back().lastTexture = texture;
      operations.back().spriteWorldVertices = worldVertices;
      operations.back().mipmap = mipmap;
      operations.back().premultipliedSpriteTexture = texturePremultiplied;
      operations.back().clampedTilingSampling = command.clampedTilingSampling;
      operations.back().atlasTilingSampling = command.atlasTilingSampling;
      operations.back().tilingUvTransform = command.tilingUvTransform;
      operations.back().tilingAtlasMapping = command.tilingAtlasMapping;
      operations.back().tilingAtlasBounds = command.tilingAtlasBounds;
      operations.back().spriteFrame = command.source;
      operations.back().colorTone = command.colorTone;
      operations.back().blendColor = command.blendColor;
      operations.back().inlineMatrix = inlineMatrix;
      operations.back().primitive = command.primitive;
      operations.back().derivedImage = derivedImage;
      operations.back().derivedUvTransform = derivedUvTransform;
      operations.back().derivedSampleBounds = derivedSampleBounds;
      operations.back().derivedAtlasOffset = derivedAtlasOffset;
      operations.back().block = block;
      operations.back().paletteTable = paletteTable;
      operations.back().paletteBlocks = paletteBlocks; operations.back().paletteResidual = paletteResidual;
      if (compact) {
        operations.back().compact = compact;
        const auto& bounds = compact->contentBounds;
        const float sx = (p1[0] - p0[0]) / command.source[2];
        const float sy = (p3[1] - p0[1]) / command.source[3];
        operations.back().compactBounds = {
          p0[0] + (bounds[0] - 2 - command.source[0]) * sx,
          p0[1] + (bounds[1] - 2 - command.source[1]) * sy,
          p0[0] + (bounds[2] + 2 - command.source[0]) * sx,
          p0[1] + (bounds[3] + 2 - command.source[1]) * sy};
      }

    } else {
      operations.back().count += 6;
    }
    auto& operation = operations.back();
    if (operation.multiTextureSprite) {
      operation.mixedPremultiplication |= operation.premultipliedSpriteTexture != texturePremultiplied;
      multiTextureSlot = 0;
      while (multiTextureSlot < operation.textureCount &&
          operation.textures[multiTextureSlot] != texture) {
        ++multiTextureSlot;
      }
      if (multiTextureSlot == operation.textureCount) {
        operation.textures[operation.textureCount] = texture;
        operation.textureNearest[operation.textureCount++] = command.nearest;
      }
      const auto vertexStart = vertices_.size() - 72U;
      for (std::size_t vertex = 0; vertex < 6; ++vertex) {
        vertices_[vertexStart + vertex * 12U + 8U] = static_cast<float>(multiTextureSlot);
        vertices_[vertexStart + vertex * 12U + 9U] = texturePremultiplied ? 1.0F : 0.0F;
        vertices_[vertexStart + vertex * 12U + 10U] = 0;
        vertices_[vertexStart + vertex * 12U + 11U] = 0;
      }
    }
    operation.lastTexture = texture;
    if (textureChangeBatched && diagnostics_) ++stats_.spriteTextureChangesBatched;
  }

  const auto drawingStarted = diagnostics_ ? std::chrono::steady_clock::now() : std::chrono::steady_clock::time_point{};
  if (diagnostics_) stats_.renderPreparationMs +=
    std::chrono::duration<double, std::milli>(drawingStarted - preparationStarted).count();
  if (!vertices_.empty()) {
    glBindBuffer(GL_ARRAY_BUFFER, vertexBuffer_);
    glBufferData(GL_ARRAY_BUFFER,
                 static_cast<GLsizeiptr>(vertices_.size() * sizeof(float)),
                 vertices_.data(), GL_STREAM_DRAW);
    if (diagnostics_) ++stats_.bufferUploads;
  }

  BlendMode activeBlend = BlendMode::normal;
  std::uint32_t activeProgram = 0;
  bool scissorActive = false;
  std::size_t filterDepth = 0;
  std::array<const RenderCommand*, scene_packet::maxFilterDepth> filterCommands{};
  std::array<float, scene_packet::maxFilterDepth> rasterResolutions{};
  std::array<bool, scene_packet::maxFilterDepth> groupPaddingKnownZero{};
  float rasterResolution = 1;
  std::array<float, 4> rasterFrame{0, 0, static_cast<float>(width_), static_cast<float>(height_)};
  std::array<std::array<float, 4>, scene_packet::maxFilterDepth> rasterFrames{};
  // Deleted image textures can return under the same GL name with default sampling.
  const auto synchronizeImageTextureEpoch = [&] {
    if (imageTextureEpoch_ != images_.textureEpoch()) {
      textureNearestState_.clear();
      textureRepeatState_.clear();
      imageTextureEpoch_ = images_.textureEpoch();
    }
  };
  synchronizeImageTextureEpoch();
  bool targetYDown = offscreenRender_;
  const auto projectTarget = [&](std::uint32_t program, bool projectScene = true) {
    auto [entry, inserted] = targetProjectionLocations_.try_emplace(program, -1);
    if (inserted) entry->second = glGetUniformLocation(program, "targetProjection");
    // Convert pixel-space projection to this framebuffer's NDC and crop frame.
    const auto transform = projectScene ? sceneProjection_ : std::array<float, 6>{1, 0, 0, 1, 0, 0};
    const float sign = targetYDown ? 1.0F : -1.0F;
    const float wx = static_cast<float>(width_), hy = static_cast<float>(height_);
    const float sx = wx / std::max(1.0F, rasterFrame[2]), sy = hy / std::max(1.0F, rasterFrame[3]);
    const float ox = (wx - 2 * rasterFrame[0]) / std::max(1.0F, rasterFrame[2]) - 1;
    const float oy = sign * ((hy - 2 * rasterFrame[1]) / std::max(1.0F, rasterFrame[3]) - 1);
    const std::array<float, 9> projection{
      sx * transform[0], sy * sign * wx / hy * transform[1], 0,
      sx * sign * hy / wx * transform[2], sy * transform[3], 0,
      sx * (transform[0] + hy / wx * transform[2] + 2 / wx * transform[4] - 1) + ox,
      sy * sign * (wx / hy * transform[1] + transform[3] + 2 / hy * transform[5] - 1) + oy, 1};
    glUniformMatrix3fv(entry->second, 1, GL_FALSE, projection.data());
  };
  const auto rasterScissor = [&](int x, int y, int width, int height) {
    const float localY = targetYDown ? height_ - y - height - rasterFrame[1] :
      y - (height_ - rasterFrame[1] - rasterFrame[3]);
    glScissor(std::lround((x - rasterFrame[0]) * rasterResolution), std::lround(localY * rasterResolution),
      std::max(0L, std::lround(width * rasterResolution)), std::max(0L, std::lround(height * rasterResolution)));
  };
  const auto maskMatrix = [&](const float* matrix) {
    std::array<float, 6> result{};
    std::copy_n(matrix, 6, result.begin());
    result[4] += matrix[0] * rasterFrame[0] + matrix[2] * rasterFrame[1];
    result[5] += matrix[1] * rasterFrame[0] + matrix[3] * rasterFrame[1];
    for (int index = 0; index < 4; ++index) result[index] /= rasterResolution;
    return result;
  };
  std::array<bool, scene_packet::maxFilterDepth> savedScissor{};
  std::array<std::array<int, 4>, scene_packet::maxFilterDepth> savedClip{};
  std::array<int, 4> activeClip{};
  std::array<std::vector<std::array<int, 4>>, scene_packet::maxFilterDepth>
      filterRegions{};
  applyBlendMode(activeBlend);
  bool reuseFilterContent = false;
  bool emptyRootIsolation = false;
  for (const auto& operation : operations) {
    if (reuseFilterContent && (operation.action == RenderCommand::Action::draw ||
        operation.action == RenderCommand::Action::clearRect)) continue;
    if (operation.action == RenderCommand::Action::clearRect) {
      if (filterDepth == 0) throw std::logic_error("rectangle clear requires an isolated target");
      if (filterDepth == 1 && emptyRootIsolation) {
        if (diagnostics_) ++stats_.clearRectsSkipped;
        continue;
      }
      const auto& rectangle = operation.command->clearRectangle;
      const float left = std::max(0.0F, rectangle[0] - rasterFrame[0]);
      const float top = std::max(0.0F, rectangle[1] - rasterFrame[1]);
      // Clip to the allocated target; viewport clipping can leave fractional edges uncleared.
      const auto& target = groupTargets_[filterDepth - 1];
      const float right = std::min(target.width / rasterResolution,
        rectangle[0] + rectangle[2] - rasterFrame[0]);
      const float bottom = std::min(target.height / rasterResolution,
        rectangle[1] + rectangle[3] - rasterFrame[1]);
      glEnable(GL_SCISSOR_TEST);
      const float clearResolution = rasterResolution;
      glScissor(static_cast<int>(left * clearResolution), static_cast<int>(top * clearResolution),
        static_cast<int>(std::max(0.0F, right - left) * clearResolution),
        static_cast<int>(std::max(0.0F, bottom - top) * clearResolution));
      glClearColor(0, 0, 0, 0);
      glClear(GL_COLOR_BUFFER_BIT);
      if (scissorActive) rasterScissor(activeClip[0], height_ - activeClip[3],
        std::max(0, activeClip[2] - activeClip[0]), std::max(0, activeClip[3] - activeClip[1]));
      else glDisable(GL_SCISSOR_TEST);
      continue;
    }
    if (operation.action == RenderCommand::Action::filterBegin) {
      emptyRootIsolation = false;
      const auto cacheKey = filterIntermediateKey(*operation.command);
      reuseFilterContent = !cacheKey.empty() && filterIntermediateTarget_.texture &&
        filterIntermediateSignature_ == cacheKey;
      targetYDown = true;
      rasterResolution = operation.command->customFilterPlan ?
        operation.command->customFilterPlan->resolutions[0] : 1.0F;
      rasterResolutions[filterDepth] = rasterResolution;
      rasterFrame = operation.command->customFilterPlan ? operation.command->customFilterPlan->frame :
        std::array<float, 4>{0, 0, static_cast<float>(width_), static_cast<float>(height_)};
      rasterFrames[filterDepth] = rasterFrame;
      if (activeProgram) projectTarget(activeProgram);
      const auto targetSize = operation.command->customFilterPlan ?
        customFilterTargetSize(*operation.command->customFilterPlan, rasterResolution) :
        std::array<int, 2>{width_, height_};
      if (!reuseFilterContent && diagnostics_) ++stats_.filterTargetAcquires;
      const bool reused = !reuseFilterContent && ensureFilterTarget(groupTargets_[filterDepth],
        targetSize[0], targetSize[1]);
      if (diagnostics_ && reused) ++stats_.filterTargetReuses;
      std::array<int, 4> boundedRect{};
      const bool bounded = !operation.command->customFilterPlan && filterBoundsRect(operation.command, &boundedRect);
      filterRegions[filterDepth].clear();
      const bool multiRegion = !operation.command->customFilterPlan && filterBoundsRegions(
          operation.command, &filterRegions[filterDepth]);
      if (bounded) {
        savedScissor[filterDepth] = true;
        savedClip[filterDepth] = boundedRect;
      } else {
        savedScissor[filterDepth] = operation.command->clipped;
        savedClip[filterDepth] = operation.command->clip;
      }
      filterCommands[filterDepth] = operation.command;
      groupPaddingKnownZero[filterDepth] = true;
      if (scissorActive) {
        glDisable(GL_SCISSOR_TEST);
        scissorActive = false;
      }
      glBindFramebuffer(GL_FRAMEBUFFER, groupTargets_[filterDepth].framebuffer);
      glViewport(0, 0, static_cast<int>(rasterFrame[2] * rasterResolution), static_cast<int>(rasterFrame[3] * rasterResolution));
      if (bounded && !multiRegion) {
        glEnable(GL_SCISSOR_TEST);
        rasterScissor(boundedRect[0], height_ - boundedRect[3],
                  std::max(0, boundedRect[2] - boundedRect[0]),
                  std::max(0, boundedRect[3] - boundedRect[1]));
        scissorActive = true;
        activeClip = boundedRect;
      }
      glClearColor(0, 0, 0, 0);
      if (multiRegion) {
        glDisable(GL_SCISSOR_TEST);
        scissorActive = false;
      }
      bool fullSurfaceCleared = false;
      if (!reuseFilterContent) {
        glClear(GL_COLOR_BUFFER_BIT);
        fullSurfaceCleared = true;
        if (diagnostics_) ++stats_.filterTargetClears;
      }
      const bool identityProjection =
        sceneProjection_ == std::array<float, 6>{1, 0, 0, 1, 0, 0};
      const bool sceneSizedFrame =
        rasterFrame == std::array<float, 4>{0, 0, static_cast<float>(width_), static_cast<float>(height_)};
      emptyRootIsolation =
        fullSurfaceCleared &&
        filterDepth == 0 &&
        !offscreenRender_ &&
        identityProjection &&
        !operation.command->customFilterPlan &&
        operation.command->filterKind == scene_packet::FilterKind::alpha &&
        operation.command->filterParameters[0] == 1.0F &&
        operation.command->blendMode == BlendMode::normal &&
        operation.command->filterResolution == 1.0F &&
        rasterResolution == 1.0F &&
        sceneSizedFrame &&
        !reuseFilterContent &&
        !bounded &&
        !scissorActive;
      activeBlend = BlendMode::normal;
      applyBlendMode(activeBlend);
      ++filterDepth;
      continue;
    }
    if (operation.action == RenderCommand::Action::filterEnd) {
      emptyRootIsolation = false;
      reuseFilterContent = false;
      --filterDepth;
      targetYDown = offscreenRender_ || filterDepth > 0;
      const float sourceResolution = rasterResolutions[filterDepth];
      rasterResolution = filterDepth ? rasterResolutions[filterDepth - 1] : 1.0F;
      rasterFrame = filterDepth ? rasterFrames[filterDepth - 1] :
        std::array<float, 4>{0, 0, static_cast<float>(width_), static_cast<float>(height_)};
      const RenderCommand& filter = *filterCommands[filterDepth];
      if (diagnostics_) ++stats_.filterApplications[static_cast<std::size_t>(filter.filterKind)];
      std::array<int, 4> boundedRect{};
      if (diagnostics_ && filterBoundsRect(filterCommands[filterDepth], &boundedRect)) {
        ++stats_.filterBoundedApplications;
      }
      if (scissorActive) {
        glDisable(GL_SCISSOR_TEST);
        scissorActive = false;
      }
      glViewport(0, 0, static_cast<int>(rasterFrame[2] * rasterResolution), static_cast<int>(rasterFrame[3] * rasterResolution));
      ensurePixiPrograms();
      const bool displacementFilter =
        filter.filterKind == scene_packet::FilterKind::displacement &&
        displacement_.program != 0;
      const auto ensureLinearFilter = [&](std::uint32_t texture) {
        if (const auto nearest = textureNearestState_.find(texture);
            nearest == textureNearestState_.end() || nearest->second) {
          glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
          glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
          textureNearestState_[texture] = false;
        }
      };
      const std::uint32_t compositeProgram =
        displacementFilter ? displacement_.program : program_;
      glUseProgram(compositeProgram);
      projectTarget(compositeProgram);
      activeProgram = compositeProgram;
      glUniform1i(displacementFilter ? displacement_.targetYDown : filterTargetYDownUniform_, 0);
      // Authored filter content projects downward; internal passes project upward.
      bool sourceYDown = true;
      glUniform1i(displacementFilter ? displacement_.imageYDown : filterImageYDownUniform_, sourceYDown);
      glBindVertexArray(vertexArray_);
      glActiveTexture(GL_TEXTURE0);
      glBindTexture(GL_TEXTURE_2D, groupTargets_[filterDepth].texture);
      ensureLinearFilter(groupTargets_[filterDepth].texture);
      glUniform2f(displacementFilter ? displacement_.textureSize : textureSizeUniform_,
                  static_cast<float>(width_) / filter.filterResolution,
                  static_cast<float>(height_) / filter.filterResolution);
      if (!displacementFilter) {
        glUniform1i(maskEnabledUniform_, 0);
        glUniform1i(colorMatrixEnabledUniform_, 0);
        glUniform1i(spriteColorEnabledUniform_, 0);
        glUniform1i(displacementEnabledUniform_, 0);
        glUniform1i(noiseGlitchEnabledUniform_, 0);
        glUniform1i(pixiFilterKindUniform_, 0);
        glUniform1i(premultipliedInputUniform_, 1);
      }

      const bool pictureBlend =
        filter.filterKind == scene_packet::FilterKind::pictureBlend;
      if (pictureBlend) {
        ensureTarget(filterTarget_, width_, height_);
        glBindFramebuffer(GL_FRAMEBUFFER, filterDepth == 0 ? rootFramebuffer :
                          groupTargets_[filterDepth - 1].framebuffer);
        glActiveTexture(GL_TEXTURE3);
        glBindTexture(GL_TEXTURE_2D, filterTarget_.texture);
        glCopyTexSubImage2D(GL_TEXTURE_2D, 0, 0, 0, 0, 0, width_, height_);
        if (diagnostics_) ++stats_.framebufferCopies;
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
        glUniform1i(bloomImageUniform_, 3);
        glActiveTexture(GL_TEXTURE0);
        glBindTexture(GL_TEXTURE_2D, groupTargets_[filterDepth].texture);
      }

      std::uint32_t compositeTexture = groupTargets_[filterDepth].texture;
      if (filter.filterKind == scene_packet::FilterKind::blur) {
        ensureTarget(filterTarget_, width_, height_);
        glUniform1fv(pixiFilterParametersUniform_, 3, filter.filterParameters.data());
        glUniform1f(blurUniform_, filter.filterParameters[0]);
        glUniform2f(blurDirectionUniform_, 1, 0);
        glDisable(GL_BLEND);
        std::uint32_t sourceTexture = groupTargets_[filterDepth].texture;
        const int passCount = static_cast<int>(filter.filterParameters[1]);
        for (int pass = 0; pass < passCount; ++pass) {
          const bool targetFilter = sourceTexture == groupTargets_[filterDepth].texture;
          glBindFramebuffer(GL_FRAMEBUFFER,
                            targetFilter ? filterTarget_.framebuffer :
                                           groupTargets_[filterDepth].framebuffer);
          glBindTexture(GL_TEXTURE_2D, sourceTexture);
          glDrawArrays(GL_TRIANGLES, operation.first, operation.count);
          sourceYDown = false;
          glUniform1i(filterImageYDownUniform_, sourceYDown);
          if (diagnostics_) {
            ++stats_.drawCalls;
            ++stats_.filterDrawCalls;
          }
          sourceTexture = targetFilter ? filterTarget_.texture :
                                         groupTargets_[filterDepth].texture;
        }
        glUniform2f(blurDirectionUniform_, 0, 1);
        for (int pass = 1; pass < passCount; ++pass) {
          const bool targetFilter = sourceTexture == groupTargets_[filterDepth].texture;
          glBindFramebuffer(GL_FRAMEBUFFER,
                            targetFilter ? filterTarget_.framebuffer :
                                           groupTargets_[filterDepth].framebuffer);
          glBindTexture(GL_TEXTURE_2D, sourceTexture);
          glDrawArrays(GL_TRIANGLES, operation.first, operation.count);
          sourceYDown = false;
          glUniform1i(filterImageYDownUniform_, sourceYDown);
          if (diagnostics_) {
            ++stats_.drawCalls;
            ++stats_.filterDrawCalls;
          }
          sourceTexture = targetFilter ? filterTarget_.texture :
                                         groupTargets_[filterDepth].texture;
        }
        compositeTexture = sourceTexture;
      } else if (filter.filterKind == scene_packet::FilterKind::blurX ||
                 filter.filterKind == scene_packet::FilterKind::blurY) {
        glUniform1fv(pixiFilterParametersUniform_, 3, filter.filterParameters.data());
        if (filter.filterParameters[1] > 1) {
          ensureTarget(filterTarget_, width_, height_);
        }
        glUniform1f(blurUniform_, filter.filterParameters[0]);
        glUniform2f(blurDirectionUniform_,
                    filter.filterKind == scene_packet::FilterKind::blurX ? 1 : 0,
                    filter.filterKind == scene_packet::FilterKind::blurY ? 1 : 0);
        glDisable(GL_BLEND);
        std::uint32_t sourceTexture = groupTargets_[filterDepth].texture;
        const int passCount = static_cast<int>(filter.filterParameters[1]);
        for (int pass = 1; pass < passCount; ++pass) {
          const bool targetFilter = sourceTexture == groupTargets_[filterDepth].texture;
          glBindFramebuffer(GL_FRAMEBUFFER,
                            targetFilter ? filterTarget_.framebuffer :
                                           groupTargets_[filterDepth].framebuffer);
          glBindTexture(GL_TEXTURE_2D, sourceTexture);
          glDrawArrays(GL_TRIANGLES, operation.first, operation.count);
          sourceYDown = false;
          glUniform1i(filterImageYDownUniform_, sourceYDown);
          if (diagnostics_) {
            ++stats_.drawCalls;
            ++stats_.filterDrawCalls;
          }
          sourceTexture = targetFilter ? filterTarget_.texture :
                                         groupTargets_[filterDepth].texture;
        }
        compositeTexture = sourceTexture;
      } else if (filter.filterKind == scene_packet::FilterKind::displacement) {
        const auto displacement = images_.lookup(filter.image);
        if (!displacement) continue;
        glActiveTexture(GL_TEXTURE2);
        glBindTexture(GL_TEXTURE_2D, displacement->texture);
        ensureLinearFilter(displacement->texture);
        if (const auto repeat = textureRepeatState_.find(displacement->texture);
            repeat == textureRepeatState_.end() || !repeat->second) {
          glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_REPEAT);
          glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_REPEAT);
          textureRepeatState_[displacement->texture] = true;
        }
        if (!displacementFilter) {
          glUniform1f(blurUniform_, 0);
          glUniform2f(blurDirectionUniform_, 0, 0);
          glUniform1i(displacementImageUniform_, 2);
          glUniform1i(displacementEnabledUniform_, 1);
        }
        glUniform4fv(displacementFilter ? displacement_.bounds : displacementBoundsUniform_, 1,
                     filter.filterParameters.data());
        glUniform2fv(displacementFilter ? displacement_.scale : displacementScaleUniform_, 1,
                     filter.filterParameters.data() + 4);
        glActiveTexture(GL_TEXTURE0);
      } else if (filter.filterKind == scene_packet::FilterKind::alphaMask) {
        glUniform1f(blurUniform_, 0);
        glUniform2f(blurDirectionUniform_, 0, 0);
        const auto mask = images_.lookup(filter.image);
        if (!mask) continue;
        glActiveTexture(GL_TEXTURE1);
        glBindTexture(GL_TEXTURE_2D, mask->texture);
        glUniform1i(maskImageUniform_, 1);
        glUniform1fv(maskTransformUniform_, 6,
                     maskMatrix(filter.filterParameters.data()).data());
        glUniform4fv(maskFrameUniform_, 1,
                     filter.filterParameters.data() + 6);
        glUniform2f(maskTextureSizeUniform_, static_cast<float>(mask->width),
                    static_cast<float>(mask->height));
        glUniform1f(maskScreenHeightUniform_, rasterFrame[3] * rasterResolution);
        glUniform1f(maskAlphaUniform_, filter.filterParameters[10]);
        glUniform1i(maskUsesRedUniform_, filter.filterParameters[11] != 0);
        glUniform1i(maskRotationUniform_,
                    static_cast<int>(filter.filterParameters[12]) / 2);
        glUniform2f(maskLocalSizeUniform_, filter.filterParameters[13],
                    filter.filterParameters[14]);
        glUniform1i(maskEnabledUniform_, 1);
        glActiveTexture(GL_TEXTURE0);
      } else if (filter.filterKind == scene_packet::FilterKind::noiseGlitch) {
        glUniform1f(blurUniform_, 0);
        glUniform2f(blurDirectionUniform_, 0, 0);
        glUniform4fv(noiseGlitchParametersUniform_, 1,
                     filter.filterParameters.data());
        glUniform1i(noiseGlitchEnabledUniform_, 1);
      } else if (filter.filterKind == scene_packet::FilterKind::zoomBlur ||
                 filter.filterKind == scene_packet::FilterKind::shockwave) {
        glUniform1f(blurUniform_, 0);
        glUniform2f(blurDirectionUniform_, 0, 0);
        glUniform1fv(pixiFilterParametersUniform_, 10, filter.filterParameters.data());
        glUniform1i(pixiFilterKindUniform_,
                    filter.filterKind == scene_packet::FilterKind::zoomBlur ? 1 : 2);
      } else if (filter.filterKind == scene_packet::FilterKind::advancedBloom) {
        ensureTarget(bloomTarget_, width_, height_);
        ensureTarget(filterTarget_, width_, height_);
        glUniform1f(blurUniform_, 0);
        glUniform2f(blurDirectionUniform_, 0, 0);
        glDisable(GL_BLEND);
        const std::array<float, 10> extractParameters = {
          filter.filterParameters[2], 0, 0, 0, 0, 0, 0, 0, 0, 0};
        glUniform1fv(pixiFilterParametersUniform_, 10,
                     extractParameters.data());
        glUniform1i(pixiFilterKindUniform_, 3);
        glBindFramebuffer(GL_FRAMEBUFFER, bloomTarget_.framebuffer);
        glDrawArrays(GL_TRIANGLES, operation.first, operation.count);
        sourceYDown = false;
        glUniform1i(filterImageYDownUniform_, sourceYDown);
        if (diagnostics_) {
          ++stats_.drawCalls;
          ++stats_.filterDrawCalls;
        }

        std::uint32_t bloomSource = bloomTarget_.texture;
        const int passCount = static_cast<int>(filter.filterParameters[3]);
        for (int pass = 0; pass < passCount; ++pass) {
          const bool targetFilter = bloomSource == bloomTarget_.texture;
          glBindFramebuffer(GL_FRAMEBUFFER,
                            targetFilter ? filterTarget_.framebuffer :
                                           bloomTarget_.framebuffer);
          glBindTexture(GL_TEXTURE_2D, bloomSource);
          const std::array<float, 10> passParameters = {
            filter.filterParameters[6 + pass], filter.filterParameters[4],
            filter.filterParameters[5], 0, 0, 0, 0, 0, 0, 0};
          glUniform1fv(pixiFilterParametersUniform_, 10,
                       passParameters.data());
          glUniform1i(pixiFilterKindUniform_, 21);
          glDrawArrays(GL_TRIANGLES, operation.first, operation.count);
          sourceYDown = false;
          glUniform1i(filterImageYDownUniform_, sourceYDown);
          if (diagnostics_) {
            ++stats_.drawCalls;
            ++stats_.filterDrawCalls;
          }
          bloomSource = targetFilter ? filterTarget_.texture : bloomTarget_.texture;
        }
        glActiveTexture(GL_TEXTURE3);
        glBindTexture(GL_TEXTURE_2D, bloomSource);
        glUniform1i(bloomImageUniform_, 3);
        glActiveTexture(GL_TEXTURE0);
        glBindTexture(GL_TEXTURE_2D, groupTargets_[filterDepth].texture);
        sourceYDown = true;
        glUniform1i(filterImageYDownUniform_, sourceYDown);
        const std::array<float, 10> compositeParameters = {
          filter.filterParameters[0], filter.filterParameters[1],
          0, 0, 0, 0, 0, 0, 0, 0};
        glUniform1fv(pixiFilterParametersUniform_, 10,
                     compositeParameters.data());
        glUniform1i(pixiFilterKindUniform_, 22);
      } else if (filter.filterKind == scene_packet::FilterKind::crt) {
        glUniform1f(blurUniform_, 0);
        glUniform2f(blurDirectionUniform_, 0, 0);
        glUniform1fv(pixiFilterParametersUniform_, 10, filter.filterParameters.data());
        glUniform1i(pixiFilterKindUniform_, 4);
      } else if (filter.filterKind == scene_packet::FilterKind::adjustment ||
                 filter.filterKind == scene_packet::FilterKind::pixelate ||
                 filter.filterKind == scene_packet::FilterKind::rgbSplit ||
                 filter.filterKind == scene_packet::FilterKind::bulgePinch) {
        glUniform1f(blurUniform_, 0);
        glUniform2f(blurDirectionUniform_, 0, 0);
        glUniform1fv(pixiFilterParametersUniform_, 10,
                     filter.filterParameters.data());
        glUniform1i(pixiFilterKindUniform_,
          5 + static_cast<int>(filter.filterKind) -
            static_cast<int>(scene_packet::FilterKind::adjustment));
      } else if (filter.filterKind == scene_packet::FilterKind::twist ||
                 filter.filterKind == scene_packet::FilterKind::ascii ||
                 filter.filterKind == scene_packet::FilterKind::dot ||
                 filter.filterKind == scene_packet::FilterKind::emboss ||
                 filter.filterKind == scene_packet::FilterKind::crossHatch) {
        glUniform1f(blurUniform_, 0);
        glUniform2f(blurDirectionUniform_, 0, 0);
        glUniform1fv(pixiFilterParametersUniform_, 10,
                     filter.filterParameters.data());
        glUniform1i(pixiFilterKindUniform_,
          9 + static_cast<int>(filter.filterKind) -
            static_cast<int>(scene_packet::FilterKind::twist));
      } else if (filter.filterKind == scene_packet::FilterKind::radialBlur ||
                 filter.filterKind == scene_packet::FilterKind::reflection ||
                 filter.filterKind == scene_packet::FilterKind::motionBlur) {
        glUniform1f(blurUniform_, 0);
        glUniform2f(blurDirectionUniform_, 0, 0);
        glUniform1fv(pixiFilterParametersUniform_, 10,
                     filter.filterParameters.data());
        glUniform1i(pixiFilterKindUniform_,
          14 + static_cast<int>(filter.filterKind) -
            static_cast<int>(scene_packet::FilterKind::radialBlur));
      } else if (filter.filterKind == scene_packet::FilterKind::alpha) {
        glUniform1f(blurUniform_, 0);
        glUniform2f(blurDirectionUniform_, 0, 0);
        glUniform1fv(pixiFilterParametersUniform_, 10,
                     filter.filterParameters.data());
        glUniform1i(pixiFilterKindUniform_, 17);
      } else if (filter.filterKind == scene_packet::FilterKind::oldFilm) {
        glUniform1f(blurUniform_, 0);
        glUniform2f(blurDirectionUniform_, 0, 0);
        glUniform1fv(pixiFilterParametersUniform_, 10,
                     filter.filterParameters.data());
        glUniform1i(pixiFilterKindUniform_, 18);
      } else if (filter.filterKind == scene_packet::FilterKind::glow) {
        glUniform1f(blurUniform_, 0);
        glUniform2f(blurDirectionUniform_, 0, 0);
        glUniform1fv(pixiFilterParametersUniform_, 10,
                     filter.filterParameters.data());
        glUniform1i(pixiFilterKindUniform_, 19);
      } else if (filter.filterKind == scene_packet::FilterKind::godray) {
        glUniform1f(blurUniform_, 0);
        glUniform2f(blurDirectionUniform_, 0, 0);
        glUniform1fv(pixiFilterParametersUniform_, 10,
                     filter.filterParameters.data());
        glUniform1i(pixiFilterKindUniform_, 20);
      } else if (filter.filterKind == scene_packet::FilterKind::kawaseBlur) {
        ensureTarget(filterTarget_, width_, height_);
        glUniform1f(blurUniform_, 0);
        glUniform2f(blurDirectionUniform_, 0, 0);
        glDisable(GL_BLEND);
        std::uint32_t sourceTexture = groupTargets_[filterDepth].texture;
        const int passCount = static_cast<int>(filter.filterParameters[0]);
        for (int pass = 0; pass < passCount; ++pass) {
          const bool targetFilter = sourceTexture == groupTargets_[filterDepth].texture;
          glBindFramebuffer(GL_FRAMEBUFFER,
                            targetFilter ? filterTarget_.framebuffer :
                                           groupTargets_[filterDepth].framebuffer);
          glBindTexture(GL_TEXTURE_2D, sourceTexture);
          const std::array<float, 10> passParameters = {
            filter.filterParameters[3 + pass], filter.filterParameters[1],
            filter.filterParameters[2], 0, 0, 0, 0, 0, 0, 0};
          glUniform1fv(pixiFilterParametersUniform_, 10,
                       passParameters.data());
          glUniform1i(pixiFilterKindUniform_, 21);
          glDrawArrays(GL_TRIANGLES, operation.first, operation.count);
          sourceYDown = false;
          glUniform1i(filterImageYDownUniform_, sourceYDown);
          if (diagnostics_) {
            ++stats_.drawCalls;
            ++stats_.filterDrawCalls;
          }
          sourceTexture = targetFilter ? filterTarget_.texture :
                                         groupTargets_[filterDepth].texture;
        }
        compositeTexture = sourceTexture;
        glUniform1i(pixiFilterKindUniform_, 0);
      } else if (filter.filterKind == scene_packet::FilterKind::colorMatrix) {
        glUniform1f(blurUniform_, 0);
        glUniform2f(blurDirectionUniform_, 0, 0);
        glUniform1fv(colorMatrixUniform_, 20, filter.filterParameters.data());
        glUniform1f(colorMatrixAlphaUniform_, filter.filterParameters[20]);
        glUniform1i(colorMatrixEnabledUniform_, 1);
      } else if (filter.filterKind == scene_packet::FilterKind::mzColor) {
        glUniform1f(blurUniform_, 0);
        glUniform2f(blurDirectionUniform_, 0, 0);
        glUniform1fv(pixiFilterParametersUniform_, 10,
                     filter.filterParameters.data());
        glUniform1i(pixiFilterKindUniform_, 26);
      } else if (filter.filterKind == scene_packet::FilterKind::fxaa) {
        glUniform1f(blurUniform_, 0);
        glUniform2f(blurDirectionUniform_, 0, 0);
        glUniform1i(pixiFilterKindUniform_, 25);
      } else if (filter.filterKind == scene_packet::FilterKind::pictureBlend) {
        glUniform1f(blurUniform_, 0);
        glUniform2f(blurDirectionUniform_, 0, 0);
        glUniform1i(pixiFilterKindUniform_,
          filter.filterParameters[0] == 0 ? 23 : 24);
      }

      if (filter.filterKind == scene_packet::FilterKind::custom) {
        if (filter.customFilterPlan) {
          drawCustomFilterPlan(*filter.customFilterPlan, groupTargets_[filterDepth],
            filterDepth == 0 ? rootTarget : groupTargets_[filterDepth - 1],
            filter, sourceResolution, rasterResolution, targetYDown, rasterFrame,
            groupPaddingKnownZero[filterDepth], filterIntermediateKey(filter));
          glUseProgram(program_);
          projectTarget(program_);
          activeProgram = program_;
          activeBlend = filter.customFilterPlan->passes.empty() ? BlendMode::normal :
            filter.customFilterPlan->passes.back().blend;
          scissorActive = false;
          continue;
        }
        const auto& custom = filterProgram(filter.filterProgram);
        std::array<int, 4> bounds{0, 0, width_, height_};
        const auto beginIndex = static_cast<std::size_t>(filterCommands[filterDepth] - frame_.commands.data());
        if (filterBounds_[beginIndex].bounded) bounds = filterBounds_[beginIndex].rect;
        bounds[0] = std::clamp(bounds[0], 0, width_);
        bounds[1] = std::clamp(bounds[1], 0, height_);
        bounds[2] = std::clamp(bounds[2], bounds[0], width_);
        bounds[3] = std::clamp(bounds[3], bounds[1], height_);
        const int frameWidth = bounds[2] - bounds[0];
        const int frameHeight = bounds[3] - bounds[1];
        const auto powerOfTwo = [](int size) {
          int result = 1;
          while (result < size) result *= 2;
          return result;
        };
        auto& input = customFilterTargets_[filterDepth];
        ensureTarget(input, powerOfTwo(frameWidth), powerOfTwo(frameHeight));
        glDisable(GL_SCISSOR_TEST);
        glBindFramebuffer(GL_DRAW_FRAMEBUFFER, input.framebuffer);
        glClearColor(0, 0, 0, 0);
        glClear(GL_COLOR_BUFFER_BIT);
        glBindFramebuffer(GL_READ_FRAMEBUFFER, groupTargets_[filterDepth].framebuffer);
        if (frameWidth > 0 && frameHeight > 0) {
          // Filter texture coordinates start at the top of the cropped source frame.
          glBlitFramebuffer(bounds[0], bounds[1], bounds[2], bounds[3],
            0, 0, frameWidth, frameHeight, GL_COLOR_BUFFER_BIT, GL_NEAREST);
        }
        glBindFramebuffer(GL_FRAMEBUFFER, filterDepth == 0 ? rootFramebuffer :
                          groupTargets_[filterDepth - 1].framebuffer);
        glBindTexture(GL_TEXTURE_2D, input.texture);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
        textureNearestState_[input.texture] = false;
        glUseProgram(custom.program);
        glUniform1i(glGetUniformLocation(custom.program, "pmjsTargetYDown"), targetYDown);
        glUniform1i(glGetUniformLocation(custom.program, "uSampler"), 0);
        glUniform2f(glGetUniformLocation(custom.program, "pmjsScreenSize"), width_, height_);
        glUniform4f(glGetUniformLocation(custom.program, "pmjsFilterFrame"),
          bounds[0], bounds[1], frameWidth, frameHeight);
        glUniform2f(glGetUniformLocation(custom.program, "pmjsFilterTextureSize"), input.width, input.height);
        glUniform4f(glGetUniformLocation(custom.program, "filterArea"),
          input.width, input.height, bounds[0], bounds[1]);
        glUniform4f(glGetUniformLocation(custom.program, "filterClamp"), 0, 0,
          float(frameWidth - 1) / input.width, float(frameHeight - 1) / input.height);
        int offset = 1;
        for (const auto& uniform : custom.uniforms) {
          const float* data = filter.filterParameters.data() + offset;
          switch (uniform.type) {
            case GL_FLOAT: glUniform1fv(uniform.location, uniform.count, data); break;
            case GL_FLOAT_VEC2: glUniform2fv(uniform.location, uniform.count, data); break;
            case GL_FLOAT_VEC3: glUniform3fv(uniform.location, uniform.count, data); break;
            case GL_FLOAT_VEC4: glUniform4fv(uniform.location, uniform.count, data); break;
            case GL_FLOAT_MAT2: glUniformMatrix2fv(uniform.location, uniform.count, GL_FALSE, data); break;
            case GL_FLOAT_MAT3: glUniformMatrix3fv(uniform.location, uniform.count, GL_FALSE, data); break;
            case GL_FLOAT_MAT4: glUniformMatrix4fv(uniform.location, uniform.count, GL_FALSE, data); break;
          }
          offset += uniform.components * uniform.count;
        }
        glEnable(GL_SCISSOR_TEST);
        rasterScissor(bounds[0], height_ - bounds[3], bounds[2] - bounds[0], bounds[3] - bounds[1]);
        activeBlend = filter.blendMode;
        glEnable(GL_BLEND);
        applyBlendMode(activeBlend);
        glDrawArrays(GL_TRIANGLES, operation.first, operation.count);
        if (diagnostics_) {
          ++stats_.drawCalls;
          ++stats_.filterDrawCalls;
        }
        glUseProgram(program_);
      projectTarget(program_);
        activeProgram = program_;
        glDisable(GL_SCISSOR_TEST);
        scissorActive = false;
        continue;
      }

      glUniform1i(displacementFilter ? displacement_.targetYDown : filterTargetYDownUniform_, targetYDown);
      glUniform1i(displacementFilter ? displacement_.imageYDown : filterImageYDownUniform_, sourceYDown);
      glBindFramebuffer(GL_FRAMEBUFFER, filterDepth == 0 ? rootFramebuffer :
                        groupTargets_[filterDepth - 1].framebuffer);
      glBindTexture(GL_TEXTURE_2D, compositeTexture);
      ensureLinearFilter(compositeTexture);
      if (filter.filterKind == scene_packet::FilterKind::blur) {
        glUniform2f(blurDirectionUniform_, 0, 1);
      }
      activeBlend = filter.blendMode;
      if (pictureBlend) {
        glDisable(GL_BLEND);
      } else {
        glEnable(GL_BLEND);
        applyBlendMode(activeBlend);
      }
      if (!filterRegions[filterDepth].empty()) {
        glEnable(GL_SCISSOR_TEST);
        for (const auto& region : filterRegions[filterDepth]) {
          rasterScissor(region[0], height_ - region[3],
                    region[2] - region[0], region[3] - region[1]);
          glDrawArrays(GL_TRIANGLES, operation.first, operation.count);
          if (diagnostics_) {
            ++stats_.drawCalls;
            ++stats_.filterDrawCalls;
          }
        }
        scissorActive = savedScissor[filterDepth];
        activeClip = savedClip[filterDepth];
        if (scissorActive) {
          rasterScissor(activeClip[0], height_ - activeClip[3],
                    std::max(0, activeClip[2] - activeClip[0]),
                    std::max(0, activeClip[3] - activeClip[1]));
        } else {
          glDisable(GL_SCISSOR_TEST);
        }
      } else {
        scissorActive = savedScissor[filterDepth];
        activeClip = savedClip[filterDepth];
        if (scissorActive) {
          glEnable(GL_SCISSOR_TEST);
          rasterScissor(activeClip[0], height_ - activeClip[3],
                    std::max(0, activeClip[2] - activeClip[0]),
                    std::max(0, activeClip[3] - activeClip[1]));
        }
        glDrawArrays(GL_TRIANGLES, operation.first, operation.count);
        if (diagnostics_) {
          ++stats_.drawCalls;
          ++stats_.filterDrawCalls;
        }
      }
      if (pictureBlend) glEnable(GL_BLEND);
      if (!displacementFilter) {
        glUniform1i(displacementEnabledUniform_, 0);
        glUniform1i(noiseGlitchEnabledUniform_, 0);
        glUniform1i(pixiFilterKindUniform_, 0);
        glUniform1i(premultipliedInputUniform_, 1);
        glUniform1i(maskEnabledUniform_, 0);
        glUniform1i(colorMatrixEnabledUniform_, 0);
        glUniform1i(spriteColorEnabledUniform_, 0);
      }
      applyBlendMode(activeBlend);
      continue;
    }
    emptyRootIsolation = false;
    // Tone target swaps and effect blits can write beyond a group's raster viewport.
    if (operation.matrixCommand || operation.primitive == RenderCommand::Primitive::effect) {
      std::fill_n(groupPaddingKnownZero.begin(), filterDepth, false);
    }
    if (operation.matrixCommand) {
      if (operation.matrixCommand == composedToneCommand) {
        ensureTarget(toneOverlayTarget_, width_, height_);
        presentationColorMatrix_ = operation.matrixCommand->colorMatrix;
        presentationColorMatrixAlpha_ = operation.matrixCommand->color[3];
        toneCompositionActive_ = true;
        glBindFramebuffer(GL_FRAMEBUFFER, toneOverlayTarget_.framebuffer);
        glViewport(0, 0, static_cast<int>(rasterFrame[2] * rasterResolution), static_cast<int>(rasterFrame[3] * rasterResolution));
        glDisable(GL_SCISSOR_TEST);
        scissorActive = false;
        glClearColor(0, 0, 0, 0);
        glClear(GL_COLOR_BUFFER_BIT);
        activeBlend = BlendMode::normal;
        glEnable(GL_BLEND);
        applyBlendMode(activeBlend);
        continue;
      }
      ensureTarget(filterTarget_, width_, height_);
      glDisable(GL_BLEND);
      glBindFramebuffer(GL_FRAMEBUFFER, filterTarget_.framebuffer);
      glViewport(0, 0, static_cast<int>(rasterFrame[2] * rasterResolution), static_cast<int>(rasterFrame[3] * rasterResolution));
      ensurePixiPrograms();
      glUseProgram(program_);
      projectTarget(program_);
      activeProgram = program_;
      glBindVertexArray(vertexArray_);
      glActiveTexture(GL_TEXTURE0);
      glUniform1i(filterTargetYDownUniform_, targetYDown);
      glUniform1i(filterImageYDownUniform_, targetYDown);
      glBindTexture(GL_TEXTURE_2D, filterDepth == 0 ? rootTexture :
                    groupTargets_[filterDepth - 1].texture);
      glUniform2f(textureSizeUniform_, static_cast<float>(width_), static_cast<float>(height_));
      glUniform1f(blurUniform_, 0);
      glUniform2f(blurDirectionUniform_, 0, 0);
      glUniform1i(displacementEnabledUniform_, 0);
      glUniform1i(noiseGlitchEnabledUniform_, 0);
      glUniform1i(pixiFilterKindUniform_, 0);
      glUniform1i(maskEnabledUniform_, 0);
      glUniform1i(colorMatrixEnabledUniform_, 1);
      glUniform1i(spriteColorEnabledUniform_, 0);
      glUniform1i(premultipliedInputUniform_, 1);
      glUniform1fv(colorMatrixUniform_, 20,
                   operation.matrixCommand->colorMatrix.data());
      glUniform1f(colorMatrixAlphaUniform_,
                  operation.matrixCommand->color[3]);
      glDrawArrays(GL_TRIANGLES, operation.first, operation.count);
      if (diagnostics_) {
        ++stats_.drawCalls;
        ++stats_.filterDrawCalls;
        ++stats_.toneAdjustDrawCalls;
      }
      if (filterDepth == 0) {
        swapTargetColors(rootTarget, filterTarget_);
        glBindFramebuffer(GL_FRAMEBUFFER, rootFramebuffer);
      } else {
        swapTargetColors(groupTargets_[filterDepth - 1], filterTarget_);
        glBindFramebuffer(GL_FRAMEBUFFER,
                          groupTargets_[filterDepth - 1].framebuffer);
      }
      glEnable(GL_BLEND);
      applyBlendMode(activeBlend);
      glUniform1i(colorMatrixEnabledUniform_, 0);
      continue;
    }
    if (operation.clipped) {
      if (!scissorActive) {
        glEnable(GL_SCISSOR_TEST);
        scissorActive = true;
      }
      rasterScissor(operation.clip[0], height_ - operation.clip[3],
                std::max(0, operation.clip[2] - operation.clip[0]),
                std::max(0, operation.clip[3] - operation.clip[1]));
      activeClip = operation.clip;
    } else if (scissorActive) {
      glDisable(GL_SCISSOR_TEST);
      scissorActive = false;
    }
    if (operation.primitive == RenderCommand::Primitive::effect) {
      auto draw = operation.command->effect;
      const auto* filter = filterDepth ? filterCommands[filterDepth - 1] : nullptr;
      const auto filterFrame = effectFrame(filter, width_, height_);
      if (filterDepth > 0) {
        // MZ draws directly in the filter's local GL coordinates, bypassing Pixi's
        // projection. Crop the backdrop to that frame without reflecting particles,
        // which changes edge rasterization and model culling.
        const int frameWidth = filterFrame[2] - filterFrame[0];
        const int frameHeight = filterFrame[3] - filterFrame[1];
        if (frameWidth <= 0 || frameHeight <= 0) continue;
        ensureTarget(effectTarget_, frameWidth, frameHeight);
        GLint destination = 0;
        glGetIntegerv(GL_DRAW_FRAMEBUFFER_BINDING, &destination);
        glDisable(GL_SCISSOR_TEST);
        glBindFramebuffer(GL_READ_FRAMEBUFFER, destination);
        glBindFramebuffer(GL_DRAW_FRAMEBUFFER, effectTarget_.framebuffer);
        glClearColor(0, 0, 0, 0);
        glClear(GL_COLOR_BUFFER_BIT);
        glBlitFramebuffer(filterFrame[0], filterFrame[1],
                          filterFrame[2], filterFrame[3],
                          0, 0, frameWidth, frameHeight,
                          GL_COLOR_BUFFER_BIT, GL_NEAREST);
        glBindFramebuffer(GL_FRAMEBUFFER, effectTarget_.framebuffer);
        const auto effectDrawCalls = effects_->draw(draw);
        if (diagnostics_) stats_.drawCalls += effectDrawCalls;
        glBindFramebuffer(GL_READ_FRAMEBUFFER, effectTarget_.framebuffer);
        glBindFramebuffer(GL_DRAW_FRAMEBUFFER, destination);
        if (scissorActive) glEnable(GL_SCISSOR_TEST);
        glBlitFramebuffer(0, 0, frameWidth, frameHeight,
                          filterFrame[0], filterFrame[1],
                          filterFrame[2], filterFrame[3],
                          GL_COLOR_BUFFER_BIT, GL_NEAREST);
        glBindFramebuffer(GL_FRAMEBUFFER, destination);
      } else {
        const auto effectDrawCalls = effects_->draw(draw);
        if (diagnostics_) stats_.drawCalls += effectDrawCalls;
      }
      // Subsequent geometry already includes MZ's reset viewport mapping.
      glViewport(0, 0, static_cast<int>(rasterFrame[2] * rasterResolution), static_cast<int>(rasterFrame[3] * rasterResolution));
      continue;
    }
    if (operation.blendMode != activeBlend) {
      activeBlend = operation.blendMode;
      applyBlendMode(activeBlend);
    }
    if (operation.tileLayer != 0) {
      const auto layer = tileLayers_.find(operation.tileLayer);
      if (layer == tileLayers_.end() || !operation.command) continue;
      const auto& command = *operation.command;
      const auto& transform = command.transform;
      const auto& mapping = operation.viewportMapping;
      const std::array<float, 9> world = {
        transform[0] * mapping[0], transform[1] * mapping[1], 0.0F,
        transform[2] * mapping[0], transform[3] * mapping[1], 0.0F,
        transform[4] * mapping[0] + mapping[2], transform[5] * mapping[1] + mapping[3], 1.0F,
      };
      if (!prepareTileLayer(layer->second, command.tileAnimation, operation.nearest))
        throw std::runtime_error("tile layer backing cannot be prepared");
      const auto& material = layer->second.material;
      synchronizeImageTextureEpoch();
      const auto* triangleMaterial = std::get_if<TriangleBitmapMaterial>(&material);
      const auto* bitmapMaterial = std::get_if<MvBitmapMaterial>(&material);
      const bool usesOverlay = command.appliesMeshPostTintOverlay || triangleMaterial || bitmapMaterial;
      const bool canvasTriangleBitmap = triangleMaterial &&
        triangleMaterial->rasterRule == TriangleBitmapMaterial::RasterRule::canvasFourSample;
      const bool fourTextures = fourTileTextures_ && layer->second.batches.size() > 1 && !usesOverlay && !command.maskImage &&
        command.primitive == RenderCommand::Primitive::tileLayer && prepareFourTileBatches(layer->second);
      // Integer unit-scale rasterization places fragments at source texel centers.
      const auto integral = [](float value, float limit) {
        return std::isfinite(value) && std::abs(value) <= limit && value == std::floor(value);
      };
      // Cropped unit-resolution targets retain texel centers on an integer grid.
      const bool nearestTarget = filterDepth == 0 ?
        rasterFrame == std::array<float, 4>{0, 0, static_cast<float>(width_), static_cast<float>(height_)} :
        filterDepth == 1 && rasterFrame[2] > 0 && rasterFrame[3] > 0 &&
        std::all_of(rasterFrame.begin(), rasterFrame.end(),
          [&](float value) { return integral(value, 8192); });
      ensurePixiPrograms();
      const bool nearestTile = nearestTileShader_ &&
        (fourTextures ? nearestFourTileProgram_ : nearestTileProgram_) &&
        layer->second.nearestTileGeometry && layer->second.nearestTileMapping && operation.nearest && !usesOverlay && !command.maskImage &&
        command.primitive == RenderCommand::Primitive::tileLayer && !offscreenRender_ &&
        rasterResolution == 1 && nearestTarget &&
        sceneProjection_ == std::array<float, 6>{1, 0, 0, 1, 0, 0} &&
        mapping == std::array<float, 4>{1, 1, 0, 0} &&
        transform[0] == 1 && transform[1] == 0 && transform[2] == 0 && transform[3] == 1 &&
        integral(transform[4], 8192) && integral(transform[5], 8192) &&
        integral(command.tileAnimation[0], 1024) && integral(command.tileAnimation[1], 1024);
      const auto program = nearestTile ? (fourTextures ? nearestFourTileProgram_ : nearestTileProgram_) :
        fourTextures ? fourTileProgram_ : canvasTriangleBitmap ? canvasTriangleBitmapProgram_ :
        usesOverlay ? meshPostTintOverlayProgram_ : tileProgram_;
      const auto& uniforms = nearestTile ? (fourTextures ? nearestFourTileUniforms_ : nearestTileUniforms_) :
        fourTextures ? fourTileUniforms_ : canvasTriangleBitmap ? canvasTriangleBitmapUniforms_ :
        usesOverlay ? meshPostTintOverlayUniforms_ : tileUniforms_;
      glUseProgram(program);
      projectTarget(program);
      activeProgram = program;
      glBindVertexArray(layer->second.vertexArray);
      glUniform1i(uniforms.targetYDown, targetYDown);
      glUniformMatrix3fv(uniforms.world, 1, GL_FALSE, world.data());
      glUniform2f(uniforms.screen, static_cast<float>(width_), static_cast<float>(height_));
      glUniform2f(uniforms.tileOrigin, layer->second.windowOrigin[0], layer->second.windowOrigin[1]);
      glUniform2f(uniforms.animation, command.tileAnimation[0],
                  command.tileAnimation[1]);
      glUniform4fv(uniforms.color, 1, command.color.data());
      glUniform1i(uniforms.tileFrameEnabled,
        command.primitive == RenderCommand::Primitive::tileLayer);
      glUniform1i(uniforms.nearestSampling, operation.nearest);
      if (usesOverlay) {
        glUniform4fv(uniforms.overlayColor, 1, command.blendColor.data());
        glUniform1i(uniforms.trianglePaintEnabled, triangleMaterial != nullptr);
        glUniform1i(uniforms.mvBlendEnabled, bitmapMaterial != nullptr);
        glUniform1i(uniforms.nearestSampling, operation.nearest);
        glUniform1i(uniforms.triangleCoverageEnabled, layer->second.triangleCoverage != 0);
        if (layer->second.triangleCoverage) {
          const auto coverage = images_.lookup(layer->second.triangleCoverage);
          if (!coverage) throw std::runtime_error("triangle bitmap coverage was released");
          glActiveTexture(GL_TEXTURE2);
          glBindTexture(GL_TEXTURE_2D, coverage->texture);
          glUniform1i(uniforms.triangleCoverage, 2);
          glActiveTexture(GL_TEXTURE0);
        }
        glUniform1i(uniforms.triangleSourceMappingEnabled, layer->second.triangleSourceMappingEnabled);
        if (layer->second.triangleSourceMappingEnabled)
          glUniform4fv(uniforms.triangleSourceMapping, 1, layer->second.triangleSourceMapping.data());
        if (triangleMaterial) glUniform1fv(uniforms.trianglePaint, 30, triangleMaterial->coefficients.data());
        if (bitmapMaterial != nullptr) {
          glUniform4fv(uniforms.mvBounds, 1, bitmapMaterial->texelBounds.data());
          glUniform1i(uniforms.mvPremultipliedInput, bitmapMaterial->alphaMode == AlphaMode::premultiplied);
        }
      }
      if (command.maskImage) {
        const auto mask = images_.lookup(command.maskImage);
        if (!mask) continue;
        glActiveTexture(GL_TEXTURE1);
        glBindTexture(GL_TEXTURE_2D, mask->texture);
        glUniform1i(uniforms.maskImage, 1);
        glUniform1i(uniforms.maskEnabled, 1);
        glUniform1fv(uniforms.maskTransform, 6,
                     maskMatrix(command.maskTransform.data()).data());
        glUniform4f(uniforms.maskFrame, 0, 0,
                    static_cast<float>(mask->width),
                    static_cast<float>(mask->height));
        glUniform2f(uniforms.maskTextureSize, static_cast<float>(mask->width),
                    static_cast<float>(mask->height));
        glUniform1f(uniforms.maskScreenHeight, rasterFrame[3] * rasterResolution);
        glActiveTexture(GL_TEXTURE0);
      } else {
        glUniform1i(uniforms.maskEnabled, 0);
      }
      if (fourTextures) {
        for (const auto& batch : layer->second.fourBatches) {
          for (int slot = 0; slot < tileBatchTextureLimit_; ++slot) {
            const auto texture = batch.textures[slot < batch.textureCount ? slot : 0].texture;
            glActiveTexture(GL_TEXTURE0 + slot); glBindTexture(GL_TEXTURE_2D, texture);
            const auto nearest = textureNearestState_.find(texture);
            if (nearest == textureNearestState_.end() || nearest->second != operation.nearest) {
              textureNearestState_[texture] = operation.nearest;
              glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, operation.nearest ? GL_NEAREST : GL_LINEAR);
              glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, operation.nearest ? GL_NEAREST : GL_LINEAR);
            }
          }
          if (layer->second.sourceLayer) glDrawElements(GL_TRIANGLES, batch.count, GL_UNSIGNED_INT,
            reinterpret_cast<void*>(static_cast<std::uintptr_t>(batch.first) * sizeof(std::uint32_t)));
          else glDrawArrays(GL_TRIANGLES, batch.first, batch.count);
          if (diagnostics_) {
            ++stats_.drawCalls; ++stats_.tileDrawCalls;
            if (tileBatchTextureLimit_ == 2) ++stats_.twoTextureTileDrawCalls;
            if (nearestTile) ++stats_.nearestTileShaderDrawCalls;
            else if (nearestTileShader_) ++stats_.nearestTileShaderFallbackDrawCalls;
          }
        }
        glActiveTexture(GL_TEXTURE0);
        continue;
      }
      int textureWidth = -1, textureHeight = -1, premultiplied = -1;
      for (const auto& batch : layer->second.batches) {
        if (premultiplied != batch.premultiplied) {
          premultiplied = batch.premultiplied;
          glUniform1i(uniforms.texturePremultiplied, premultiplied);
          if (bitmapMaterial) glUniform1i(uniforms.mvPremultipliedInput,
            premultiplied || bitmapMaterial->alphaMode == AlphaMode::premultiplied);
          if (diagnostics_) stats_.tileBatchUniformUpdates += bitmapMaterial ? 2 : 1;
        } else if (diagnostics_) stats_.tileBatchUniformUpdatesSkipped += bitmapMaterial ? 2 : 1;
        if (textureWidth != batch.textureWidth || textureHeight != batch.textureHeight) {
          textureWidth = batch.textureWidth;
          textureHeight = batch.textureHeight;
          glUniform2f(uniforms.textureSize, static_cast<float>(textureWidth),
                      static_cast<float>(textureHeight));
          if (diagnostics_) ++stats_.tileBatchUniformUpdates;
        } else if (diagnostics_) ++stats_.tileBatchUniformUpdatesSkipped;
        glBindTexture(GL_TEXTURE_2D, batch.texture);
        const auto nearest = textureNearestState_.find(batch.texture);
        if (nearest == textureNearestState_.end() ||
            nearest->second != operation.nearest) {
          textureNearestState_[batch.texture] = operation.nearest;
          glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER,
                          operation.nearest ? GL_NEAREST : GL_LINEAR);
          glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER,
                          operation.nearest ? GL_NEAREST : GL_LINEAR);
        }
        if (layer->second.sourceLayer) glDrawElements(GL_TRIANGLES, batch.count, GL_UNSIGNED_INT,
          reinterpret_cast<void*>(static_cast<std::uintptr_t>(batch.first) * sizeof(std::uint32_t)));
        else glDrawArrays(GL_TRIANGLES, batch.first, batch.count);
        if (diagnostics_) {
          ++stats_.drawCalls;
          if (operation.primitive == RenderCommand::Primitive::mesh) ++stats_.meshDrawCalls;
          else {
            ++stats_.tileDrawCalls;
            if (nearestTile) ++stats_.nearestTileShaderDrawCalls;
            else if (nearestTileShader_) ++stats_.nearestTileShaderFallbackDrawCalls;
          }
        }
      }
      continue;
    }

    // Pixi render targets project downward in GL; readback reflection cannot
    // reproduce sampling and edge coverage at exact pixel-center boundaries.
    const float ySign = targetYDown ? 1.0F : -1.0F;
    const double sx = 2.0 / std::max(1.0F, rasterFrame[2]);
    const double sy = ySign * 2.0 / std::max(1.0F, rasterFrame[3]);
    const auto& transform = sceneProjection_;
    const std::array<float, 9> projection = {
      static_cast<float>(sx * transform[0]), static_cast<float>(sy * transform[1]), 0,
      static_cast<float>(sx * transform[2]), static_cast<float>(sy * transform[3]), 0,
      static_cast<float>(-1 - rasterFrame[0] * sx + transform[4] * sx),
      static_cast<float>(-ySign - rasterFrame[1] * sy + transform[5] * sy), 1};
    if (operation.compact) {
      ensurePixiPrograms();
      const auto& region = *operation.compact;
      glActiveTexture(GL_TEXTURE0); glBindTexture(GL_TEXTURE_2D, operation.texture);
      const std::array<std::uint32_t, 4> tables{region.indexX, region.indexY, region.phaseX, region.phaseY};
      for (std::size_t i = 0; i < tables.size(); ++i) {
        glActiveTexture(GL_TEXTURE2 + i); glBindTexture(GL_TEXTURE_2D, tables[i]);
      }
      glActiveTexture(GL_TEXTURE0);
      const int targetWidth = static_cast<int>(rasterFrame[2] * rasterResolution);
      const int targetHeight = static_cast<int>(rasterFrame[3] * rasterResolution);
      std::array<GLint, 4> previousClip{0, 0, targetWidth, targetHeight};
      if (scissorActive) glGetIntegerv(GL_SCISSOR_BOX, previousClip.data());
      const int left = std::max(0, previousClip[0]), bottom = std::max(0, previousClip[1]);
      const int right = std::min(targetWidth, previousClip[0] + previousClip[2]);
      const int top = std::min(targetHeight, previousClip[1] + previousClip[3]);
      const auto& bounds = operation.compactBounds;
      const float lowY = targetYDown ? bounds[1] - rasterFrame[1] : rasterFrame[1] + rasterFrame[3] - bounds[3];
      const float highY = targetYDown ? bounds[3] - rasterFrame[1] : rasterFrame[1] + rasterFrame[3] - bounds[1];
      const auto lower = [](float value, int low, int high) {
        return static_cast<int>(std::floor(std::clamp(value, float(low), float(high))));
      };
      const auto upper = [](float value, int low, int high) {
        return static_cast<int>(std::ceil(std::clamp(value, float(low), float(high))));
      };
      const int x0 = lower((bounds[0] - rasterFrame[0]) * rasterResolution, left, std::max(left, right));
      const int x1 = upper((bounds[2] - rasterFrame[0]) * rasterResolution, left, std::max(left, right));
      const int y0 = lower(lowY * rasterResolution, bottom, std::max(bottom, top));
      const int y1 = upper(highY * rasterResolution, bottom, std::max(bottom, top));
      const auto setup = [&](const CompactSpriteProgram& program) {
        glUseProgram(program.program); glBindVertexArray(vertexArray_);
        projectTarget(program.program);
        glUniformMatrix3fv(program.projection, 1, GL_FALSE, projection.data());
        glUniform1i(program.targetYDown, targetYDown);
        glUniform1i(program.vertices, operation.spriteWorldVertices);
        glUniform1i(program.packing, operation.pixiSpritePacking);
        glUniform1i(program.premultiplied, operation.premultipliedSpriteTexture);
        glUniform2f(program.logicalSize, region.logicalWidth, region.logicalHeight);
        glUniform2f(program.atlasSize, region.image.width, region.image.height);
        glUniform2fv(program.atlasOffset, 1, region.atlasOffset.data());
        glUniform4fv(program.contentBounds, 1, region.contentBounds.data());
        glUniform4fv(program.fill, 1, region.fill.data());
      };
      glEnable(GL_SCISSOR_TEST);
      std::size_t draws = 0;
      const auto strip = [&](int l, int b, int r, int t) {
        if (l >= r || b >= t) return;
        glScissor(l, b, r - l, t - b);
        glDrawArrays(GL_TRIANGLES, operation.first, operation.count); ++draws;
      };
      // The original quad and UVs stay intact; disjoint scissors preserve opacity.
      setup(compactFill_);
      strip(left, bottom, x0, top); strip(x1, bottom, right, top);
      strip(x0, bottom, x1, y0); strip(x0, y1, x1, top);
      setup(compactSprite_); strip(x0, y0, x1, y1);
      if (scissorActive) glScissor(previousClip[0], previousClip[1], previousClip[2], previousClip[3]);
      else glDisable(GL_SCISSOR_TEST);
      activeProgram = compactSprite_.program;
      if (diagnostics_) { stats_.drawCalls += draws; stats_.spriteDrawCalls += draws; stats_.baseSpriteDrawCalls += draws; }
      continue;
    }

    const bool unfilteredSprite = operation.blur <= 0 && operation.maskImage == 0 &&
      !operation.appliesSpriteColor && !operation.standaloneBitmapRegion &&
      operation.inlineMatrix == nullptr;
    // Keep ordinary sampling separate from the larger decoding programs.
    const bool directEligible = operation.blur <= 0 && operation.maskImage == 0 &&
      !operation.standaloneBitmapRegion && operation.inlineMatrix == nullptr &&
      !operation.derivedImage && !operation.block &&
      (!operation.paletteTable || (operation.nearest && !operation.paletteBlocks));
    const bool directSprite = directEligible && !operation.appliesSpriteColor;
    const bool clampedTiling = directSprite && operation.clampedTilingSampling &&
      !operation.atlasTilingSampling && !operation.paletteTable &&
      !operation.pixiSpritePacking && !operation.premultipliedSpriteTexture;
    if (diagnostics_ && clampedTiling) ++stats_.clampedTilingDrawCalls;
    const bool directSpriteColor = directEligible && !operation.paletteTable && operation.appliesSpriteColor;
    const bool simpleSprite = unfilteredSprite && !directSprite;
    if (operation.multiTextureSprite && (operation.textureCount > 1 || operation.mixedPremultiplication)) {
      ensurePixiPrograms();
      const auto& program = multiTextureSprite_;
      if (activeProgram != program.program) {
        glUseProgram(program.program);
        glBindVertexArray(vertexArray_);
        activeProgram = program.program;
      }
      projectTarget(program.program, operation.primitive != RenderCommand::Primitive::screenFill);
      glUniformMatrix3fv(program.projection, 1, GL_FALSE, projection.data());
      glUniform1i(program.targetYDown, targetYDown);
      glUniform1i(program.vertices, operation.spriteWorldVertices);
      glUniform1i(program.packing, operation.pixiSpritePacking);
      for (std::size_t slot = 0; slot < program.images.size(); ++slot) {
        const auto texture = operation.textures[
          std::min<std::size_t>(slot, operation.textureCount - 1)];
        glActiveTexture(GL_TEXTURE0 + static_cast<GLenum>(slot));
        glBindTexture(GL_TEXTURE_2D, texture);
        if (diagnostics_) ++stats_.spriteBatchTextureBindings;
        const bool slotNearest = operation.textureNearest[
          std::min<std::size_t>(slot, operation.textureCount - 1)];
        const auto nearest = textureNearestState_.find(texture);
        if (nearest == textureNearestState_.end() || nearest->second != slotNearest) {
          textureNearestState_[texture] = slotNearest;
          glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER,
            slotNearest ? GL_NEAREST : GL_LINEAR);
          glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER,
            slotNearest ? GL_NEAREST : GL_LINEAR);
        }
        const auto repeat = textureRepeatState_.find(texture);
        if (repeat == textureRepeatState_.end() || repeat->second) {
          textureRepeatState_[texture] = false;
          glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
          glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
        }
      }
      glActiveTexture(GL_TEXTURE0);
      glDrawArrays(GL_TRIANGLES, operation.first, operation.count);
      if (diagnostics_) {
        ++stats_.drawCalls;
        ++stats_.spriteDrawCalls;
        ++stats_.baseSpriteDrawCalls;
      }
      continue;
    }
    const bool plainRegion = operation.standaloneBitmapRegion && operation.blur <= 0 &&
      !operation.appliesSpriteColor && operation.premultipliedSpriteTexture &&
      !operation.derivedImage && !operation.paletteTable && !operation.block &&
      !operation.maskImage && !operation.inlineMatrix;
    const bool graySprite = operation.appliesSpriteColor && operation.colorTone[3] == 1 &&
      operation.colorTone[0] == operation.colorTone[1] && operation.colorTone[1] == operation.colorTone[2] &&
      operation.colorTone[0] <= 0 && operation.blendColor[3] == 0 && operation.blur <= 0 &&
      !operation.maskImage && !operation.inlineMatrix && !operation.block;
    const bool matrixSprite = operation.inlineMatrix && operation.blur <= 0 && !operation.maskImage &&
      !operation.appliesSpriteColor && !operation.standaloneBitmapRegion &&
      !operation.derivedImage && !operation.paletteTable && !operation.block;
    if (matrixSprite) ++stats_.colorMatrixSpriteDrawCalls;
    const auto& spriteEffect = matrixSprite ? matrixSprite_ : graySprite ? graySprite_ : clampedTiling ? clampedTiling_ : directSprite ? directSprite_ :
      directSpriteColor ? directSpriteColor_ :
      plainRegion ? plainBitmapRegion_ :
      operation.standaloneBitmapRegion && operation.blur <= 0 &&
        !operation.appliesSpriteColor ? bitmapRegion_ : spriteEffect_;
    if (simpleSprite) ensurePixiPrograms();
    const std::uint32_t spriteProgram = simpleSprite ? simpleProgram_ : spriteEffect.program;
    if (activeProgram != spriteProgram) {
      glUseProgram(spriteProgram);
      glBindVertexArray(vertexArray_);
      activeProgram = spriteProgram;
    }
    projectTarget(spriteProgram, operation.primitive != RenderCommand::Primitive::screenFill);
    glBindTexture(GL_TEXTURE_2D, operation.texture);
    glUniform1i(simpleSprite ? simplePaletteUniform_ : spriteEffect.palette, operation.paletteTable ? (operation.paletteBlocks ? (operation.nearest ? 3 : 4) : operation.nearest ? 1 : 2) : 0);
    if (operation.paletteTable) {
      glActiveTexture(GL_TEXTURE3);
      glBindTexture(GL_TEXTURE_2D, operation.paletteTable);
      if (operation.paletteBlocks) {
        glActiveTexture(GL_TEXTURE4); glBindTexture(GL_TEXTURE_2D, operation.paletteBlocks);
        glActiveTexture(GL_TEXTURE5); glBindTexture(GL_TEXTURE_2D, operation.paletteResidual);
      }
      glActiveTexture(GL_TEXTURE0);
    }
    const auto nearest = textureNearestState_.find(operation.texture);
    if (nearest == textureNearestState_.end() ||
        nearest->second != (operation.nearest || operation.paletteTable)) {
      textureNearestState_[operation.texture] = operation.nearest || operation.paletteTable;
      glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER,
                      (operation.nearest || operation.paletteTable) ? GL_NEAREST : GL_LINEAR);
      glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER,
                      (operation.nearest || operation.paletteTable) ? GL_NEAREST : GL_LINEAR);
    }
    glUniform1i(simpleSprite ? simpleTargetYDownUniform_ : spriteEffect.targetYDown, targetYDown);
    glUniformMatrix3fv(simpleSprite ? simpleSpriteProjectionUniform_ : spriteEffect.projection, 1, GL_FALSE, projection.data());
    glUniform1i(simpleSprite ? simpleTilingClampUniform_ : spriteEffect.tilingClamp,
                operation.clampedTilingSampling);
    glUniform1i(simpleSprite ? simpleTilingAtlasUniform_ : spriteEffect.tilingAtlas,
                operation.atlasTilingSampling);
    if (operation.atlasTilingSampling) {
      glUniform4fv(simpleSprite ? simpleTilingTransformUniform_ : spriteEffect.tilingTransform,
        1, operation.tilingUvTransform.data());
      glUniform4fv(simpleSprite ? simpleTilingMappingUniform_ : spriteEffect.tilingMapping,
        1, operation.tilingAtlasMapping.data());
      glUniform4fv(simpleSprite ? simpleTilingBoundsUniform_ : spriteEffect.tilingBounds,
        1, operation.tilingAtlasBounds.data());
    }
    if (simpleSprite) {
      glUniform2f(simpleTextureSizeUniform_, operation.textureWidth, operation.textureHeight);
      glUniform1i(simpleDerivedImageUniform_, operation.derivedImage);
      if (operation.derivedImage) {
        glUniform1i(simpleDerivedNearestUniform_, operation.nearest);
        glUniform2fv(simpleDerivedAtlasOffsetUniform_, 1, operation.derivedAtlasOffset.data());
        glUniform4fv(simpleDerivedUvTransformUniform_, 1, operation.derivedUvTransform.data());
        glUniform4fv(simpleDerivedSampleBoundsUniform_, 1, operation.derivedSampleBounds.data());
      }
    }
    glUniform1i(simpleSprite ? simpleSpriteVerticesUniform_ : spriteEffect.vertices, operation.spriteWorldVertices);
    glUniform1i(simpleSprite ? simpleSpritePackingUniform_ : spriteEffect.packing,
                operation.pixiSpritePacking ? 1 : 0);
    glUniform1i(simpleSprite ? simpleSpritePremultipliedUniform_ : spriteEffect.premultiplied,
                operation.premultipliedSpriteTexture ? 1 : 0);
    const auto& blockUniforms = simpleSprite ? simpleBlock_ : spriteEffect.block;
    glUniform1i(blockUniforms.enabled, operation.block.has_value());
    if (operation.block) {
      const auto& region = *operation.block;
      glUniform1i(blockUniforms.nearest, operation.nearest);
      glUniform1i(blockUniforms.planar, region.planar);
      glUniform3iv(blockUniforms.grid, 1, region.blockGrid.data());
      glUniform1i(blockUniforms.tableWidth, region.tableSize[0]);
      glActiveTexture(GL_TEXTURE2);
      glBindTexture(GL_TEXTURE_2D, region.table);
      glActiveTexture(GL_TEXTURE0);
    }
    if (!simpleSprite) {
      const auto& frame = operation.spriteFrame;
      glUniform4f(spriteEffect.frame, frame[0], frame[1],
        frame[0] + frame[2] - 1, frame[1] + frame[3] - 1);
      glUniform1i(spriteEffect.nearest, operation.nearest);
      glUniform1i(spriteEffect.standalone, operation.standaloneBitmapRegion);
      glUniform1i(spriteEffect.colorEnabled,
                  operation.appliesSpriteColor ? 1 : 0);
      if (operation.appliesSpriteColor) {
        glUniform4fv(spriteEffect.colorTone, 1,
                     operation.colorTone.data());
        glUniform4fv(spriteEffect.blendColor, 1,
                     operation.blendColor.data());
      }
      glUniform2f(spriteEffect.textureSize, operation.textureWidth,
                  operation.textureHeight);
      glUniform1i(spriteEffect.derivedImage, operation.derivedImage);
      if (operation.derivedImage) {
        glUniform4fv(spriteEffect.derivedUvTransform, 1, operation.derivedUvTransform.data());
        glUniform2fv(spriteEffect.derivedAtlasOffset, 1, operation.derivedAtlasOffset.data());
        glUniform4fv(spriteEffect.derivedSampleBounds, 1, operation.derivedSampleBounds.data());
      }
      glUniform1f(spriteEffect.blur, operation.blur);
      glUniform1i(spriteEffect.matrixEnabled,
                  operation.inlineMatrix ? 1 : 0);
      if (operation.inlineMatrix) {
        glUniform1fv(spriteEffect.matrix, 20,
                     operation.inlineMatrix->filterParameters.data());
        glUniform1f(spriteEffect.matrixAlpha,
                    operation.inlineMatrix->filterParameters[20]);
      }
    }
    if (!simpleSprite && operation.maskImage) {
      const auto mask = images_.lookup(operation.maskImage);
      if (!mask) continue;
      glActiveTexture(GL_TEXTURE1);
      glBindTexture(GL_TEXTURE_2D, mask->texture);
      glUniform1i(spriteEffect.maskImage, 1);
      glUniform1i(spriteEffect.maskEnabled, 1);
      glUniform1fv(spriteEffect.maskTransform, 6,
                   maskMatrix(operation.maskTransform.data()).data());
      glUniform2f(spriteEffect.maskTextureSize,
                  static_cast<float>(mask->width),
                  static_cast<float>(mask->height));
      glUniform1f(spriteEffect.screenHeight,
                  rasterFrame[3] * rasterResolution);
      glActiveTexture(GL_TEXTURE0);
    } else if (!simpleSprite) {
      glUniform1i(spriteEffect.maskEnabled, 0);
    }
    const bool gpuRepeat = operation.repeat && !operation.clampedTilingSampling;
    const auto repeat = textureRepeatState_.find(operation.texture);
    if (repeat == textureRepeatState_.end() || repeat->second != gpuRepeat) {
      textureRepeatState_[operation.texture] = gpuRepeat;
      glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S,
                      gpuRepeat ? GL_REPEAT : GL_CLAMP_TO_EDGE);
      glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T,
                      gpuRepeat ? GL_REPEAT : GL_CLAMP_TO_EDGE);
    }
    if (operation.mipmap) glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER,
      operation.nearest ? GL_NEAREST_MIPMAP_NEAREST : GL_LINEAR_MIPMAP_LINEAR);
    const bool opaqueTiling = clampedTiling && operation.count == 6 &&
      operation.blendMode == BlendMode::normal && operation.command &&
      operation.command->color[3] == 1 &&
      images_.isOpaque(operation.command->image, false).value_or(false);
    if (opaqueTiling) glDisable(GL_BLEND);
    glDrawArrays(GL_TRIANGLES, operation.first, operation.count);
    if (opaqueTiling) {
      glEnable(GL_BLEND);
      if (diagnostics_) ++stats_.opaqueTilingDrawCalls;
    }
    if (operation.mipmap) glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER,
      operation.nearest ? GL_NEAREST : GL_LINEAR);
    if (diagnostics_) {
      ++stats_.drawCalls;
      if (operation.primitive == RenderCommand::Primitive::tilingSprite) ++stats_.tilingSpriteDrawCalls;
      else if (operation.primitive == RenderCommand::Primitive::screenFill) ++stats_.screenFillDrawCalls;
      else ++stats_.spriteDrawCalls;
      if (simpleSprite || directSprite) ++stats_.baseSpriteDrawCalls;
      else ++stats_.effectSpriteDrawCalls;
    }
  }
  if (scissorActive) glDisable(GL_SCISSOR_TEST);
  if (diagnostics_) stats_.renderDrawingMs +=
    std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - drawingStarted).count();
  applyBlendMode(BlendMode::normal);
  if (diagnostics_) stats_.commands += frame_.commands.size();
  if (!offscreenRender_ && !filterIntermediateUsed_) {
    filterIntermediateSignature_.clear();
    destroyTarget(filterIntermediateTarget_);
  }
  discardCommandsFrom(0);
  if (!offscreenRender_ && sceneSubmittedThisFrame_) {
    hasValidSceneFrame_ = true;
  }
} else {
  discardCommandsFrom(0);
  if (diagnostics_) ++stats_.retainedFrames;
}
if (diagnostics_) ++stats_.frames;
}

void Renderer::presentModalOverlay(ImageHandle image) {
  auto pendingFrame = std::move(frame_);
  const bool pendingSubmission = sceneSubmittedThisFrame_;
  frame_ = {};
  sceneSubmittedThisFrame_ = false;
  try {
    render();
  } catch (...) {
    frame_ = std::move(pendingFrame);
    sceneSubmittedThisFrame_ = pendingSubmission;
    throw;
  }
  frame_ = std::move(pendingFrame);
  sceneSubmittedThisFrame_ = pendingSubmission;
  drawOverlay(image, {0, 0, static_cast<float>(width_), static_cast<float>(height_)}, 1);
}

void Renderer::presentToDrawable() {
  if (offscreenRender_) return;
  const bool hasPresentationLayers = presentationCanvasOpacity_ < 1.0F ||
      (presentationVideo_ && presentationVideoOpacity_ > 0.0F) ||
      (presentationUpperCanvas_ && presentationUpperCanvasOpacity_ > 0.0F);
  const bool composePresentation = toneCompositionActive_ ||
      hasPresentationLayers;
  if (composePresentation) {
    ensureTarget(filterTarget_, width_, height_);
    drawToneComposition(filterTarget_.framebuffer, 0, 0, width_, height_, true);
    if (diagnostics_ && toneCompositionActive_) ++stats_.toneComposedPresentationFrames;
  }
  const bool identity = presentation_.viewportX == 0 &&
      presentation_.viewportY == 0 &&
      presentation_.viewportWidth == presentation_.drawableWidth &&
      presentation_.viewportHeight == presentation_.drawableHeight &&
      presentation_.drawableWidth == width_ &&
      presentation_.drawableHeight == height_;
  if (identity) {
    glBindFramebuffer(GL_READ_FRAMEBUFFER,
                      composePresentation ? filterTarget_.framebuffer : sceneTarget_.framebuffer);
    glBindFramebuffer(GL_DRAW_FRAMEBUFFER, 0);
    glBlitFramebuffer(0, 0, width_, height_, 0, 0,
                      presentation_.drawableWidth, presentation_.drawableHeight,
                      GL_COLOR_BUFFER_BIT,
                      presentation_.filter == PresentFilter::linear ?
                        GL_LINEAR : GL_NEAREST);
    glBindFramebuffer(GL_FRAMEBUFFER, 0);
    drawPresentationOverlay();
    drawOverlay(runtimeOverlay_, {0, 0, static_cast<float>(width_), static_cast<float>(height_)}, 1, true);
    return;
  }
  if (diagnostics_) ++stats_.scaledPresentationFrames;
  if (presentation_.viewportWidth < presentation_.drawableWidth ||
      presentation_.viewportHeight < presentation_.drawableHeight) {
    if (diagnostics_) ++stats_.presentationLetterboxedFrames;
  }
  const int drawableWidth = presentation_.drawableWidth;
  const int drawableHeight = presentation_.drawableHeight;
  const int destX = presentation_.viewportX;
  const int destY = drawableHeight - presentation_.viewportY -
      presentation_.viewportHeight;
  const int destWidth = presentation_.viewportWidth;
  const int destHeight = presentation_.viewportHeight;
  glBindFramebuffer(GL_FRAMEBUFFER, 0);
  glViewport(0, 0, drawableWidth, drawableHeight);
  glDisable(GL_SCISSOR_TEST);
  // Bars use a blit, not glClear: an unswapped window clear correlates
  // with stale FBO readback under llvmpipe. Revisit with Mali evidence.
  if (destX > 0 || destY > 0 || destX + destWidth < drawableWidth || destY + destHeight < drawableHeight) {
    glBindFramebuffer(GL_READ_FRAMEBUFFER, blackFramebuffer_);
    glBindFramebuffer(GL_DRAW_FRAMEBUFFER, 0);
    glBlitFramebuffer(0, 0, 1, 1, 0, 0, drawableWidth, drawableHeight,
                      GL_COLOR_BUFFER_BIT, GL_NEAREST);
  }
  glBindFramebuffer(GL_READ_FRAMEBUFFER,
                    composePresentation ? filterTarget_.framebuffer : sceneTarget_.framebuffer);
  glBindFramebuffer(GL_DRAW_FRAMEBUFFER, 0);
  glBlitFramebuffer(0, 0, width_, height_, destX, destY,
                    destX + destWidth, destY + destHeight,
                    GL_COLOR_BUFFER_BIT,
                    presentation_.filter == PresentFilter::linear ?
                      GL_LINEAR : GL_NEAREST);
  glBindFramebuffer(GL_FRAMEBUFFER, 0);
  drawPresentationOverlay();
  drawOverlay(runtimeOverlay_, {0, 0, static_cast<float>(width_), static_cast<float>(height_)}, 1, true);
}

void Renderer::drawPresentationOverlay() {
  drawOverlay(presentationOverlay_, presentationOverlayRect_, presentationOverlayOpacity_);
}

void Renderer::drawOverlay(ImageHandle handle, const std::array<float, 4>& rect, float opacity, bool fullDrawable) {
  if (!handle || opacity <= 0.0F) return;
  const auto image = images_.lookup(handle);
  if (!image) return;
  const int x = fullDrawable ? 0 : presentation_.viewportX;
  const int y = fullDrawable ? 0 : presentation_.drawableHeight - presentation_.viewportY -
    presentation_.viewportHeight;
  const int viewportWidth = fullDrawable ? presentation_.drawableWidth : presentation_.viewportWidth;
  const int viewportHeight = fullDrawable ? presentation_.drawableHeight : presentation_.viewportHeight;
  glViewport(x, y, viewportWidth, viewportHeight);
  glEnable(GL_SCISSOR_TEST);
  glScissor(x, y, viewportWidth, viewportHeight);
  glEnable(GL_BLEND);
  applyBlendMode(BlendMode::normal);
  glUseProgram(presentationProgram_);
  glBindVertexArray(vertexArray_);
  glActiveTexture(GL_TEXTURE3);
  glBindTexture(GL_TEXTURE_2D, image->texture);
  glUniform1i(presentationUpperCanvasUniform_, 3);
  glUniform1f(presentationUpperCanvasOpacityUniform_, opacity);
  glUniform1i(presentationUpperCanvasPremultipliedUniform_, image->premultiplied);
  glUniform1i(presentationLayerUniform_, 2);
  glUniform4f(presentationRectUniform_,
    rect[0] / width_, rect[1] / height_, rect[2] / width_, rect[3] / height_);
  glDrawArrays(GL_TRIANGLES, 0, 6);
  if (diagnostics_) ++stats_.drawCalls;
  glActiveTexture(GL_TEXTURE0);
  glDisable(GL_SCISSOR_TEST);
}

void Renderer::drawToneComposition(std::uint32_t framebuffer,
                                   int viewportX, int viewportY,
                                   int viewportWidth, int viewportHeight,
                                   bool screenPresentation) {
  glBindFramebuffer(GL_FRAMEBUFFER, framebuffer);
  glViewport(viewportX, viewportY, viewportWidth, viewportHeight);
  glDisable(GL_BLEND);
  glDisable(GL_SCISSOR_TEST);
  glUseProgram(presentationProgram_);
  glUniform4f(presentationRectUniform_, 0.0F, 0.0F, 1.0F, 1.0F);
  glBindVertexArray(vertexArray_);
  glActiveTexture(GL_TEXTURE0);
  glBindTexture(GL_TEXTURE_2D, sceneTarget_.texture);
  glUniform1i(presentationSceneUniform_, 0);
  glActiveTexture(GL_TEXTURE1);
  glBindTexture(GL_TEXTURE_2D, toneOverlayTarget_.texture);
  glUniform1i(presentationOverlayUniform_, 1);
  const auto video = images_.lookup(presentationVideo_);
  const auto upperCanvas = images_.lookup(presentationUpperCanvas_);
  glActiveTexture(GL_TEXTURE2);
  glBindTexture(GL_TEXTURE_2D, video ? video->texture : whiteTexture_);
  glUniform1i(presentationVideoUniform_, 2);
  glActiveTexture(GL_TEXTURE3);
  glBindTexture(GL_TEXTURE_2D,
                upperCanvas ? upperCanvas->texture : whiteTexture_);
  glUniform1i(presentationUpperCanvasUniform_, 3);
  glUniform1fv(presentationColorMatrixUniform_, 20,
               presentationColorMatrix_.data());
  glUniform1f(presentationColorMatrixAlphaUniform_,
              presentationColorMatrixAlpha_);
  const bool separateScreenPresentation = screenPresentation &&
      !offscreenRender_;
  glUniform1i(presentationToneEnabledUniform_, toneCompositionActive_);
  glUniform1i(presentationOpaqueBackgroundUniform_,
              separateScreenPresentation);
  glUniform1f(presentationCanvasOpacityUniform_, separateScreenPresentation
      ? presentationCanvasOpacity_ : 1.0F);
  glUniform1f(presentationVideoOpacityUniform_,
      separateScreenPresentation && video ? presentationVideoOpacity_ : 0.0F);
  glUniform1f(presentationUpperCanvasOpacityUniform_,
      separateScreenPresentation && upperCanvas
        ? presentationUpperCanvasOpacity_ : 0.0F);
  glUniform1i(presentationVideoPremultipliedUniform_, video && video->premultiplied);
  glUniform1i(presentationUpperCanvasPremultipliedUniform_, upperCanvas && upperCanvas->premultiplied);
  // Page layers must retain their separate RGBA8 writes and source-over blending.
  glUniform1i(presentationLayerUniform_, 0);
  glDrawArrays(GL_TRIANGLES, 0, 6);
  if (diagnostics_) ++stats_.drawCalls;
  if (separateScreenPresentation) {
    glEnable(GL_BLEND);
    applyBlendMode(BlendMode::normal);
    if (video && presentationVideoOpacity_ > 0.0F) {
      glUniform1i(presentationLayerUniform_, 1);
      glDrawArrays(GL_TRIANGLES, 0, 6);
      if (diagnostics_) ++stats_.drawCalls;
    }
    if (upperCanvas && presentationUpperCanvasOpacity_ > 0.0F) {
      glUniform1i(presentationLayerUniform_, 2);
      glDrawArrays(GL_TRIANGLES, 0, 6);
      if (diagnostics_) ++stats_.drawCalls;
    }
  }
  glActiveTexture(GL_TEXTURE0);
  glEnable(GL_BLEND);
  applyBlendMode(BlendMode::normal);
}

void Renderer::materializeToneComposition() {
  if (!toneCompositionActive_) return;
  ensureTarget(filterTarget_, width_, height_);
  drawToneComposition(filterTarget_.framebuffer, 0, 0, width_, height_);
  swapTargetColors(sceneTarget_, filterTarget_);
  toneCompositionActive_ = false;
  glBindFramebuffer(GL_FRAMEBUFFER, 0);
}


}  // namespace pmjs
