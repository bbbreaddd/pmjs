#include "core/log.hpp"
#include "core/sha256.hpp"
#include "resources.hpp"
#include "astc_texture.hpp"
#include "rgba.hpp"
#include <SDL_video.h>
#include "assets/prepared_page.hpp"
#include "assets/texture_artifact.hpp"
#include "platform/file_identity.hpp"
#include "core/checked_bounds.hpp"
#include "assets/png_recovery.hpp"
#include "assets/png_color.hpp"
#include "assets/psd_decoder.hpp"

#include <algorithm>
#include <bit>
#include <array>
#include <chrono>
#include <charconv>
#include <cstdio>
#include <cstring>
#include <cmath>
#include <cstdlib>
#include <cerrno>
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>
#include <setjmp.h>
#include <vector>
#include <stdexcept>
#include <new>
#include <mutex>
#include <sstream>
extern "C" {
#include <libavutil/mem.h>
}

#include <GLES3/gl3.h>
#include <GLES2/gl2ext.h>
#include <jpeglib.h>
#include <webp/decode.h>
#include <png.h>
#include <lz4.h>

namespace pmjs {

ImageEncryptionKey imageEncryptionKey(const std::string& hex) {
  if (hex.size() != 32) throw std::runtime_error("invalid image encryption key");
  ImageEncryptionKey result{};
  for (std::size_t i = 0; i < result.size(); ++i) {
    unsigned value = 0;
    const auto* at = hex.data() + i * 2;
    const auto parsed = std::from_chars(at, at + 2, value, 16);
    if (parsed.ec != std::errc{} || parsed.ptr != at + 2)
      throw std::runtime_error("invalid image encryption key");
    result[i] = static_cast<std::uint8_t>(value);
  }
  return result;
}

namespace {
constexpr std::uint16_t retainedCpuIdleFrames = 3600;
constexpr std::uint32_t indexMask = 0xffffU;
constexpr std::uint16_t generationMask = 0x7fffU;
constexpr std::size_t preparedPageCacheBudget = ImageStore::defaultPreparedPageCacheBudget;

bool allZeroRgba(const void* pixels, int width, int height, int rowPixels) {
  const auto* bytes = static_cast<const std::uint8_t*>(pixels);
  const auto rowBytes = static_cast<std::size_t>(width) * 4U;
  const auto stride = static_cast<std::size_t>(rowPixels) * 4U;
  for (int row = 0; row < height; ++row) {
    const auto* begin = bytes + static_cast<std::size_t>(row) * stride;
    if (std::any_of(begin, begin + rowBytes,
                   [](std::uint8_t value) { return value != 0; })) return false;
  }
  return true;
}


bool validBlockGrid(const PreparedImageDescriptor& descriptor) {
  if (!descriptor.blockGrid) return true;
  const auto [block, frameWidth, frameHeight] = *descriptor.blockGrid;
  if (block != 64 || frameWidth <= 0 || frameHeight <= 0 || descriptor.uniform ||
      descriptor.width % frameWidth || descriptor.height % frameHeight) return false;
  const auto references = static_cast<std::uint64_t>((frameWidth+block-1)/block) *
    ((frameHeight+block-1)/block) * (descriptor.width/frameWidth) * (descriptor.height/frameHeight);
  if (references > 65536) return false;
  for (const auto& cell : descriptor.cells) {
    const auto& r = cell.rect;
    const int x = r[0] % frameWidth, y = r[1] % frameHeight;
    if (x % block || y % block || x+r[2] > frameWidth || y+r[3] > frameHeight ||
        ((x+r[2]) % block && x+r[2] != frameWidth) ||
        ((y+r[3]) % block && y+r[3] != frameHeight)) return false;
    if (!cell.crop[2] && !cell.crop[3]) continue;
    if (r[2] != std::min(block, frameWidth-x) || r[3] != std::min(block, frameHeight-y) ||
        cell.crop != std::array<int, 4>{0, 0, r[2], r[3]}) return false;
  }
  return true;
}

ImageChannelStorage grayscaleStorage(int channels) {
  if (channels == 1) return {1, {0, 1, 2, 3}, {0, 0, 0, 5}};
  if (channels == 2) return {2, {0, 3, 1, 2}, {0, 0, 0, 1}};
  return {};
}

struct UnpackState {
  static constexpr std::array<GLenum, 4> names{GL_UNPACK_ALIGNMENT, GL_UNPACK_ROW_LENGTH,
    GL_UNPACK_SKIP_ROWS, GL_UNPACK_SKIP_PIXELS};
  std::array<GLint, names.size()> values{};
  GLint binding = 0, buffer = 0;
  UnpackState() {
    glGetIntegerv(GL_TEXTURE_BINDING_2D, &binding);
    glGetIntegerv(GL_PIXEL_UNPACK_BUFFER_BINDING, &buffer);
    for (std::size_t i = 0; i < names.size(); ++i) glGetIntegerv(names[i], &values[i]);
    glBindBuffer(GL_PIXEL_UNPACK_BUFFER, 0);
    for (std::size_t i = 0; i < names.size(); ++i) glPixelStorei(names[i], i == 0 ? 1 : 0);
  }
  ~UnpackState() {
    glBindTexture(GL_TEXTURE_2D, binding);
    glBindBuffer(GL_PIXEL_UNPACK_BUFFER, buffer);
    for (std::size_t i = 0; i < names.size(); ++i) glPixelStorei(names[i], values[i]);
  }
};

#ifndef GL_BGRA_EXT
#define GL_BGRA_EXT 0x80E1
#endif

std::uint32_t uploadTexture(int width, int height, const void* rgba, ImageChannelStorage storage,
                            std::uint32_t texture = 0, bool packed = false, bool bgra = false) {
  const int channels = storage.channels;
  // SDL owns the GL context. Some firmware SDL builds make it current through an EGL
  // provider other than the libEGL this addon links, so its EGL cannot see the context
  // even though its GLES entry points can. Ask SDL instead of the linked EGL.
  if (SDL_GL_GetCurrentContext() == nullptr) return 0;
  for (int attempt = 0; ; ++attempt) {
    const auto error = glGetError();
    if (error == GL_NO_ERROR) break;
    if (error == GL_CONTEXT_LOST_KHR || attempt == 15) return 0;
  }
  std::vector<std::uint8_t> compact;
  const auto* bytes = static_cast<const std::uint8_t*>(rgba);
  const auto count = static_cast<std::size_t>(width) * height;
  if (channels != 4 && rgba && !packed) {
    compact.resize(count * channels);
    bool exact = true;
    for (std::size_t i = 0; i < count; ++i) {
      std::array<std::uint8_t, 6> components{0, 0, 0, 0, 0, 255};
      for (int c = 0; c < channels; ++c)
        components[c] = compact[i * channels + c] = bytes[i * 4 + storage.source[c]];
      for (int c = 0; c < 4; ++c)
        exact &= components[storage.swizzle[c]] == bytes[i * 4 + c];
    }
    if (!exact) { if (texture) glDeleteTextures(1, &texture); return 0; }
    bytes = compact.data();
  }
  if (!texture) glGenTextures(1, &texture);
  try {
    glBindTexture(GL_TEXTURE_2D, texture);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
    if (channels != 4) {
      constexpr std::array<GLenum, 4> parameters{GL_TEXTURE_SWIZZLE_R, GL_TEXTURE_SWIZZLE_G,
        GL_TEXTURE_SWIZZLE_B, GL_TEXTURE_SWIZZLE_A};
      constexpr std::array<GLint, 6> components{GL_RED, GL_GREEN, GL_BLUE, GL_ALPHA, GL_ZERO, GL_ONE};
      for (std::size_t c = 0; c < parameters.size(); ++c)
        glTexParameteri(GL_TEXTURE_2D, parameters[c], components[storage.swizzle[c]]);
    }
    glPixelStorei(GL_UNPACK_ALIGNMENT, 1);
    const auto format = channels == 1 ? GL_RED : channels == 2 ? GL_RG : (bgra ? static_cast<GLenum>(GL_BGRA_EXT) : GL_RGBA);
    const auto internalFormat = channels == 1 ? GL_R8 : channels == 2 ? GL_RG8 : (bgra ? static_cast<GLenum>(GL_BGRA_EXT) : GL_RGBA);
    glTexImage2D(GL_TEXTURE_2D, 0, internalFormat, width, height, 0, format, GL_UNSIGNED_BYTE, bytes);
    if (!texture || glGetError() != GL_NO_ERROR) {
      if (texture) glDeleteTextures(1, &texture);
      return 0;
    }
  } catch (...) {
    if (texture) glDeleteTextures(1, &texture);
    throw;
  }

  return texture;
}

std::optional<ImagePixels> decodePngFromMemory(const void *data, std::size_t size,
                                               std::size_t maxDecodedBytes = 128U * 1024U * 1024U,
                                               std::string* errorOut = nullptr) {
  if (!data || size < 8)
    return std::nullopt;
  struct Input {
    const unsigned char *data;
    size_t size, offset;
  };
  struct State {
    png_structp png = nullptr;
    png_infop info = nullptr;
    char error[128] = {};
    ~State() { if (png) png_destroy_read_struct(&png, info ? &info : nullptr, nullptr); }
    Input input;
    ImageColorTransform transform;
    ImagePixels result;
    std::vector<png_bytep> rows;
  };
  const auto state = std::make_unique<State>();
  auto& png = state->png;
  auto& info = state->info;
  auto onPngError = [](png_structp reader, png_const_charp message) {
    if (auto* buffer = static_cast<char*>(png_get_error_ptr(reader))) {
      std::snprintf(buffer, 128, "%s", message ? message : "libpng error");
    }
    png_longjmp(reader, 1);
  };
  auto onPngWarning = [](png_structp, png_const_charp) {};
  png = png_create_read_struct(PNG_LIBPNG_VER_STRING, state->error, onPngError, onPngWarning);
  info = png ? png_create_info_struct(png) : nullptr;
  if (!info) return std::nullopt;
  state->input = {static_cast<const unsigned char *>(data), size, 0};
  auto &transform = state->transform;
  auto &result = state->result;
  auto &rows = state->rows;
  if (setjmp(png_jmpbuf(png))) {
    if (errorOut && state->error[0]) *errorOut = state->error;
    return std::nullopt;
  }
  png_set_chunk_malloc_max(png, 1024U * 1024U);
  png_set_read_fn(png, &state->input, [](png_structp reader, png_bytep output, png_size_t length) {
    auto &in = *static_cast<Input *>(png_get_io_ptr(reader));
    if (length > in.size - in.offset)
      png_error(reader, "truncated PNG");
    std::memcpy(output, in.data + in.offset, length);
    in.offset += length;
  });
  png_read_info(png, info);
  const auto extent = checkedImageExtent(png_get_image_width(png, info), png_get_image_height(png, info),
                                         16384, maxDecodedBytes);
  if (!extent) {
    return std::nullopt;
  }
  configurePng(png, info, transform);
  png_set_interlace_handling(png);
  png_read_update_info(png, info);
  result.width = extent->width;
  result.height = extent->height;
  result.rgba.resize(extent->rgbaBytes);
  rows.resize(result.height);
  for (int y = 0; y < result.height; ++y)
    rows[y] = result.rgba.data() + size_t(y) * result.width * 4;
  png_read_image(png, rows.data());
  png_read_end(png, info);
  // Premultiplied WebGL uploads use the tagged PNG's encoded colors.
  if (transform.value) result.encodedRgba = result.rgba;
  transform.apply(result.rgba.data(), result.width * result.height);
  if (result.encodedRgba == result.rgba) result.encodedRgba.clear();
  return std::move(result);
}

struct JpegError {
  jpeg_error_mgr base;
  jmp_buf recovery;
};

void recoverJpegError(j_common_ptr decoder) {
  auto* error = reinterpret_cast<JpegError*>(decoder->err);
  longjmp(error->recovery, 1);
}

std::optional<ImagePixels> decodeJpegFromMemory(const void* data, std::size_t size,
    std::size_t maxDecodedBytes = 128U*1024U*1024U) {
  if (!data || size < 4) return std::nullopt;
  jpeg_decompress_struct decoder{};
  JpegError error{};
  decoder.err = jpeg_std_error(&error.base);
  error.base.error_exit = recoverJpegError;
  struct State {
    ImageColorTransform colorTransform;
    std::vector<unsigned char> profile;
    std::vector<unsigned char> raw;
  };
  const auto state = std::make_unique<State>();
  auto& colorTransform = state->colorTransform;
  auto& profile = state->profile;
  auto& raw = state->raw;
  if (setjmp(error.recovery)) {
    jpeg_destroy_decompress(&decoder);
    return std::nullopt;
  }
  jpeg_create_decompress(&decoder);
  jpeg_save_markers(&decoder, JPEG_APP0 + 2, 0xffff);
  jpeg_mem_src(&decoder, static_cast<const unsigned char*>(data), size);
  if (jpeg_read_header(&decoder, TRUE) != JPEG_HEADER_OK) {
    jpeg_destroy_decompress(&decoder);
    return std::nullopt;
  }
  const auto extent = checkedImageExtent(
      static_cast<int>(decoder.image_width),
      static_cast<int>(decoder.image_height), 16384, maxDecodedBytes);
  if (!extent) {
    jpeg_destroy_decompress(&decoder);
    return std::nullopt;
  }
  const bool cmyk = decoder.jpeg_color_space == JCS_CMYK || decoder.jpeg_color_space == JCS_YCCK;
  decoder.out_color_space = cmyk ? JCS_CMYK : JCS_RGB;
  jpeg_start_decompress(&decoder);
  const std::size_t width = static_cast<std::size_t>(extent->width);
  const std::size_t channels = cmyk ? 4 : 3;
  const std::size_t rgbBytes = width * extent->height * channels;
  raw.resize(rgbBytes);
  while (decoder.output_scanline < decoder.output_height) {
    JSAMPROW row = raw.data() + decoder.output_scanline * width * channels;
    jpeg_read_scanlines(&decoder, &row, 1);
  }
  if (!cmyk) {
    std::array<jpeg_saved_marker_ptr, 256> parts{};
    unsigned total = 0;
    bool valid = true;
    for (auto *marker = decoder.marker_list; marker; marker = marker->next) {
      if (marker->marker != JPEG_APP0 + 2 || marker->data_length < 14 ||
          std::memcmp(marker->data, "ICC_PROFILE\0", 12))
        continue;
      const unsigned index = marker->data[12], count = marker->data[13];
      if (!count || !index || index > count || (total && total != count) || parts[index]) {
        valid = false;
        break;
      }
      total = count;
      parts[index] = marker;
    }
    for (unsigned part = 1; valid && part <= total; ++part) {
      const auto *marker = parts[part];
      if (!marker || marker->data_length - 14 > 1024U * 1024U - profile.size()) {
        valid = false;
        break;
      }
      profile.insert(profile.end(), marker->data + 14, marker->data + marker->data_length);
    }
    if (valid && !profile.empty())
      colorTransform.icc(profile.data(), profile.size());
  }
  jpeg_finish_decompress(&decoder);
  jpeg_destroy_decompress(&decoder);

  ImagePixels result;
  result.width = extent->width;
  result.height = extent->height;
  result.rgba.resize(extent->rgbaBytes);
  for (std::size_t source = 0, destination = 0; source < rgbBytes; source += channels, destination += 4U) {
    for (size_t channel = 0; channel < 3; ++channel) {
      result.rgba[destination + channel] = cmyk
        ? unsigned(raw[source + channel]) * raw[source + 3] / 255
        : raw[source + channel];
    }
    result.rgba[destination + 3U] = 255;
  }
  colorTransform.apply(result.rgba.data(),result.width*result.height);
  return result;
}

std::optional<ImagePixels> decodeMemory(const void* data, std::size_t size,
    std::size_t maxDecodedBytes = 128U*1024U*1024U, std::string* errorOut = nullptr) {
  if (!data || size < 4) return std::nullopt;
  const auto* bytes = static_cast<const std::uint8_t*>(data);
  if (std::memcmp(bytes, "PML4", 4) == 0) {
    auto pixels = readLz4Page({bytes, size}, maxDecodedBytes);
    if (!pixels) return std::nullopt;
    return ImagePixels{pixels->width, pixels->height, std::move(pixels->rgba)};
  }
  if (size >= 8 && png_sig_cmp(bytes, 0, 8) == 0) {
    if (auto pixels = decodePngFromMemory(data, size, maxDecodedBytes, errorOut)) return pixels;
  }
  if (size >= 3 && bytes[0] == 0xff && bytes[1] == 0xd8 && bytes[2] == 0xff) {
    return decodeJpegFromMemory(data, size, maxDecodedBytes);
  }
  if (size >= 12 && std::memcmp(bytes, "RIFF", 4) == 0 && std::memcmp(bytes + 8, "WEBP", 4) == 0) {
    int width = 0, height = 0;
    if (!WebPGetInfo(bytes, size, &width, &height)) return std::nullopt;
    const auto extent = checkedImageExtent(width, height, 16384, maxDecodedBytes);
    if (!extent) return std::nullopt;
    ImagePixels pixels{width, height, std::vector<uint8_t>(extent->rgbaBytes)};
    if (!WebPDecodeRGBAInto(bytes, size, pixels.rgba.data(), pixels.rgba.size(), width * 4)) return std::nullopt;
    ImageColorTransform transform;
    bool animated = false;
    const unsigned char *profile = nullptr;
    size_t profileSize = 0;
    for (size_t offset = 12; offset + 8 <= size;) {
      const auto *chunk = bytes + offset;
      size_t length =
          size_t(chunk[4]) | size_t(chunk[5]) << 8 | size_t(chunk[6]) << 16 | size_t(chunk[7]) << 24;
      if (length > size - offset - 8)
        break;
      if (!std::memcmp(chunk, "ANIM", 4))
        animated = true;
      if (!std::memcmp(chunk, "ICCP", 4)) {
        profile = chunk + 8;
        profileSize = length;
      }
      offset += 8 + length + (length & 1);
    }
    if (!animated && profile)
      transform.icc(profile, profileSize);
    transform.apply(pixels.rgba.data(), width * height);
    return pixels;
  }
  if (size >= 6 && std::memcmp(bytes, "8BPS\0\1", 6) == 0) return decodePsdFromMemory(data, size, maxDecodedBytes);
  if (auto recovered = recoverPngBytes({bytes, size}, maxDecodedBytes))
    return decodePngFromMemory(recovered->data(), recovered->size(), maxDecodedBytes, errorOut);
  return std::nullopt;
}

std::optional<ImagePixels> readTexturePixelsFromGpu(const ImageInfo& image, ImageChannelStorage storage = {},
    std::optional<std::array<int, 4>> region = std::nullopt) {
  const auto rect = region.value_or(std::array<int, 4>{0, 0, image.width, image.height});
  const auto extent = checkedImageExtent(rect[2], rect[3], 16384);
  if (!extent || rect[0] < 0 || rect[1] < 0 || rect[0] > image.width - rect[2] ||
      rect[1] > image.height - rect[3]) return std::nullopt;
  ImagePixels pixels{rect[2], rect[3],
                     std::vector<std::uint8_t>(extent->rgbaBytes)};
  GLint previousRead = 0, previousBuffer = 0;
  glGetIntegerv(GL_READ_FRAMEBUFFER_BINDING, &previousRead);
  glGetIntegerv(GL_PIXEL_PACK_BUFFER_BINDING, &previousBuffer);
  constexpr std::array<GLenum, 4> parameters = {
    GL_PACK_ALIGNMENT, GL_PACK_ROW_LENGTH, GL_PACK_SKIP_PIXELS, GL_PACK_SKIP_ROWS
  };
  std::array<GLint, 4> previousPack{};
  for (std::size_t index = 0; index < parameters.size(); ++index) {
    glGetIntegerv(parameters[index], &previousPack[index]);
    glPixelStorei(parameters[index], index == 0 ? 1 : 0);
  }
  GLuint framebuffer = 0;
  glGenFramebuffers(1, &framebuffer);
  glBindFramebuffer(GL_READ_FRAMEBUFFER, framebuffer);
  if (framebuffer) {
    glFramebufferTexture2D(GL_READ_FRAMEBUFFER, GL_COLOR_ATTACHMENT0,
                          GL_TEXTURE_2D, image.texture, 0);
  }
  const bool complete = framebuffer != 0 &&
    glCheckFramebufferStatus(GL_READ_FRAMEBUFFER) == GL_FRAMEBUFFER_COMPLETE;
  glBindBuffer(GL_PIXEL_PACK_BUFFER, 0);
  // The uploaded texture remains this owner's snapshot if its source changes.
  // Texture row zero is the decoded first row; no screen-space flip is needed.
  if (complete) {
    while (glGetError() != GL_NO_ERROR) {}
    glReadPixels(rect[0], rect[1], rect[2], rect[3], GL_RGBA,
                 GL_UNSIGNED_BYTE, pixels.rgba.data());
    // Texture swizzles do not apply to framebuffer reads.
    if (storage.channels != 4) for (std::size_t i = 0; i < pixels.rgba.size(); i += 4) {
      const std::array<std::uint8_t, 6> components{pixels.rgba[i], pixels.rgba[i + 1],
        pixels.rgba[i + 2], pixels.rgba[i + 3], 0, 255};
      for (int c = 0; c < 4; ++c) pixels.rgba[i + c] = components[storage.swizzle[c]];
    }
  }
  const bool readSucceeded = complete && glGetError() == GL_NO_ERROR;
  glBindBuffer(GL_PIXEL_PACK_BUFFER, static_cast<GLuint>(previousBuffer));
  glBindFramebuffer(GL_READ_FRAMEBUFFER, static_cast<GLuint>(previousRead));
  glDeleteFramebuffers(1, &framebuffer);
  for (std::size_t index = 0; index < parameters.size(); ++index) {
    glPixelStorei(parameters[index], previousPack[index]);
  }
  return readSucceeded ? std::optional<ImagePixels>(std::move(pixels)) : std::nullopt;
}
}

std::optional<ImagePixels> ImageStore::readTexturePixels(const ImageInfo& image,
    ImageChannelStorage storage, std::optional<std::array<int,4>> region) const {
  if (rendering_) ++renderReadbacks_;
  return readTexturePixelsFromGpu(image, storage, region);
}

ImageFileSource::~ImageFileSource() {
  if (descriptor_ >= 0 && !pack_) close(descriptor_);
}

bool ImageFileSource::canVerifyAgainst(const std::string& expected) const {
  if (!pack_) return canVerifyContent(expected, key_);
  const auto suffix = key_.substr(pack_->key_.size());
  return expected.ends_with(suffix) &&
    canVerifyContent(expected.substr(0, expected.size() - suffix.size()), pack_->key_);
}

bool ImageFileSource::unchanged() const {
  struct stat current{};
  return fstat(descriptor_, &current) == 0 && current.st_size == static_cast<off_t>(fileSize_) &&
    current.st_mtim.tv_sec == modifiedSeconds_ && current.st_mtim.tv_nsec == modifiedNanoseconds_ &&
    (!pack_ || current.st_nlink == 0 ||
      (current.st_ctim.tv_sec == pack_->changedSeconds_ && current.st_ctim.tv_nsec == pack_->changedNanoseconds_));
}

bool ImageFileSource::validEncryptionKey() const {
  if (!encryptionKey_) return true;
  std::array<std::uint8_t, 32> bytes{};
  if (size_ < bytes.size() || pread(descriptor_, bytes.data(), bytes.size(), offset_) !=
      static_cast<ssize_t>(bytes.size())) return false;
  constexpr std::array<std::uint8_t, 16> header{
    0x52, 0x50, 0x47, 0x4d, 0x56, 0, 0, 0, 0, 3, 1, 0, 0, 0, 0, 0};
  constexpr std::array<std::uint8_t, 16> png{
    137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 'I', 'H', 'D', 'R'};
  if (!std::equal(header.begin(), header.end(), bytes.begin())) return false;
  for (std::size_t i = 0; i < png.size(); ++i)
    if ((bytes[16 + i] ^ (*encryptionKey_)[i]) != png[i]) return false;
  return true;
}

namespace {
bool validImageFile(const struct stat& info) {
  return S_ISREG(info.st_mode) && info.st_size > 0 && info.st_size <= 64 * 1024 * 1024;
}
}

// Installation records metadata only. Capture rechecks the opened file before use.
bool ImageStore::identifyImageFile(std::filesystem::path& path, std::string& identity) {
  std::error_code error;
  path = std::filesystem::canonical(path, error);
  struct stat info{};
  if (error || ::stat(path.c_str(), &info) || !validImageFile(info) || ::access(path.c_str(), R_OK)) return false;
  identity = fileIdentity(path, info);
  return true;
}

std::unique_ptr<ImageFileSource> ImageStore::openFile(const std::filesystem::path& path,
    std::optional<ImageEncryptionKey> encryptionKey) {
  std::error_code error;
  const auto resolved = std::filesystem::canonical(path, error);
  if (error) return nullptr;
  std::unique_ptr<ImageFileSource> source(new ImageFileSource());
  source->descriptor_ = open(resolved.c_str(), O_RDONLY | O_CLOEXEC | O_NONBLOCK);
  struct stat info{};
  if (source->descriptor_ < 0 || fstat(source->descriptor_, &info) != 0 ||
      !validImageFile(info)) return nullptr;
  source->path_ = resolved;
  source->size_ = source->fileSize_ = static_cast<std::size_t>(info.st_size);
  source->modifiedSeconds_ = info.st_mtim.tv_sec;
  source->modifiedNanoseconds_ = info.st_mtim.tv_nsec;
  source->changedSeconds_ = info.st_ctim.tv_sec; source->changedNanoseconds_ = info.st_ctim.tv_nsec;
  source->coarseTime_ = coarseFileTime(info);
  source->key_ = fileIdentity(resolved, info);
  source->encryptionKey_ = encryptionKey;
  if (encryptionKey) {
    source->fileIdentity_ = source->key_;
    source->key_ += ":png-view:";
    constexpr char digits[] = "0123456789abcdef";
    for (const auto byte : *encryptionKey) {
      source->key_ += digits[byte >> 4]; source->key_ += digits[byte & 15];
    }
  }
  return source;
}

void ImageStore::installPackedFiles(const std::vector<PackedFile>& files) {
  std::unordered_map<std::string, std::shared_ptr<ImageFileSource>> packs;
  std::unordered_map<std::string, PackedSpan> entries;
  for (const auto& file : files) {
    const auto name = file.path.lexically_normal().string();
    const auto extension = file.path.extension();
    if (!file.path.is_absolute() || (extension != ".pml4" && extension != ".pmtx"))
      throw std::invalid_argument("invalid packed image path");
    const auto packName = file.pack.lexically_normal().string();
    auto& pack = packs[packName];
    if (!pack) {
      pack = openFile(file.pack);
      if (!pack) throw std::runtime_error("cannot open prepared pack");
    }
    if (!file.size || file.offset > pack->size_ || file.size > pack->size_ - file.offset)
      throw std::invalid_argument("packed image range exceeds pack");
    if (!entries.emplace(name, PackedSpan{pack, file.offset, file.size}).second)
      throw std::invalid_argument("duplicate packed image path");
  }
  packedFiles_ = std::move(entries);
  packedPackCount_ = packs.size();
}

std::shared_ptr<ImageFileSource> ImageStore::openPreparedFile(const std::filesystem::path& path) const {
  const auto found = packedFiles_.find(path.lexically_normal().string());
  if (found == packedFiles_.end()) return openFile(path);
  const auto& span = found->second;
  auto source = std::shared_ptr<ImageFileSource>(new ImageFileSource());
  source->pack_ = span.pack; source->descriptor_ = span.pack->descriptor_;
  source->path_ = path.lexically_normal(); source->offset_ = span.offset;
  source->size_ = span.size; source->fileSize_ = span.pack->size_;
  source->coarseTime_ = span.pack->coarseTime_;
  source->modifiedSeconds_ = span.pack->modifiedSeconds_;
  source->modifiedNanoseconds_ = span.pack->modifiedNanoseconds_;
  source->key_ = span.pack->key_ + "\npacked:" + std::to_string(span.offset) + ":" +
    std::to_string(span.size) + ":" + found->first;
  return source;
}

namespace {
std::string preparedDigest(const void* data, std::size_t size, const std::string* expectedHash = nullptr) {
  const auto digest = sha256({static_cast<const std::uint8_t*>(data), size});
  if (expectedHash && !contentDigestMatches(digest, *expectedHash)) return {};
  return std::string(reinterpret_cast<const char*>(digest.data()), digest.size());
}

std::string preparedPageKey(std::span<const std::uint8_t> bytes, int width, int height,
                            const std::string* expectedHash) {
  auto digest = preparedDigest(bytes.data(), bytes.size(), expectedHash);
  if (!digest.empty()) digest += std::to_string(width) + ":" + std::to_string(height);
  return digest;
}
}

struct ImageStore::SharedPreparedPage {
  std::mutex mutex;
  std::weak_ptr<ImagePixels> pixels;
  std::weak_ptr<SparsePalettePage> sparse;
  std::string key;
  std::atomic<std::uint64_t> lastCpuUse{0};
};
struct ImageStore::PreparedPool {
  std::mutex mutex;
  std::unordered_map<std::string, std::weak_ptr<SharedPreparedPage>> pages;
  std::atomic<std::uint64_t> hits{0};
  std::atomic<std::uint64_t> cpuClock{0};
};
struct ImageStore::SharedTexture {
  ImageStore* owner = nullptr;
  std::uint32_t texture = 0;
  std::size_t bytes = 0;
  ImageChannelStorage storage;
  bool mipmapsReady = false;
  std::size_t mipmapBytes = 0;
  ~SharedTexture() {
    if (texture) {
      glDeleteTextures(1, &texture);
      owner->gpuBytes_ -= bytes + mipmapBytes;
      ++owner->textureEpoch_;
    }
  }
};

struct ImageStore::PaletteBacking {
  ImageStore* owner = nullptr;
  std::uint32_t indices = 0, table = 0, premultipliedTable = 0, blocks = 0, residual = 0;
  int height = 0, indexChannels = 2;
  bool premultipliedReady = false;
  std::vector<std::uint8_t> colors;
  MemoryCharge cpuCharge;
  std::size_t bytes = 0;
  ~PaletteBacking() {
    const std::array<GLuint, 5> textures{indices, table, premultipliedTable, blocks, residual};
    glDeleteTextures(textures.size(), textures.data());
    owner->gpuBytes_ -= bytes;
    ++owner->textureEpoch_;
  }
};

struct ImageStore::PreparedSpec {
  struct Page {
    std::filesystem::path path;
    std::string identity, expectedHash;
  };
  PreparedImageDescriptor descriptor;
  std::string sourceIdentity, sourceHash;
  std::filesystem::path texturePath;
  std::string textureHash;
  std::vector<Page> pages;
};

struct ImageStore::PreparedBacking {
  std::shared_ptr<const PreparedSpec> spec;
  std::shared_ptr<std::atomic<std::uint64_t>> pageDecodes;
  std::shared_ptr<PreparedPool> pool;
  struct Page {
    const PreparedSpec::Page* spec = nullptr;
    std::shared_ptr<ImageFileSource> source;
    std::shared_ptr<ImagePixels> pixels;
    std::shared_ptr<SparsePalettePage> sparse;
    bool sparseChecked = false, sparseFormat = false, sparseDisabled = false;
    bool indexedFormat = false;
    std::shared_ptr<SharedPreparedPage> shared;
    std::shared_ptr<SharedTexture> sharedTexture, sharedPremultipliedTexture;
    std::uint32_t texture = 0, premultipliedTexture = 0;
    ImageChannelStorage storage{0};
    std::shared_ptr<PaletteBacking> palette;
    std::vector<std::shared_ptr<PaletteBacking>> retiredPalettes;
    bool paletteChecked = false;
    std::uint64_t lastGpuUse = 0;
    bool verifyHash = false;
    std::shared_ptr<MemoryLedger> cpuMemory;
    MemoryCharge pixelCharge, sparseCharge;
    void setPixels(std::shared_ptr<ImagePixels> value) {
      pixelCharge.set(cpuMemory, value ? value->rgba.data() : nullptr,
                      value ? value->rgba.capacity() : 0);
      pixels = std::move(value);
    }
    void setSparse(std::shared_ptr<SparsePalettePage> value) {
      sparseCharge.set(cpuMemory, value.get(), value ? value->cpuBytes() : 0);
      sparse = std::move(value);
    }
    void publish(const std::shared_ptr<MemoryLedger>& ledger) {
      cpuMemory = ledger;
      setPixels(pixels);
      setSparse(sparse);
    }
  };
  std::shared_ptr<ImageFileSource> textureSource;
  std::shared_ptr<ImageFileSource> originalSource;
  bool textureChecked = false;
  std::vector<Page> pages;
  std::vector<bool> uploadedBands;
  std::vector<ImageHandle> cellImages;
  std::vector<std::size_t> recentCells;
  struct ColorFrame {
    std::optional<std::array<int, 4>> key, candidate;
    std::uint64_t observedFrame = 0;
    unsigned observations = 0;
  };
  std::vector<ColorFrame> colors;
  std::size_t gpuBytes = 0;
  struct BlockTextures {
    std::uint32_t atlas = 0, table = 0;
    int channels = 0;
    std::shared_ptr<SharedTexture> sharedAtlas;
  };
  std::array<BlockTextures, 2> blockTextures{};
  std::uint32_t channelAtlas = 0, channelTable = 0;
  int channelHeight = 0;
  bool channelChecked = false;
  int filteredTileWidth = 0, filteredTileSize = 0;
  std::optional<bool> blockEligible;
  bool blockRealizationFailed = false;

