#include "rgba.hpp"

#if defined(__aarch64__)
#include <arm_neon.h>
#endif

namespace pmjs {
void copyPremultipliedRgba(const std::uint8_t* source, std::uint8_t* destination,
                           std::size_t pixels) {
#if defined(__aarch64__)
  const auto rounding = vdupq_n_u16(128);
  while (pixels >= 16) {
    auto channels = vld4q_u8(source);
    const auto lowAlpha = vget_low_u8(channels.val[3]);
    const auto highAlpha = vget_high_u8(channels.val[3]);
    for (int channel = 0; channel < 3; ++channel) {
      auto low = vaddq_u16(vmull_u8(vget_low_u8(channels.val[channel]), lowAlpha), rounding);
      auto high = vaddq_u16(vmull_u8(vget_high_u8(channels.val[channel]), highAlpha), rounding);
      // Rounded division by 255, exactly matching (component * alpha + 127) / 255.
      low = vsraq_n_u16(low, low, 8);
      high = vsraq_n_u16(high, high, 8);
      channels.val[channel] = vcombine_u8(vshrn_n_u16(low, 8), vshrn_n_u16(high, 8));
    }
    vst4q_u8(destination, channels);
    source += 64;
    destination += 64;
    pixels -= 16;
  }
#endif
  for (std::size_t pixel = 0; pixel < pixels; ++pixel) {
    const auto offset = pixel * 4;
    const auto alpha = source[offset + 3];
    for (std::size_t channel = 0; channel < 3; ++channel)
      destination[offset + channel] = static_cast<std::uint8_t>(
        (source[offset + channel] * alpha + 127) / 255);
    destination[offset + 3] = alpha;
  }
}
}
