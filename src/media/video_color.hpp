#pragma once

#include <algorithm>
#include <array>
#include <cstdint>
#include <vector>

#if defined(__aarch64__)
#include <arm_neon.h>
#endif

namespace pmjs {

// Packed, immutable 8-bit limited-range Rec.601 planes with centred chroma.
// This backing is retained only for browser-compatible decoded frames.
struct VideoYuv420 {
  int width = 0, height = 0;
  std::vector<std::uint8_t> planes;

#if defined(__GNUC__) && !defined(__clang__)
  __attribute__((optimize("fp-contract=off")))
#endif
  void convert(std::vector<std::uint8_t>& rgba, bool canvas) const {
#if defined(__clang__)
#pragma clang fp contract(off)
#endif
    const int cw = (width + 1) / 2, ch = (height + 1) / 2;
    const auto yBytes = static_cast<std::size_t>(width) * height;
    const auto cBytes = static_cast<std::size_t>(cw) * ch;
    rgba.resize(yBytes * 4);
    const auto* uPlane = planes.data() + yBytes;
    const auto* vPlane = uPlane + cBytes;
    std::vector<std::uint8_t> horizontal(static_cast<std::size_t>(width) * 4);
    std::array<int, 2> filteredRows{-1, -1};
    const auto filterRow = [&](int row) {
      const int slot = row % 2;
      if (filteredRows[slot] == row) return;
      auto* filteredU = horizontal.data() + static_cast<std::size_t>(slot) * width * 2;
      auto* filteredV = filteredU + width;
      const auto* sourceU = uPlane + row * cw;
      const auto* sourceV = vPlane + row * cw;
      const auto filterPixel = [&](int x) {
        // Centre-sited x/2 - 1/4, with rounding before vertical interpolation.
        const int x0 = x / 2 - (x % 2 == 0);
        const int wx = x % 2 == 0 ? 3 : 1;
        const int left = std::clamp(x0, 0, cw - 1), right = std::clamp(x0 + 1, 0, cw - 1);
        filteredU[x] = (sourceU[left] * (4 - wx) + sourceU[right] * wx + 2) / 4;
        filteredV[x] = (sourceV[left] * (4 - wx) + sourceV[right] * wx + 2) / 4;
      };
      int x = 0;
#if defined(__aarch64__)
      if (width >= 2) { filterPixel(x++); filterPixel(x++); }
      for (; x + 16 < width; x += 16) {
        const auto expand = [](const std::uint8_t* source, std::uint8_t* output) {
          const auto center = vmulq_n_u16(vmovl_u8(vld1_u8(source)), 3);
          uint8x8x2_t pixels;
          pixels.val[0] = vrshrn_n_u16(vaddq_u16(vmovl_u8(vld1_u8(source - 1)), center), 2);
          pixels.val[1] = vrshrn_n_u16(vaddq_u16(center, vmovl_u8(vld1_u8(source + 1))), 2);
          vst2_u8(output, pixels);
        };
        expand(sourceU + x / 2, filteredU + x);
        expand(sourceV + x / 2, filteredV + x);
      }
#endif
      for (; x < width; ++x) filterPixel(x);
      filteredRows[slot] = row;
    };
    const auto byte = [](double value) {
      return static_cast<std::uint8_t>(std::clamp(static_cast<int>(value + 0.5), 0, 255));
    };
    // Chromium 65's float32 inverse Rec.601 transfer * limited-range matrix.
    // Keep its small nonzero cross terms and bias rounding at byte boundaries.
    static constexpr float matrix[3][4] = {
      {1.1643835306167603F, -1.5562882533797233e-08F, 1.5960266590118408F, -0.8710727095603943F},
      {1.1643836498260498F, -0.39176228642463684F, -0.8129676580429077F, 0.529305636882782F},
      {1.1643835306167603F, 2.0172319412231445F, 1.2258721153739498e-08F, -1.081675410270691F}
    };
    static const auto products = [] {
      std::array<std::array<std::array<float, 256>, 3>, 3> values{};
      for (int channel = 0; channel < 3; ++channel)
        for (int component = 0; component < 3; ++component)
          for (int code = 0; code < 256; ++code) {
            const float normalized = static_cast<float>(code) / 255.0F;
            values[channel][component][code] = normalized * matrix[channel][component];
          }
      return values;
    }();
#if defined(__aarch64__)
    static const auto normalizedCodes = [] {
      std::array<float, 256> values{};
      for (int code = 0; code < 256; ++code) values[code] = static_cast<float>(code) / 255.0F;
      return values;
    }();
    const auto normalized = [](uint16x4_t codes) {
      return float32x4_t{normalizedCodes[vget_lane_u16(codes, 0)], normalizedCodes[vget_lane_u16(codes, 1)],
                        normalizedCodes[vget_lane_u16(codes, 2)], normalizedCodes[vget_lane_u16(codes, 3)]};
    };
#endif
    for (int y = 0; y < height; ++y) {
      const int y0 = y / 2 - (y % 2 == 0), wy = y % 2 == 0 ? 3 : 1;
      const int top = std::clamp(y0, 0, ch - 1), bottom = std::clamp(y0 + 1, 0, ch - 1);
      filterRow(top);
      filterRow(bottom);
      const auto* topU = horizontal.data() + static_cast<std::size_t>(top % 2) * width * 2;
      const auto* bottomU = horizontal.data() + static_cast<std::size_t>(bottom % 2) * width * 2;
      const auto* topV = topU + width;
      const auto* bottomV = bottomU + width;
      int x = 0;
#if defined(__aarch64__)
      for (; x + 8 <= width; x += 8) {
        const auto chroma = [&](const std::uint8_t* a, const std::uint8_t* b) {
          const auto sum = vaddq_u16(vmulq_n_u16(vmovl_u8(vld1_u8(a + x)), 4 - wy),
                                   vmulq_n_u16(vmovl_u8(vld1_u8(b + x)), wy));
          return vrshrq_n_u16(sum, 2);
        };
        const auto luma = vmovl_u8(vld1_u8(planes.data() + static_cast<std::size_t>(y) * width + x));
        const auto u = chroma(topU, bottomU), v = chroma(topV, bottomV);
        const std::array<uint16x4_t, 2> ys{vget_low_u16(luma), vget_high_u16(luma)};
        const std::array<uint16x4_t, 2> us{vget_low_u16(u), vget_high_u16(u)};
        const std::array<uint16x4_t, 2> vs{vget_low_u16(v), vget_high_u16(v)};
        std::array<std::array<int32x4_t, 2>, 3> codes;
        for (int half = 0; half < 2; ++half) {
          const auto yi = vreinterpretq_s32_u32(vmovl_u16(ys[half]));
          const auto ui = vreinterpretq_s32_u32(vmovl_u16(us[half]));
          const auto vi = vreinterpretq_s32_u32(vmovl_u16(vs[half]));
          if (canvas) {
            const auto scaledY = vmulq_n_s32(yi, 4656);
            const std::array<int32x4_t, 3> numerator{
              vsubq_s32(vaddq_s32(scaledY, vmulq_n_s32(vi, 6384)), vdupq_n_s32(886165)),
              vaddq_s32(vsubq_s32(vsubq_s32(scaledY, vmulq_n_s32(ui, 1564)),
                                 vmulq_n_s32(vi, 3252)), vdupq_n_s32(541835)),
              vsubq_s32(vaddq_s32(scaledY, vmulq_n_s32(ui, 8072)), vdupq_n_s32(1101385))
            };
            for (int channel = 0; channel < 3; ++channel) {
              // Inputs are exact in float32. Reciprocal/product rounding stays
              // below 1/4000, the distance to the nearest integer boundary.
              codes[channel][half] = vcvtq_s32_f32(vmulq_n_f32(
                vcvtq_f32_s32(numerator[channel]), 1.0F / 4000.0F));
            }
          } else {
            const auto fy = normalized(ys[half]);
            const auto fu = normalized(us[half]);
            const auto fv = normalized(vs[half]);
            for (int channel = 0; channel < 3; ++channel) {
              auto value = vmulq_n_f32(fy, matrix[channel][0]);
              value = vaddq_f32(value, vmulq_n_f32(fu, matrix[channel][1]));
              value = vaddq_f32(value, vmulq_n_f32(fv, matrix[channel][2]));
              value = vaddq_f32(value, vdupq_n_f32(matrix[channel][3]));
              value = vmulq_n_f32(value, 255.0F);
              codes[channel][half] = vcvtaq_s32_f32(value);
            }
          }
        }
        uint8x8x4_t output;
        for (int channel = 0; channel < 3; ++channel)
          output.val[channel] = vqmovun_s16(vcombine_s16(
            vqmovn_s32(codes[channel][0]), vqmovn_s32(codes[channel][1])));
        output.val[3] = vdup_n_u8(255);
        vst4_u8(rgba.data() + (static_cast<std::size_t>(y) * width + x) * 4, output);
      }
#endif
      for (; x < width; ++x) {
        const auto index = static_cast<std::size_t>(y) * width + x;
        const int luma = planes[index];
        const int u = (topU[x] * (4 - wy) + bottomU[x] * wy + 2) / 4;
        const int v = (topV[x] * (4 - wy) + bottomV[x] * wy + 2) / 4;
        auto* out = rgba.data() + index * 4;
        if (canvas) {
          // The GPU canvas/texture conversion uses the Skia Rec.601 constants.
          // Scale by 4000 and include the half-byte rounding bias. None of
          // these integer numerators can land on a half-byte boundary.
          const int scaledY = 4656 * luma;
          out[0] = static_cast<std::uint8_t>(std::clamp((scaledY + 6384 * v - 886165) / 4000, 0, 255));
          out[1] = static_cast<std::uint8_t>(std::clamp((scaledY - 1564 * u - 3252 * v + 541835) / 4000, 0, 255));
          out[2] = static_cast<std::uint8_t>(std::clamp((scaledY + 8072 * u - 1101385) / 4000, 0, 255));
        } else {
          for (int channel = 0; channel < 3; ++channel) {
            // Keep float32 intermediate rounding on every target.
            float value = products[channel][0][luma];
            value = value + products[channel][1][u];
            value = value + products[channel][2][v];
            value = value + matrix[channel][3];
            value = value * 255.0F;
            out[channel] = byte(value);
          }
        }
        out[3] = 255;
      }
    }
  }
};

}  // namespace pmjs
