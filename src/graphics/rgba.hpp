#pragma once

#include <cstddef>
#include <cstdint>

namespace pmjs {
void copyPremultipliedRgba(const std::uint8_t* source, std::uint8_t* destination,
                           std::size_t pixels);
}
