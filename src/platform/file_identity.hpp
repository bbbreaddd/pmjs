#pragma once

#include <cstdint>
#include <filesystem>
#include <span>
#include <string>
#include <sys/stat.h>

namespace pmjs {
std::string fileIdentity(const std::filesystem::path& canonicalPath, const struct stat& info);
bool coarseFileTime(const struct stat& info);
std::string fileIdentity(const std::filesystem::path& path, bool* coarse = nullptr);
bool validContentHash(const std::string& hash);
bool canVerifyContent(const std::string& expected, const std::string& actual);
bool contentDigestMatches(std::span<const std::uint8_t, 32> digest, const std::string& expected);
bool contentHashMatches(std::span<const std::uint8_t> bytes, const std::string& expected);
bool fileRangeMatches(int fd, off_t offset, off_t length, const std::string& expectedHash);
// Hash the opened object and reject path replacement or mutation during verification.
bool fileContentMatches(const std::filesystem::path& path, const std::string& identity,
                        const std::string& expectedHash, std::uint64_t* verifiedBytes = nullptr);
}