  std::optional<bool> frameGrid;
  bool hasFrameGrid() {
    if (!frameGrid) {
      const auto& descriptor = spec->descriptor;
      frameGrid = descriptor.framePages && !descriptor.blockGrid && !descriptor.pages.empty() &&
        descriptor.cells.size() > 1 && std::all_of(descriptor.cells.begin(), descriptor.cells.end(), [&](const auto& cell) {
          const auto& first = descriptor.cells.front().rect;
          return cell.rect[2] == first[2] && cell.rect[3] == first[3];
        });
    }
    return *frameGrid;
  }

  std::optional<bool> sourceSampling;
  bool requiresSourceSampling() {
    if (!sourceSampling) {
      sourceSampling = false;
      if (spec->descriptor.framePages) {
        GLint maximum = 0;
        glGetIntegerv(GL_MAX_TEXTURE_SIZE, &maximum);
        sourceSampling = spec->descriptor.width <= maximum && spec->descriptor.height <= maximum &&
          checkedImageExtent(spec->descriptor.width, spec->descriptor.height, 16384).has_value();
      }
    }
    return *sourceSampling;
  }

  void clearBlockTextures() {
    glDeleteTextures(1, &channelAtlas); glDeleteTextures(1, &channelTable);
    channelAtlas = channelTable = 0;
    filteredTileWidth = filteredTileSize = 0;
    for (auto& textures : blockTextures) {
      if (!textures.sharedAtlas) glDeleteTextures(1, &textures.atlas);
      glDeleteTextures(1, &textures.table);
      textures = {};
    }
  }
};

struct ImageStore::PreparedLoad {
  std::shared_ptr<PreparedBacking> backing;
  std::shared_ptr<TileLoad> tiles;
  bool validated = false;
  std::shared_ptr<ImageFileSource> sourceToVerify, original;
  std::shared_ptr<std::atomic<unsigned>> invalidations;
  std::shared_ptr<PreparationFailures> failures;
  std::string sourceName;
  std::optional<ImagePixels> pixels;
};

std::uint64_t ImageStore::preparedSharedPageHits() const {
  return preparedPool_->hits.load(std::memory_order_relaxed);
}

std::shared_ptr<ImageStore::SharedTexture> ImageStore::shareTexture(
    const std::string& key, std::uint32_t texture, std::size_t bytes, ImageChannelStorage storage) {
  try {
    auto result = std::make_shared<SharedTexture>();
    preparedTextures_[key] = result;
    result->owner = this; result->texture = texture; result->bytes = bytes;
    result->storage = storage;
    return result;
  } catch (const std::bad_alloc&) {
    // A failed optional sharing record leaves the existing private owner intact.
    return {};
  }
}

std::string ImageStore::preparedTextureKey(PreparedBacking& backing, bool premultiplied) {
  const auto& descriptor = backing.spec->descriptor;
  std::ostringstream key;
  key << "full:" << descriptor.version << ':' << descriptor.width << ':' << descriptor.height
      << ':' << descriptor.halo << ':' << premultiplied << ':';
  const auto add = [&key](const auto& values) {
    for (const auto value : values) key << static_cast<int>(value) << ',';
    key << ';';
  };
  if (descriptor.uniform) add(*descriptor.uniform);
  key << '|';
  if (descriptor.blockGrid) add(*descriptor.blockGrid);
  key << '|';
  for (std::size_t i = 0; i < backing.pages.size(); ++i) {
    if (!backing.pages[i].shared && !preparedPixels(backing, i)) return {};
    key << backing.pages[i].shared->key << '|';
  }
  for (const auto& cell : descriptor.cells) {
    add(cell.rect); add(cell.crop); add(cell.atlas); add(cell.fill); key << cell.page << '|';
  }
  const auto encoded = key.str();
  return preparedDigest(encoded.data(), encoded.size());
}

bool ImageStore::detachSharedTexture(Slot& slot) {
  if (!slot.sharedTexture) return true;
  auto pixels = readTexturePixels(ImageInfo{0, slot.width, slot.height, slot.texture}, slot.storage);
  if (!pixels) return false;
  const auto texture = uploadTexture(slot.width, slot.height, pixels->rgba.data(), {});
  if (!texture) return false;
  const auto bytes = static_cast<std::size_t>(slot.width)*slot.height*4U;
  gpuBytes_ += bytes; peakGpuBytes_ = std::max(peakGpuBytes_, gpuBytes_);
  clearPremultipliedTexture(slot);
  slot.sharedTexture.reset();
  slot.texture = texture; slot.storage = {};
  slot.mipmapBytes = 0; slot.mipmapsReady = false;
  ++textureEpoch_; ++textureCreates_; textureUploadBytes_ += bytes;
  return true;
}

ImageStore::ImageStore(std::filesystem::path programCacheRoot)
    : programCache_(std::move(programCacheRoot)), preparedPool_(std::make_shared<PreparedPool>()) {
  const char* diagnostics = std::getenv("PMJS_GRAPHICS_DIAGNOSTICS");
  tileDiagnostics_ = diagnostics && std::string(diagnostics) == "1";
}

ImageStore::~ImageStore() {
  if (regionUploadBuffers_[0]) {
    glDeleteBuffers(static_cast<GLsizei>(regionUploadBuffers_.size()), regionUploadBuffers_.data());
  }
  *alive_ = false;
  for (auto& slot : slots_) {
    if (slot.live) {
      clearRetiredTextures(slot);
      if (slot.prepared) {
        slot.prepared->clearBlockTextures();
        for (auto& page : slot.prepared->pages) {
          if (!page.sharedPremultipliedTexture && page.premultipliedTexture && page.premultipliedTexture != page.texture) glDeleteTextures(1, &page.premultipliedTexture);
          if (!page.sharedTexture && page.texture) glDeleteTextures(1, &page.texture);
        }
      }
      clearPremultipliedTexture(slot);
      ++textureEpoch_;
      if (!slot.sharedTexture) glDeleteTextures(1, &slot.texture);
      slot.sharedTexture.reset();
      slot.prepared.reset();
    }
  }
  if (filteredTileProgram_) { glDeleteProgram(filteredTileProgram_); filteredTileProgram_ = 0; }
  if (filteredTileFbo_) { glDeleteFramebuffers(1, &filteredTileFbo_); filteredTileFbo_ = 0; }
  if (filteredTileVao_) { glDeleteVertexArrays(1, &filteredTileVao_); filteredTileVao_ = 0; }
}

ImageHandle ImageStore::fallbackHandle() {
  if (fallbackHandle_ != 0 && inspect(fallbackHandle_)) return fallbackHandle_;
  std::array<std::uint32_t, 16> checkerboard{};
  for (int y = 0; y < 4; ++y) {
    for (int x = 0; x < 4; ++x) {
      const bool magenta = ((x ^ y) & 1) != 0;
      checkerboard[static_cast<std::size_t>(y * 4 + x)] = magenta ? 0xffff00ffU : 0xff000000U;
    }
  }
  auto created = createRgba(4, 4, checkerboard.data());
  if (!created) return 0;
  pin(created->handle);
  const std::size_t index = (created->handle & indexMask) - 1U;
  slots_[index].references = 0;
  fallbackHandle_ = created->handle;
  return fallbackHandle_;
}

std::optional<ImageInfo> ImageStore::acquireFallback() {
  auto handle = fallbackHandle();
  if (handle == 0 || !retain(handle)) return std::nullopt;
  ++fallbackUses_;
  return inspect(handle);
}

std::size_t ImageStore::fallbackReferences() const {
  if (fallbackHandle_ == 0) return 0;
  const std::size_t index = (fallbackHandle_ & indexMask) - 1U;
  if (index >= slots_.size() || !slots_[index].live) return 0;
  return slots_[index].references;
}

std::optional<ImagePixels> ImageStore::decodeMemory(const void* data, std::size_t size) {
  return pmjs::decodeMemory(data, size);
}

std::optional<ImagePixels> ImageStore::decodePngFromMemory(const void* data, std::size_t size) {
  return pmjs::decodePngFromMemory(data, size);
}

std::optional<ImagePixels> ImageStore::decodeJpegFromMemory(const void* data, std::size_t size) {
  return pmjs::decodeJpegFromMemory(data, size);
}

std::optional<std::vector<std::uint8_t>> ImageStore::readCapturedBytes(const ImageFileSource& source) {
  if (source.encryptionKey_ && source.size_ < 32) return std::nullopt;
  std::vector<std::uint8_t> bytes(source.size_);
  std::size_t offset = 0;
  while (offset < bytes.size()) {
    const auto read = pread(source.descriptor_, bytes.data() + offset,
        bytes.size() - offset, static_cast<off_t>(source.offset_ + offset));
    if (read < 0 && errno == EINTR) continue;
    if (read <= 0) return std::nullopt;
    offset += static_cast<std::size_t>(read);
  }
  if (!source.unchanged()) {
    return std::nullopt;
  }
  if (source.encryptionKey_) {
    constexpr std::array<std::uint8_t, 16> signature{
      0x52, 0x50, 0x47, 0x4d, 0x56, 0, 0, 0, 0, 3, 1, 0, 0, 0, 0, 0};
    if (!std::equal(signature.begin(), signature.end(), bytes.begin())) return std::nullopt;
    for (std::size_t i = 0; i < 16; ++i) bytes[16 + i] ^= (*source.encryptionKey_)[i];
    constexpr std::array<std::uint8_t, 8> pngSignature{137, 80, 78, 71, 13, 10, 26, 10};
    if (!std::equal(pngSignature.begin(), pngSignature.end(), bytes.begin() + 16)) return std::nullopt;
  }
  return bytes;
}

std::optional<ImagePixels> ImageStore::decodeFile(const ImageFileSource& source, std::size_t maxDecodedBytes) {
  const auto bytes = readCapturedBytes(source);
  if (!bytes) return std::nullopt;
  const auto offset = source.encryptionKey_ ? 16U : 0U;
  std::string error;
  auto pixels = pmjs::decodeMemory(bytes->data() + offset, bytes->size() - offset, maxDecodedBytes, &error);
  if (!pixels && !error.empty()) {
    Log(LogLevel::Warning) << "[pmjs-images] decode-failed source=\"" << source.fileIdentity()
                           << "\" decoder=png reason=\"" << error << "\"\n";
  }
  return pixels;
}

std::optional<ImageInfo> ImageStore::loadPng(const std::filesystem::path& path,
                                             bool retainCpuPixels, const std::string& tileSet) {
  auto source = openFile(path);
  if (!source) return std::nullopt;
  if (auto cached = acquireCached(*source, tileSet)) {
    if (retainCpuPixels) this->retainCpuPixels(cached->handle);
    return cached;
  }
  if (!tileSet.empty()) {
    auto load = capturePrepared(*source, tileSet);
    if (load) {
      if (validatePrepared(*load, retainCpuPixels)) {
        if (auto image = installPreparedLoad(*source, load, retainCpuPixels)) return image;
      }
      auto pixels = decodePreparedFallback(*load);
      if (!pixels) pixels = decodeFile(*source);
      if (!pixels) return std::nullopt;
      return installDecoded(*source, std::move(*pixels), retainCpuPixels);
    }
  } else if (auto prepared = acquirePrepared(*source, retainCpuPixels)) return prepared;
  auto pixels = decodeFile(*source);
  if (!pixels) return std::nullopt;
  return installDecoded(*source, std::move(*pixels), retainCpuPixels);
}

std::optional<ImageInfo> ImageStore::installDecoded(
    const ImageFileSource& source, ImagePixels pixels,
    bool retainCpuPixels) {
  if (auto cached = acquireCached(source)) {
    if (retainCpuPixels) this->retainCpuPixels(cached->handle);
    return cached;
  }
  const std::string& cacheKey = source.key();

  const auto* known = storageDecision(source);
  auto created = createDecoded(pixels, known && source.validEncryptionKey() ? known : nullptr);
  if (!created) return std::nullopt;
  const std::size_t index = (created->handle & indexMask) - 1U;
  try {
    if (!pixels.encodedRgba.empty() &&
        !installPremultipliedPixels(slots_[index], std::move(pixels.encodedRgba), true)) {
      destroySlot(index);
      return std::nullopt;
    }
    slots_[index].cacheKey = cacheKey;
    slots_[index].sourcePath = source.path();
    slots_[index].retainCpuPixels = retainCpuPixels;
    if (retainCpuPixels) {
      setCachedPixels(slots_[index], std::move(pixels));
      slots_[index].cpuPixelFrames = 0;
    }
    pathCache_.emplace(cacheKey, created->handle);
  } catch (...) {
    destroySlot(index);
    throw;
  }
  return created;
}

std::optional<ImageInfo> ImageStore::installDecodedMemory(
    ImagePixels pixels, bool retainCpuPixels) {
  auto created = createDecoded(pixels);
  if (!created) return std::nullopt;
  const std::size_t index = (created->handle & indexMask) - 1U;
  if (!pixels.encodedRgba.empty() &&
      !installPremultipliedPixels(slots_[index], std::move(pixels.encodedRgba), true)) {
    destroySlot(index);
    return std::nullopt;
  }
  slots_[index].retainCpuPixels = retainCpuPixels;
  if (retainCpuPixels) setCachedPixels(slots_[index], std::move(pixels));
  slots_[index].cpuPixelFrames = 0;
  return created;
}

bool ImageStore::retainCpuPixels(ImageHandle handle) {
  const auto info = inspect(handle);
  if (!info) return false;
  const std::size_t index = (handle & indexMask) - 1U;
  auto& slot = slots_[index];
  if (slot.astc && !promoteAstc(slot)) return false;
  if (slot.cachedPixels) {
    slot.retainCpuPixels = true;
    slot.cpuPixelFrames = slot.prepared ? retainedCpuIdleFrames : 0;
    if (slot.prepared) for (auto& page : slot.prepared->pages) page.setPixels({});
    return true;
  }
  if (slot.cacheKey.empty() && !slot.palette && !slot.tiles) return false;
  setCachedPixels(slot, (slot.palette || slot.prepared || slot.tiles) ?
    readPixelsRegion(handle, 0, 0, info->width, info->height) :
    readTexturePixels(*info, slot.storage));
  if (!slot.cachedPixels) return false;
  slot.retainCpuPixels = true;
  slot.cpuPixelFrames = slot.prepared ? retainedCpuIdleFrames : 0;
  if (slot.prepared) for (auto& page : slot.prepared->pages) page.setPixels({});
  return true;
}

std::optional<ImageInfo> ImageStore::acquireCached(
    const ImageFileSource& source, const std::string& tileSet) {
  const auto effective = effectiveTileSet(source, tileSet);
  const std::string cacheKey = source.key() + (effective.empty() ? "" : "\n"+effective);
  const auto cached = pathCache_.find(cacheKey);
  if (cached != pathCache_.end()) {
    const auto info = inspect(cached->second);
    if (info) {
      const std::size_t index = (cached->second & indexMask) - 1U;
      const bool wasWarm = slots_[index].references == 0 &&
        slots_[index].pins == 0 &&
        slots_[index].inFlight.load(std::memory_order_acquire) == 0;
      ++slots_[index].references;
      markUsed(slots_[index]);
      ++cacheHits_;
      if (slots_[index].prepared) ++preparedHits_;
      if (tileDiagnostics_ && slots_[index].tiles) ++tileHits_;
      if (wasWarm) ++warmHits_;
      return info;
    }
    pathCache_.erase(cached);
  }
  return std::nullopt;
}

const ImagePixels* ImageStore::readPixels(ImageHandle handle) const {
  const std::uint32_t encodedIndex = handle & indexMask;
  const auto info = inspect(handle);
  if (!info || encodedIndex == 0) return nullptr;
  auto& slot = const_cast<ImageStore*>(this)->slots_[encodedIndex - 1U];
  if (slot.astc && !const_cast<ImageStore*>(this)->promoteAstc(slot)) return nullptr;
  if (slot.cachedPixels) {
    if (slot.prepared && slot.retainCpuPixels) slot.cpuPixelFrames = retainedCpuIdleFrames;
    else if (!slot.retainCpuPixels) slot.cpuPixelFrames = 60;
    return &*slot.cachedPixels;
  }
  if (slot.cacheKey.empty() && !slot.palette && !slot.tiles) return nullptr;
  setCachedPixels(slot, (slot.palette || slot.prepared || slot.tiles) ?
    readPixelsRegion(handle, 0, 0, info->width, info->height) :
    readTexturePixels(*info, slot.storage));
  slot.cpuPixelFrames = slot.retainCpuPixels && slot.prepared ? retainedCpuIdleFrames : 60;
  return slot.cachedPixels ? &*slot.cachedPixels : nullptr;
}

std::optional<ImageInfo> ImageStore::createRgba(int width, int height,
                                                 const void* pixels, bool premultiplied,
                                                 std::optional<bool> knownOpaque) {
  return createImage(width, height, pixels, premultiplied, {}, {}, nullptr, knownOpaque, false);
}

std::optional<ImageInfo> ImageStore::createBgra(int width, int height,
                                                 const void* pixels, bool premultiplied,
                                                 std::optional<bool> knownOpaque) {
  return createImage(width, height, pixels, premultiplied, {}, {}, nullptr, knownOpaque, true);
}

std::size_t ImageStore::decodedStorageBytes(const ImagePixels& pixels) {
  return pixels.rgba.size();
}

ImageStorageDecision ImageStore::classifyStorage(const ImagePixels& pixels) { return classifyImageStorage(pixels); }

bool ImageStore::installStorageDecision(const std::filesystem::path& path,
    const std::string& sourceIdentity, ImageStorageDecision decision, const std::string& backingHash, bool catalog) {
  if (sourceIdentity.empty() || decision.width <= 0 || decision.height <= 0 ||
      (!backingHash.empty() && !validContentHash(backingHash)) ||
      decision.width > 16384 || decision.height > 16384 ||
      (decision.paletteBits != 0 && decision.paletteBits != 8 && decision.paletteBits != 16) ||
      (decision.channels.channels != 1 && decision.channels.channels != 2 && decision.channels.channels != 4)) return false;
  if (decision.paletteBits && decision.channels.channels != 4) return false;
  for (auto c : decision.channels.source) if (c > 3) return false;
  for (auto c : decision.channels.swizzle)
    if (c >= decision.channels.channels && c != 4 && c != 5) return false;
  if (decision.hasPixelFacts && decision.opaque && decision.allZero) return false;
  const auto source = openFile(path);
  if (!source) return false;
  const bool changed = source->key() != sourceIdentity;
  if (changed && (!canVerifyContent(sourceIdentity, source->key()) || !validContentHash(backingHash) ||
      (!catalog && !fileContentMatches(source->path(), source->key(), backingHash)))) return false;
  const bool verifyOnUse = changed ? catalog : source->coarseTime_;
  storageDecisions_[source->key()] = {decision, verifyOnUse ? backingHash : std::string{}};
  return true;
}

const ImageStorageDecision* ImageStore::storageDecision(const ImageFileSource& source, const PreparedSpec* prepared) {
  const auto& key = source.fileIdentity();
  auto found = storageDecisions_.find(key);
  if (found == storageDecisions_.end()) {
    const auto separator = key.rfind('\n');
    if (separator != std::string::npos) found = storageDecisions_.find(key.substr(0, separator));
  }
  if (found == storageDecisions_.end()) return nullptr;
  auto& record = found->second;
  if (!record.pendingHash.empty()) {
    const bool verified = prepared && (source.coarseTime_ || prepared->sourceIdentity != key) &&
      prepared->sourceHash == record.pendingHash;
    if (!verified && !fileContentMatches(source.path(), found->first, record.pendingHash)) {
      storageDecisions_.erase(found);
      preparationInvalidations_->fetch_or(1, std::memory_order_relaxed);
      preparationFailures_->record(source.path().string());
      return nullptr;
    }
    record.pendingHash.clear();
  }
  return &record.decision;
}

std::optional<ImageInfo> ImageStore::createDecoded(const ImagePixels& pixels,
    const ImageStorageDecision* decision) {
  if (decision && (decision->width != pixels.width || decision->height != pixels.height)) decision = nullptr;
  if (decision) ++storageDecisionHits_;
  return createImage(pixels.width, pixels.height, pixels.rgba.data(), false, {}, {}, decision);
}

bool ImageStore::hasPaletteStorage(ImageHandle handle) const {
  if (!palettizationEnabled_ || !inspect(handle)) return false;
  const auto& slot = slots_[(handle & indexMask) - 1U];
  return bool(slot.palette);
}

bool ImageStore::hasBlockStorage(ImageHandle handle) const {
  if (!compactSamplingEnabled_ || !inspect(handle)) return false;
  const auto& slot = slots_[(handle & indexMask) - 1U];
  return slot.prepared && !slot.tiles && !slot.palette &&
    !slot.prepared->spec->texturePath.empty() && slot.prepared->requiresSourceSampling();
}

bool ImageStore::realizeSourceTexture(ImageHandle handle) try {
  auto& slot = slots_[(handle & indexMask)-1U];
  if (!slot.prepared || !slot.prepared->requiresSourceSampling() || slot.texture || slot.premultipliedTexture) return false;
  auto& backing = *slot.prepared;
  if (backing.textureChecked) return slot.palette || backing.channelAtlas;
  backing.textureChecked = true;
  std::optional<TextureLayout> layout;
  const auto source = std::move(backing.textureSource);
  std::optional<Sha256> artifactDigest;
  std::size_t hashedBytes = 0;
  if (source && !backing.spec->textureHash.empty()) {
    artifactDigest.emplace();
  }
  TextureReader reader;
  if (source) {
    reader = [source, &artifactDigest, &hashedBytes](std::size_t offset, std::span<std::uint8_t> bytes) {
      if (offset > source->size_ || bytes.size() > source->size_-offset) return false;
      std::size_t done = 0;
      while (done < bytes.size()) {
        const auto count = pread(source->descriptor_, bytes.data()+done, bytes.size()-done, source->offset_+offset+done);
        if (count <= 0) return false;
        done += count;
      }
      if (artifactDigest) {
        if (offset != hashedBytes) return false;
        artifactDigest->update(bytes);
        hashedBytes += bytes.size();
      }
      return true;
    };
    layout = readTextureLayout(reader, source->size_);
    if (!layout || layout->width != slot.width || layout->height != slot.height) {
      layout.reset(); ++textureArtifactFailures_; textureArtifactFailureReason_ = "layout";
    }
  } else if (!backing.spec->descriptor.textureArtifact.empty()) {
    ++textureArtifactFailures_; textureArtifactFailureReason_ = "missing";
  }
  auto upload = [&](const TextureLayout& l, bool artifact) {
    const bool blockKind = l.kind == TextureKind::FilteredTiles;
    if (blockKind ? !compactSamplingEnabled_ : !palettizationEnabled_) return false;
    const UnpackState unpack;
    GLint maximum = 0; glGetIntegerv(GL_MAX_TEXTURE_SIZE, &maximum);
    for (const auto& p : l.planes) if (p.width > unsigned(maximum) || p.height > unsigned(maximum)) return false;
    struct Textures {
      std::vector<GLuint> ids;
      ~Textures() { glDeleteTextures(ids.size(), ids.data()); }
    } textures;
    const auto paletteKey = validContentHash(backing.spec->textureHash) && !blockKind
      ? "source:" + backing.spec->textureHash : std::string{};
    auto sharedPalette = paletteKey.empty() ? std::shared_ptr<PaletteBacking>{} : preparedPalettes_[paletteKey].lock();
    if (!sharedPalette) textures.ids.resize(l.planes.size());
    auto palette = !sharedPalette && !blockKind ? std::make_shared<PaletteBacking>() : nullptr;
    if (palette) palette->owner = this;
    std::size_t bytes = 0;
    const auto formats = [](TextureFormat f) -> std::array<GLenum,3> {
      switch(f) {
        case TextureFormat::R8:return {GL_R8,GL_RED,GL_UNSIGNED_BYTE};
        case TextureFormat::RG8:return {GL_RG8,GL_RG,GL_UNSIGNED_BYTE};
        case TextureFormat::RGBA8:return {GL_RGBA8,GL_RGBA,GL_UNSIGNED_BYTE};
        case TextureFormat::RGB32UI:return {GL_RGB32UI,GL_RGB_INTEGER,GL_UNSIGNED_INT};
        case TextureFormat::RGBA32UI:return {GL_RGBA32UI,GL_RGBA_INTEGER,GL_UNSIGNED_INT};
        case TextureFormat::R32UI:return {GL_R32UI,GL_RED_INTEGER,GL_UNSIGNED_INT};
      }
      return {};
    };
    while (glGetError() != GL_NO_ERROR) {}
    for (std::size_t i = 0; !sharedPalette && i < l.planes.size(); ++i) {
      const auto& p = l.planes[i]; const auto f = formats(p.format);
      const bool poolTex = l.kind == TextureKind::FilteredTiles && i == 0;
      glGenTextures(1,&textures.ids[i]); glBindTexture(GL_TEXTURE_2D,textures.ids[i]);
      glTexParameteri(GL_TEXTURE_2D,GL_TEXTURE_MIN_FILTER,poolTex ? GL_LINEAR : GL_NEAREST);
      glTexParameteri(GL_TEXTURE_2D,GL_TEXTURE_MAG_FILTER,poolTex ? GL_LINEAR : GL_NEAREST);
      glTexParameteri(GL_TEXTURE_2D,GL_TEXTURE_WRAP_S,GL_CLAMP_TO_EDGE);
      glTexParameteri(GL_TEXTURE_2D,GL_TEXTURE_WRAP_T,GL_CLAMP_TO_EDGE);
      glPixelStorei(GL_UNPACK_ALIGNMENT,1);
      glTexImage2D(GL_TEXTURE_2D,0,f[0],p.width,p.height,0,f[1],f[2],nullptr);
      if (!textures.ids[i] || glGetError()!=GL_NO_ERROR) return false;
      bytes += std::size_t(p.width)*p.height*textureTexelBytes(p.format);
    }
    const auto consume = [&](std::size_t i, const TextureChunk& c, std::span<const std::uint8_t> data) {
      if (sharedPalette) return true;
      const auto& p = l.planes[i]; const auto f = formats(p.format);
      glBindTexture(GL_TEXTURE_2D,textures.ids[i]);
      glTexSubImage2D(GL_TEXTURE_2D,0,0,c.y,p.width,c.rows,f[1],f[2],data.data());
      if (glGetError()!=GL_NO_ERROR) return false;
      if (palette && i == 1) palette->colors.insert(palette->colors.end(), data.begin(), data.end());
      return true;
    };
    if (artifact) {
      if (!readTextureChunks(reader,l,consume,textureArtifactStagingBytes_)) return false;
      if (artifactDigest) {
        const auto digest = artifactDigest->finish();
        constexpr char digits[] = "0123456789abcdef";
        std::string hash;
        for (const auto byte : digest) { hash += digits[byte >> 4]; hash += digits[byte & 15]; }
        if (hashedBytes != source->size_ || hash != backing.spec->textureHash) return false;
      }
    }
    if (sharedPalette) {
      slot.palette = std::move(sharedPalette);
      ++preparedSharedTextureHits_;
    } else if (l.kind == TextureKind::FilteredTiles) {
      backing.channelAtlas = textures.ids[0]; backing.channelTable = textures.ids[1];
      backing.channelHeight = l.planes[0].height;
      backing.filteredTileWidth = l.planes[0].width;
      backing.filteredTileSize = 16;
      backing.channelChecked = true;
      backing.gpuBytes += bytes; ++blockTextureUploads_;
    } else {
      palette->indices = textures.ids[0]; palette->table = textures.ids[1];
      palette->indexChannels = l.kind == TextureKind::Dense8 ? 1 : l.kind == TextureKind::Sparse24 ? 3 : 2;
      palette->height = l.planes[1].height; palette->bytes = bytes;
      palette->cpuCharge.setOwned(cpuMemory_, palette->colors.capacity());
      if (textures.ids.size() == 4) { palette->blocks = textures.ids[2]; palette->residual = textures.ids[3]; }
      slot.palette = std::move(palette);
      if (!paletteKey.empty()) preparedPalettes_[paletteKey] = slot.palette;
    }
    textureCreates_ += textures.ids.size(); textureEpoch_ += textures.ids.size();
    std::fill(textures.ids.begin(),textures.ids.end(),0);
    gpuBytes_ += bytes; peakGpuBytes_ = std::max(peakGpuBytes_,gpuBytes_); textureUploadBytes_ += bytes;
    for (auto& p : backing.pages) { p.setPixels({}); p.setSparse({}); }
    return true;
  };
  if (layout && layout->kind != TextureKind::FilteredTiles && !palettizationEnabled_) return false;
  if (layout) {
    if (upload(*layout,true)) { ++textureArtifactLoads_; return true; }
    ++textureArtifactFailures_; textureArtifactFailureReason_ = "chunk-or-upload";
  }
  return false;
} catch (const std::bad_alloc&) {
  ++textureArtifactFailures_; textureArtifactFailureReason_ = "allocation"; return false;
}

std::optional<PaletteImageRegion> ImageStore::resolvePaletteImage(ImageHandle handle, bool premultiplied) {
  auto info = inspect(handle);
  if (!info) return std::nullopt;
  auto& slot = slots_[(handle & indexMask) - 1U];
  if (!slot.paletteChecked && !slot.texture && !slot.astc) {
    // Prepared filtered-tile artifacts share this lazy source-realization entry point.
    realizeSourceTexture(handle);
    slot.paletteChecked = true;
  }
  if (!slot.palette || !palettizationEnabled_) return std::nullopt;
  const auto table = paletteTable(*slot.palette, premultiplied);
  if (!table) return std::nullopt;
  info->texture = slot.palette->indices;
  info->premultiplied = premultiplied;
  return PaletteImageRegion{*info, table, slot.palette->blocks, slot.palette->residual};
}

std::uint32_t ImageStore::paletteTable(PaletteBacking& palette, bool premultiplied) {
  auto table = palette.table;
  if (premultiplied && !palette.premultipliedReady) {
    bool changed = false;
    auto colors = palette.colors;
    for (std::size_t i = 0; i < colors.size(); i += 4)
      for (int c = 0; c < 3; ++c) {
        const auto value = static_cast<std::uint8_t>((unsigned(colors[i + c]) * colors[i + 3] + 127) / 255);
        changed |= value != colors[i + c];
        colors[i + c] = value;
      }
    if (changed) {
      if (!palette.premultipliedTable) {
        palette.premultipliedTable = uploadTexture(256, palette.height, colors.data(), {});
        if (!palette.premultipliedTable) return 0;
        palette.bytes += colors.size();
        gpuBytes_ += colors.size();
        textureUploadBytes_ += colors.size();
        ++textureCreates_; ++textureEpoch_;
        peakGpuBytes_ = std::max(peakGpuBytes_, gpuBytes_);
      }
    }
    palette.premultipliedReady = true;
  }
  if (premultiplied && palette.premultipliedTable) table = palette.premultipliedTable;
  return table;
}

std::optional<ImagePixels> ImageStore::readPalettePixels(const Slot& slot, std::optional<std::array<int, 4>> region) const {
  if (slot.prepared) {
    const auto r = region.value_or(std::array<int,4>{0,0,slot.width,slot.height});
    if (!slot.prepared->pages.empty() && !slot.prepared->spec->texturePath.empty()) ++pmtxOrdinaryCpuRegionReads_;
    bool acquired = false;
    auto pixels = readPreparedRegion(*slot.prepared,r[0],r[1],r[2],r[3],&acquired);
    if (acquired) trimPreparedPages();
    return pixels;
  }
  ++paletteReadbacks_;
  auto pixels = readTexturePixels({0, slot.width, slot.height, slot.palette->indices}, {}, region);
  if (!pixels) return std::nullopt;
  for (std::size_t i = 0; i < pixels->rgba.size(); i += 4) {
    const auto index = unsigned(pixels->rgba[i]) | (unsigned(pixels->rgba[i + 1]) << 8);
    if (index * 4 + 4 > slot.palette->colors.size()) return std::nullopt;
    std::copy_n(slot.palette->colors.data() + index * 4, 4, pixels->rgba.data() + i);
  }
  return pixels;
}

bool ImageStore::materializePalette(Slot& slot) {
  auto pixels = readPalettePixels(slot);
  if (!pixels) return false;
  const ImageChannelStorage storage{};
  const auto bytes = static_cast<std::size_t>(slot.width) * slot.height * storage.channels;
  const auto texture = uploadTexture(slot.width, slot.height, pixels->rgba.data(), storage);
  if (!texture) return false;
  slot.texture = texture;
  slot.storage = storage;
  gpuBytes_ += bytes;
  textureUploadBytes_ += bytes;
  ++textureCreates_; ++textureEpoch_;
  peakGpuBytes_ = std::max(peakGpuBytes_, gpuBytes_);
  // Earlier operations in this submission may still reference the index view.
  slot.retiredPalette = std::move(slot.palette);
  if (slot.inFlight.load(std::memory_order_acquire) == 0) clearRetiredTextures(slot);
  return true;
}

std::size_t ImageStore::paletteGpuBytes(const Slot& slot) const {
  std::size_t pages = 0;
  if (slot.prepared) for (const auto& page : slot.prepared->pages)
    { if (page.palette) pages += page.palette->bytes;
      for (const auto& palette : page.retiredPalettes) pages += palette->bytes; }
  return pages + (slot.palette ? slot.palette->bytes : 0U) +
    (slot.retiredPalette ? slot.retiredPalette->bytes : 0U);
}

std::size_t ImageStore::paletteCpuBytes(const Slot& slot) const {
  std::size_t pages = 0;
  if (slot.prepared) for (const auto& page : slot.prepared->pages)
    { if (page.palette) pages += page.palette->colors.capacity();
      for (const auto& palette : page.retiredPalettes) pages += palette->colors.capacity(); }
  return pages + (slot.palette ? slot.palette->colors.capacity() : 0U) +
    (slot.retiredPalette ? slot.retiredPalette->colors.capacity() : 0U);
}

std::optional<ImageInfo> ImageStore::createImage(int width, int height,
    const void* pixels, bool premultiplied, ImageChannelStorage storage,
    std::shared_ptr<PaletteBacking> palette, const ImageStorageDecision* decision,
    std::optional<bool> knownOpaque, bool bgra) {
  const int channels = storage.channels;
  const auto extent = checkedImageExtent(width, height, 16384);
  if (!extent) return std::nullopt;
  std::size_t index = 0;
  while (index < slots_.size() && slots_[index].live) ++index;
  if (index >= indexMask) return std::nullopt;
  if (index == slots_.size()) slots_.emplace_back();
  const auto texture = palette ? 0U : uploadTexture(width, height, pixels, storage, 0, false, bgra);
  if (!texture && !palette) return std::nullopt;
  if (!palette) ++textureCreates_;
  ++imageLifetimeEpoch_;
  if (pixels && !palette) {
    textureUploadBytes_ += static_cast<std::uint64_t>(width) *
        static_cast<std::uint64_t>(height) * channels;
  }

  auto& slot = slots_[index];
  ++slot.contentRevision;
  slot.texture = texture;
  slot.palette = std::move(palette);
  slot.paletteChecked = true;
  slot.prepared.reset();
  slot.mipmapsReady = slot.premultipliedMipmapsReady = false;
  slot.mipmapBytes = slot.premultipliedMipmapBytes = 0;
  slot.width = width;
  slot.height = height;
  slot.storage = storage;
  slot.references = 1;
  slot.inFlight.store(0, std::memory_order_relaxed);
  slot.pins = 0;
  markUsed(slot);
  slot.cpuPixelFrames = 0;
  slot.retainCpuPixels = false;
  slot.cacheKey.clear();
  slot.sourcePath.clear();
  slot.lastPreparedFallbackReason.clear();
  setCachedPixels(slot, std::nullopt);
  slot.gpuOnly = pixels == nullptr;
  slot.renderTarget = false;
  slot.externalCpuOwner = false;
  slot.premultiplied = premultiplied;
  slot.bgraTexture = bgra && !palette;
  slot.knownAllZero = pixels && (decision && decision->hasPixelFacts ? decision->allZero : allZeroRgba(pixels, width, height, width));
  if (decision && decision->hasPixelFacts) {
    slot.opaque = decision->opaque;
    slot.opacityRevision = slot.contentRevision;
  } else if (pixels && !palette && knownOpaque) {
    slot.opaque = *knownOpaque;
    slot.opacityRevision = slot.contentRevision;
  }
  slot.live = true;
  ++liveCount_;
  if (texture) gpuBytes_ += static_cast<std::size_t>(width) * height * channels;
  peakGpuBytes_ = std::max(peakGpuBytes_, gpuBytes_);
  return ImageInfo{makeHandle(index, slot.generation), width, height, texture,
                   premultiplied, slot.knownAllZero};
}

std::optional<ImageInfo> ImageStore::createRenderTarget(int width, int height,
                                                       bool premultiplied) {
  auto image = createRgba(width, height, nullptr, premultiplied);
  if (image) slots_[(image->handle & indexMask) - 1U].renderTarget = true;
  return image;
}

void ImageStore::setExternalCpuOwner(ImageHandle handle, bool external) {
  if (!inspect(handle)) return;
  auto& slot = slots_[(handle & indexMask) - 1U];
  slot.externalCpuOwner = external;
  if (external) {
    slot.retainCpuPixels = false;
    slot.cpuPixelFrames = 0;
    setCachedPixels(slot, std::nullopt);
  }
}

void ImageStore::setCachedPixels(const Slot& slot, std::optional<ImagePixels> pixels) const {
  slot.cachedPixelCharge.setOwned(cpuMemory_, pixels ? pixels->rgba.capacity() : 0);
  slot.cachedPixels = std::move(pixels);
}

std::size_t ImageStore::residentBytes(const Slot& slot) const {
  std::size_t ownedCells = 0;
  if (slot.prepared) for (const auto image : slot.prepared->cellImages)
    if (inspect(image)) ownedCells += residentBytes(slots_[(image & indexMask)-1U]);
  const auto sharedMipBytes = (slot.sharedTexture ? slot.sharedTexture->mipmapBytes : 0U) +
      (slot.sharedPremultipliedTexture ? slot.sharedPremultipliedTexture->mipmapBytes : 0U);
  if (slot.prepared) {
    for (const auto& page : slot.prepared->pages) {
      if (page.sharedTexture) ownedCells += page.sharedTexture->bytes + page.sharedTexture->mipmapBytes;
      if (page.sharedPremultipliedTexture) ownedCells += page.sharedPremultipliedTexture->bytes + page.sharedPremultipliedTexture->mipmapBytes;
    }
    for (const auto& block : slot.prepared->blockTextures)
      if (block.sharedAtlas) ownedCells += block.sharedAtlas->bytes;
  }
  return paletteGpuBytes(slot) + paletteCpuBytes(slot) + ownedCells + sharedMipBytes + slot.retiredTextureBytes + slot.textureBytes() *
      ((slot.texture ? 1U : 0U) + (slot.premultipliedTexture && slot.premultipliedTexture != slot.texture ? 1U : 0U)) +
      (slot.prepared ? slot.prepared->gpuBytes : 0U) +
      slot.mipmapBytes + slot.premultipliedMipmapBytes +
      (slot.cachedPixels ? slot.cachedPixels->rgba.capacity() : 0U) +
      (slot.prepared ? [&]() { std::size_t bytes = 0; for (const auto& page : slot.prepared->pages) { if (page.pixels) bytes += page.pixels->rgba.capacity(); if (page.sparse) bytes += page.sparse->cpuBytes(); } return bytes; }() : 0U);
}

std::size_t ImageStore::warmBytes() const {
  std::size_t result = 0;
  std::unordered_map<const void*, std::size_t> warm;
  std::unordered_set<const void*> active;
  for (const auto& slot : slots_) {
    if (!slot.live) continue;
    const bool isWarm = slot.references == 0 && slot.pins == 0 &&
        slot.inFlight.load(std::memory_order_acquire) == 0 && !slot.cacheKey.empty();
    auto bytes = isWarm ? residentBytes(slot) : 0U;
    const auto shared = [&](const void* pointer, std::size_t size) {
      if (!pointer) return;
      if (isWarm) { bytes -= size; warm[pointer] = size; }
      else active.insert(pointer);
    };
    const auto texture = [&](const std::shared_ptr<SharedTexture>& owner) {
      if (owner) shared(owner.get(), owner->bytes + owner->mipmapBytes);
    };
    texture(slot.sharedTexture); texture(slot.sharedPremultipliedTexture);
    if (slot.palette) shared(slot.palette.get(), slot.palette->bytes + slot.palette->colors.capacity());
    if (slot.retiredPalette) shared(slot.retiredPalette.get(), slot.retiredPalette->bytes + slot.retiredPalette->colors.capacity());
    if (slot.prepared) {
      for (const auto& page : slot.prepared->pages) {
        if (page.pixels) shared(page.pixels.get(), page.pixels->rgba.capacity());
        if (page.sparse) shared(page.sparse.get(), page.sparse->cpuBytes());
        texture(page.sharedTexture); texture(page.sharedPremultipliedTexture);
        if (page.palette) shared(page.palette.get(), page.palette->bytes + page.palette->colors.capacity());
        for (const auto& palette : page.retiredPalettes) shared(palette.get(), palette->bytes + palette->colors.capacity());
      }
      for (const auto& block : slot.prepared->blockTextures) texture(block.sharedAtlas);
    }
    result += bytes;
  }
  for (const auto& [pointer, bytes] : warm) if (!active.contains(pointer)) result += bytes;
  return result + tileWarmBytes();
}

std::size_t ImageStore::warmCount() const {
  std::size_t result = 0;
  for (const auto& slot : slots_) {
    if (slot.live && slot.references == 0 && slot.pins == 0 &&
        slot.inFlight.load(std::memory_order_acquire) == 0 &&
        !slot.cacheKey.empty()) ++result;
  }
  return result;
}

std::size_t ImageStore::warmFileCount() const {
  std::unordered_set<const ImageFileSource*> files;
  for (const auto& slot : slots_) {
    if (!slot.live || slot.references != 0 || slot.pins != 0 || slot.cacheKey.empty() ||
        slot.inFlight.load(std::memory_order_acquire) != 0) continue;
    if (slot.prepared) for (const auto& page : slot.prepared->pages)
      if (page.source) files.insert(page.source.get());
    if (slot.astc) {
      if (slot.astc->original) files.insert(slot.astc->original.get());
      for (const auto& page : slot.astc->pages) if (page) files.insert(page.get());
    }
    collectTileFiles(slot, files);
  }
  return files.size();
}

std::size_t ImageStore::pinnedBytes() const {
  std::size_t result = 0;
  for (std::size_t i = 0; i < slots_.size(); ++i) {
    const auto& slot = slots_[i];
    if (!slot.live || slot.pins == 0) continue;
    const ImageHandle h = makeHandle(i, slot.generation);
    if (h == fallbackHandle_) continue;  // store-internal; exclude from user metrics
    result += residentBytes(slot);
  }
  return result;
}

std::size_t ImageStore::pinnedCount() const {
  std::size_t result = 0;
  for (std::size_t i = 0; i < slots_.size(); ++i) {
    const auto& slot = slots_[i];
    if (!slot.live || slot.pins == 0) continue;
    const ImageHandle h = makeHandle(i, slot.generation);
    if (h == fallbackHandle_) continue;  // store-internal; exclude from user metrics
    ++result;
  }
  return result;
}

std::vector<ImageMemoryEntry> ImageStore::memoryEntries() const {
  std::vector<ImageMemoryEntry> result;
  result.reserve(liveCount_);
  for (std::size_t index = 0; index < slots_.size(); ++index) {
    const auto& slot = slots_[index];
    if (!slot.live) continue;
    std::size_t sharedGpuBytes = 0;
    std::unordered_set<const SharedTexture*> seenTextures;
    const auto addTexture = [&](const std::shared_ptr<SharedTexture>& texture, bool includeBase) {
      if (texture && seenTextures.insert(texture.get()).second)
        sharedGpuBytes += (includeBase ? texture->bytes : 0U) + texture->mipmapBytes;
    };
    addTexture(slot.sharedTexture, false);
    addTexture(slot.sharedPremultipliedTexture, false);
    if (slot.prepared) {
      for (const auto& page : slot.prepared->pages) {
        addTexture(page.sharedTexture, true);
        addTexture(page.sharedPremultipliedTexture, true);
      }
      for (const auto& block : slot.prepared->blockTextures) addTexture(block.sharedAtlas, true);
    }
    const bool sceneryBacking = slot.prepared || slot.tiles;
    result.push_back({makeHandle(index, slot.generation), slot.width, slot.height,
      slot.references, slot.inFlight.load(std::memory_order_acquire), slot.pins,
      paletteGpuBytes(slot) + slot.retiredTextureBytes + slot.textureBytes() *
        ((slot.texture ? 1U : 0U) + (slot.premultipliedTexture && slot.premultipliedTexture != slot.texture ? 1U : 0U)) +
        (slot.prepared ? slot.prepared->gpuBytes : 0U) +
        slot.mipmapBytes + slot.premultipliedMipmapBytes + sharedGpuBytes,
      paletteCpuBytes(slot) + (slot.cachedPixels ? slot.cachedPixels->rgba.capacity() : 0U) +
        (slot.prepared ? [&]() { std::size_t bytes = 0; for (const auto& page : slot.prepared->pages) { if (page.pixels) bytes += page.pixels->rgba.capacity(); if (page.sparse) bytes += page.sparse->cpuBytes(); } return bytes; }() : 0U),
      slot.lastUsedSerial,
      slot.references == 0 && slot.pins == 0 &&
        slot.inFlight.load(std::memory_order_acquire) == 0 &&
        !slot.cacheKey.empty(),
      sceneryBacking, slot.sceneryFullMaterialized,
      slot.sceneryFirstMaterializationCaller,
      slot.sourcePath.generic_string()});
    auto& entry = result.back();
    entry.astc = bool(slot.astc);
    entry.fullTextureResident = slot.texture || slot.premultipliedTexture || slot.palette;
    entry.palette = bool(slot.palette);
    entry.paletteSparse = slot.palette && slot.palette->blocks != 0;
    entry.paletteIndexBits = slot.palette ? slot.palette->indexChannels * 8 : 0;
    if (slot.prepared) for (const auto& page : slot.prepared->pages) if (page.palette) {
      entry.palette = true;
      entry.paletteSparse |= page.palette->blocks != 0;
      entry.paletteIndexBits = std::max(entry.paletteIndexBits, page.palette->indexChannels * 8);
    }

  }
  return result;
}

bool ImageStore::updateRgba(ImageHandle handle, const void* pixels,
                            std::optional<bool> knownOpaque) {
  const auto info = lookup(handle);
  if (!info || !pixels) return false;
  if (!preservePixelReads(handle)) return false;
  auto& slot = slots_[(handle & indexMask) - 1U];
  ++slot.contentRevision;
  slot.knownAllZero = false;
  if (!detachSharedTexture(slot)) return false;
  clearPrepared(slot);
  if (!slot.astc) clearPremultipliedTexture(slot);
  const bool compact = slot.storage.channels != 4;
  bool ok = false;
  if (compact) {
    ok = promoteToRgba(slot, pixels);
  } else {
    while (glGetError() != GL_NO_ERROR) {}
    glBindTexture(GL_TEXTURE_2D, slot.texture);
    glPixelStorei(GL_UNPACK_ALIGNMENT, 1);
    glTexSubImage2D(GL_TEXTURE_2D, 0, 0, 0, info->width, info->height,
                    GL_RGBA, GL_UNSIGNED_BYTE, pixels);
    ok = glGetError() == GL_NO_ERROR;
  }
  if (ok) {
    if (slot.cachedPixels) std::copy_n(static_cast<const std::uint8_t*>(pixels),
        slot.cachedPixels->rgba.size(), slot.cachedPixels->rgba.data());
    slot.knownAllZero = !slot.gpuOnly && !slot.renderTarget &&
        allZeroRgba(pixels, info->width, info->height, info->width);
    if (knownOpaque && !slot.gpuOnly && !slot.renderTarget) {
      slot.opaque = *knownOpaque;
      slot.opacityRevision = slot.contentRevision;
    }
    slots_[(handle & indexMask) - 1U].mipmapsReady = false;
    ++textureFullUpdates_;
    if (!compact) textureUploadBytes_ += static_cast<std::uint64_t>(info->width) *
        static_cast<std::uint64_t>(info->height) * 4U;
  }
  if (!ok) setCachedPixels(slot, std::nullopt);
  return ok;
}

bool ImageStore::updateRgbaRegion(ImageHandle handle, int x, int y, int width,
                                  int height, const void* pixels,
                                  int sourceRowPixels, bool imageKnownAllZero) {
  return updateRegion(handle, x, y, width, height, pixels, sourceRowPixels, imageKnownAllZero, false);
}

bool ImageStore::updateBgraRegion(ImageHandle handle, int x, int y, int width,
                                  int height, const void* pixels,
                                  int sourceRowPixels, bool imageKnownAllZero) {
  return updateRegion(handle, x, y, width, height, pixels, sourceRowPixels, imageKnownAllZero, true);
}

bool ImageStore::stageRegionUpload(int x, int y, int width, int height,
                                  GLenum format, const void* pixels,
                                  int sourceRowPixels) {
  constexpr int maxSide = 64;
  if (width > maxSide || height > maxSide) return false;
  GLint unpackBuffer = 0, skipRows = 0, skipPixels = 0;
  glGetIntegerv(GL_PIXEL_UNPACK_BUFFER_BINDING, &unpackBuffer);
  glGetIntegerv(GL_UNPACK_SKIP_ROWS, &skipRows);
  glGetIntegerv(GL_UNPACK_SKIP_PIXELS, &skipPixels);
  if (unpackBuffer || skipRows || skipPixels) return false;
  if (!regionUploadBuffers_[0]) {
    glGenBuffers(static_cast<GLsizei>(regionUploadBuffers_.size()), regionUploadBuffers_.data());
    if (glGetError() != GL_NO_ERROR || !regionUploadBuffers_[0]) return false;
  }
  const auto rowBytes = static_cast<std::size_t>(width) * 4;
  const auto sourcePitch = static_cast<std::size_t>(sourceRowPixels) * 4;
  std::array<std::uint8_t, maxSide * maxSide * 4> packed;
  const auto* source = static_cast<const std::uint8_t*>(pixels);
  for (int row = 0; row < height; ++row) {
    std::copy_n(source + row * sourcePitch, rowBytes, packed.data() + row * rowBytes);
  }
  glBindBuffer(GL_PIXEL_UNPACK_BUFFER, regionUploadBuffers_[nextRegionUploadBuffer_]);
  nextRegionUploadBuffer_ = (nextRegionUploadBuffer_ + 1) % regionUploadBuffers_.size();
  glBufferData(GL_PIXEL_UNPACK_BUFFER, static_cast<GLsizeiptr>(rowBytes * height),
               packed.data(), GL_STREAM_DRAW);
  bool uploaded = glGetError() == GL_NO_ERROR;
  if (uploaded) {
    glPixelStorei(GL_UNPACK_ROW_LENGTH, 0);
    glTexSubImage2D(GL_TEXTURE_2D, 0, x, y, width, height, format, GL_UNSIGNED_BYTE, nullptr);
    uploaded = glGetError() == GL_NO_ERROR;
  }
  glBindBuffer(GL_PIXEL_UNPACK_BUFFER, 0);
  return uploaded;
}

bool ImageStore::updateRegion(ImageHandle handle, int x, int y, int width,
                              int height, const void* pixels,
                              int sourceRowPixels, bool imageKnownAllZero, bool bgra) {
  const auto info = lookup(handle);
  if (!info || !pixels || x < 0 || y < 0 || width <= 0 || height <= 0 ||
      x + width > info->width || y + height > info->height ||
      sourceRowPixels < width) return false;
  if (!preservePixelReads(handle)) return false;
  auto& slot = slots_[(handle & indexMask) - 1U];
  ++slot.contentRevision;
  const bool canProveZero = imageKnownAllZero || slot.knownAllZero ||
      (x == 0 && y == 0 && width == info->width && height == info->height);
  slot.knownAllZero = false;
  if (!detachSharedTexture(slot)) return false;
  clearPrepared(slot);
  if (!slot.astc) clearPremultipliedTexture(slot);
  if (slot.storage.channels != 4 && !promoteToRgba(slot)) return false;
  if (slot.bgraTexture && !bgra && !promoteToRgba(slot)) return false;
  while (glGetError() != GL_NO_ERROR) {}
  glBindTexture(GL_TEXTURE_2D, slot.texture);
  glPixelStorei(GL_UNPACK_ALIGNMENT, 1);
  const GLenum format = (bgra && slot.bgraTexture) ? GL_BGRA_EXT : GL_RGBA;
  if (!stageRegionUpload(x, y, width, height, format, pixels, sourceRowPixels)) {
    glPixelStorei(GL_UNPACK_ROW_LENGTH, sourceRowPixels);
    glTexSubImage2D(GL_TEXTURE_2D, 0, x, y, width, height, format, GL_UNSIGNED_BYTE, pixels);
    glPixelStorei(GL_UNPACK_ROW_LENGTH, 0);
  }
  const bool ok = glGetError() == GL_NO_ERROR;
  if (ok) {
    if (slot.cachedPixels) {
      for (int row = 0; row < height; ++row) {
        const auto* src = static_cast<const std::uint8_t*>(pixels) + static_cast<std::size_t>(row) * sourceRowPixels * 4;
        auto* dst = slot.cachedPixels->rgba.data() + (static_cast<std::size_t>(y + row) * slot.width + x) * 4;
        if (bgra) {
          for (int col = 0; col < width; ++col) {
            dst[col * 4 + 0] = src[col * 4 + 2];
            dst[col * 4 + 1] = src[col * 4 + 1];
            dst[col * 4 + 2] = src[col * 4 + 0];
            dst[col * 4 + 3] = src[col * 4 + 3];
          }
        } else {
          std::copy_n(src, static_cast<std::size_t>(width) * 4, dst);
        }
      }
    }
    slot.knownAllZero = !slot.gpuOnly && !slot.renderTarget && canProveZero &&
        allZeroRgba(pixels, width, height, sourceRowPixels);
    slots_[(handle & indexMask) - 1U].mipmapsReady = false;
    ++textureRegionUpdates_;
    textureUploadBytes_ += static_cast<std::uint64_t>(width) *
        static_cast<std::uint64_t>(height) * 4U;
  }
  if (!ok) setCachedPixels(slot, std::nullopt);
  return ok;
}

void ImagePixelSnapshot::trackPixels(const std::shared_ptr<MemoryCharge>& charge,
                                    const std::shared_ptr<MemoryLedger>& ledger) {
  std::erase_if(accounting_, [](const auto& item) { return item.expired(); });
  charge->setOwned(ledger, pixels ? pixels->rgba.size() : 0);
  accounting_.push_back(charge);
}

void ImagePixelSnapshot::setPixels(std::optional<ImagePixels> value) {
  pixels = std::move(value);
  std::erase_if(accounting_, [this](const auto& item) {
    if (auto charge = item.lock()) {
      charge->resize(pixels ? pixels->rgba.size() : 0);
      return false;
    }
    return true;
  });
}

std::shared_ptr<ImagePixelSnapshot> ImageStore::deferPixelRead(ImageHandle handle,
    int x, int y, int width, int height) {
  const auto info = inspect(handle);
  if (!info || x < 0 || y < 0 || width <= 0 || height <= 0 ||
      int64_t(x) + width > info->width || int64_t(y) + height > info->height) return {};
  auto snapshot = std::make_shared<ImagePixelSnapshot>();
  snapshot->x = x; snapshot->y = y;
  snapshot->width = width; snapshot->height = height;
  snapshot->premultiplied = info->premultiplied;
  auto& pending = pixelReads_[handle];
  if (pending.readers.size() >= pending.sweepAt) {
    std::erase_if(pending.readers, [](const auto& reader) { return reader.expired(); });
    pending.sweepAt = std::max(std::size_t{64}, pending.readers.size() * 2);
  }
  pending.readers.push_back(snapshot);
  return snapshot;
}

bool ImageStore::preservePixelReads(ImageHandle handle) {
  const auto found = pixelReads_.find(handle);
  if (found == pixelReads_.end()) return true;
  for (const auto& reader : found->second.readers) if (auto snapshot = reader.lock()) {
    if (!snapshot->pixels) {
      snapshot->setPixels(readPixelsRegion(handle, snapshot->x, snapshot->y,
        snapshot->width, snapshot->height));
      if (!snapshot->pixels) return false;
    }
  }
  pixelReads_.erase(found);
  return true;
}

bool ImageStore::supportsAstc() const {
  if (astcSupported_) return *astcSupported_;
  GLint major = 0, minor = 0, extensions = 0;
  glGetIntegerv(GL_MAJOR_VERSION, &major); glGetIntegerv(GL_MINOR_VERSION, &minor);
  bool supported = major > 3 || (major == 3 && minor >= 2);
  glGetIntegerv(GL_NUM_EXTENSIONS, &extensions);
  for (GLint i = 0; !supported && i < extensions; ++i) {
    const auto* extension = reinterpret_cast<const char*>(glGetStringi(GL_EXTENSIONS, i));
    supported = extension && (std::strcmp(extension, "GL_KHR_texture_compression_astc_ldr") == 0 ||
      std::strcmp(extension, "GL_KHR_texture_compression_astc_hdr") == 0);
  }
  astcSupported_ = supported;
  return supported;
}

std::optional<ImageInfo> ImageStore::lookupAstc(ImageHandle handle, bool premultiplied) {
  auto& slot = slots_[(handle & indexMask)-1U];
  const auto fallback = [&](const char* reason) -> std::optional<ImageInfo> {
    ++preparedFallbacks_[reason];
    if (!promoteAstc(slot)) return std::nullopt;
    return premultiplied ? lookupPremultiplied(handle) : lookup(handle);
  };
  if (!supportsAstc()) return fallback("astc-unsupported");
  const bool separate = premultiplied && slot.astc->pages.size() > 1;
  auto& texture = separate ? slot.premultipliedTexture : slot.texture;
  if (!texture) {
    const auto& page = slot.astc->pages[separate ? 1 : 0];
    const auto bytes = page ? readCapturedBytes(*page) : std::nullopt;
    if (!bytes || !validAstc4x4(*bytes, slot.width, slot.height)) {
      preparationInvalidations_->fetch_or(1, std::memory_order_relaxed);
      preparationFailures_->record(slot.sourcePath.string());
      return fallback("astc-invalid");
    }
    while (glGetError() != GL_NO_ERROR) {}
    GLuint created = 0;
    glGenTextures(1, &created); glBindTexture(GL_TEXTURE_2D, created);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
    glCompressedTexImage2D(GL_TEXTURE_2D, 0, 0x93B0, slot.width, slot.height, 0,
      static_cast<GLsizei>(slot.compressedBytes), bytes->data() + 16);
    if (!created || glGetError() != GL_NO_ERROR) {
      glDeleteTextures(1, &created);
      return fallback("astc-upload");
    }
    texture = created;
    gpuBytes_ += slot.compressedBytes; textureUploadBytes_ += slot.compressedBytes;
    peakGpuBytes_ = std::max(peakGpuBytes_, gpuBytes_);
    ++textureCreates_; ++textureEpoch_;
  }
  auto image = inspect(handle);
  image->texture = texture; image->premultiplied = premultiplied;
  return image;
}

bool ImageStore::promoteAstc(Slot& slot, const void* replacement) {
  if (!slot.astc) return true;
  auto pixels = replacement ? std::optional<ImagePixels>{} :
    (slot.astc->original ? decodeFile(*slot.astc->original) : std::nullopt);
  if (!replacement && !pixels) return false;
  GLint binding = 0; glGetIntegerv(GL_TEXTURE_BINDING_2D, &binding);
  const auto texture = uploadTexture(slot.width, slot.height,
    replacement ? replacement : pixels->rgba.data(), {});
  if (!texture) { glBindTexture(GL_TEXTURE_2D, binding); return false; }
  slot.retiredTextures = {slot.texture,
    slot.premultipliedTexture != slot.texture ? slot.premultipliedTexture : 0U};
  slot.retiredTextureBytes = slot.textureBytes() *
    ((slot.retiredTextures[0] ? 1U : 0U) + (slot.retiredTextures[1] ? 1U : 0U));
  slot.premultipliedTexture = 0;
  ++textureCreates_;
  slot.texture = texture; slot.storage = {}; slot.compressedBytes = 0; slot.astc.reset();
  slot.mipmapBytes = 0; slot.mipmapsReady = false;
  gpuBytes_ += slot.textureBytes();
  peakGpuBytes_ = std::max(peakGpuBytes_, gpuBytes_);
  if (slot.inFlight.load(std::memory_order_acquire) == 0) clearRetiredTextures(slot);
  textureUploadBytes_ += slot.textureBytes(); ++textureEpoch_;
  if (pixels) { setCachedPixels(slot, std::move(pixels)); slot.cpuPixelFrames = slot.retainCpuPixels ? 0 : 60; }
  return true;
}

void ImageStore::clearRetiredTextures(Slot& slot) {
  slot.retiredPalette.reset();
  if (slot.prepared) for (auto& page : slot.prepared->pages) page.retiredPalettes.clear();
  if (!slot.retiredTextureBytes) return;
  glDeleteTextures(static_cast<GLsizei>(slot.retiredTextures.size()), slot.retiredTextures.data());
  gpuBytes_ -= slot.retiredTextureBytes;
  slot.retiredTextures = {}; slot.retiredTextureBytes = 0;
  ++textureEpoch_;
}

bool ImageStore::promoteToRgba(Slot& slot, const void* replacement) {
  if (slot.astc) return promoteAstc(slot, replacement);
  std::optional<ImagePixels> snapshot;
  if (!replacement) {
    snapshot = readTexturePixels(ImageInfo{0, slot.width, slot.height, slot.texture}, slot.storage);
    if (!snapshot) return false;
    replacement = snapshot->rgba.data();
  }
  while (glGetError() != GL_NO_ERROR) {}
  glBindTexture(GL_TEXTURE_2D, slot.texture);
  glPixelStorei(GL_UNPACK_ALIGNMENT, 1);
  glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA, slot.width, slot.height, 0,
              GL_RGBA, GL_UNSIGNED_BYTE, replacement);
  if (glGetError() != GL_NO_ERROR) return false;
  // Retained geometry holds this texture name across image mutations.
  glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_SWIZZLE_R, GL_RED);
  glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_SWIZZLE_G, GL_GREEN);
  glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_SWIZZLE_B, GL_BLUE);
  glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_SWIZZLE_A, GL_ALPHA);
  clearPremultipliedTexture(slot);
  const auto count = static_cast<std::size_t>(slot.width) * slot.height;
  gpuBytes_ -= count * slot.storage.channels + slot.mipmapBytes;
  slot.mipmapBytes = 0;
  slot.mipmapsReady = false;
  slot.storage = {}; slot.compressedBytes = 0;
  gpuBytes_ += count * 4;
  peakGpuBytes_ = std::max(peakGpuBytes_, gpuBytes_);
  ++textureEpoch_;
  textureUploadBytes_ += count * 4;
  return true;
}

