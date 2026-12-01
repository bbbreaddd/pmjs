#include "core/sha256.hpp"
#include <algorithm>
#include <iostream>
#include <stdexcept>
#include <string>
#include <string_view>

std::string hex(const std::array<std::uint8_t, 32>& bytes) {
  constexpr char digits[] = "0123456789abcdef";
  std::string result;
  for (const auto byte : bytes) { result += digits[byte >> 4]; result += digits[byte & 15]; }
  return result;
}
void check(std::string_view input, std::string_view expected) {
  const std::span bytes(reinterpret_cast<const std::uint8_t*>(input.data()), input.size());
  if (hex(pmjs::sha256(bytes)) != expected) throw std::runtime_error("SHA-256 digest mismatch");
  for (const std::size_t size : {1U, 7U, 55U, 56U, 63U, 64U, 65U, 8191U}) {
    pmjs::Sha256 digest;
    digest.update({});
    for (std::size_t i = 0; i < bytes.size(); i += size) {
      digest.update(bytes.subspan(i, std::min(size, bytes.size() - i)));
      digest.update({});
    }
    if (hex(digest.finish()) != expected) throw std::runtime_error("SHA-256 incremental digest mismatch");
  }
}
int main() {
  check("", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  check("abc", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  check("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq", "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1");
  check(std::string(1000000, 'a'), "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0");
  std::cout << "SHA-256 vectors and incremental boundaries passed\n";
}
