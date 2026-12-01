#include "media/video_color.hpp"

#include <array>
#include <cstdint>
#include <iostream>

#if defined(__GNUC__) && !defined(__clang__)
__attribute__((optimize("fp-contract=off")))
#endif
std::array<std::uint8_t, 4> referenceColor(int y, int u, int v, bool canvas) {
#if defined(__clang__)
#pragma clang fp contract(off)
#endif
  const auto byte = [](double value) {
    return static_cast<std::uint8_t>(std::clamp(static_cast<int>(value + 0.5), 0, 255));
  };
  if (canvas) return {byte(1.164 * y + 1.596 * v - 0.87075 * 255),
    byte(1.164 * y - 0.391 * u - 0.813 * v + 0.52925 * 255),
    byte(1.164 * y + 2.018 * u - 1.08175 * 255), 255};
  constexpr float matrix[3][4] = {
    {1.1643835306167603F, -1.5562882533797233e-08F, 1.5960266590118408F, -0.8710727095603943F},
    {1.1643836498260498F, -0.39176228642463684F, -0.8129676580429077F, 0.529305636882782F},
    {1.1643835306167603F, 2.0172319412231445F, 1.2258721153739498e-08F, -1.081675410270691F}
  };
  const float fy = static_cast<float>(y) / 255.0F;
  const float fu = static_cast<float>(u) / 255.0F;
  const float fv = static_cast<float>(v) / 255.0F;
  std::array<std::uint8_t, 4> result{0, 0, 0, 255};
  for (int channel = 0; channel < 3; ++channel) {
    float value = fy * matrix[channel][0];
    value = value + fu * matrix[channel][1];
    value = value + fv * matrix[channel][2];
    value = value + matrix[channel][3];
    value = value * 255.0F;
    result[channel] = byte(value);
  }
  return result;
}

bool allColors() {
  pmjs::VideoYuv420 frame;
  frame.width = 256; frame.height = 2;
  frame.planes.resize(768);
  for (int x = 0; x < 512; ++x) frame.planes[x] = static_cast<std::uint8_t>(x);
  std::vector<std::uint8_t> rgba;
  for (int u = 0; u < 256; ++u) for (int v = 0; v < 256; ++v) {
    std::fill_n(frame.planes.data() + 512, 128, u);
    std::fill_n(frame.planes.data() + 640, 128, v);
    for (bool canvas : {false, true}) {
      frame.convert(rgba, canvas);
      for (int y = 0; y < 256; ++y) {
        const auto expected = referenceColor(y, u, v, canvas);
        for (int channel = 0; channel < 4; ++channel) {
          if (rgba[y * 4 + channel] != expected[channel]) {
            std::cerr << "video color mismatch y=" << y << " u=" << u << " v=" << v
              << " channel=" << channel << " canvas=" << canvas << '\n';
            return false;
          }
        }
      }
    }
  }
  return true;
}

int main() {
  const std::array<std::array<int, 2>, 7> sizes{{{1, 1}, {2, 2}, {7, 5}, {64, 33}, {640, 480}, {1, 9}, {9, 1}}};
  // Scalar Rec.601 reference outputs, including per-axis chroma rounding.
  const std::array<std::array<std::uint64_t, 2>, 7> expected{{
    {549578233166823072ULL, 549578233166823072ULL},
    {2241029341319229937ULL, 2241029341319229937ULL},
    {10231786645609863056ULL, 15085558196532142704ULL},
    {580058609320180928ULL, 12725006136725203781ULL},
    {11477640712264574989ULL, 1243290021509014669ULL},
    {1209435979362453842ULL, 1209435979362453842ULL},
    {1209435979362453842ULL, 1209435979362453842ULL}
  }};
  for (std::size_t index = 0; index < sizes.size(); ++index) {
    const auto& size = sizes[index];
    pmjs::VideoYuv420 frame;
    frame.width = size[0]; frame.height = size[1];
    frame.planes.resize(frame.width * frame.height +
      2 * ((frame.width + 1) / 2) * ((frame.height + 1) / 2));
    std::uint32_t state = 0x12345678;
    for (auto& byte : frame.planes) {
      state = state * 1664525U + 1013904223U;
      byte = static_cast<std::uint8_t>(state >> 24);
    }
    for (bool canvas : {false, true}) {
      std::vector<std::uint8_t> rgba;
      frame.convert(rgba, canvas);
      std::uint64_t hash = 14695981039346656037ULL;
      for (auto byte : rgba) { hash ^= byte; hash *= 1099511628211ULL; }
      if (hash != expected[index][canvas ? 1 : 0]) {
        std::cerr << "video conversion changed at " << frame.width << 'x' << frame.height
          << " canvas=" << canvas << '\n';
        return 1;
      }
    }
  }
  for (const int width : {8, 9, 15, 16, 17, 18, 19, 31, 32, 33, 34, 35}) {
    pmjs::VideoYuv420 frame;
    frame.width = width; frame.height = 5;
    const int cw = (width + 1) / 2, ch = 3;
    frame.planes.resize(width * 5 + 2 * cw * ch);
    std::uint32_t state = 0xdeadbeef;
    for (auto& code : frame.planes) {
      state = state * 1664525U + 1013904223U;
      code = static_cast<std::uint8_t>(state >> 24);
    }
    for (bool canvas : {false, true}) {
      std::vector<std::uint8_t> rgba;
      frame.convert(rgba, canvas);
      for (int y = 0; y < 5; ++y) for (int x = 0; x < width; ++x) {
        const int x0 = x / 2 - (x % 2 == 0), wx = x % 2 == 0 ? 3 : 1;
        const int y0 = y / 2 - (y % 2 == 0), wy = y % 2 == 0 ? 3 : 1;
        const auto chroma = [&](int plane) {
          const auto at = [&](int row, int column) {
            return frame.planes[width * 5 + plane * cw * ch +
              std::clamp(row, 0, ch - 1) * cw + std::clamp(column, 0, cw - 1)];
          };
          const int top = (at(y0, x0) * (4 - wx) + at(y0, x0 + 1) * wx + 2) / 4;
          const int bottom = (at(y0 + 1, x0) * (4 - wx) + at(y0 + 1, x0 + 1) * wx + 2) / 4;
          return (top * (4 - wy) + bottom * wy + 2) / 4;
        };
        const auto expected = referenceColor(frame.planes[y * width + x], chroma(0), chroma(1), canvas);
        for (int channel = 0; channel < 4; ++channel) {
          if (rgba[(y * width + x) * 4 + channel] != expected[channel]) {
            std::cerr << "video row tail changed at width=" << width << " x=" << x << " y=" << y << '\n';
            return 1;
          }
        }
      }
    }
  }
  return allColors() ? 0 : 1;
}