ImageHandle ImageStore::makeHandle(std::size_t index, std::uint16_t generation) {
  return (static_cast<std::uint32_t>(generation & generationMask) << 16U) |
         static_cast<std::uint32_t>(index + 1U);
}

std::optional<ImageInfo> ImageStore::inspect(ImageHandle handle) const {
  if ((handle & canvasHandleTag) != 0) return std::nullopt;
  const std::uint32_t encodedIndex = handle & indexMask;
  if (encodedIndex == 0) return std::nullopt;
  const std::size_t index = encodedIndex - 1U;
  const auto generation = static_cast<std::uint16_t>(handle >> 16U);
  if (index >= slots_.size()) return std::nullopt;
  const auto& slot = slots_[index];
  if (!slot.live || slot.generation != generation) return std::nullopt;
  return ImageInfo{handle, slot.width, slot.height, slot.texture,
                   slot.premultiplied, slot.knownAllZero};
}

std::optional<std::uint64_t> ImageStore::contentRevision(ImageHandle handle) const {
  if (!inspect(handle)) return std::nullopt;
  const auto& slot = slots_[(handle & indexMask) - 1U];
  // External framebuffer writes have no tracked content revision.
  if (slot.gpuOnly || slot.renderTarget || slot.tiles) return std::nullopt;
  return slot.contentRevision;
}

