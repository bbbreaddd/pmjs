#include "sha256.hpp"
#include <algorithm>
#include <bit>
#include <cstring>
#include <new>
#if defined(__aarch64__) && defined(__linux__)
#include <arm_neon.h>
#include <asm/hwcap.h>
#include <sys/auxv.h>
#endif
extern "C" {
#include <libavutil/sha.h>
#include <libavutil/mem.h>
}
namespace pmjs {
namespace {
#if defined(__aarch64__) && defined(__linux__)
__attribute__((target("+sha2")))
void sha256BlockArm64(uint32x4_t& state0, uint32x4_t& state1, const std::uint8_t* block) {
  static constexpr std::uint32_t kRoundConstants[64] = {
    0x428a2f98U, 0x71374491U, 0xb5c0fbcfU, 0xe9b5dba5U,
    0x3956c25bU, 0x59f111f1U, 0x923f82a4U, 0xab1c5ed5U,
    0xd807aa98U, 0x12835b01U, 0x243185beU, 0x550c7dc3U,
    0x72be5d74U, 0x80deb1feU, 0x9bdc06a7U, 0xc19bf174U,
    0xe49b69c1U, 0xefbe4786U, 0x0fc19dc6U, 0x240ca1ccU,
    0x2de92c6fU, 0x4a7484aaU, 0x5cb0a9dcU, 0x76f988daU,
    0x983e5152U, 0xa831c66dU, 0xb00327c8U, 0xbf597fc7U,
    0xc6e00bf3U, 0xd5a79147U, 0x06ca6351U, 0x14292967U,
    0x27b70a85U, 0x2e1b2138U, 0x4d2c6dfcU, 0x53380d13U,
    0x650a7354U, 0x766a0abbU, 0x81c2c92eU, 0x92722c85U,
    0xa2bfe8a1U, 0xa81a664bU, 0xc24b8b70U, 0xc76c51a3U,
    0xd192e819U, 0xd6990624U, 0xf40e3585U, 0x106aa070U,
    0x19a4c116U, 0x1e376c08U, 0x2748774cU, 0x34b0bcb5U,
    0x391c0cb3U, 0x4ed8aa4aU, 0x5b9cca4fU, 0x682e6ff3U,
    0x748f82eeU, 0x78a5636fU, 0x84c87814U, 0x8cc70208U,
    0x90befffaU, 0xa4506cebU, 0xbef9a3f7U, 0xc67178f2U
  };
  auto loadWord = [](const std::uint8_t* ptr) {
    const auto raw = vld1q_u8(ptr);
    if constexpr (std::endian::native == std::endian::little) {
      return vreinterpretq_u32_u8(vrev32q_u8(raw));
    }
    return vreinterpretq_u32_u8(raw);
  };
  uint32x4_t w0 = loadWord(block);
  uint32x4_t w1 = loadWord(block + 16);
  uint32x4_t w2 = loadWord(block + 32);
  uint32x4_t w3 = loadWord(block + 48);
  uint32x4_t abef = state0;
  uint32x4_t cdgh = state1;
  for (int round = 0; round < 48; round += 16) {
    {
      const auto tmp = vaddq_u32(w0, vld1q_u32(kRoundConstants + round));
      const auto saved = abef;
      abef = vsha256hq_u32(abef, cdgh, tmp);
      cdgh = vsha256h2q_u32(cdgh, saved, tmp);
    }
    w0 = vsha256su1q_u32(vsha256su0q_u32(w0, w1), w2, w3);
    {
      const auto tmp = vaddq_u32(w1, vld1q_u32(kRoundConstants + round + 4));
      const auto saved = abef;
      abef = vsha256hq_u32(abef, cdgh, tmp);
      cdgh = vsha256h2q_u32(cdgh, saved, tmp);
    }
    w1 = vsha256su1q_u32(vsha256su0q_u32(w1, w2), w3, w0);
    {
      const auto tmp = vaddq_u32(w2, vld1q_u32(kRoundConstants + round + 8));
      const auto saved = abef;
      abef = vsha256hq_u32(abef, cdgh, tmp);
      cdgh = vsha256h2q_u32(cdgh, saved, tmp);
    }
    w2 = vsha256su1q_u32(vsha256su0q_u32(w2, w3), w0, w1);
    {
      const auto tmp = vaddq_u32(w3, vld1q_u32(kRoundConstants + round + 12));
      const auto saved = abef;
      abef = vsha256hq_u32(abef, cdgh, tmp);
      cdgh = vsha256h2q_u32(cdgh, saved, tmp);
    }
    w3 = vsha256su1q_u32(vsha256su0q_u32(w3, w0), w1, w2);
  }
  for (int i = 0; i < 4; ++i) {
    const auto msg = i == 0 ? w0 : i == 1 ? w1 : i == 2 ? w2 : w3;
    const auto tmp = vaddq_u32(msg, vld1q_u32(kRoundConstants + 48 + i * 4));
    const auto saved = abef;
    abef = vsha256hq_u32(abef, cdgh, tmp);
    cdgh = vsha256h2q_u32(cdgh, saved, tmp);
  }
  state0 = vaddq_u32(state0, abef);
  state1 = vaddq_u32(state1, cdgh);
}

__attribute__((target("+sha2")))
void blocksArm64(std::array<std::uint32_t, 8>& state, std::span<const std::uint8_t> bytes) {
  auto state0 = vld1q_u32(state.data());
  auto state1 = vld1q_u32(state.data() + 4);
  for (std::size_t i = 0; i < bytes.size(); i += 64)
    sha256BlockArm64(state0, state1, bytes.data() + i);
  vst1q_u32(state.data(), state0);
  vst1q_u32(state.data() + 4, state1);
}
#endif
}

Sha256::Sha256() {
#if defined(__aarch64__) && defined(__linux__)
  static const bool accelerated = (::getauxval(AT_HWCAP) & HWCAP_SHA2) != 0;
  if (accelerated) return;
#endif
  fallback_ = av_sha_alloc();
  if (!fallback_) throw std::bad_alloc();
  av_sha_init(fallback_, 256);
}
Sha256::~Sha256() { av_free(fallback_); }

void Sha256::update(std::span<const std::uint8_t> bytes) {
  if (fallback_) { av_sha_update(fallback_, bytes.data(), bytes.size()); return; }
#if defined(__aarch64__) && defined(__linux__)
  size_ += bytes.size();
  if (pendingSize_) {
    const auto count = std::min(bytes.size(), pending_.size() - pendingSize_);
    if (count) std::memcpy(pending_.data() + pendingSize_, bytes.data(), count);
    pendingSize_ += count;
    bytes = bytes.subspan(count);
    if (pendingSize_ != pending_.size()) return;
    blocksArm64(state_, pending_);
    pendingSize_ = 0;
  }
  const auto full = bytes.size() / 64 * 64;
  blocksArm64(state_, bytes.first(full));
  bytes = bytes.subspan(full);
  if (!bytes.empty()) std::memcpy(pending_.data(), bytes.data(), bytes.size());
  pendingSize_ = bytes.size();
#endif
}

std::array<std::uint8_t, 32> Sha256::finish() {
  std::array<std::uint8_t, 32> result{};
  if (fallback_) { av_sha_final(fallback_, result.data()); return result; }
#if defined(__aarch64__) && defined(__linux__)
  std::array<std::uint8_t, 128> tail{};
  std::memcpy(tail.data(), pending_.data(), pendingSize_);
  tail[pendingSize_] = 0x80;
  const std::size_t count = pendingSize_ >= 56 ? 128 : 64;
  const auto bits = size_ * 8;
  for (int i = 0; i < 8; ++i) tail[count - 8 + i] = static_cast<std::uint8_t>(bits >> ((7 - i) * 8));
  blocksArm64(state_, std::span(tail).first(count));
  for (std::size_t i = 0; i < state_.size(); ++i)
    for (int j = 0; j < 4; ++j) result[i * 4 + j] = static_cast<std::uint8_t>(state_[i] >> ((3 - j) * 8));
#endif
  return result;
}
std::array<std::uint8_t, 32> sha256(std::span<const std::uint8_t> bytes) {
  Sha256 digest;
  digest.update(bytes);
  return digest.finish();
}
}
