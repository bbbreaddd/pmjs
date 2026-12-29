#include "graphics/rgba.hpp"

#include <algorithm>
#include <array>
#include <cstdint>
#include <iostream>
#include <stdexcept>
#include <vector>

int main() try {
  constexpr std::size_t pixels = 65536 + 33;
  std::vector<std::uint8_t> source(3 + pixels * 4, 0x5a);
  for (std::size_t i = 0; i < pixels; ++i) {
    const auto alpha = (i / 256) % 256, color = i % 256;
    source[3 + i * 4] = color;
    source[4 + i * 4] = 255 - color;
    source[5 + i * 4] = (color * 17 + alpha * 3) % 256;
    source[6 + i * 4] = alpha;
  }
  const auto original = source;
  const auto verify = [&](std::size_t first, std::size_t count) {
    std::vector<std::uint8_t> destination(1 + count * 4 + 3, 0xcc);
    const auto* input = source.data() + 3 + first * 4;
    pmjs::copyPremultipliedRgba(input, destination.data() + 1, count);
    for (std::size_t pixel = 0; pixel < count; ++pixel) {
      const auto alpha = input[pixel * 4 + 3];
      for (std::size_t channel = 0; channel < 4; ++channel) {
        const auto expected = channel == 3 ? alpha :
          (input[pixel * 4 + channel] * alpha + 127) / 255;
        if (destination[1 + pixel * 4 + channel] != expected)
          throw std::runtime_error("RGBA premultiplication differs from rounded reference");
      }
    }
    if (destination.front() != 0xcc ||
        !std::all_of(destination.end() - 3, destination.end(), [](auto value) { return value == 0xcc; }) ||
        source != original) throw std::runtime_error("RGBA copy crossed its buffer or modified its source");
    auto inPlace = source;
    auto* start = inPlace.data() + 3 + first * 4;
    pmjs::copyPremultipliedRgba(start, start, count);
    if (!std::equal(destination.begin() + 1, destination.end() - 3, start) ||
        !std::equal(inPlace.data(), start, source.data()) ||
        !std::equal(start + count * 4, inPlace.data() + inPlace.size(), input + count * 4))
      throw std::runtime_error("In-place premultiplication differed or crossed its bounds");
  };
  verify(0, 65536);
  verify(0, 65535);
  for (const auto count : std::array<std::size_t, 10>{0, 1, 2, 7, 15, 16, 17, 31, 32, 33})
    verify(12345, count);
  std::cout << "RGBA copy/premultiplication vectors passed\n";
  return 0;
} catch (const std::exception& error) {
  std::cerr << error.what() << '\n';
  return 1;
}