std::optional<bool> ImageStore::isOpaque(ImageHandle handle, bool allowExternalStorage) {
  const auto revision = contentRevision(handle);
  if (!revision) return std::nullopt;
  const auto index = (handle & indexMask) - 1U;
  // Render targets retain an alpha channel regardless of their current pixels.
  if (slots_[index].renderTarget) return false;
  const auto& slot = slots_[index];
  if (!slot.palette && !slot.astc && (slot.texture || slot.premultipliedTexture) &&
      slot.storage.swizzle[3] == 5) return true;
  if (slots_[index].opacityRevision == *revision)
    return slots_[index].opaque;
  if (!allowExternalStorage &&
      (slots_[index].astc || slots_[index].compressedBytes || slots_[index].prepared)) {
    return false;
  }
  const auto info = inspect(handle);
  constexpr std::size_t maxProofBytes = 4U * 1024U * 1024U;
  if (!allowExternalStorage &&
      std::size_t(info->width) * info->height > maxProofBytes / 4U) {
    return std::nullopt;
  }
  std::optional<ImagePixels> snapshot;
  const auto* pixels = readPixels(handle);
  if (!pixels) {
    snapshot = readPixelsRegion(handle, 0, 0, info->width, info->height);
    if (snapshot) pixels = &*snapshot;
  }
  if (!pixels) return std::nullopt;
  bool opaque = true;
  for (size_t i = 3; i < pixels->rgba.size(); i += 4) {
    if (pixels->rgba[i] != 255) { opaque = false; break; }
  }
  slots_[index].opaque = opaque;
  slots_[index].opacityRevision = *revision;
  return opaque;
}

std::optional<bool> ImageStore::hasBinaryAlpha(ImageHandle handle) {
  const auto revision = contentRevision(handle);
  if (!revision) return std::nullopt;
  const auto index = (handle & indexMask) - 1U;
  if (slots_[index].renderTarget || slots_[index].astc || slots_[index].compressedBytes || slots_[index].prepared) return false;
  if (slots_[index].binaryAlphaRevision == *revision) return slots_[index].binaryAlpha;
  const auto info = inspect(handle);
  constexpr std::size_t maxProofBytes = 4U * 1024U * 1024U;
  if (std::size_t(info->width) * info->height > maxProofBytes / 4U) return std::nullopt;
  std::optional<ImagePixels> snapshot;
  const auto* pixels = slots_[index].cachedPixels ? &*slots_[index].cachedPixels : nullptr;
  if (!pixels) {
    try { snapshot = readPixelsRegion(handle, 0, 0, info->width, info->height); }
    catch (const std::exception&) { snapshot.reset(); }
    if (snapshot) pixels = &*snapshot;
  }
  if (!pixels) {
    slots_[index].binaryAlpha.reset();
    slots_[index].binaryAlphaRevision = *revision;
    return std::nullopt;
  }
  bool binary = true;
  // Zero-alpha RGB must also be zero for premultiplied draws to be transparent.
  for (std::size_t i = 0; i < pixels->rgba.size(); i += 4) {
    const auto* pixel = pixels->rgba.data() + i;
    if (pixel[3] != 255 && (pixel[3] != 0 || pixel[0] || pixel[1] || pixel[2])) {
      binary = false;
      break;
    }
  }
  slots_[index].binaryAlpha = binary;
  slots_[index].binaryAlphaRevision = *revision;
  return binary;
}

bool ImageStore::isRenderTarget(ImageHandle handle) const {
  if (!inspect(handle)) return false;
  return slots_[(handle & indexMask) - 1U].renderTarget;
}

std::optional<ImageInfo> ImageStore::lookupPremultiplied(ImageHandle handle,
    const char* caller, const std::array<float, 4>* sprite) {
  auto info = inspect(handle);
  if (!info) return info;
  auto& slot = slots_[(handle & indexMask) - 1U];
  if (slot.astc) return lookupAstc(handle, true);
  if (slot.palette) {
    if (!materializePalette(slot)) return std::nullopt;
    return lookupPremultiplied(handle, caller);
  }
  if (info->premultiplied) return info->texture ? info : lookup(handle, caller);
  if (slot.prepared || slot.tiles) {
    if (!materialize(slot, handle, true, preparedCropUploadsEnabled_ ? sprite : nullptr)) return std::nullopt;
    if (!slot.sceneryFullMaterialized && (!slot.prepared || slot.prepared->uploadedBands.empty())) {
      slot.sceneryFullMaterialized = true;
      slot.sceneryFirstMaterializationCaller = caller ? caller : "unknown";
      ++sceneryFullFallbacks_;
    }
    info->texture = slot.premultipliedTexture; info->premultiplied = true;
    return info;
  }
  // Render targets are already framebuffer pixels, not decoded straight images.
  if (slot.gpuOnly) return info;
  if (!slot.premultipliedTexture && slot.texture && slot.opacityRevision == slot.contentRevision && slot.opaque) {
    slot.premultipliedTexture = slot.texture;
    info->premultiplied = true;
    return info;
  }
  if (!slot.premultipliedTexture) {
    auto pixels = slot.cachedPixels &&
        slot.cachedPixels->width == info->width &&
        slot.cachedPixels->height == info->height
      ? std::optional<ImagePixels>(*slot.cachedPixels)
      : readTexturePixels(*info, slot.storage);
    if (!pixels) return std::nullopt;
    if (!installPremultipliedPixels(slot, std::move(pixels->rgba), false)) return std::nullopt;
  }
  info->texture = slot.premultipliedTexture;
  info->premultiplied = true;
  return info;
}

bool ImageStore::installPremultipliedPixels(Slot& slot, std::vector<std::uint8_t> rgba,
    bool changed) {
  for (std::size_t offset = 0; offset < rgba.size(); offset += 4) {
    const unsigned alpha = rgba[offset + 3];
    for (std::size_t channel = 0; channel < 3; ++channel) {
      auto& value = rgba[offset + channel];
      const auto converted = static_cast<std::uint8_t>((value * alpha + 127) / 255);
      changed |= converted != value;
      value = converted;
    }
  }
  if (!changed) {
    slot.premultipliedTexture = slot.texture;
  } else {
    const auto texture = uploadTexture(slot.width, slot.height, rgba.data(), slot.storage);
    if (!texture) return false;
    const auto bytes = static_cast<std::size_t>(slot.width) * slot.height * slot.storage.channels;
    slot.premultipliedTexture = texture;
    ++textureCreates_;
    ++textureEpoch_;
    textureUploadBytes_ += bytes;
    gpuBytes_ += bytes;
    peakGpuBytes_ = std::max(peakGpuBytes_, gpuBytes_);
  }
  return true;
}

bool ImageStore::ensureMipmaps(ImageHandle handle, bool premultiplied) {
  const auto dimensions = inspect(handle);
  if (!dimensions || (dimensions->width & (dimensions->width - 1)) ||
      (dimensions->height & (dimensions->height - 1))) return false;
  auto& original = slots_[(handle & indexMask)-1U];
  if (original.astc && !promoteAstc(original)) return false;
  const auto info = premultiplied ? lookupPremultiplied(handle) : lookup(handle);
  if (!info || (info->width & (info->width - 1)) || (info->height & (info->height - 1))) return false;
  auto& slot = slots_[(handle & indexMask) - 1U];
  const bool separate = info->texture != slot.texture;
  const auto& shared = separate ? slot.sharedPremultipliedTexture : slot.sharedTexture;
  auto& ready = shared ? shared->mipmapsReady :
      (separate ? slot.premultipliedMipmapsReady : slot.mipmapsReady);
  auto& bytes = shared ? shared->mipmapBytes :
      (separate ? slot.premultipliedMipmapBytes : slot.mipmapBytes);
  if (ready && !slot.renderTarget) return true;
  while (glGetError() != GL_NO_ERROR) {}
  glBindTexture(GL_TEXTURE_2D, info->texture);
  glGenerateMipmap(GL_TEXTURE_2D);
  if (glGetError() != GL_NO_ERROR) throw std::runtime_error("cannot generate image mipmaps");
  if (!bytes) {
    for (int w = info->width, h = info->height; w > 1 || h > 1;) {
      w = std::max(1, w / 2); h = std::max(1, h / 2);
      bytes += static_cast<std::size_t>(w) * h * slot.storage.channels;
    }
    gpuBytes_ += bytes;
    peakGpuBytes_ = std::max(peakGpuBytes_, gpuBytes_);
  }
  ready = true;
  return true;
}

