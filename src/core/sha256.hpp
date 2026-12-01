#pragma once
#include <array>
#include <cstddef>
#include <cstdint>
#include <span>

struct AVSHA;
namespace pmjs {
class Sha256 {
public:
  Sha256();
  ~Sha256();
  Sha256(const Sha256&) = delete;
  Sha256& operator=(const Sha256&) = delete;
  void update(std::span<const std::uint8_t> bytes);
  std::array<std::uint8_t, 32> finish();
private:
  AVSHA* fallback_ = nullptr;
  std::array<std::uint32_t, 8> state_{
    0x6a09e667U, 0xbb67ae85U, 0x3c6ef372U, 0xa54ff53aU,
    0x510e527fU, 0x9b05688cU, 0x1f83d9abU, 0x5be0cd19U};
  std::array<std::uint8_t, 64> pending_{};
  std::size_t pendingSize_ = 0;
  std::uint64_t size_ = 0;
};
std::array<std::uint8_t, 32> sha256(std::span<const std::uint8_t> bytes);
}