void ImageStore::clearPremultipliedTexture(Slot& slot) {
  if (slot.prepared) slot.prepared->uploadedBands.clear();
  gpuBytes_ -= slot.premultipliedMipmapBytes;
  slot.premultipliedMipmapBytes = 0;
  slot.premultipliedMipmapsReady = false;
  if (!slot.sharedPremultipliedTexture && slot.premultipliedTexture && slot.premultipliedTexture != slot.texture) {
    ++textureEpoch_;
    glDeleteTextures(1, &slot.premultipliedTexture);
    gpuBytes_ -= slot.textureBytes();
  }
  slot.premultipliedTexture = 0;
  slot.sharedPremultipliedTexture.reset();
}

bool ImageStore::retain(ImageHandle handle) {
  if (!inspect(handle)) return false;
  const std::size_t index = (handle & indexMask) - 1U;
  ++slots_[index].references;
  markUsed(slots_[index]);
  return true;
}

void ImageStore::markUsed(Slot& slot) {
  slot.lastUsedSerial = ++useSerial_;
}

bool ImageStore::pin(ImageHandle handle) {
  if (!inspect(handle)) return false;
  auto& slot = slots_[(handle & indexMask) - 1U];
  ++slot.pins;
  markUsed(slot);
  return true;
}

bool ImageStore::unpin(ImageHandle handle) {
  if (!inspect(handle)) return false;
  const std::size_t index = (handle & indexMask) - 1U;
  auto& slot = slots_[index];
  if (slot.pins == 0) return false;
  --slot.pins;
  if (slot.pins == 0 && slot.references == 0 && slot.cacheKey.empty() &&
      slot.inFlight.load(std::memory_order_acquire) == 0) destroySlot(index);
  return true;
}

bool ImageStore::touch(ImageHandle handle) {
  if (!inspect(handle)) return false;
  markUsed(slots_[(handle & indexMask) - 1U]);
  return true;
}

void ImageStore::destroySlot(std::size_t index) {
  auto& slot = slots_[index];
  clearRetiredTextures(slot);
  slot.palette.reset();
  slot.paletteChecked = false;
  pixelReads_.erase(makeHandle(index, slot.generation));
  slot.astc.reset();
  slot.sceneryFullMaterialized = false;
  slot.sceneryFirstMaterializationCaller.clear();
  clearPremultipliedTexture(slot);
  if (!slot.cacheKey.empty()) pathCache_.erase(slot.cacheKey);
  // Tile layers retain their sources. Recycling this slot only affects GL name reuse.
  ++imageLifetimeEpoch_;
  if (!slot.sharedTexture) glDeleteTextures(1, &slot.texture);
  gpuBytes_ -= slot.mipmapBytes;
  slot.mipmapBytes = 0;
  if (slot.texture && !slot.sharedTexture) gpuBytes_ -= slot.textureBytes();
  slot.sharedTexture.reset();
  clearPrepared(slot);
  slot.texture = 0; slot.compressedBytes = 0;
  slot.width = 0;
  slot.height = 0;
  slot.references = 0;
  slot.inFlight.store(0, std::memory_order_relaxed);
  slot.pins = 0;
  slot.lastUsedSerial = 0;
  slot.cpuPixelFrames = 0;
  slot.retainCpuPixels = false;
  slot.cacheKey.clear();
  slot.sourcePath.clear();
  slot.lastPreparedFallbackReason.clear();
  setCachedPixels(slot, std::nullopt);
  slot.prepared.reset();
  slot.tiles.reset();
  slot.live = false;
  slot.knownAllZero = false;
  slot.generation = static_cast<std::uint16_t>((slot.generation + 1U) & generationMask);
  if (slot.generation == 0) slot.generation = 1;
  --liveCount_;
}

bool ImageStore::release(ImageHandle handle) {
  const auto info = inspect(handle);
  if (!info) return false;
  const std::size_t index = (handle & indexMask) - 1U;
  auto& slot = slots_[index];
  if (slot.references == 0) return false;
  --slot.references;
  if (slot.references != 0) return true;
  markUsed(slot);
  // Anonymous RGBA surfaces cannot be reacquired by path, but explicit pins
  // may still extend their lifetime.
  if (slot.cacheKey.empty() && slot.pins == 0 &&
      slot.inFlight.load(std::memory_order_acquire) == 0) destroySlot(index);
  return true;
}

bool ImageStore::beginUse(ImageHandle handle) {
  if (!inspect(handle)) return false;
  const std::size_t index = (handle & indexMask) - 1U;
  slots_[index].inFlight.fetch_add(1, std::memory_order_acq_rel);
  return true;
}

bool ImageStore::endUse(ImageHandle handle) {
  if (!inspect(handle)) return false;
  const std::size_t index = (handle & indexMask) - 1U;
  auto& slot = slots_[index];
  const auto previous = slot.inFlight.fetch_sub(1, std::memory_order_acq_rel);
  if (previous == 0) {
    slot.inFlight.store(0, std::memory_order_release);
    return false;
  }
  if (previous == 1) clearRetiredTextures(slot);
  if (previous == 1 && slot.references == 0 && slot.pins == 0 &&
      slot.cacheKey.empty()) {
    destroySlot(index);
  }
  return true;
}

void ImageStore::releaseReconstructibleCpuCaches() {
  for (auto& slot : slots_) {
    if (!slot.live || !slot.prepared || slot.pins ||
        slot.inFlight.load(std::memory_order_acquire) != 0) continue;
    setCachedPixels(slot, std::nullopt);
    slot.cpuPixelFrames = 0;
    for (auto& page : slot.prepared->pages) {
      page.setPixels({});
      page.setSparse({});
    }
  }
}

void ImageStore::update() {
  ++effectFrameSerial_;
  for (const auto handle : activePreparedFrames_) endUse(handle);
  activePreparedFrames_.clear();
  if (preparedPageTexturesChanged_) {
    trimPreparedPageTextures();
    preparedPageTexturesChanged_ = false;
  }
  std::size_t warmEntryCount = 0, warmBytesUpper = 0, warmFilesUpper = 0;
  bool needsBudgetScan = false;
  for (std::size_t index = 0; index < slots_.size(); ++index) {
    auto& slot = slots_[index];
    if (!slot.live) continue;
    // Prepared backing can reconstruct an idle CPU copy without replacing its image handle.
    if (slot.cachedPixels && (!slot.retainCpuPixels || (slot.prepared && !slot.pins))) {
      if (slot.cpuPixelFrames > 0) {
        --slot.cpuPixelFrames;
      } else {
        setCachedPixels(slot, std::nullopt);
      }
    }
    if (needsBudgetScan || slot.references || slot.pins ||
        slot.inFlight.load(std::memory_order_acquire) != 0) continue;
    if (!slot.cacheKey.empty()) {
      ++warmEntryCount;
      warmBytesUpper += residentBytes(slot);
      if (slot.prepared) warmFilesUpper += slot.prepared->pages.size();
      if (slot.astc) warmFilesUpper += slot.astc->pages.size() + 1;
    }
    if (slot.tiles) {
      const auto [bytes, files] = tileWarmBudgetUpperBound(slot);
      warmBytesUpper += bytes;
      if (!slot.cacheKey.empty()) warmFilesUpper += files;
    }
    // Count shared memory and file handles independently for each owner
    // first. Only a possible budget violation needs the deduplicated totals.
    needsBudgetScan = warmBytesUpper > warmBudgetBytes_ || warmFilesUpper > warmFileLimit ||
      warmEntryCount > warmEntryLimit || (!warmBudgetBytes_ && warmEntryCount != 0);
  }
  std::erase_if(preparedTextures_, [](const auto& entry) { return entry.second.expired(); });
  std::erase_if(preparedPalettes_, [](const auto& entry) { return entry.second.expired(); });
  {
    std::lock_guard lock(preparedPool_->mutex);
    std::erase_if(preparedPool_->pages, [](const auto& entry) { return entry.second.expired(); });
  }
  if (!needsBudgetScan) return;
  auto currentWarmBytes = warmBytes();
  auto overBudget = [&]() {
    return currentWarmBytes > warmBudgetBytes_ || warmCount() > warmEntryLimit ||
      warmFileCount() > warmFileLimit || (warmBudgetBytes_ == 0 && warmCount() != 0);
  };
  if (!overBudget()) return;
  std::vector<std::pair<std::uint64_t, std::size_t>> warmEntries;
  for (std::size_t index = 0; index < slots_.size(); ++index) {
    const auto& slot = slots_[index];
    if (slot.live && slot.references == 0 && slot.pins == 0 &&
        !slot.cacheKey.empty() &&
        slot.inFlight.load(std::memory_order_acquire) == 0) {
      warmEntries.emplace_back(slot.lastUsedSerial, index);
    }
  }
  std::sort(warmEntries.begin(), warmEntries.end());
  for (const auto& entry : warmEntries) {
    if (!overBudget()) break;
    const std::size_t index = entry.second;
    auto& slot = slots_[index];
    if (!slot.live || slot.references != 0 || slot.pins != 0 ||
        slot.cacheKey.empty() ||
        slot.inFlight.load(std::memory_order_acquire) != 0) continue;
    destroySlot(index);
    currentWarmBytes = warmBytes();
    ++budgetEvictions_;
  }
}

void ImageStore::clearPrepared(Slot& slot) {
  if (slot.tiles) ++textureEpoch_;
  slot.tiles.reset();
  if (!slot.prepared) return;
  if (std::any_of(slot.prepared->blockTextures.begin(),
      slot.prepared->blockTextures.end(), [](const auto& textures) { return textures.atlas || textures.table; })) ++textureEpoch_;
  slot.prepared->clearBlockTextures();
  for (auto& page : slot.prepared->pages) {
    if (!page.sharedPremultipliedTexture && page.premultipliedTexture && page.premultipliedTexture != page.texture) glDeleteTextures(1, &page.premultipliedTexture);
    if (!page.sharedTexture && page.texture) glDeleteTextures(1, &page.texture);
  }
  gpuBytes_ -= slot.prepared->gpuBytes;
  for (const auto image : slot.prepared->cellImages) {
    if (!image) continue;
    for (auto it = recentBlockRegions_.begin(); it != recentBlockRegions_.end();) {
      if (it->region == image) {
        blockRegionCacheBytes_ -= it->bytes;
        it = recentBlockRegions_.erase(it);
      } else {
        ++it;
      }
    }
    release(image);
  }
  slot.prepared.reset();
}

bool ImageStore::installPrepared(const std::filesystem::path& sourcePath,
                                const std::filesystem::path& directory,
                                PreparedImageDescriptor descriptor,
                                const std::string& expectedSourceIdentity,
                                const std::vector<std::string>* pageIdentities, std::vector<std::string>* capturedPages,
                                const std::string& backingHash, const std::vector<std::string>* pageHashes,
                                const std::string& textureHash) {
  if (descriptor.version != 1 || descriptor.halo < 1 || descriptor.halo > 32 || !checkedImageExtent(descriptor.width, descriptor.height,
      16384, 128U * 1024U * 1024U)) return false;
  auto canonicalSource = sourcePath;
  std::string sourceIdentity = expectedSourceIdentity;
  if (pageIdentities) {
    if (sourceIdentity.empty() || pageIdentities->size() != descriptor.pages.size()) return false;
  } else {
    std::string actual;
    if (!identifyImageFile(canonicalSource, actual)) return false;
    if (sourceIdentity.empty()) sourceIdentity = std::move(actual);
    else if (sourceIdentity != actual &&
             !(validContentHash(backingHash) && canVerifyContent(sourceIdentity, actual))) return false;
  }
  if ((!backingHash.empty() && !validContentHash(backingHash)) ||
      (!textureHash.empty() && !validContentHash(textureHash)) ||
      (pageHashes && (pageHashes->size() != descriptor.pages.size() ||
        !std::all_of(pageHashes->begin(), pageHashes->end(), validContentHash)))) return false;
  auto spec = std::make_shared<PreparedSpec>();
  const bool astc = descriptor.compression == "astc-4x4";
  if (!descriptor.compression.empty() && !astc) return false;
  if (astc && (descriptor.uniform || descriptor.blockGrid || !descriptor.cells.empty() ||
      descriptor.pages.empty() || descriptor.pages.size() > 2)) return false;
  if (!astc && !descriptor.uniform && descriptor.cells.empty()) return false;
  std::size_t area = 0;
  for (const auto& cell : descriptor.cells) {
    const auto& r = cell.rect; const auto& c = cell.crop; const auto& a = cell.atlas;
    if (r[0] < 0 || r[1] < 0 || r[2] <= 0 || r[3] <= 0 ||
        r[0] > descriptor.width - r[2] || r[1] > descriptor.height - r[3] ||
        c[0] < 0 || c[1] < 0 || c[2] < 0 || c[3] < 0 ||
        c[0] > r[2] - c[2] || c[1] > r[3] - c[3]) return false;
    if (c[2] && c[3]) {
      if (cell.page < 0 || static_cast<std::size_t>(cell.page) >= descriptor.pages.size()) return false;
      const auto& page = descriptor.pages[cell.page];
      if (a[2] != c[2] || a[3] != c[3] || a[0] < descriptor.halo || a[1] < descriptor.halo ||
          a[0] + a[2] + descriptor.halo > page.width || a[1] + a[3] + descriptor.halo > page.height) return false;
    }
    area += static_cast<std::size_t>(r[2]) * r[3];
  }
  if (!validBlockGrid(descriptor)) return false;
  if (!astc && !descriptor.uniform) {
    if (area != static_cast<std::size_t>(descriptor.width) * descriptor.height) return false;
    if (descriptor.blockGrid) {
      constexpr int block = 64;
      const auto& grid = *descriptor.blockGrid;
      const int frameWidth = grid[1], frameHeight = grid[2];
      const int blocksPerFrameX = (frameWidth + block - 1) / block;
      const int blocksPerFrameY = (frameHeight + block - 1) / block;
      const int blocksAcross = blocksPerFrameX * (descriptor.width / frameWidth);
      const int totalBlocks = blocksAcross * blocksPerFrameY * (descriptor.height / frameHeight);
      std::vector<std::uint8_t> occupied(static_cast<std::size_t>(totalBlocks));
      for (const auto& cell : descriptor.cells) {
        const auto& r = cell.rect;
        const int frameX = r[0] / frameWidth, frameY = r[1] / frameHeight;
        const int localX = r[0] % frameWidth, localY = r[1] % frameHeight;
        const int firstX = frameX * blocksPerFrameX + localX / block;
        const int lastX = frameX * blocksPerFrameX + (localX + r[2] + block - 1) / block;
        const int firstY = frameY * blocksPerFrameY + localY / block;
        const int lastY = frameY * blocksPerFrameY + (localY + r[3] + block - 1) / block;
        for (int y = firstY; y < lastY; ++y)
          for (int x = firstX; x < lastX; ++x) {
            const auto index = static_cast<std::size_t>(y) * blocksAcross + x;
            if (occupied[index]) return false;
            occupied[index] = 1;
          }
      }
    } else {
      for (std::size_t i = 0; i < descriptor.cells.size(); ++i)
        for (std::size_t j = 0; j < i; ++j) {
          const auto& a = descriptor.cells[i].rect; const auto& b = descriptor.cells[j].rect;
          if (a[0] < b[0] + b[2] && b[0] < a[0] + a[2] &&
              a[1] < b[1] + b[3] && b[1] < a[1] + a[3]) return false;
        }
    }
  }
  if (descriptor.blockChannels && (!descriptor.blockGrid || *descriptor.blockChannels < 0 || *descriptor.blockChannels > 2)) return false;
  for (const auto& page : descriptor.pages) {
    if (page.width <= 0 || page.height <= 0 || page.width > (astc ? 8192 : 2048) || page.height > (astc ? 8192 : 2048) ||
        (astc && (page.width != descriptor.width || page.height != descriptor.height || page.path.extension() != ".astc")) ||
        page.path.empty() || page.path.is_absolute() || page.path.has_parent_path()) return false;
    PreparedSpec::Page prepared;
    prepared.path = directory / page.path;
    if (pageIdentities) {
      prepared.identity = pageIdentities->at(spec->pages.size());
      if (prepared.identity.empty()) return false;
    } else if (!packedFiles_.empty()) {
      auto source = openPreparedFile(prepared.path);
      if (!source) return false;
      prepared.path = source->path(); prepared.identity = source->key();
    } else if (!identifyImageFile(prepared.path, prepared.identity)) return false;
    if (pageHashes) prepared.expectedHash = pageHashes->at(spec->pages.size());
    spec->pages.push_back(std::move(prepared));
  }
  if (capturedPages) for (const auto& page : spec->pages) capturedPages->push_back(page.identity);
  if (!descriptor.textureArtifact.empty()) {
    if (descriptor.textureArtifact != "texture.pmtx" || !descriptor.framePages || astc || descriptor.uniform) return false;
    spec->texturePath = directory / descriptor.textureArtifact;
    spec->textureHash = textureHash;
  }
  spec->descriptor = std::move(descriptor);
  spec->sourceIdentity = sourceIdentity;
  spec->sourceHash = backingHash;
  preparedSources_[canonicalSource.string()] = std::move(spec);
  return true;
}

bool ImageStore::pngNeedsSeparateUpload(const ImageFileSource& source) {
#ifdef PMJS_HAS_SKIA65
  auto read = [&](std::size_t offset, std::span<std::uint8_t> bytes) {
    if (offset > source.size_ || bytes.size() > source.size_ - offset) return false;
    return pread(source.descriptor_, bytes.data(), bytes.size(), source.offset_ + offset) ==
      static_cast<ssize_t>(bytes.size());
  };
  const std::size_t pngOffset = source.encryptionKey_ ? 16 : 0;
  std::array<std::uint8_t, 8> header;
  if (!read(pngOffset, header)) return false;
  if (source.encryptionKey_) {
    for (std::size_t i = 0; i < header.size(); ++i) header[i] ^= (*source.encryptionKey_)[i];
  }
  if (png_sig_cmp(header.data(), 0, header.size()) != 0) return false;
  bool icc = false, chromaticities = false, gamma = false;
  // IHDR has a fixed 13-byte payload. Color metadata precedes image data.
  for (std::size_t offset = pngOffset + 33; read(offset, header);) {
    const auto* type = header.data() + 4;
    if (std::memcmp(type, "IDAT", 4) == 0) return icc || (chromaticities && gamma);
    if (std::memcmp(type, "sRGB", 4) == 0) return false;
    icc |= std::memcmp(type, "iCCP", 4) == 0;
    chromaticities |= std::memcmp(type, "cHRM", 4) == 0;
    gamma |= std::memcmp(type, "gAMA", 4) == 0;
    const auto size = std::uint32_t(header[0]) << 24 | std::uint32_t(header[1]) << 16 |
      std::uint32_t(header[2]) << 8 | header[3];
    if (source.size_ - offset < 12 || size > source.size_ - offset - 12) break;
    offset += 12 + size;
  }
#else
  (void)source;
#endif
  return false;
}

std::shared_ptr<ImageStore::PreparedLoad> ImageStore::capturePrepared(
    const ImageFileSource& source, const std::string& tileSet) const {
  if (!tileSet.empty()) {
    auto tiles = captureTileLoad(source, tileSet);
    if (!tiles) return nullptr;
    auto load = std::make_shared<PreparedLoad>(); load->tiles = std::move(tiles); return load;
  }
  const PreparedBacking* prototype = nullptr;
  std::shared_ptr<const PreparedSpec> spec;
  const auto cached = pathCache_.find(source.key());
  if (cached != pathCache_.end() && inspect(cached->second)) {
    prototype = slots_[(cached->second & indexMask) - 1U].prepared.get();
    if (prototype) spec = prototype->spec;
  }
  const auto found = preparedSources_.find(source.path().string());
  if (!spec && found != preparedSources_.end() && found->second->sourceIdentity != source.fileIdentity() &&
      !(validContentHash(found->second->sourceHash) && canVerifyContent(found->second->sourceIdentity, source.fileIdentity()))) {
    preparationInvalidations_->fetch_or(1, std::memory_order_relaxed);
    preparationFailures_->record(source.path().string());
    return nullptr;
  }
  if (!spec && found == preparedSources_.end()) return nullptr;
  if (!source.validEncryptionKey()) return nullptr;
  // Prepared pages contain Canvas colors and cannot restore the encoded WebGL samples.
  if (pngNeedsSeparateUpload(source)) return nullptr;
  auto load = std::make_shared<PreparedLoad>();
  load->invalidations = preparationInvalidations_;
  load->failures = preparationFailures_; load->sourceName = source.path().string();
  if (!spec) spec = found->second;
  if (!source.unchanged()) {
    preparationInvalidations_->fetch_or(1, std::memory_order_relaxed);
    preparationFailures_->record(source.path().string());
    return nullptr;
  }
  load->backing = std::make_shared<PreparedBacking>();
  auto& backing = *load->backing;
  backing.spec = spec;
  backing.pageDecodes = preparedPageDecodes_;
  backing.pool = preparedPool_;
  if (spec->descriptor.compression == "astc-4x4" ||
      (spec->pages.empty() && !spec->texturePath.empty())) {
    load->original.reset(new ImageFileSource());
    auto& captured = *load->original;
    captured.descriptor_ = fcntl(source.descriptor_, F_DUPFD_CLOEXEC, 0);
    if (captured.descriptor_ < 0) return nullptr;
    captured.size_ = source.size_; captured.fileSize_ = source.fileSize_;
    captured.offset_ = source.offset_; captured.modifiedSeconds_ = source.modifiedSeconds_;
    captured.modifiedNanoseconds_ = source.modifiedNanoseconds_;
    captured.path_ = source.path_; captured.key_ = source.key_; captured.fileIdentity_ = source.fileIdentity_;
    captured.encryptionKey_ = source.encryptionKey_;
    backing.originalSource = load->original;
  }
  if (spec->sourceIdentity != source.fileIdentity() || (source.coarseTime_ && !spec->sourceHash.empty())) {
    load->sourceToVerify.reset(new ImageFileSource());
    auto& captured = *load->sourceToVerify;
    captured.descriptor_ = fcntl(source.descriptor_, F_DUPFD_CLOEXEC, 0);
    if (captured.descriptor_ < 0) return nullptr;
    captured.size_ = source.size_; captured.fileSize_ = source.fileSize_;
    captured.offset_ = source.offset_; captured.modifiedSeconds_ = source.modifiedSeconds_;
    captured.modifiedNanoseconds_ = source.modifiedNanoseconds_;
    captured.path_ = source.path_; captured.key_ = source.fileIdentity();
  }
  backing.textureSource = (prototype && prototype->textureSource) ? prototype->textureSource :
    spec->texturePath.empty() ? nullptr : openPreparedFile(spec->texturePath);
  backing.pages.reserve(spec->pages.size());
  for (std::size_t i = 0; i < spec->pages.size(); ++i) {
    const auto& pageSpec = spec->pages[i];
    auto file = (prototype && i < prototype->pages.size() && prototype->pages[i].source) ?
      prototype->pages[i].source : openPreparedFile(pageSpec.path);
    if (!file || (file->key() != pageSpec.identity &&
        !(validContentHash(pageSpec.expectedHash) && file->canVerifyAgainst(pageSpec.identity)))) {
      preparationInvalidations_->fetch_or(1, std::memory_order_relaxed);
      preparationFailures_->record(source.path().string());
      return nullptr;
    }
    PreparedBacking::Page captured;
    captured.spec = &pageSpec;
    captured.source = std::move(file);
    captured.verifyHash = captured.source->key() != pageSpec.identity ||
      (captured.source->coarseTime_ && !pageSpec.expectedHash.empty());
    backing.pages.push_back(std::move(captured));
  }
  return load;
}

std::shared_ptr<ImageFileSource> ImageStore::capturePreparedFallback(const PreparedLoad& load) {
  return load.tiles ? nullptr : load.original;
}

std::optional<ImagePixels> ImageStore::decodePreparedFallback(const PreparedLoad& load) const {
  if (load.tiles) return decodeTileFallback(*load.tiles);
  return load.original ? decodeFile(*load.original) : std::nullopt;
}

bool ImageStore::validatePreparedTileBytes(PreparedLoad& load,
    std::span<const std::uint8_t> bytes, bool retainCpu) {
  return load.tiles && tileBytesMatch(*load.tiles, bytes) && validatePrepared(load, retainCpu);
}

bool ImageStore::validatePrepared(PreparedLoad& load, bool retainCpu) {
  if (load.tiles) { load.validated = validateTileLoad(*load.tiles, retainCpu); return load.validated; }
  auto& backing = *load.backing;
  if (!load.validated) {
    const auto invalid = [&load]() {
      if (load.invalidations) load.invalidations->fetch_or(1, std::memory_order_relaxed);
      if (load.failures) load.failures->record(load.sourceName);
      return false;
    };
    if (load.sourceToVerify) {
      // The receipt covers the backing bytes, including any encryption header.
      const auto& source = *load.sourceToVerify;
      if (!fileRangeMatches(source.descriptor_, source.offset_, source.size_, backing.spec->sourceHash) ||
          !source.unchanged()) return invalid();
      load.sourceToVerify.reset();
    }
    const bool deferRecovery = !retainCpu && backing.textureSource &&
      validContentHash(backing.spec->textureHash) && std::all_of(backing.pages.begin(), backing.pages.end(),
        [](const auto& page) { return validContentHash(page.spec->expectedHash); });
    std::size_t stagedFrameBytes = 0, stagedFrames = 0;
    for (std::size_t i = 0; i < backing.pages.size(); ++i) {
      const auto& dimensions = backing.spec->descriptor.pages[i];
      const auto pageBytes = static_cast<std::size_t>(dimensions.width) * dimensions.height * 4U;
      const bool stageFrame = deferRecovery && backing.hasFrameGrid() && stagedFrames < 4 &&
        pageBytes <= preparedPageCacheBudget - stagedFrameBytes;
      if (!backing.spec->texturePath.empty()) ++pmtxOrdinaryValidationReads_;
      if (deferRecovery && !stageFrame) {
        auto& page = backing.pages[i];
        const auto bytes = page.source ? readCapturedBytes(*page.source) : std::nullopt;
        if (!bytes || !contentHashMatches(*bytes, page.spec->expectedHash)) return invalid();
        page.verifyHash = true;
        continue;
      }
      if (stageFrame) backing.pages[i].verifyHash = true;
      if (backing.spec->descriptor.compression == "astc-4x4") {
        const auto& page = backing.pages[i];
        const auto bytes = page.source ? readCapturedBytes(*page.source) : std::nullopt;
        if (!bytes || !validAstc4x4(*bytes, backing.spec->descriptor.width, backing.spec->descriptor.height) ||
            (page.verifyHash && !contentHashMatches(*bytes, page.spec->expectedHash))) return invalid();
      } else if (!preparedSparsePage(backing, i) && !preparedPixels(backing, i)) return invalid();
      if (stageFrame) {
        const auto& page = backing.pages[i];
        const auto bytes = page.pixels ? page.pixels->rgba.capacity() : page.sparse->cpuBytes();
        if (bytes <= preparedPageCacheBudget - stagedFrameBytes) {
          stagedFrameBytes += bytes;
          ++stagedFrames;
        } else {
          backing.pages[i].setPixels({});
          backing.pages[i].setSparse({});
        }
      } else if (!retainCpu && backing.textureSource) {
        backing.pages[i].setPixels({});
        backing.pages[i].setSparse({});
      }
    }
    load.validated = true;
  }
  if (retainCpu && !load.pixels &&
      checkedImageExtent(backing.spec->descriptor.width, backing.spec->descriptor.height, 16384)) {
    if (!backing.spec->texturePath.empty() && backing.spec->descriptor.compression != "astc-4x4")
      ++pmtxFullSourceReconstructions_;
    load.pixels = (backing.spec->descriptor.compression == "astc-4x4" ||
                   (backing.pages.empty() && !backing.spec->texturePath.empty())) ?
      (load.original ? decodeFile(*load.original) : std::nullopt) :
      readPreparedRegion(backing, 0, 0, backing.spec->descriptor.width, backing.spec->descriptor.height);
    for (auto& page : backing.pages) page.setPixels({});
    if (!load.pixels) return false;
  }
  return true;
}

std::optional<ImageInfo> ImageStore::acquirePrepared(const ImageFileSource& source,
                                                     bool retainCpu) {
  if (auto cached = acquireCached(source)) {
    if (retainCpu) retainCpuPixels(cached->handle);
    return cached;
  }
  auto load = capturePrepared(source);
  if (!load || !validatePrepared(*load, retainCpu)) return std::nullopt;
  return installPreparedLoad(source, std::move(load), retainCpu);
}

std::optional<ImageInfo> ImageStore::installPreparedLoad(const ImageFileSource& source,
    std::shared_ptr<PreparedLoad> load, bool retainCpu) {
  if (!load || !load->validated) return std::nullopt;
  // Keep the captured snapshot available if page allocation needs fallback.
  if (load->tiles) return installTileLoad(load->tiles, retainCpu);
  auto pixels = std::move(load->pixels);
  if (auto cached = acquireCached(source)) {
    auto& slot = slots_[(cached->handle & indexMask) - 1U];
    if (retainCpu && pixels && slot.prepared) {
      setCachedPixels(slot, std::move(pixels));
      slot.retainCpuPixels = true;
      slot.cpuPixelFrames = 0;
      for (auto& page : slot.prepared->pages) page.setPixels({});
    } else if (retainCpu) retainCpuPixels(cached->handle);
    return cached;
  }
  if (load->backing->spec->descriptor.compression == "astc-4x4") {
    GLint maxTexture = 0; glGetIntegerv(GL_MAX_TEXTURE_SIZE, &maxTexture);
    if (retainCpu || !supportsAstc() || load->backing->spec->descriptor.width > maxTexture ||
        load->backing->spec->descriptor.height > maxTexture) {
      if (!pixels && load->original) pixels = decodeFile(*load->original);
      return pixels ? installDecoded(source, std::move(*pixels), retainCpu) : std::nullopt;
    }
    auto image = createRgba(1, 1, nullptr);
    if (!image) return std::nullopt;
    auto& slot = slots_[(image->handle & indexMask)-1U];
    glDeleteTextures(1, &slot.texture); slot.texture = 0; gpuBytes_ -= 4;
    slot.width = load->backing->spec->descriptor.width; slot.height = load->backing->spec->descriptor.height;
    slot.storage = grayscaleStorage(1); slot.compressedBytes = astc4x4Bytes(slot.width, slot.height);
    slot.astc = std::make_shared<Slot::AstcBacking>();
    slot.astc->original = load->original;
    for (const auto& page : load->backing->pages) slot.astc->pages.push_back(page.source);
    slot.gpuOnly = false; slot.knownAllZero = false; slot.opaque = slot.astc->pages.size() == 1;
    slot.opacityRevision = slot.contentRevision;
    slot.cacheKey = source.key(); slot.sourcePath = source.path();
    pathCache_.emplace(slot.cacheKey, image->handle); ++preparedHits_;
    return inspect(image->handle);
  }
  auto cacheKey = source.key();
  auto sourcePath = source.path();
  auto backing = std::move(load->backing);
  const auto& descriptor = backing->spec->descriptor;
  backing->cellImages.assign(3 * backing->spec->descriptor.cells.size() + 1, 0);
  backing->colors.resize(2 * backing->spec->descriptor.cells.size());
  std::size_t index = 0;
  while (index < slots_.size() && slots_[index].live) ++index;
  if (index >= indexMask) return std::nullopt;
  if (index == slots_.size()) slots_.emplace_back();
  auto& slot = slots_[index];
  slot.prepared = std::move(backing);
  slot.width = descriptor.width; slot.height = descriptor.height;
  slot.storage = {};
  ++slot.contentRevision;
  slot.texture = slot.premultipliedTexture = 0;
  slot.references = 1; slot.pins = 0; slot.inFlight.store(0);
  slot.cacheKey = std::move(cacheKey); slot.sourcePath = std::move(sourcePath);
  slot.gpuOnly = slot.renderTarget = slot.premultiplied = false;
  slot.knownAllZero = descriptor.uniform ?
      std::all_of(descriptor.uniform->begin(), descriptor.uniform->end(),
                  [](std::uint8_t v) { return v == 0; }) :
      std::all_of(descriptor.cells.begin(), descriptor.cells.end(),
                  [](const PreparedImageCell& cell) {
                    return (cell.crop[2] == 0 || cell.crop[3] == 0) &&
                      std::all_of(cell.fill.begin(), cell.fill.end(), [](std::uint8_t v) { return v == 0; });
                  });
  if (const auto* known = storageDecision(source, slot.prepared->spec.get());
      known && known->hasPixelFacts &&
      known->width == slot.width && known->height == slot.height) {
    ++storageDecisionHits_;
    slot.knownAllZero = known->allZero;
    slot.opaque = known->opaque;
    slot.opacityRevision = slot.contentRevision;
  }
  slot.retainCpuPixels = retainCpu; setCachedPixels(slot, std::move(pixels));
  slot.cpuPixelFrames = retainCpu ? retainedCpuIdleFrames : 0;
  slot.mipmapsReady = slot.premultipliedMipmapsReady = false;
  slot.mipmapBytes = slot.premultipliedMipmapBytes = 0;
  slot.live = true; markUsed(slot); ++liveCount_; ++preparedHits_;
  const auto handle = makeHandle(index, slot.generation);
  try {
    for (auto& page : slot.prepared->pages) page.publish(cpuMemory_);
    pathCache_.emplace(slot.cacheKey, handle);
    // Upload a bounded set of immutable pages before publishing image readiness.
    // Larger page sets remain pageable rather than expanding the source sheet.
    std::size_t staged = 0;
    if (!descriptor.framePages && hasPaletteStorage(handle)) for (std::size_t page=0; page<slot.prepared->pages.size(); ++page) {
      const auto& dimensions = slot.prepared->spec->descriptor.pages[page];
      const auto bytes = static_cast<std::size_t>(dimensions.width)*dimensions.height*4U;
      if (bytes>preparedPageCacheBudget-staged) break;
      if (!preparedPage(slot,page,true)) break;
      staged += bytes;
    }
    trimPreparedPages();
  } catch (...) {
    destroySlot(index);
    throw;
  }
  return inspect(handle);
}

void ImageStore::trimPreparedPages() const {
  // Shared CPU pages stay resident until the global byte budget needs space.
  std::vector<std::pair<std::uint64_t, PreparedBacking::Page*>> pages;
  std::size_t bytes = 0;
  std::unordered_set<const void*> seen;
  for (auto& slot : slots_) if (slot.live && slot.prepared) {
    for (auto& page : slot.prepared->pages) if (page.pixels || page.sparse) {
      if (page.pixels && seen.insert(page.pixels.get()).second) bytes += page.pixels->rgba.capacity();
      if (page.sparse && seen.insert(page.sparse.get()).second) bytes += page.sparse->cpuBytes();
      pages.emplace_back(page.shared->lastCpuUse.load(std::memory_order_relaxed), &page);
    }
  }
  if (bytes <= preparedPageCacheBudget) return;
  std::stable_sort(pages.begin(), pages.end(), [](const auto& a, const auto& b) {
    return a.first < b.first;
  });
  for (auto& [serial, page] : pages) {
    if (bytes <= preparedPageCacheBudget) break;
    if (page->pixels) {
      const auto* storage = page->pixels.get();
      bytes -= page->pixels->rgba.capacity();
      for (auto& [otherSerial, other] : pages) {
        (void)otherSerial;
        if (other->pixels.get() == storage) other->setPixels({});
      }
    }
    if (bytes <= preparedPageCacheBudget) break;
    if (page->sparse) {
      const auto* storage = page->sparse.get();
      bytes -= page->sparse->cpuBytes();
      for (auto& [otherSerial, other] : pages) {
        (void)otherSerial;
        if (other->sparse.get() == storage) other->setSparse({});
      }
    }
  }
}

std::vector<std::array<float,4>> ImageStore::preparedSpriteParts(ImageHandle handle,
    const std::array<float,4>& source) const {
  const auto logical = inspect(handle);
  if (!logical || source[0]<0 || source[1]<0 || source[2]<=0 || source[3]<=0 ||
      source[0]+source[2]>logical->width || source[1]+source[3]>logical->height) return {};
  const auto& slot = slots_[(handle & indexMask)-1U];
  if (!slot.prepared || slot.tiles || slot.prepared->spec->descriptor.uniform) return {};
  const auto& backing = *slot.prepared;
  const double bytes = (std::ceil(source[2])+2*backing.spec->descriptor.halo+1)*
    (std::ceil(source[3])+2*backing.spec->descriptor.halo+1)*4;
  if (bytes <= preparedPageSplitThresholdBytes()) return {};
  std::vector<std::array<float,4>> parts;
  double area = 0;
  for (const auto& cell : backing.spec->descriptor.cells) {
    const auto& r = cell.rect;
    const float x=std::max(source[0],float(r[0])), y=std::max(source[1],float(r[1]));
    const float right=std::min(source[0]+source[2],float(r[0]+r[2]));
    const float bottom=std::min(source[1]+source[3],float(r[1]+r[3]));
    if (right<=x || bottom<=y) continue;
    if (std::any_of(cell.fill.begin(),cell.fill.end(),[](auto v){return v!=0;}) || !cell.crop[2] || !cell.crop[3]) return {};
    parts.push_back({x,y,right-x,bottom-y});
    area += double(right-x)*(bottom-y);
  }
  if (parts.size()<2 || std::abs(area-double(source[2])*source[3])>0.001) return {};
  return parts;
}

std::size_t ImageStore::preparedPageTextureBytes() const {
  std::unordered_set<const SharedTexture*> seen;
  std::size_t bytes = 0;
  for (const auto& slot : slots_) if (slot.live && slot.prepared)
    for (const auto& page : slot.prepared->pages)
      for (const auto& texture : {page.sharedTexture, page.sharedPremultipliedTexture})
        if (texture && seen.insert(texture.get()).second) bytes += texture->bytes;
  return bytes;
}

void ImageStore::trimPreparedPageTextures() {
  std::unordered_map<const SharedTexture*, std::size_t> refCounts;
  std::vector<PreparedBacking::Page*> pages;
  std::size_t bytes = 0;
  for (auto& slot : slots_) if (slot.live && slot.prepared) {
    for (auto& page : slot.prepared->pages) {
      if (!page.sharedTexture && !page.sharedPremultipliedTexture) continue;
      pages.push_back(&page);
      for (const auto& texture : {page.sharedTexture, page.sharedPremultipliedTexture}) {
        if (!texture) continue;
        if (refCounts[texture.get()]++ == 0) bytes += texture->bytes;
      }
    }
  }
  if (bytes <= preparedPageCacheBudget) return;
  std::stable_sort(pages.begin(), pages.end(), [](const auto* a, const auto* b) {
    return a->lastGpuUse < b->lastGpuUse;
  });
  for (auto* page : pages) {
    if (bytes <= preparedPageCacheBudget) break;
    for (auto* texture : {&page->sharedTexture, &page->sharedPremultipliedTexture}) {
      if (!*texture) continue;
      const auto it = refCounts.find(texture->get());
      if (it != refCounts.end() && --(it->second) == 0) {
        bytes -= (*texture)->bytes;
      }
      texture->reset();
    }
    page->texture = page->premultipliedTexture = 0;
  }
}

bool ImageStore::visitResidentImages(ImageHandle handle, const ResidentImageVisitor& visitor) const {
  const auto info = inspect(handle);
  if (!info) return false;
  const auto& slot = slots_[(handle & indexMask) - 1U];
  if (slot.cachedPixels) visitor("cpu-rgba", &*slot.cachedPixels, "");
  const auto texture = [&](const std::string& name, GLuint id, int width, int height,
                           ImageChannelStorage storage) {
    if (!id) return;
    const auto pixels = readTexturePixels({0, width, height, id}, storage);
    visitor(name, pixels ? &*pixels : nullptr, pixels ? "" : "texture cannot be read as RGBA");
  };
  texture("gpu-texture", slot.texture, slot.width, slot.height, slot.storage);
  if (slot.premultipliedTexture && slot.premultipliedTexture != slot.texture &&
      (!slot.prepared || slot.prepared->uploadedBands.empty()))
    texture("gpu-premultiplied", slot.premultipliedTexture, slot.width, slot.height, slot.storage);
  const auto palette = [&](const std::string& name, const std::shared_ptr<PaletteBacking>& backing, int width, int height) {
    if (!backing) return;
    if (backing->blocks) {
      visitor(name, nullptr, "sparse GPU palette requires its resident CPU page for a color preview");
      return;
    }
    Slot view;
    view.width = width; view.height = height; view.palette = backing;
    const auto pixels = readPalettePixels(view);
    visitor(name, pixels ? &*pixels : nullptr, pixels ? "" : "palette cannot be read as RGBA");
  };
  palette("gpu-palette", slot.palette, slot.width, slot.height);
  if (slot.prepared) {
    const auto& backing = *slot.prepared;
    for (std::size_t i = 0; i < backing.pages.size(); ++i) {
      const auto& page = backing.pages[i];
      const auto name = "page-" + std::to_string(i);
      const auto& extent = backing.spec->descriptor.pages[i];
      if (page.pixels) visitor(name + "-cpu-rgba", page.pixels.get(), "");
      if (page.sparse) {
        auto decoded = page.sparse->pixels();
        const ImagePixels pixels{decoded.width, decoded.height, std::move(decoded.rgba)};
        visitor(name + "-cpu-palette-expanded", &pixels, "");
      }
      texture(name + "-gpu", page.texture, extent.width, extent.height, page.storage);
      texture(name + "-gpu-premultiplied", page.premultipliedTexture, extent.width, extent.height, page.storage);
      if (!page.sparse || !page.palette || !page.palette->blocks)
        palette(name + "-gpu-palette", page.palette, extent.width, extent.height);
    }
    for (const auto child : backing.cellImages) if (child && child != handle)
      visitResidentImages(child, [&](const auto& kind, const auto* pixels, const auto& reason) {
        visitor("frame-" + std::to_string(child) + "-" + kind, pixels, reason);
      });
    if (backing.channelAtlas || backing.blockTextures[0].atlas || backing.blockTextures[1].atlas)
      visitor("gpu-block-storage", nullptr, "block-encoded GPU backing has no RGBA export");
  }
  if (slot.tiles) visitResidentTileImages(*slot.tiles, visitor);
  return true;
}

std::optional<ImagePixels> ImageStore::readPixelsRegion(ImageHandle handle,
    int x, int y, int width, int height) const {
  auto info = inspect(handle);
  const auto extent = checkedImageExtent(width, height, 16384);
  if (!info || !extent || x < 0 || y < 0 || x > info->width - width ||
      y > info->height - height) return std::nullopt;
  const auto& slot = slots_[(handle & indexMask) - 1U];
  if (slot.prepared && slot.cachedPixels) {
    slot.cpuPixelFrames = slot.retainCpuPixels ? retainedCpuIdleFrames : 60;
    const auto& full = *slot.cachedPixels;
    ImagePixels result{width, height, std::vector<std::uint8_t>(extent->rgbaBytes)};
    for (int row = 0; row < height; ++row)
      std::copy_n(full.rgba.data() + (static_cast<std::size_t>(y + row) * full.width + x) * 4,
                  static_cast<std::size_t>(width) * 4, result.rgba.data() + static_cast<std::size_t>(row) * width * 4);
    return result;
  }
  // Prepared files remain authoritative when a GPU palette view also exists.
  if (slot.palette && !slot.prepared) return readPalettePixels(slot, std::array<int, 4>{x, y, width, height});
  if (slot.tiles) return readTileRegion(slot, x, y, width, height);
  if (!slot.prepared) {
    // Mutable GPU surfaces are read on demand; never retain a stale CPU copy.
    if (slot.gpuOnly || slot.renderTarget || slot.externalCpuOwner)
      return readTexturePixels(*info, slot.storage, std::array<int, 4>{x, y, width, height});
    auto* full = readPixels(handle);
    if (!full) {
      setCachedPixels(slot, readTexturePixels(*info, slot.storage));
      full = slot.cachedPixels ? &*slot.cachedPixels : nullptr;
    }
    if (!full) return std::nullopt;
    if (!slot.retainCpuPixels) slot.cpuPixelFrames = 60;
    ImagePixels result{width, height, std::vector<std::uint8_t>(extent->rgbaBytes)};
    for (int row = 0; row < height; ++row)
      std::copy_n(full->rgba.data() + (static_cast<std::size_t>(y + row) * full->width + x) * 4,
                  static_cast<std::size_t>(width) * 4, result.rgba.data() + static_cast<std::size_t>(row) * width * 4);
    return result;
  }
  ++preparedRegionReads_;
  if (!slot.prepared->pages.empty() && !slot.prepared->spec->texturePath.empty()) ++pmtxOrdinaryCpuRegionReads_;
  bool acquired = false;
  auto result = readPreparedRegion(*slot.prepared, x, y, width, height, &acquired);
  if (acquired) trimPreparedPages();
  return result;
}

std::optional<ImagePixels> ImageStore::readPreparedRegion(PreparedBacking& backing,
    int x, int y, int width, int height, bool* acquired) {
  const auto extent = checkedImageExtent(width, height, 16384);
  if (!extent) return std::nullopt;
  ImagePixels result{width, height, std::vector<std::uint8_t>(extent->rgbaBytes)};
  if (!readPreparedRegionInto(backing, x, y, width, height, result, 0, 0, acquired))
    return std::nullopt;
  return result;
}

namespace {
bool readTextureArtifactRegion(const std::filesystem::path& path, int x, int y,
    int width, int height, ImagePixels& destination, int destinationX, int destinationY) {
  std::unique_ptr<FILE, int(*)(FILE*)> file(std::fopen(path.c_str(), "rb"), &std::fclose);
  if (!file || std::fseek(file.get(), 0, SEEK_END) != 0) return false;
  const long fileSize = std::ftell(file.get());
  if (fileSize <= 0) return false;
  const TextureReader reader = [&](std::size_t offset, std::span<std::uint8_t> out) -> bool {
    if (offset > static_cast<std::size_t>(fileSize) || out.size() > static_cast<std::size_t>(fileSize) - offset)
      return false;
    if (std::fseek(file.get(), static_cast<long>(offset), SEEK_SET) != 0) return false;
    return std::fread(out.data(), 1, out.size(), file.get()) == out.size();
  };
  const auto layout = readTextureLayout(reader, static_cast<std::size_t>(fileSize));
  if (!layout || layout->kind != TextureKind::FilteredTiles)
    return false;
  if (x < 0 || y < 0 || width <= 0 || height <= 0 ||
      x + width > layout->width || y + height > layout->height) return false;
  std::vector<std::uint8_t> plane0, plane1;
  plane0.resize(static_cast<std::size_t>(layout->planes[0].width) * layout->planes[0].height *
    textureTexelBytes(layout->planes[0].format));
  plane1.resize(static_cast<std::size_t>(layout->planes[1].width) * layout->planes[1].height *
    textureTexelBytes(layout->planes[1].format));
  std::size_t staging = 0;
  const auto consume = [&](std::size_t planeIndex, const TextureChunk& chunk, std::span<const std::uint8_t> data) {
    auto& target = planeIndex == 0 ? plane0 : plane1;
    const auto stride = static_cast<std::size_t>(layout->planes[planeIndex].width) *
      textureTexelBytes(layout->planes[planeIndex].format);
    const auto offset = static_cast<std::size_t>(chunk.y) * stride;
    if (offset + data.size() > target.size()) return false;
    std::memcpy(target.data() + offset, data.data(), data.size());
    return true;
  };
  if (!readTextureChunks(reader, *layout, consume, staging)) return false;
  const auto dstStride = static_cast<std::size_t>(destination.width) * 4U;
  const int cols = (layout->width + 15) / 16;
  const int atlasW = static_cast<int>(layout->planes[0].width);
  const auto* table = reinterpret_cast<const std::uint32_t*>(plane1.data());
  auto unpremul = [](std::uint8_t v, std::uint8_t a) -> std::uint8_t {
    if (a == 0) return 0;
    if (a == 255) return v;
    return static_cast<std::uint8_t>(std::min<int>(255, (int(v) * 255 + a / 2) / a));
  };
  for (int row = 0; row < height; ++row) {
    const int sy = y + row;
    const int ty = sy / 16, ly = sy % 16;
    auto* dstRow = destination.rgba.data() + static_cast<std::size_t>(destinationY + row) * dstStride +
      static_cast<std::size_t>(destinationX) * 4U;
    for (int col = 0; col < width; ++col) {
      const int sx = x + col;
      const int tx = sx / 16, lx = sx % 16;
      const std::uint32_t entry = table[static_cast<std::size_t>(ty) * cols + tx];
      if (entry == 0) {
        std::memset(dstRow + col * 4, 0, 4);
        continue;
      }
      const std::uint32_t mode = entry >> 28U;
      const int oy = static_cast<int>((entry >> 12U) & 0xFFFFU) - 1;
      const int ox = static_cast<int>(entry & 0xFFFU) - 1;
      const std::size_t src = (static_cast<std::size_t>(oy + 1 + ly) * atlasW + (ox + 1 + lx)) * 4U;
      if (mode == 1) {
        const std::uint8_t a = plane0[src + 3];
        dstRow[col * 4] = unpremul(plane0[src], a);
        dstRow[col * 4 + 1] = unpremul(plane0[src + 1], a);
        dstRow[col * 4 + 2] = unpremul(plane0[src + 2], a);
        dstRow[col * 4 + 3] = a;
      } else if (mode >= 6) {
        const int ch = static_cast<int>((mode - 6U) * 2U);
        const std::uint8_t a = plane0[src + ch + 1];
        const std::uint8_t v = unpremul(plane0[src + ch], a);
        dstRow[col * 4] = v; dstRow[col * 4 + 1] = v; dstRow[col * 4 + 2] = v; dstRow[col * 4 + 3] = a;
      } else {
        const int ch = static_cast<int>(mode - 2U);
        const std::uint8_t v = plane0[src + ch];
        dstRow[col * 4] = v; dstRow[col * 4 + 1] = v; dstRow[col * 4 + 2] = v; dstRow[col * 4 + 3] = 255;
      }
    }
  }
  return true;
}
}  // namespace

bool ImageStore::readPreparedRegionInto(PreparedBacking& backing, int x, int y,
    int width, int height, ImagePixels& destination, int destinationX,
    int destinationY, bool* acquired) {
  const auto extent = checkedImageExtent(width, height, 16384);
  if (!extent || destination.width <= 0 || destination.height <= 0 ||
      destinationX < 0 || destinationY < 0 ||
      destinationX > destination.width - width ||
      destinationY > destination.height - height || x < 0 || y < 0 ||
      x > backing.spec->descriptor.width - width ||
      y > backing.spec->descriptor.height - height ||
      destination.rgba.size() < static_cast<std::size_t>(destination.width) *
        static_cast<std::size_t>(destination.height) * 4U) return false;
  const auto fillRectangle = [&](int left, int top, int right, int bottom,
                                 const std::array<std::uint8_t, 4>& color) {
    if (left >= right || top >= bottom ||
        std::all_of(color.begin(), color.end(), [](std::uint8_t value) { return value == 0; })) return;
    const auto rowBytes = static_cast<std::size_t>(right - left) * 4U;
    const auto stride = static_cast<std::size_t>(destination.width) * 4U;
    auto* first = destination.rgba.data() +
        static_cast<std::size_t>(destinationY + top - y) * stride +
        static_cast<std::size_t>(destinationX + left - x) * 4U;
    std::copy(color.begin(), color.end(), first);
    for (std::size_t filled = 4; filled < rowBytes;) {
      const auto count = std::min(filled, rowBytes - filled);
      std::memcpy(first + filled, first, count);
      filled += count;
    }
    for (int row = top + 1; row < bottom; ++row)
      std::memcpy(first + static_cast<std::size_t>(row - top) * stride, first, rowBytes);
  };
  if (backing.spec->descriptor.uniform) {
    fillRectangle(x, y, x + width, y + height, *backing.spec->descriptor.uniform);
    return true;
  }
  if (backing.pages.empty() && !backing.spec->texturePath.empty()) {
    if (backing.originalSource) {
      auto decoded = decodeFile(*backing.originalSource);
      if (!decoded || decoded->width != backing.spec->descriptor.width || decoded->height != backing.spec->descriptor.height)
        return false;
      const auto srcStride = static_cast<std::size_t>(decoded->width) * 4U;
      const auto dstStride = static_cast<std::size_t>(destination.width) * 4U;
      const auto rowBytes = static_cast<std::size_t>(width) * 4U;
      for (int row = 0; row < height; ++row) {
        std::memcpy(
          destination.rgba.data() + static_cast<std::size_t>(destinationY + row) * dstStride +
            static_cast<std::size_t>(destinationX) * 4U,
          decoded->rgba.data() + static_cast<std::size_t>(y + row) * srcStride +
            static_cast<std::size_t>(x) * 4U,
          rowBytes);
      }
      return true;
    }
    return readTextureArtifactRegion(backing.spec->texturePath, x, y, width, height, destination, destinationX, destinationY);
  }
  for (const auto& cell : backing.spec->descriptor.cells) {
    const int left = std::max(x, cell.rect[0]), top = std::max(y, cell.rect[1]);
    const int right = std::min(x + width, cell.rect[0] + cell.rect[2]);
    const int bottom = std::min(y + height, cell.rect[1] + cell.rect[3]);
    if (left >= right || top >= bottom) continue;
    // Validated cells do not overlap; zero fill is already initialized.
    fillRectangle(left, top, right, bottom, cell.fill);
    const int cropX = cell.rect[0] + cell.crop[0], cropY = cell.rect[1] + cell.crop[1];
    const int copyLeft = std::max(left, cropX), copyTop = std::max(top, cropY);
    const int copyRight = std::min(right, cropX + cell.crop[2]);
    const int copyBottom = std::min(bottom, cropY + cell.crop[3]);
    if (copyLeft >= copyRight || copyTop >= copyBottom) continue;
    auto& page = backing.pages[cell.page];
    const bool hadSparse = bool(page.sparse);
    const bool sparse = !page.pixels && preparedSparsePage(backing, cell.page);
    const auto* pixels = sparse ? nullptr : preparedPixels(backing, cell.page, acquired);
    if (!sparse && !pixels) return false;
    if (sparse) {
      if (!hadSparse && acquired) *acquired = true;
      page.shared->lastCpuUse.store(backing.pool->cpuClock.fetch_add(1, std::memory_order_relaxed) + 1,
        std::memory_order_relaxed);
    }
    const auto rowBytes = static_cast<std::size_t>(copyRight - copyLeft) * 4U;
    for (int row = copyTop; row < copyBottom; ++row) {
      auto* destinationPixel = destination.rgba.data() +
          (static_cast<std::size_t>(destinationY + row - y) * destination.width +
           destinationX + copyLeft - x) * 4U;
      const int sourceX = cell.atlas[0] + copyLeft - cropX;
      const int sourceY = cell.atlas[1] + row - cropY;
      if (sparse) page.sparse->copyRow(sourceX, sourceY, std::span(destinationPixel, rowBytes));
      else {
        const auto* source = pixels->rgba.data() +
          (static_cast<std::size_t>(sourceY) * pixels->width + sourceX) * 4U;
        std::memcpy(destinationPixel, source, rowBytes);
      }
    }
  }
  return true;
}

void ImageStore::reserveFramePage(PreparedBacking& backing, std::size_t index) {
  if (!backing.spec->descriptor.framePages || backing.pages[index].pixels || backing.pages[index].sparse) return;
  for (;;) {
    std::size_t resident = 0;
    PreparedBacking::Page* oldest = nullptr;
    for (std::size_t i = 0; i < backing.pages.size(); ++i) {
      auto& page = backing.pages[i];
      if (i == index || (!page.pixels && !page.sparse)) continue;
      ++resident;
      if (!oldest || page.shared->lastCpuUse.load(std::memory_order_relaxed) <
          oldest->shared->lastCpuUse.load(std::memory_order_relaxed)) oldest = &page;
    }
    if (resident < 4) return;
    oldest->setPixels({}); oldest->setSparse({});
  }
}

bool ImageStore::preparedSparsePage(PreparedBacking& backing, std::size_t index) {
  reserveFramePage(backing, index);
  auto& page = backing.pages[index];
  if (page.sparse) return true;
  if (page.sparseChecked && !page.sparseFormat) return false;
  page.sparseChecked = true;
  std::array<std::uint8_t, 8> header{};
  if (!page.source || page.source->size_ < header.size() ||
      pread(page.source->descriptor_, header.data(), header.size(), page.source->offset_) != ssize_t(header.size()) ||
      std::memcmp(header.data(), "PML4", 4) || (header[4] != 2 && header[4] != 3)) return false;
  const auto bytes = readCapturedBytes(*page.source);
  if (!bytes) return false;
  const auto& d = backing.spec->descriptor.pages[index];
  const auto key = preparedPageKey(*bytes, d.width, d.height, page.verifyHash ? &page.spec->expectedHash : nullptr);
  if (key.empty()) return false;
  {
    std::lock_guard lock(backing.pool->mutex);
    auto& entry = backing.pool->pages[key];
    page.shared = entry.lock();
    if (!page.shared) {
      page.shared = std::make_shared<SharedPreparedPage>(); page.shared->key = key; entry = page.shared;
    }
  }
  std::lock_guard lock(page.shared->mutex);
  page.setSparse(page.shared->sparse.lock());
  if (!page.sparse) {
    auto parsed = header[4] == 3 ? readIndexedPalettePage(*bytes, preparedPageCacheBudget) :
      readSparsePalettePage(*bytes, preparedPageCacheBudget);
    if (!parsed || parsed->width != d.width || parsed->height != d.height) return false;
    page.setSparse(std::make_shared<SparsePalettePage>(std::move(*parsed)));
    page.shared->sparse = page.sparse;
    backing.pageDecodes->fetch_add(1, std::memory_order_relaxed);
  } else backing.pool->hits.fetch_add(1, std::memory_order_relaxed);
  page.sparseFormat = true;
  page.indexedFormat = page.sparse->packed;
  page.verifyHash = false;
  page.shared->lastCpuUse.store(backing.pool->cpuClock.fetch_add(1, std::memory_order_relaxed) + 1, std::memory_order_relaxed);
  return true;
}

ImagePixels* ImageStore::preparedPixels(PreparedBacking& backing, std::size_t index, bool* acquired) {
  reserveFramePage(backing, index);
  auto& page = backing.pages[index];
  if (!page.pixels && preparedSparsePage(backing, index)) {
    std::lock_guard lock(page.shared->mutex);
    page.setPixels(page.shared->pixels.lock());
    if (!page.pixels) {
      auto pixels = page.sparse->pixels();
      page.setPixels(std::make_shared<ImagePixels>(ImagePixels{pixels.width, pixels.height, std::move(pixels.rgba)}));
      page.shared->pixels = page.pixels;
    }
    if (!page.storage.channels) {
      page.storage = {};
    }
    if (acquired) *acquired = true;
  }
  if (!page.pixels) {
    if (acquired) *acquired = true;
    const auto& dimensions = backing.spec->descriptor.pages[index];
    const auto requestedBytes = static_cast<std::size_t>(dimensions.width)*dimensions.height*4U;
    if (requestedBytes > preparedPageCacheBudget) return nullptr;
    std::size_t cachedBytes = 0;
    std::unordered_set<const ImagePixels*> seen;
    for (const auto& candidate : backing.pages)
      if (candidate.pixels && seen.insert(candidate.pixels.get()).second)
        cachedBytes += candidate.pixels->rgba.capacity();
    while (cachedBytes > preparedPageCacheBudget - requestedBytes) {
      PreparedBacking::Page* oldest = nullptr;
      for (auto& candidate : backing.pages)
        if (&candidate != &page && candidate.pixels &&
            (!oldest || candidate.shared->lastCpuUse.load(std::memory_order_relaxed) <
              oldest->shared->lastCpuUse.load(std::memory_order_relaxed))) oldest = &candidate;
      if (!oldest) return nullptr;
      cachedBytes -= oldest->pixels->rgba.capacity();
      const auto* storage = oldest->pixels.get();
      for (auto& candidate : backing.pages)
        if (candidate.pixels.get() == storage) candidate.setPixels({});
    }
    if (!page.shared) {
      const auto& source = *page.source;
      std::vector<std::uint8_t> encoded(source.size_);
      std::size_t offset = 0;
      while (offset < encoded.size()) {
        const auto count = pread(source.descriptor_, encoded.data() + offset,
            encoded.size() - offset, static_cast<off_t>(source.offset_ + offset));
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) return nullptr;
        offset += static_cast<std::size_t>(count);
      }
      if (!source.unchanged()) return nullptr;
      const auto key = preparedPageKey(encoded, dimensions.width, dimensions.height,
          page.verifyHash ? &page.spec->expectedHash : nullptr);
      if (key.empty()) return nullptr;
      page.verifyHash = false;
      {
        std::lock_guard lock(backing.pool->mutex);
        auto& entry = backing.pool->pages[key];
        page.shared = entry.lock();
        if (!page.shared) {
          page.shared = std::make_shared<SharedPreparedPage>();
          page.shared->key = key; entry = page.shared;
        }
      }
      std::lock_guard lock(page.shared->mutex);
      page.setPixels(page.shared->pixels.lock());
      if (!page.pixels) {
        auto pixels = pmjs::decodeMemory(encoded.data(), encoded.size(), preparedPageCacheBudget);
        if (!pixels || pixels->width != dimensions.width || pixels->height != dimensions.height) return nullptr;
        backing.pageDecodes->fetch_add(1, std::memory_order_relaxed);
        page.setPixels(std::make_shared<ImagePixels>(std::move(*pixels)));
        page.shared->pixels = page.pixels;
      } else backing.pool->hits.fetch_add(1, std::memory_order_relaxed);
    } else {
      std::lock_guard lock(page.shared->mutex);
      page.setPixels(page.shared->pixels.lock());
      if (!page.pixels) {
        auto pixels = decodeFile(*page.source);
        if (!pixels || pixels->width != dimensions.width || pixels->height != dimensions.height) return nullptr;
        backing.pageDecodes->fetch_add(1, std::memory_order_relaxed);
        page.setPixels(std::make_shared<ImagePixels>(std::move(*pixels)));
        page.shared->pixels = page.pixels;
      } else backing.pool->hits.fetch_add(1, std::memory_order_relaxed);
    }
    if (!page.storage.channels) {
      page.storage = {};
    }
  }
  page.shared->lastCpuUse.store(backing.pool->cpuClock.fetch_add(1, std::memory_order_relaxed) + 1,
    std::memory_order_relaxed);
  return &*page.pixels;
}

std::optional<ImageInfo> ImageStore::preparedPage(Slot& slot, std::size_t index, bool premultiplied) {
  auto& backing = *slot.prepared;
  auto& page = backing.pages[index];
  page.lastGpuUse = ++preparedFrameClock_;
  auto& texture = premultiplied ? page.premultipliedTexture : page.texture;
  auto& shared = premultiplied ? page.sharedPremultipliedTexture : page.sharedTexture;
  if (!texture) {
    if (!backing.spec->texturePath.empty()) ++pmtxOrdinaryGpuUploads_;
    bool acquired = false;
    const auto* decoded = preparedPixels(backing, index, &acquired);
    if (!decoded) return std::nullopt;
    const auto key = "page:" + page.shared->key + (premultiplied ? "p" : "s");
    if (auto existing = preparedTextures_[key].lock()) {
      shared = std::move(existing); texture = shared->texture; page.storage = shared->storage; ++preparedSharedTextureHits_;
      preparedPageTexturesChanged_ = true;
      const auto& d = backing.spec->descriptor.pages[index];
      if (acquired) trimPreparedPages();
      return ImageInfo{0, d.width, d.height, texture, premultiplied, false};
    }
    const auto& pixels = *decoded;
    std::vector<std::uint8_t> converted;
    const auto* bytes = pixels.rgba.data();
    if (premultiplied && page.storage.channels != 1) {
      converted = pixels.rgba;
      for (std::size_t i = 0; i < converted.size(); i += 4)
        for (std::size_t channel = 0; channel < 3; ++channel)
          converted[i + channel] = static_cast<std::uint8_t>((converted[i + channel] * converted[i + 3] + 127) / 255);
      bytes = converted.data();
    }
    texture = uploadTexture(pixels.width, pixels.height, bytes, page.storage);
    if (!texture && page.storage.channels != 4) {
      page.storage = {};
      if (premultiplied && converted.empty()) {
        converted = pixels.rgba;
        for (std::size_t i = 0; i < converted.size(); i += 4)
          for (std::size_t channel = 0; channel < 3; ++channel)
            converted[i+channel] = static_cast<std::uint8_t>((converted[i+channel]*converted[i+3]+127)/255);
        bytes = converted.data();
      }
      texture = uploadTexture(pixels.width, pixels.height, bytes, page.storage);
    }
    if (!texture) {
      if (acquired) trimPreparedPages();
      return std::nullopt;
    }
    const auto uploaded = static_cast<std::size_t>(pixels.width) * pixels.height * page.storage.channels;
    ++textureCreates_; ++textureEpoch_; textureUploadBytes_ += uploaded;
    gpuBytes_ += uploaded; peakGpuBytes_ = std::max(peakGpuBytes_, gpuBytes_);
    shared = shareTexture(key, texture, uploaded, page.storage);
    if (shared) preparedPageTexturesChanged_ = true;
    else backing.gpuBytes += uploaded;
    if (acquired) trimPreparedPages();
  }
  const auto& dimensions = backing.spec->descriptor.pages[index];
  return ImageInfo{0, dimensions.width, dimensions.height, texture, premultiplied, false};
}

std::optional<SpriteImageRegion> ImageStore::resolveSpriteRegion(ImageHandle handle,
    float x, float y, float width, float height, bool premultiplied, bool requireSafeLinearSampling, std::optional<SpriteColorEffect> colorEffect) {
  const auto grayOffset = colorEffect && colorEffect->kind == SpriteColorEffect::Kind::grayscale ?
    std::optional<int>{colorEffect->values[0]} : std::nullopt;
  if (colorEffect && !premultiplied) return std::nullopt;
  if (grayOffset && (*grayOffset < -255 || *grayOffset > 0)) return std::nullopt;
  if (colorEffect && !grayOffset && !std::all_of(colorEffect->values.begin(), colorEffect->values.end(),
      [](int value) { return value >= 0 && value <= 255; })) return std::nullopt;
  auto info = inspect(handle);
  if (!info || width <= 0 || height <= 0 || !std::isfinite(x) || !std::isfinite(y) ||
      !std::isfinite(width) || !std::isfinite(height) || x < 0 || y < 0 ||
      x + width > info->width || y + height > info->height) return std::nullopt;
  auto& slot = slots_[(handle & indexMask) - 1U];
  if (slot.tiles) {
    if (colorEffect || requireSafeLinearSampling) return std::nullopt;
    return resolveTileRegion(slot, x, y, width, height, premultiplied);
  }
  if (!slot.prepared) return std::nullopt;
  auto& backing = *slot.prepared;
  const bool framePages = !slot.palette && backing.hasFrameGrid();
  const bool blockBacked = !framePages && !slot.palette && !backing.spec->texturePath.empty() && backing.requiresSourceSampling();
  if (!framePages && !blockBacked && backing.requiresSourceSampling()) return std::nullopt;
  if (blockBacked && backing.spec->descriptor.cells.empty()) return std::nullopt;
  if (backing.spec->descriptor.uniform) {
    if (colorEffect) return std::nullopt;
    auto& image = backing.cellImages.back();
    if (!image) {
      auto created = createRgba(1, 1, backing.spec->descriptor.uniform->data());
      if (!created) return std::nullopt;
      image = created->handle;
    }
    auto physical = premultiplied ? lookupPremultiplied(image) : lookup(image);
    if (!physical) return std::nullopt;
    ++preparedRegions_;
    return SpriteImageRegion{*physical, {x,y,width,height}, {0,0,1,1}, info->width, info->height};
  }
  // The packed page is converted before filtering. Hidden RGB can only
  // stand in for transparent black when the caller requests that conversion.
  const bool certifiedPremultiplied = premultiplied &&
    backing.spec->descriptor.safePremultipliedLinearTrimmedSampling &&
    !backing.spec->descriptor.framePages && backing.spec->descriptor.halo >= 2;
  if (requireSafeLinearSampling &&
      (!(backing.spec->descriptor.safeLinearTrimmedSampling || certifiedPremultiplied) ||
       backing.spec->descriptor.framePages ||
       backing.spec->descriptor.halo < 2)) {
    return std::nullopt;
  }
  for (std::size_t i = 0; i < backing.spec->descriptor.cells.size(); ++i) {
    const auto& cell = backing.spec->descriptor.cells[i]; const auto& r = cell.rect;
    if (x < r[0] || y < r[1] || x + width > r[0] + r[2] || y + height > r[1] + r[3]) continue;
    if (colorEffect && !grayOffset &&
        (x != r[0] || y != r[1] || width != r[2] || height != r[3])) return std::nullopt;
    const bool zero = (certifiedPremultiplied && cell.fill[3] == 0) ||
      std::all_of(cell.fill.begin(), cell.fill.end(), [](std::uint8_t v) { return v == 0; });
    if (!colorEffect && zero && (!cell.crop[2] || !cell.crop[3]) && !backing.spec->descriptor.framePages) {
      auto& image = backing.cellImages.back();
      if (!image) {
        static constexpr std::array<std::uint8_t, 4> transparent{0, 0, 0, 0};
        auto created = createRgba(1, 1, transparent.data());
        if (!created) return std::nullopt;
        image = created->handle;
      }
      auto physical = premultiplied ? lookupPremultiplied(image) : lookup(image);
      if (!physical) return std::nullopt;
      ++preparedRegions_;
      return SpriteImageRegion{*physical, {x,y,width,height}, {0,0,1,1}, info->width, info->height};
    }
    if (!colorEffect && zero && cell.crop[2] && cell.crop[3] && !backing.spec->descriptor.framePages) {
      auto physical = preparedPage(slot, cell.page, premultiplied);
      if (!physical) return std::nullopt;
      ++preparedRegions_;
      return SpriteImageRegion{*physical,
        {static_cast<float>(r[0] + cell.crop[0]), static_cast<float>(r[1] + cell.crop[1]),
         static_cast<float>(cell.crop[2]), static_cast<float>(cell.crop[3])},
        {static_cast<float>(cell.atlas[0]), static_cast<float>(cell.atlas[1]),
         static_cast<float>(cell.atlas[2]), static_cast<float>(cell.atlas[3])}, info->width, info->height, backing.spec->descriptor.halo};
    }
    if (requireSafeLinearSampling) return std::nullopt;
    if (!colorEffect && blockBacked && backing.spec->descriptor.cells.size() <= 1 &&
        r[2] == info->width && r[3] == info->height) return std::nullopt;
    const int halo = colorEffect ? 0 : backing.spec->descriptor.halo;
    const auto extent = checkedImageExtent(r[2] + 2 * halo, r[3] + 2 * halo);
    if (!extent) return std::nullopt;
    const auto regionBytes = extent->rgbaBytes / (grayOffset ? 2 : 1);
    const auto count = backing.spec->descriptor.cells.size();
    const auto cacheIndex = i + (colorEffect ? (grayOffset ? count : 2 * count) : 0);
    if (colorEffect) {
      auto& color = backing.colors[cacheIndex - count];
      const auto& key = colorEffect->values;
      if (color.key != key || !backing.cellImages[cacheIndex]) {
        if (!colorEffect->prepare) {
          if (color.candidate != key) {
            color.candidate = key; color.observations = 1; color.observedFrame = effectFrameSerial_;
          } else if (color.observedFrame != effectFrameSerial_) {
            color.observedFrame = effectFrameSerial_;
            color.observations = std::min(2U, color.observations + 1);
          }
          if (color.observations < 2) return std::nullopt;
        }
        auto& stale = backing.cellImages[cacheIndex];
        if (stale && color.key != key) {
          if (std::find(activePreparedFrames_.begin(), activePreparedFrames_.end(), stale) != activePreparedFrames_.end())
            return std::nullopt;
          std::erase_if(recentBlockRegions_, [&](const BlockRegionEntry& entry) {
            if (entry.region != stale) return false;
            blockRegionCacheBytes_ -= entry.bytes; return true;
          });
          release(stale); stale = 0;
        }
        color.key = key;
      }
    }
    const bool useGlobalBlockCache = colorEffect.has_value() ||
      (blockBacked && !backing.spec->descriptor.framePages);
    if (useGlobalBlockCache && regionBytes > maxBlockRegionCacheBytes) return std::nullopt;
    if (useGlobalBlockCache) {
      auto& image = backing.cellImages[cacheIndex];
      if (!image) {
        while (blockRegionCacheBytes_ + regionBytes > maxBlockRegionCacheBytes) {
          auto victim = std::find_if(recentBlockRegions_.begin(), recentBlockRegions_.end(),
            [&](const BlockRegionEntry& entry) {
              return std::find(activePreparedFrames_.begin(), activePreparedFrames_.end(), entry.region) ==
                activePreparedFrames_.end();
            });
          if (victim == recentBlockRegions_.end()) return std::nullopt;
          const auto victimParent = (victim->parent & indexMask) - 1U;
          if (victimParent < slots_.size() && slots_[victimParent].live && slots_[victimParent].prepared &&
              victim->cell < slots_[victimParent].prepared->cellImages.size() &&
              slots_[victimParent].prepared->cellImages[victim->cell] == victim->region) {
            slots_[victimParent].prepared->cellImages[victim->cell] = 0;
            auto& parent = *slots_[victimParent].prepared;
            const auto normalCells = parent.spec->descriptor.cells.size();
            if (victim->cell >= normalCells && victim->cell < 3 * normalCells) {
              auto& color = parent.colors[victim->cell - normalCells];
              color.candidate.reset(); color.observations = 0;
            }
          }
          release(victim->region);
          blockRegionCacheBytes_ -= victim->bytes;
          recentBlockRegions_.erase(victim);
        }
      } else {
        std::erase_if(recentBlockRegions_, [&](const BlockRegionEntry& entry) {
          return entry.region == image;
        });
        recentBlockRegions_.push_back({handle, cacheIndex, image, regionBytes});
      }
    } else if (backing.spec->descriptor.framePages) {
      auto& recent = backing.recentCells;
      std::erase(recent, cacheIndex);
      while (recent.size() >= 4) {
        const auto oldest = recent.front();
        release(backing.cellImages[oldest]);
        backing.cellImages[oldest] = 0;
        recent.erase(recent.begin());
      }
      recent.push_back(cacheIndex);
    }
    auto& image = backing.cellImages[cacheIndex];
    if (image && !premultiplied) {
      const auto childIdx = (image & indexMask) - 1U;
      if (childIdx < slots_.size() && slots_[childIdx].live && slots_[childIdx].premultiplied) {
        if (std::find(activePreparedFrames_.begin(), activePreparedFrames_.end(), image) != activePreparedFrames_.end())
          return std::nullopt;
        if (useGlobalBlockCache) {
          std::erase_if(recentBlockRegions_, [&](const BlockRegionEntry& entry) {
            if (entry.region == image) { blockRegionCacheBytes_ -= entry.bytes; return true; }
            return false;
          });
        } else if (backing.spec->descriptor.framePages) {
          std::erase(backing.recentCells, cacheIndex);
        }
        release(image);
        image = 0;
      }
    }
    if (!image) {
      if (!colorEffect && premultiplied && blockBacked && compactSamplingEnabled_) {
        if (!backing.channelAtlas) realizeSourceTexture(handle);
        if (backing.filteredTileSize == 16 && backing.channelAtlas && backing.channelTable) {
          if (auto gpuFrame = reconstructFilteredTileFrameOnGpu(
                  backing.channelAtlas, backing.channelTable, info->width, info->height,
                  r[0], r[1], halo, extent->width, extent->height)) {
            image = gpuFrame->handle;
            ++pmtxGpuFrameReconstructions_;
            if (useGlobalBlockCache) {
              recentBlockRegions_.push_back({handle, cacheIndex, image, regionBytes});
              blockRegionCacheBytes_ += regionBytes;
            }
          }
        }
      }
    }
    if (!image) {
      const int left = std::max(0, r[0]-halo), top = std::max(0, r[1]-halo);
      const int right = std::min(info->width, r[0]+r[2]+halo), bottom = std::min(info->height, r[1]+r[3]+halo);
      auto content = readPixelsRegion(handle, left, top, right-left, bottom-top);
      if (!content) return std::nullopt;
      ImagePixels pixels{extent->width, extent->height, std::vector<std::uint8_t>(extent->rgbaBytes)};
      const int leftPad = left - (r[0] - halo);
      const auto rowBytes = static_cast<std::size_t>(content->width) * 4;
      for (int row = 0; row < pixels.height; ++row) {
        const int sy = std::clamp(r[1]+row-halo, 0, info->height-1)-top;
        const auto* source = content->rgba.data() + static_cast<std::size_t>(sy) * rowBytes;
        auto* destination = pixels.rgba.data() + static_cast<std::size_t>(row) * pixels.width * 4;
        if (premultiplied) copyPremultipliedRgba(source, destination + leftPad * 4, content->width);
        else std::copy_n(source, rowBytes, destination + leftPad * 4);
        for (int column = 0; column < leftPad; ++column)
          std::copy_n(destination + leftPad * 4, 4, destination + column * 4);
        for (int column = leftPad + content->width; column < pixels.width; ++column)
          std::copy_n(destination + (leftPad + content->width - 1) * 4, 4, destination + column * 4);
      }
      if (grayOffset) {
        for (size_t pixel = 0; pixel < pixels.rgba.size(); pixel += 4) {
          const unsigned alpha = pixels.rgba[pixel + 3];
          if (!alpha) continue;
          const unsigned red = pixels.rgba[pixel], green = pixels.rgba[pixel + 1], blue = pixels.rgba[pixel + 2];
          const int gray = red == green && green == blue ? int(red + 255 - alpha) :
            int(std::nearbyint(red * .30f + green * .59f + blue * .11f + float(255 - alpha)));
          const unsigned color = std::clamp(gray + *grayOffset, 0, 255);
          const auto value = static_cast<uint8_t>((color * alpha + 127) / 255);
          pixels.rgba[pixel] = pixels.rgba[pixel + 1] = pixels.rgba[pixel + 2] = value;
        }
      }
      if (colorEffect && !grayOffset) {
        const auto& blend = colorEffect->values;
        for (std::size_t pixel = 0; pixel < pixels.rgba.size(); pixel += 4) {
          const unsigned alpha = pixels.rgba[pixel + 3];
          for (unsigned channel = 0; channel < 3; ++channel) {
            const unsigned atop = (unsigned(pixels.rgba[pixel + channel]) * (255 - blend[3]) +
              unsigned(blend[channel]) * blend[3] + 127) / 255;
            pixels.rgba[pixel + channel] = static_cast<std::uint8_t>((atop * (alpha + 1)) / 256);
          }
        }
      }
      if (colorEffect) ++preparedColorFrameBuilds_;
      if (grayOffset) {
        const char* diagnostics = std::getenv("PMJS_GRAPHICS_DIAGNOSTICS");
        if (diagnostics && diagnostics[0] == '1') Log() << "[pmjs-images] gray-frame source=" << slot.sourcePath.string()
          << " rect=" << r[0] << ',' << r[1] << ',' << r[2] << ',' << r[3] << " offset=" << *grayOffset;
      }
      auto created = grayOffset ? createImage(pixels.width, pixels.height, pixels.rgba.data(),
        premultiplied, grayscaleStorage(2), {}) :
        createRgba(pixels.width, pixels.height, pixels.rgba.data(), premultiplied);
      if (!created) return std::nullopt;
      image = created->handle;
      if (colorEffect && !grayOffset) ++preparedBlendFrameBuilds_;
      if (useGlobalBlockCache) {
        recentBlockRegions_.push_back({handle, cacheIndex, image, regionBytes});
        blockRegionCacheBytes_ += regionBytes;
      }
    }
    if ((backing.spec->descriptor.framePages || colorEffect) &&
        std::find(activePreparedFrames_.begin(), activePreparedFrames_.end(), image) == activePreparedFrames_.end()) {
      beginUse(image);
      activePreparedFrames_.push_back(image);
    }
    auto physical = premultiplied ? lookupPremultiplied(image) : lookup(image);
    if (!physical) return std::nullopt;
    ++preparedRegions_;
    SpriteImageRegion region{*physical,
      {static_cast<float>(r[0]), static_cast<float>(r[1]),
       static_cast<float>(r[2]), static_cast<float>(r[3])},
      {static_cast<float>(halo),static_cast<float>(halo),
       static_cast<float>(r[2]),static_cast<float>(r[3])}, info->width, info->height, halo};
    region.colorApplied = colorEffect.has_value();
    if (colorEffect) ++preparedColorRegions_;
    if (colorEffect && !grayOffset) ++preparedBlendRegions_;
    return region;
  }
  return std::nullopt;
}

std::size_t ImageStore::prepareGrayFrames(ImageHandle handle,
    const std::vector<std::array<float, 4>>& frames, int offset) {
  if (offset < -255 || offset > 0) throw std::invalid_argument("invalid grayscale offset");
  std::size_t bytes = 0;
  for (const auto& frame : frames) {
    if (!std::all_of(frame.begin(), frame.end(), [](float v) { return std::isfinite(v) && std::floor(v) == v; }) ||
        frame[0] < 0 || frame[1] < 0 || frame[2] <= 0 || frame[3] <= 0 || frame[2] > 16384 || frame[3] > 16384)
      throw std::invalid_argument("invalid grayscale frame");
    const auto extent = checkedImageExtent(int(frame[2]), int(frame[3]));
    if (!extent || extent->rgbaBytes / 2 > maxBlockRegionCacheBytes - bytes) return 0;
    bytes += extent->rgbaBytes / 2;
  }
  std::size_t prepared = 0;
  for (const auto& frame : frames)
    prepared += resolveSpriteRegion(handle, frame[0], frame[1], frame[2], frame[3], true, false, SpriteColorEffect{SpriteColorEffect::Kind::grayscale, {offset,0,0,0}, true}).has_value();
  return prepared;
}

void ImageStore::setPreparedPageSplitThresholdBytes(std::size_t bytes) {
  preparedPageSplitThresholdBytes_ = bytes;
}

bool ImageStore::ensureFilteredTileReconstructor() {
  if (filteredTileReconstructorFailed_) return false;
  if (filteredTileProgram_ && filteredTileFbo_ && filteredTileVao_) return true;
  static constexpr const char* vsSource = R"(#version 300 es
void main() {
  vec2 pos = vec2((gl_VertexID == 1) ? 3.0 : -1.0, (gl_VertexID == 2) ? 3.0 : -1.0);
  gl_Position = vec4(pos, 0.0, 1.0);
}
)";
  static constexpr const char* fsSource = R"(#version 300 es
precision highp float;
precision highp int;
precision highp usampler2D;
uniform sampler2D uAtlas;
uniform usampler2D uTable;
uniform ivec2 uOrigin;
uniform int uHalo;
uniform ivec2 uSourceSize;
out vec4 fragColor;
void main() {
  ivec2 outCoord = ivec2(gl_FragCoord.xy);
  int sx = clamp(uOrigin.x + outCoord.x - uHalo, 0, uSourceSize.x - 1);
  int sy = clamp(uOrigin.y + outCoord.y - uHalo, 0, uSourceSize.y - 1);
  int tx = sx / 16;
  int ty = sy / 16;
  int lx = sx - tx * 16;
  int ly = sy - ty * 16;
  uint entry = texelFetch(uTable, ivec2(tx, ty), 0).r;
  if (entry == 0u) {
    fragColor = vec4(0.0);
    return;
  }
  uint mode = entry >> 28u;
  int oy = int((entry >> 12u) & 0xFFFFu) - 1;
  int ox = int(entry & 0xFFFu) - 1;
  vec4 texel = texelFetch(uAtlas, ivec2(ox + 1 + lx, oy + 1 + ly), 0);
  if (mode == 1u) {
    fragColor = texel;
  } else if (mode >= 6u) {
    uint ch = (mode - 6u) * 2u;
    float v = ch == 0u ? texel.r : texel.b;
    float a = ch == 0u ? texel.g : texel.a;
    fragColor = vec4(v, v, v, a);
  } else {
    uint ch = mode - 2u;
    float v = ch == 0u ? texel.r : (ch == 1u ? texel.g : (ch == 2u ? texel.b : texel.a));
    fragColor = vec4(v, v, v, 1.0);
  }
}
)";
  auto compile = [](GLenum type, const char* src) -> GLuint {
    GLuint s = glCreateShader(type);
    if (!s) return 0;
    glShaderSource(s, 1, &src, nullptr);
    glCompileShader(s);
    GLint ok = 0;
    glGetShaderiv(s, GL_COMPILE_STATUS, &ok);
    if (!ok) { glDeleteShader(s); return 0; }
    return s;
  };
  GLuint vs = compile(GL_VERTEX_SHADER, vsSource);
  GLuint fs = compile(GL_FRAGMENT_SHADER, fsSource);
  if (!vs || !fs) {
    if (vs) glDeleteShader(vs);
    if (fs) glDeleteShader(fs);
    filteredTileReconstructorFailed_ = true;
    return false;
  }
  GLuint prog = glCreateProgram();
  glAttachShader(prog, vs);
  glAttachShader(prog, fs);
  glLinkProgram(prog);
  glDetachShader(prog, vs);
  glDetachShader(prog, fs);
  glDeleteShader(vs);
  glDeleteShader(fs);
  GLint linked = 0;
  glGetProgramiv(prog, GL_LINK_STATUS, &linked);
  if (!linked) {
    glDeleteProgram(prog);
    filteredTileReconstructorFailed_ = true;
    return false;
  }
  glUseProgram(prog);
  const GLint atlasLoc = glGetUniformLocation(prog, "uAtlas");
  const GLint tableLoc = glGetUniformLocation(prog, "uTable");
  if (atlasLoc >= 0) glUniform1i(atlasLoc, 0);
  if (tableLoc >= 0) glUniform1i(tableLoc, 1);
  filteredTileOriginLoc_ = glGetUniformLocation(prog, "uOrigin");
  filteredTileHaloLoc_ = glGetUniformLocation(prog, "uHalo");
  filteredTileSourceLoc_ = glGetUniformLocation(prog, "uSourceSize");
  filteredTileProgram_ = prog;
  if (!filteredTileFbo_) glGenFramebuffers(1, &filteredTileFbo_);
  if (!filteredTileVao_) glGenVertexArrays(1, &filteredTileVao_);
  return filteredTileProgram_ && filteredTileFbo_ && filteredTileVao_;
}

std::optional<ImageInfo> ImageStore::reconstructFilteredTileFrameOnGpu(
    std::uint32_t atlasTex, std::uint32_t tableTex, int sourceWidth, int sourceHeight,
    int originX, int originY, int halo, int outWidth, int outHeight) {
  GLint prevProgram = 0, prevDrawFbo = 0, prevReadFbo = 0, prevVao = 0, prevActiveTex = 0;
  GLint prevTex0 = 0, prevTex1 = 0, prevViewport[4]{};
  GLboolean prevBlend = glIsEnabled(GL_BLEND);
  GLboolean prevScissor = glIsEnabled(GL_SCISSOR_TEST);
  GLboolean prevDepth = glIsEnabled(GL_DEPTH_TEST);
  GLboolean prevStencil = glIsEnabled(GL_STENCIL_TEST);
  GLboolean prevCull = glIsEnabled(GL_CULL_FACE);
  GLboolean prevDither = glIsEnabled(GL_DITHER);
  GLboolean prevColorMask[4]{};
  glGetIntegerv(GL_CURRENT_PROGRAM, &prevProgram);
  glGetIntegerv(GL_DRAW_FRAMEBUFFER_BINDING, &prevDrawFbo);
  glGetIntegerv(GL_READ_FRAMEBUFFER_BINDING, &prevReadFbo);
  glGetIntegerv(GL_VERTEX_ARRAY_BINDING, &prevVao);
  glGetIntegerv(GL_ACTIVE_TEXTURE, &prevActiveTex);
  glGetIntegerv(GL_VIEWPORT, prevViewport);
  glGetBooleanv(GL_COLOR_WRITEMASK, prevColorMask);
  glActiveTexture(GL_TEXTURE0);
  glGetIntegerv(GL_TEXTURE_BINDING_2D, &prevTex0);
  glActiveTexture(GL_TEXTURE1);
  glGetIntegerv(GL_TEXTURE_BINDING_2D, &prevTex1);

  const auto restore = [&]() {
    glActiveTexture(GL_TEXTURE1);
    glBindTexture(GL_TEXTURE_2D, static_cast<GLuint>(prevTex1));
    glActiveTexture(GL_TEXTURE0);
    glBindTexture(GL_TEXTURE_2D, static_cast<GLuint>(prevTex0));
    glActiveTexture(static_cast<GLenum>(prevActiveTex));
    glBindVertexArray(static_cast<GLuint>(prevVao));
    glBindFramebuffer(GL_DRAW_FRAMEBUFFER, static_cast<GLuint>(prevDrawFbo));
    glBindFramebuffer(GL_READ_FRAMEBUFFER, static_cast<GLuint>(prevReadFbo));
    glUseProgram(static_cast<GLuint>(prevProgram));
    glViewport(prevViewport[0], prevViewport[1], prevViewport[2], prevViewport[3]);
    glColorMask(prevColorMask[0], prevColorMask[1], prevColorMask[2], prevColorMask[3]);
    if (prevBlend) glEnable(GL_BLEND); else glDisable(GL_BLEND);
    if (prevScissor) glEnable(GL_SCISSOR_TEST); else glDisable(GL_SCISSOR_TEST);
    if (prevDepth) glEnable(GL_DEPTH_TEST); else glDisable(GL_DEPTH_TEST);
    if (prevStencil) glEnable(GL_STENCIL_TEST); else glDisable(GL_STENCIL_TEST);
    if (prevCull) glEnable(GL_CULL_FACE); else glDisable(GL_CULL_FACE);
    if (prevDither) glEnable(GL_DITHER); else glDisable(GL_DITHER);
  };

  if (!ensureFilteredTileReconstructor()) { restore(); return std::nullopt; }
  auto created = createRenderTarget(outWidth, outHeight, true);
  if (!created) { restore(); return std::nullopt; }

  glBindFramebuffer(GL_DRAW_FRAMEBUFFER, filteredTileFbo_);
  glFramebufferTexture2D(GL_DRAW_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, created->texture, 0);
  if (glCheckFramebufferStatus(GL_DRAW_FRAMEBUFFER) != GL_FRAMEBUFFER_COMPLETE) {
    glFramebufferTexture2D(GL_DRAW_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, 0, 0);
    restore();
    release(created->handle);
    return std::nullopt;
  }

  glDisable(GL_BLEND);
  glDisable(GL_SCISSOR_TEST);
  glDisable(GL_DEPTH_TEST);
  glDisable(GL_STENCIL_TEST);
  glDisable(GL_CULL_FACE);
  glDisable(GL_DITHER);
  glColorMask(GL_TRUE, GL_TRUE, GL_TRUE, GL_TRUE);
  glViewport(0, 0, outWidth, outHeight);
  glUseProgram(filteredTileProgram_);
  if (filteredTileOriginLoc_ >= 0) glUniform2i(filteredTileOriginLoc_, originX, originY);
  if (filteredTileHaloLoc_ >= 0) glUniform1i(filteredTileHaloLoc_, halo);
  if (filteredTileSourceLoc_ >= 0) glUniform2i(filteredTileSourceLoc_, sourceWidth, sourceHeight);
  glActiveTexture(GL_TEXTURE0);
  glBindTexture(GL_TEXTURE_2D, atlasTex);
  glActiveTexture(GL_TEXTURE1);
  glBindTexture(GL_TEXTURE_2D, tableTex);
  glBindVertexArray(filteredTileVao_);
  while (glGetError() != GL_NO_ERROR) {}
  glDrawArrays(GL_TRIANGLES, 0, 3);
  const bool drawOk = glGetError() == GL_NO_ERROR;
  glFramebufferTexture2D(GL_DRAW_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, 0, 0);
  restore();
  if (!drawOk) {
    release(created->handle);
    return std::nullopt;
  }
  return created;
}

std::optional<BlockImageRegion> ImageStore::resolveBlockRegion(ImageHandle handle, bool premultiplied) {
  const auto logical = inspect(handle);
  if (!logical) return std::nullopt;
  auto& slot = slots_[(handle & indexMask)-1U];
  if (!slot.prepared || slot.tiles) return std::nullopt;
  auto& backing = *slot.prepared;
  if (!compactSamplingEnabled_) {
    if (!backing.spec->texturePath.empty()) ++pmtxFallbackRequests_;
    return std::nullopt;
  }
  if (!backing.requiresSourceSampling()) {
    if (!backing.spec->texturePath.empty()) ++pmtxFallbackRequests_;
    return std::nullopt;
  }
  if (backing.filteredTileSize >= 8 && backing.channelAtlas) {
    if (!(premultiplied || slot.premultiplied)) {
      ++pmtxFallbackRequests_;
      return std::nullopt;
    }
    ++blockRegions_;
    return BlockImageRegion{{0, backing.filteredTileWidth, backing.channelHeight,
        backing.channelAtlas, true, false}, backing.channelTable,
      {backing.filteredTileSize, logical->width, logical->height},
      {(logical->width + backing.filteredTileSize - 1) / backing.filteredTileSize,
       (logical->height + backing.filteredTileSize - 1) / backing.filteredTileSize},
      logical->width, logical->height, backing.filteredTileSize};
  }
  if (!backing.channelAtlas) {
    if (!backing.spec->texturePath.empty()) ++pmtxFallbackRequests_;
    return std::nullopt;
  }
  ++blockRegions_;
  return BlockImageRegion{{0, 2048, backing.channelHeight, backing.channelAtlas,
      premultiplied || slot.premultiplied, false}, backing.channelTable,
    {8, logical->width, logical->height}, {(logical->width + 7) / 8, (logical->height + 7) / 8},
    logical->width, logical->height, premultiplied && !slot.premultiplied ? 2 : 1};
}

bool ImageStore::uploadPreparedRows(Slot& slot, ImageHandle handle, const std::array<float, 4>* sprite) {
  auto& backing = *slot.prepared;
  auto& bands = backing.uploadedBands;
  const auto& d = backing.spec->descriptor;
  const auto y = sprite ? (*sprite)[1] : 0.f;
  const auto h = sprite ? (*sprite)[3] : 0.f;
  const bool aligned = h >= 1 && y >= 0 && y + h <= slot.height &&
    std::trunc(y) == y && std::trunc(h) == h && int(y) % int(h) == 0 && slot.height % int(h) == 0;
  const int count = aligned ? slot.height / int(h) : 0;
  if (bands.empty() && (count < 4 || backing.pages.size() != 1 ||
      d.cells.size() != 1 || d.cells.front().crop != std::array{0, 0, slot.width, slot.height} ||
      !checkedImageExtent(slot.width, slot.height))) return false;
  // A whole-image, mipmapped or differently partitioned draw needs every row.
  const bool partial = bands.empty() || int(bands.size()) == count;
  const int index = partial ? int(y) / int(h) : 0;
  if (partial && !bands.empty() && bands[index]) return true;

  // Preserve the full texture's normalized coordinates and include the
  // neighboring rows needed for packed UV rounding and bilinear filtering.
  const int top = partial ? std::max(0, int(y) - 2) : 0;
  const int bottom = partial ? std::min(slot.height, int(y + h) + 2) : slot.height;
  auto pixels = readPixelsRegion(handle, 0, top, slot.width, bottom - top);
  if (!pixels) return false;
  auto* rgba = pixels->rgba.data();
  copyPremultipliedRgba(rgba, rgba, pixels->rgba.size() / 4);
  const UnpackState unpack;
  auto texture = slot.premultipliedTexture;
  if (!texture) {
    // Allocate bookkeeping before acquiring a texture that the slot does not yet own.
    bands.reserve(count);
    texture = uploadTexture(slot.width, slot.height, nullptr, {});
  }
  if (!texture) return false;
  while (glGetError() != GL_NO_ERROR) {}
  glBindTexture(GL_TEXTURE_2D, texture);
  glTexSubImage2D(GL_TEXTURE_2D, 0, 0, top, slot.width, bottom - top, GL_RGBA, GL_UNSIGNED_BYTE, rgba);
  if (glGetError() != GL_NO_ERROR) {
    if (!slot.premultipliedTexture) glDeleteTextures(1, &texture);
    return false;
  }
  if (!slot.premultipliedTexture) {
    bands.resize(count);
    slot.premultipliedTexture = texture;
    slot.storage = {};
    gpuBytes_ += slot.textureBytes();
    peakGpuBytes_ = std::max(peakGpuBytes_, gpuBytes_);
    ++textureCreates_;
    ++textureEpoch_;
  }
  textureUploadBytes_ += pixels->rgba.size();
  ++textureRegionUpdates_;
  if (partial) {
    ++preparedCropUploads_;
    preparedCropUploadBytes_ += pixels->rgba.size();
  }
  bands[index] = true;
  if (!partial || std::all_of(bands.begin(), bands.end(), [](bool drawn){return drawn;})) {
    bands.clear();
    ++preparedMaterializations_;
    if (!slot.retainCpuPixels) for (auto& page : backing.pages) {
      page.setPixels({});
      page.setSparse({});
    }
  }
  return true;
}

bool ImageStore::materialize(Slot& slot, ImageHandle handle, bool premultiplied,
                             const std::array<float, 4>* sprite) {
  auto& texture = premultiplied && !slot.premultiplied ? slot.premultipliedTexture : slot.texture;
  premultiplied = premultiplied || slot.premultiplied;
  if (texture && premultiplied && slot.prepared && !slot.prepared->uploadedBands.empty())
    return uploadPreparedRows(slot, handle, sprite);
  if (texture) return true;
  if (!slot.prepared && !slot.tiles) return false;
  const auto discardReconstructionPages = [&slot] {
    if (!slot.prepared || slot.retainCpuPixels) return;
    for (auto& page : slot.prepared->pages) {
      page.setPixels({});
      page.setSparse({});
    }
  };
  // A private row upload already fixed the slot's storage to RGBA.
  const bool privateRgba = slot.premultipliedTexture && !slot.sharedPremultipliedTexture;
  const auto sharedKey = slot.prepared && !privateRgba ? preparedTextureKey(*slot.prepared, premultiplied) : std::string{};
  auto& shared = premultiplied && !slot.premultiplied ? slot.sharedPremultipliedTexture : slot.sharedTexture;
  if (!sharedKey.empty()) if (auto existing = preparedTextures_[sharedKey].lock()) {
    shared = std::move(existing); texture = shared->texture; slot.storage = shared->storage;
    ++preparedSharedTextureHits_; ++textureEpoch_;
    discardReconstructionPages();
    return true;
  }
  if (sprite && slot.prepared && !slot.texture && uploadPreparedRows(slot, handle, sprite)) return true;
  const auto started = tileDiagnostics_ ? std::chrono::steady_clock::now() :
    std::chrono::steady_clock::time_point{};
  const auto extent = checkedImageExtent(slot.width, slot.height, 16384, 128U * 1024U * 1024U);
  GLint maxTexture = 0; glGetIntegerv(GL_MAX_TEXTURE_SIZE, &maxTexture);
  if (!extent || slot.width > maxTexture || slot.height > maxTexture) {
    ++preparedFallbacks_["full-texture-limit"]; return false;
  }
  const bool hadTexture = slot.texture || slot.premultipliedTexture;
  if (!hadTexture) slot.storage = {};
  {
    const UnpackState unpack;
    while (glGetError() != GL_NO_ERROR) {}
    glGenTextures(1, &texture); glBindTexture(GL_TEXTURE_2D, texture);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
    glPixelStorei(GL_UNPACK_ALIGNMENT, 1);
    const auto preparePixels = [premultiplied, &slot](ImagePixels& pixels) {
      if (premultiplied && slot.storage.channels != 1)
        copyPremultipliedRgba(pixels.rgba.data(), pixels.rgba.data(), pixels.rgba.size() / 4);
    };
    bool ok = texture != 0;
    if (checkedImageExtent(slot.width, slot.height)) {
      auto pixels = readPixelsRegion(handle, 0, 0, slot.width, slot.height);
      ok = ok && pixels.has_value();
      if (ok) {
        if (!hadTexture) slot.storage = imageChannelStorage(*pixels);
        preparePixels(*pixels);
        texture = uploadTexture(slot.width, slot.height, pixels->rgba.data(), slot.storage, texture);
        if (!texture && !hadTexture && slot.storage.channels != 4) {
          slot.storage = {};
          texture = uploadTexture(slot.width, slot.height, pixels->rgba.data(), slot.storage);
        }
        ok = texture != 0;
      }
    } else {
      glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA, slot.width, slot.height, 0, GL_RGBA, GL_UNSIGNED_BYTE, nullptr);
      ok = ok && glGetError() == GL_NO_ERROR;
      constexpr int stripRows = 32;
      for (int y = 0; ok && y < slot.height; y += stripRows) {
        auto pixels = readPixelsRegion(handle, 0, y, slot.width, std::min(stripRows, slot.height - y));
        if (!pixels) { ok = false; break; }
        preparePixels(*pixels);
        glTexSubImage2D(GL_TEXTURE_2D, 0, 0, y, slot.width, pixels->height, GL_RGBA,
                        GL_UNSIGNED_BYTE, pixels->rgba.data());
        ok = glGetError() == GL_NO_ERROR;
      }
    }
    if (!ok) { if (texture) glDeleteTextures(1, &texture); texture = 0; return false; }
  }
  ++textureEpoch_; ++textureCreates_;
  if (slot.tiles) { if (tileDiagnostics_) ++tileMaterializations_; } else ++preparedMaterializations_;
  const auto bytes = slot.textureBytes();
  const auto uploaded = bytes;
  textureUploadBytes_ += uploaded;
  gpuBytes_ += bytes; peakGpuBytes_ = std::max(peakGpuBytes_, gpuBytes_);
  if (!sharedKey.empty()) shared = shareTexture(sharedKey, texture, bytes, slot.storage);
  discardReconstructionPages();
  if (tileDiagnostics_) {
    const auto elapsedMs = std::chrono::duration<double, std::milli>(
        std::chrono::steady_clock::now() - started).count();
    Log() << "[pmjs-images] " << (slot.tiles ? "tiled" : "prepared")
      << " full-image fallback"
      << " source=\"" << slot.sourcePath.generic_string()
      << "\" last_sampling_reason=" << (slot.lastPreparedFallbackReason.empty() ? "not-recorded" : slot.lastPreparedFallbackReason)
      << " size=" << slot.width << 'x' << slot.height << " backing=" << (premultiplied ? "premultiplied" : "straight")
      << " upload_bytes=" << uploaded << " materialize_ms=" << std::fixed << std::setprecision(3) << elapsedMs
      << " realization=cpu-reconstruction resident_bytes=" << bytes;
  }
  return true;
}

bool ImageStore::hasCpuPixels(ImageHandle handle) const {
  return inspect(handle) && slots_[(handle & indexMask)-1U].cachedPixels.has_value();
}

bool ImageStore::hasPreparedBacking(ImageHandle handle) const {
  return inspect(handle) && (slots_[(handle & indexMask)-1U].prepared || slots_[(handle & indexMask)-1U].tiles);
}

bool ImageStore::hasUniformPreparedBacking(ImageHandle handle) const {
  return inspect(handle) && slots_[(handle & indexMask)-1U].prepared && slots_[(handle & indexMask)-1U].prepared->spec->descriptor.uniform.has_value();
}

void ImageStore::notePreparedFallback(ImageHandle handle, const std::string& reason) {
  if (hasPreparedBacking(handle)) slots_[(handle & indexMask)-1U].lastPreparedFallbackReason = reason;
  if (hasTileBacking(handle)) { if (tileDiagnostics_) ++tileFallbacks_[reason]; }
  else if (hasPreparedBacking(handle)) ++preparedFallbacks_[reason];
}

std::optional<ImageInfo> ImageStore::lookup(ImageHandle handle,
    const char* caller) const {
  auto info = inspect(handle);
  if (!info) return info;
  auto& self = *const_cast<ImageStore*>(this);
  auto& slot = self.slots_[(handle & indexMask)-1U];
  if (slot.astc) return self.lookupAstc(handle, false);
  if (slot.palette) {
    if (!self.materializePalette(slot)) return std::nullopt;
    return self.inspect(handle);
  }
  if (info->texture) return info;
  if (!slot.prepared && !slot.tiles) return info;
  const bool sceneryBacking = slot.prepared || slot.tiles;
  if (!self.materialize(slot, handle, false)) return std::nullopt;
  if (sceneryBacking && !slot.sceneryFullMaterialized) {
    slot.sceneryFullMaterialized = true;
    slot.sceneryFirstMaterializationCaller = caller ? caller : "unknown";
    ++self.sceneryFullFallbacks_;
  }
  return inspect(handle);
}

}  // namespace pmjs
