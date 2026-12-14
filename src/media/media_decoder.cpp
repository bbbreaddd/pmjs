#include "media_decoder.hpp"
#include "core/checked_bounds.hpp"

extern "C" {
#include <libavcodec/avcodec.h>
#include <libavformat/avformat.h>
#include <libavutil/channel_layout.h>
#include <libavutil/cpu.h>
#include <libavutil/display.h>
#include <libavutil/error.h>
#include <libavutil/imgutils.h>
#include <libavutil/pixdesc.h>
#include <libswresample/swresample.h>
#include <libswscale/swscale.h>
}

#include <algorithm>
#include <chrono>
#include <charconv>
#include <cerrno>
#include <cmath>
#include <cstring>
#include <deque>
#include <limits>
#include <memory>
#include <stdexcept>

namespace pmjs {
namespace {

std::string ffError(int code) {
  char text[AV_ERROR_MAX_STRING_SIZE]{};
  av_strerror(code, text, sizeof(text));
  return text;
}

void fail(std::string* error, const std::string& message) {
  if (error) *error = message;
}

bool decodedFrameOpaque(const AVFrame& frame, const std::vector<std::uint8_t>& rgba) {
  const auto* desc = av_pix_fmt_desc_get(static_cast<AVPixelFormat>(frame.format));
  if (desc && !(desc->flags & (AV_PIX_FMT_FLAG_ALPHA | AV_PIX_FMT_FLAG_PAL))) return true;
  for (std::size_t i = 3; i < rgba.size(); i += 4) {
    if (rgba[i] != 255) return false;
  }
  return true;
}

struct FormatDeleter { void operator()(AVFormatContext* value) const { avformat_close_input(&value); } };
struct CodecDeleter { void operator()(AVCodecContext* value) const { avcodec_free_context(&value); } };
struct PacketDeleter { void operator()(AVPacket* value) const { av_packet_free(&value); } };
struct FrameDeleter { void operator()(AVFrame* value) const { av_frame_free(&value); } };
struct SwrDeleter { void operator()(SwrContext* value) const { swr_free(&value); } };
using Format = std::unique_ptr<AVFormatContext, FormatDeleter>;
using Codec = std::unique_ptr<AVCodecContext, CodecDeleter>;
using Packet = std::unique_ptr<AVPacket, PacketDeleter>;
using Frame = std::unique_ptr<AVFrame, FrameDeleter>;
using Swr = std::unique_ptr<SwrContext, SwrDeleter>;
using Sws = std::unique_ptr<SwsContext, decltype(&sws_freeContext)>;

bool configureVideoColors(SwsContext* scaler, const AVFrame& frame, std::string* error) {
  int* sourceCoefficients = nullptr;
  int* outputCoefficients = nullptr;
  int sourceRange = 0, outputRange = 0, brightness = 0, contrast = 0, saturation = 0;
  if (sws_getColorspaceDetails(scaler, &sourceCoefficients, &sourceRange,
        &outputCoefficients, &outputRange, &brightness, &contrast, &saturation) < 0) {
    fail(error, "cannot inspect video conversion colors");
    return false;
  }
  int matrix = SWS_CS_DEFAULT;
  switch (frame.colorspace) {
    case AVCOL_SPC_BT709: matrix = SWS_CS_ITU709; break;
    case AVCOL_SPC_FCC: matrix = SWS_CS_FCC; break;
    case AVCOL_SPC_BT470BG:
    case AVCOL_SPC_SMPTE170M: matrix = SWS_CS_ITU601; break;
    case AVCOL_SPC_SMPTE240M: matrix = SWS_CS_SMPTE240M; break;
    case AVCOL_SPC_BT2020_NCL: matrix = SWS_CS_BT2020; break;
    default: break;
  }
  if (frame.color_range != AVCOL_RANGE_UNSPECIFIED)
    sourceRange = frame.color_range == AVCOL_RANGE_JPEG ? 1 : 0;
  if (sws_setColorspaceDetails(scaler, sws_getCoefficients(matrix), sourceRange,
        outputCoefficients, outputRange, brightness, contrast, saturation) < 0) {
    fail(error, "cannot configure video conversion colors");
    return false;
  }
  return true;
}

struct MemoryInput {
  explicit MemoryInput(std::shared_ptr<const std::vector<std::uint8_t>> source) : bytes(std::move(source)) {
    constexpr int bufferSize = 32768;
    auto* buffer = static_cast<unsigned char*>(av_malloc(bufferSize));
    if (!buffer) throw std::runtime_error("cannot allocate media input buffer");
    context = avio_alloc_context(buffer, bufferSize, 0, this, read, nullptr, seek);
    if (!context) { av_free(buffer); throw std::runtime_error("cannot allocate media input"); }
  }
  ~MemoryInput() {
    // FFmpeg may replace this buffer; avio_context_free frees only the context.
    av_freep(&context->buffer);
    avio_context_free(&context);
  }
  MemoryInput(const MemoryInput&) = delete;
  MemoryInput& operator=(const MemoryInput&) = delete;

  static int read(void* opaque, std::uint8_t* output, int requested) {
    auto& input = *static_cast<MemoryInput*>(opaque);
    if (input.position >= input.bytes->size()) return AVERROR_EOF;
    const auto count = std::min<std::size_t>(requested, input.bytes->size() - input.position);
    std::memcpy(output, input.bytes->data() + input.position, count);
    input.position += count;
    return static_cast<int>(count);
  }
  static std::int64_t seek(void* opaque, std::int64_t offset, int whence) {
    auto& input = *static_cast<MemoryInput*>(opaque);
    if (whence == AVSEEK_SIZE) return static_cast<std::int64_t>(input.bytes->size());
    const int origin = whence & ~AVSEEK_FORCE;
    std::int64_t base = 0;
    if (origin == SEEK_CUR) base = static_cast<std::int64_t>(input.position);
    else if (origin == SEEK_END) base = static_cast<std::int64_t>(input.bytes->size());
    else if (origin != SEEK_SET) return AVERROR(EINVAL);
    if (offset < -base || offset > static_cast<std::int64_t>(input.bytes->size()) - base)
      return AVERROR(EINVAL);
    input.position = static_cast<std::size_t>(base + offset);
    return static_cast<std::int64_t>(input.position);
  }

  std::shared_ptr<const std::vector<std::uint8_t>> bytes;
  std::size_t position = 0;
  AVIOContext* context = nullptr;
};

Format open(const std::filesystem::path& path, std::string* error) {
  AVFormatContext* raw = nullptr;
  const int result = avformat_open_input(&raw, path.c_str(), nullptr, nullptr);
  if (result < 0) {
    fail(error, "cannot open media: " + ffError(result));
    return nullptr;
  }
  Format format(raw);
  const int info = avformat_find_stream_info(format.get(), nullptr);
  if (info < 0) {
    fail(error, "cannot inspect media streams: " + ffError(info));
    return nullptr;
  }
  return format;
}

struct EncryptedInput {
  EncryptedInput(const std::filesystem::path& path, AudioEncryptionKey key) : file(path, key) {
    auto* buffer = static_cast<unsigned char*>(av_malloc(32768));
    if (!buffer) throw std::runtime_error("cannot allocate encrypted audio buffer");
    context = avio_alloc_context(buffer, 32768, 0, this, read, nullptr, seek);
    if (!context) { av_free(buffer); throw std::runtime_error("cannot allocate encrypted audio input"); }
  }
  ~EncryptedInput() { av_freep(&context->buffer); avio_context_free(&context); }
  static int read(void* opaque, std::uint8_t* output, int requested) {
    auto& input = *static_cast<EncryptedInput*>(opaque);
    if (requested <= 0) return AVERROR(EINVAL);
    try {
      const auto count = input.file.read(input.position, {output, static_cast<std::size_t>(requested)});
      input.position += static_cast<std::int64_t>(count);
      return count ? static_cast<int>(count) : AVERROR_EOF;
    } catch (...) { return AVERROR(EIO); }
  }
  static std::int64_t seek(void* opaque, std::int64_t offset, int whence) {
    auto& input = *static_cast<EncryptedInput*>(opaque);
    const int origin = whence & ~AVSEEK_FORCE;
    if (origin == AVSEEK_SIZE) return input.file.size();
    const auto base = origin == SEEK_CUR ? input.position : origin == SEEK_END ? input.file.size() : 0;
    if ((origin != SEEK_CUR && origin != SEEK_END && origin != SEEK_SET) ||
        offset < -base || offset > input.file.size() - base) return AVERROR(EINVAL);
    input.position = base + offset;
    return input.position;
  }
  EncryptedAudioFile file;
  std::int64_t position = 0;
  AVIOContext* context = nullptr;
};

Format open(AVIOContext* input, std::string* error) {
  AVFormatContext* raw = avformat_alloc_context();
  if (!raw) { fail(error, "cannot allocate media context"); return nullptr; }
  raw->pb = input;
  raw->flags |= AVFMT_FLAG_CUSTOM_IO;
  const int result = avformat_open_input(&raw, nullptr, nullptr, nullptr);
  if (result < 0) {
    if (raw) avformat_free_context(raw);
    fail(error, "cannot open media bytes: " + ffError(result));
    return nullptr;
  }
  Format format(raw);
  const int info = avformat_find_stream_info(format.get(), nullptr);
  if (info < 0) {
    fail(error, "cannot inspect media streams: " + ffError(info));
    return nullptr;
  }
  return format;
}

std::pair<int, Codec> decoder(AVFormatContext* format, AVMediaType type,
                              std::string* error, int threadCount = 1) {
  const int index = av_find_best_stream(format, type, -1, -1, nullptr, 0);
  if (index < 0) {
    fail(error, std::string("media has no ") + av_get_media_type_string(type) +
                  " stream");
    return {-1, Codec{nullptr}};
  }
  const AVCodec* implementation =
    avcodec_find_decoder(format->streams[index]->codecpar->codec_id);
  if (!implementation) {
    fail(error, "no decoder for codec " +
                  std::string(avcodec_get_name(
                    format->streams[index]->codecpar->codec_id)));
    return {-1, Codec{nullptr}};
  }
  Codec context(avcodec_alloc_context3(implementation));
  if (!context) {
    fail(error, "cannot allocate decoder");
    return {-1, Codec{nullptr}};
  }
  context->thread_count = threadCount;
  int result = avcodec_parameters_to_context(
    context.get(), format->streams[index]->codecpar);
  if (result >= 0) result = avcodec_open2(context.get(), implementation, nullptr);
  if (result < 0) {
    fail(error, "cannot open decoder: " + ffError(result));
    return {-1, Codec{nullptr}};
  }
  return {index, std::move(context)};
}

double videoTimelineStart(const AVFormatContext& format, const AVStream& stream) {
  if (format.start_time != AV_NOPTS_VALUE)
    return static_cast<double>(format.start_time) / AV_TIME_BASE;
  return stream.start_time == AV_NOPTS_VALUE ? 0.0 : stream.start_time * av_q2d(stream.time_base);
}

int videoRotation(const AVStream& stream) {
  const auto type = AV_PKT_DATA_DISPLAYMATRIX;
#if LIBAVCODEC_VERSION_INT >= AV_VERSION_INT(60, 31, 102)
  const auto* side = av_packet_side_data_get(stream.codecpar->coded_side_data,
    stream.codecpar->nb_coded_side_data, type);
  const auto* bytes = side ? side->data : nullptr;
  const auto size = side ? side->size : 0;
#else
  std::size_t size = 0;
  const auto* bytes = av_stream_get_side_data(&stream, type, &size);
#endif
  std::int32_t matrix[9];
  if (!bytes || size < sizeof(matrix)) return 0;
  std::memcpy(matrix, bytes, sizeof(matrix));
  const double angle = av_display_rotation_get(matrix);
  if (!std::isfinite(angle)) return 0;
  const double quarterTurns = std::round(angle / 90.0);
  return std::abs(angle - quarterTurns * 90.0) < 0.01 ? static_cast<int>(quarterTurns) : 0;
}

void copyVideoPlane(const std::uint8_t* source, int stride, std::uint8_t* destination,
                    int width, int height, int channels, int rotation) {
  for (int y = 0; y < height; ++y) {
    const auto* row = source + y * stride;
    if (!rotation) {
      std::memcpy(destination + y * width * channels, row, width * channels);
      continue;
    }
    for (int x = 0; x < width; ++x) {
      int pixel;
      if (rotation == 1) pixel = (width - 1 - x) * height + y;
      else if (rotation == -1) pixel = x * height + (height - 1 - y);
      else pixel = (height - 1 - y) * width + (width - 1 - x);
      std::memcpy(destination + pixel * channels, row + x * channels, channels);
    }
  }
}

void rotateVideoRgba(VideoFrame& frame, int rotation) {
  if (!rotation) return;
  std::vector<std::uint8_t> rotated(frame.rgba.size());
  copyVideoPlane(frame.rgba.data(), frame.width * 4, rotated.data(),
                 frame.width, frame.height, 4, rotation);
  frame.rgba.swap(rotated);
  if (std::abs(rotation) == 1) std::swap(frame.width, frame.height);
}

bool timeToStreamTimestamp(double timestamp, AVRational timeBase, std::int64_t* outTarget,
                           double timelineStart = 0.0) {
  if (!std::isfinite(timestamp) || timestamp < 0.0) return false;
  const double tb = av_q2d(timeBase);
  if (tb <= 0.0 || !std::isfinite(tb)) return false;
  const double rawTarget = (timestamp + timelineStart) / tb;
  if (!std::isfinite(rawTarget) || std::abs(rawTarget) > 9e18) return false;
  *outTarget = static_cast<std::int64_t>(rawTarget);
  return true;
}

std::optional<std::uint64_t> metadataNumber(AVDictionary* first,
                                            AVDictionary* second,
                                            const char* name) {
  const AVDictionaryEntry* entry = av_dict_get(first, name, nullptr, 0);
  if (!entry) entry = av_dict_get(second, name, nullptr, 0);
  if (!entry || !entry->value) return std::nullopt;
  std::uint64_t value = 0;
  const char* end = entry->value + std::char_traits<char>::length(entry->value);
  const auto parsed = std::from_chars(entry->value, end, value);
  return parsed.ec == std::errc{} ? std::optional<std::uint64_t>{value}
                                  : std::nullopt;
}

std::pair<std::uint64_t, std::uint64_t> audioLoopPoints(
    AVDictionary* stream, AVDictionary* format, int inputRate, int outputRate) {
  const auto start = metadataNumber(stream, format, "LOOPSTART").value_or(0);
  const auto length = metadataNumber(stream, format, "LOOPLENGTH");
  const auto maxFrame = static_cast<std::uint64_t>(std::numeric_limits<std::int64_t>::max());
  if (start > maxFrame || (length && *length > maxFrame - start)) return {};
  const auto end = length ? start + *length : metadataNumber(stream, format, "LOOPEND").value_or(0);
  if (end <= start || end > maxFrame) return {};
  const auto first = av_rescale_rnd(start, outputRate, inputRate, AV_ROUND_NEAR_INF);
  const auto last = av_rescale_rnd(end, outputRate, inputRate, AV_ROUND_NEAR_INF);
  if (first < 0 || last <= first) return {};
  return {first, last};
}

}  // namespace

double DecodedAudio::duration() const {
  return sampleRate > 0 && channels > 0
    ? static_cast<double>(samples.size()) / sampleRate / channels : 0.0;
}

std::optional<MediaInfo> MediaDecoder::probe(const std::filesystem::path& path,
                                             std::string* error) {
  auto format = open(path, error);
  if (!format) return std::nullopt;
  MediaInfo result;
  result.container = format->iformat && format->iformat->name
    ? format->iformat->name : "unknown";
  if (format->duration != AV_NOPTS_VALUE)
    result.duration = static_cast<double>(format->duration) / AV_TIME_BASE;
  for (unsigned index = 0; index < format->nb_streams; ++index) {
    const auto* parameters = format->streams[index]->codecpar;
    if (parameters->codec_type == AVMEDIA_TYPE_AUDIO && result.audioCodec.empty()) {
      result.audioCodec = avcodec_get_name(parameters->codec_id);
      result.audioSampleRate = parameters->sample_rate;
      result.audioChannels = parameters->ch_layout.nb_channels;
    } else if (parameters->codec_type == AVMEDIA_TYPE_VIDEO &&
               result.videoCodec.empty()) {
      result.videoCodec = avcodec_get_name(parameters->codec_id);
      result.videoWidth = parameters->width;
      result.videoHeight = parameters->height;
      if (std::abs(videoRotation(*format->streams[index])) == 1)
        std::swap(result.videoWidth, result.videoHeight);
    }
  }
  return result;
}

std::optional<DecodedAudio> MediaDecoder::decodeAudio(
    const std::filesystem::path& path, std::string* error) {
  auto format = open(path, error);
  if (!format) return std::nullopt;
  auto [streamIndex, codec] = decoder(format.get(), AVMEDIA_TYPE_AUDIO, error);
  if (!codec) return std::nullopt;

  AVChannelLayout outputLayout{};
  av_channel_layout_default(&outputLayout, 2);
  SwrContext* rawResampler = nullptr;
  int result = swr_alloc_set_opts2(&rawResampler, &outputLayout, AV_SAMPLE_FMT_FLT,
    48000, &codec->ch_layout, codec->sample_fmt, codec->sample_rate, 0, nullptr);
  av_channel_layout_uninit(&outputLayout);
  Swr resampler(rawResampler);
  if (result < 0 || !resampler || (result = swr_init(resampler.get())) < 0) {
    fail(error, "cannot initialize audio conversion: " + ffError(result));
    return std::nullopt;
  }

  DecodedAudio output;
  Packet packet(av_packet_alloc());
  Frame frame(av_frame_alloc());
  if (!packet || !frame) {
    fail(error, "cannot allocate audio decode buffers");
    return std::nullopt;
  }
  const auto drain = [&]() -> bool {
    while (true) {
      const int received = avcodec_receive_frame(codec.get(), frame.get());
      if (received == AVERROR(EAGAIN) || received == AVERROR_EOF) return true;
      if (received < 0) { fail(error, "audio decode failed: " + ffError(received)); return false; }
      const int capacity = av_rescale_rnd(
        swr_get_delay(resampler.get(), codec->sample_rate) + frame->nb_samples,
        output.sampleRate, codec->sample_rate, AV_ROUND_UP);
      const std::size_t start = output.samples.size();
      output.samples.resize(start + static_cast<std::size_t>(capacity) * 2U);
      std::uint8_t* destination = reinterpret_cast<std::uint8_t*>(
        output.samples.data() + start);
      const int converted = swr_convert(resampler.get(), &destination, capacity,
        const_cast<const std::uint8_t**>(frame->extended_data), frame->nb_samples);
      if (converted < 0) { fail(error, "audio conversion failed: " + ffError(converted)); return false; }
      output.samples.resize(start + static_cast<std::size_t>(converted) * 2U);
      av_frame_unref(frame.get());
    }
  };
  while ((result = av_read_frame(format.get(), packet.get())) >= 0) {
    // Empty demux packets carry no audio; only an explicit null packet flushes the decoder.
    if (packet->stream_index == streamIndex && packet->size > 0) {
      while ((result = avcodec_send_packet(codec.get(), packet.get())) == AVERROR(EAGAIN))
        if (!drain()) return std::nullopt;
      if (result < 0) { fail(error, "cannot submit audio packet: " + ffError(result)); return std::nullopt; }
      if (!drain()) return std::nullopt;
    }
    av_packet_unref(packet.get());
  }
  if (result != AVERROR_EOF) { fail(error, "cannot read audio packet: " + ffError(result)); return std::nullopt; }
  result = avcodec_send_packet(codec.get(), nullptr);
  if (result < 0 && result != AVERROR_EOF) { fail(error, "cannot flush audio decoder: " + ffError(result)); return std::nullopt; }
  if (!drain()) return std::nullopt;
  while (swr_get_delay(resampler.get(), output.sampleRate) > 0) {
    const int capacity = static_cast<int>(
      swr_get_delay(resampler.get(), output.sampleRate));
    const std::size_t start = output.samples.size();
    output.samples.resize(start + static_cast<std::size_t>(capacity) * 2U);
    std::uint8_t* destination = reinterpret_cast<std::uint8_t*>(
      output.samples.data() + start);
    const int converted = swr_convert(resampler.get(), &destination, capacity,
                                      nullptr, 0);
    if (converted < 0) {
      fail(error, "audio flush failed: " + ffError(converted));
      return std::nullopt;
    }
    output.samples.resize(start + static_cast<std::size_t>(converted) * 2U);
    if (converted == 0) break;
  }
  const auto [loopStart, loopEnd] = audioLoopPoints(format->streams[streamIndex]->metadata,
    format->metadata, codec->sample_rate, output.sampleRate);
  output.loopStartFrame = loopStart;
  output.loopEndFrame = loopEnd;
  return output;
}

struct VideoDecoderSession::Impl {
  explicit Impl(const std::filesystem::path& path, bool telemetry, bool browserColor)
      : telemetryEnabled(telemetry), browserColorEnabled(browserColor) {
    std::string error;
    format = open(path, &error);
    if (!format) throw std::runtime_error(error);
    initialize();
  }

  Impl(std::shared_ptr<const std::vector<std::uint8_t>> bytes, bool telemetry, bool browserColor)
      : memory(std::make_unique<MemoryInput>(std::move(bytes))),
        telemetryEnabled(telemetry), browserColorEnabled(browserColor) {
    std::string error;
    format = open(memory->context, &error);
    if (!format) throw std::runtime_error(error);
    initialize();
  }

  void initialize() {
    std::string error;
    auto opened = decoder(format.get(), AVMEDIA_TYPE_VIDEO, &error, std::min(2, av_cpu_count()));
    streamIndex = opened.first;
    codec = std::move(opened.second);
    if (!codec) throw std::runtime_error(error);
    stream = format->streams[streamIndex];
    timelineStart = videoTimelineStart(*format, *stream);
    rotation = videoRotation(*stream);
    packet.reset(av_packet_alloc());
    decoded.reset(av_frame_alloc());
    selected.reset(av_frame_alloc());
    if (!packet || !decoded || !selected)
      throw std::runtime_error("cannot allocate video buffers");
    info.container = format->iformat && format->iformat->name
      ? format->iformat->name : "unknown";
    info.videoCodec = avcodec_get_name(codec->codec_id);
    info.videoWidth = codec->width; info.videoHeight = codec->height;
    if (std::abs(rotation) == 1) std::swap(info.videoWidth, info.videoHeight);
    const AVRational frameRate = av_guess_frame_rate(format.get(), stream, nullptr);
    if (frameRate.num > 0 && frameRate.den > 0)
      info.videoFrameRate = av_q2d(frameRate);
    if (format->duration != AV_NOPTS_VALUE)
      info.duration = static_cast<double>(format->duration) / AV_TIME_BASE;
  }

  bool seek(double timestamp, std::string* error) {
    std::int64_t target = 0;
    if (!timeToStreamTimestamp(timestamp, stream->time_base, &target, timelineStart)) {
      fail(error, "invalid seek timestamp or stream time base");
      return false;
    }
    const int result = av_seek_frame(format.get(), streamIndex, target,
                                     AVSEEK_FLAG_BACKWARD);
    if (result < 0) { fail(error, "video seek failed: " + ffError(result)); return false; }
    avcodec_flush_buffers(codec.get());
    av_packet_unref(packet.get());
    av_frame_unref(decoded.get());
    av_frame_unref(selected.get());
    queued.clear();
    sentEof = false; exhausted = false; lastTimestamp = -1.0;
    hasPresentedFrame = false;
    lastFrameEnd = 0;
    if (telemetryEnabled) ++stats.seeks;
    if (lastRequestedTimestamp && timestamp < *lastRequestedTimestamp)
      if (telemetryEnabled) ++stats.backwardSeeks;
    countingAfterSeek = true;
    return true;
  }

  std::optional<double> decodeNext(std::string* error) {
    const auto decodeStarted = telemetryEnabled ? std::chrono::steady_clock::now()
      : std::chrono::steady_clock::time_point{};
    while (true) {
      int result = avcodec_receive_frame(codec.get(), decoded.get());
      if (result >= 0) {
        if (telemetryEnabled) stats.decodeMs += std::chrono::duration<double, std::milli>(
          std::chrono::steady_clock::now() - decodeStarted).count();
        const auto best = decoded->best_effort_timestamp;
        const double timestamp = best == AV_NOPTS_VALUE ? 0.0
          : best * av_q2d(stream->time_base) - timelineStart;
#if LIBAVUTIL_VERSION_MAJOR >= 58
        const auto frameDuration = decoded->duration;
#else
        const auto frameDuration = decoded->pkt_duration;
#endif
        const double duration = frameDuration > 0 ? frameDuration * av_q2d(stream->time_base)
          : info.videoFrameRate > 0 ? 1.0 / info.videoFrameRate
          : lastTimestamp >= 0 && timestamp > lastTimestamp ? timestamp - lastTimestamp : 0.0;
        lastFrameEnd = std::max(lastFrameEnd, timestamp + duration);
        lastTimestamp = timestamp;
        if (telemetryEnabled) ++stats.decodedFrames;
        if (telemetryEnabled && countingAfterSeek) ++stats.decodedAfterSeek;
        return timestamp;
      }
      if (result != AVERROR(EAGAIN) && result != AVERROR_EOF) {
        fail(error, "video decode failed: " + ffError(result)); return std::nullopt;
      }
      if (result == AVERROR_EOF) return std::nullopt;
      while (true) {
        result = av_read_frame(format.get(), packet.get());
        if (result == AVERROR_EOF) {
          if (!sentEof) { avcodec_send_packet(codec.get(), nullptr); sentEof = true; }
          break;
        }
        if (result < 0) { fail(error, "cannot read video: " + ffError(result)); return std::nullopt; }
        if (packet->stream_index != streamIndex) { av_packet_unref(packet.get()); continue; }
        result = avcodec_send_packet(codec.get(), packet.get());
        av_packet_unref(packet.get());
        if (result < 0 && result != AVERROR(EAGAIN)) {
          fail(error, "cannot submit video packet: " + ffError(result));
          return std::nullopt;
        }
        break;
      }
    }
  }

  std::optional<VideoFrame> convertCurrent(double timestamp,
                                            std::vector<std::uint8_t> rgba,
                                            std::string* error) {
    const auto extent = checkedImageExtent(decoded->width, decoded->height,
                                            8192, 128 * 1024 * 1024);
    if (!extent) {
      av_frame_unref(decoded.get());
      fail(error, "invalid video frame dimensions");
      return std::nullopt;
    }
    const int width = extent->width, height = extent->height;
    const auto rgbaBytes = static_cast<std::size_t>(width) * height * 4U;
    if (telemetryEnabled && rgba.capacity() < rgbaBytes) ++stats.rgbaAllocations;
    rgba.resize(rgbaBytes);
    VideoFrame output{width, height, timestamp, std::move(rgba), {}};
    std::uint8_t* planes[] = {output.rgba.data(), nullptr, nullptr, nullptr};
    int strides[] = {width * 4, 0, 0, 0};
    const auto convertStarted = telemetryEnabled ? std::chrono::steady_clock::now()
      : std::chrono::steady_clock::time_point{};
    const bool browser420 = browserColorEnabled && decoded->format == AV_PIX_FMT_YUV420P &&
      width % 2 == 0 && height % 2 == 0 &&
      ((decoded->colorspace == AVCOL_SPC_UNSPECIFIED && codec->codec_id == AV_CODEC_ID_VP8) ||
       decoded->colorspace == AVCOL_SPC_BT470BG ||
       decoded->colorspace == AVCOL_SPC_SMPTE170M) &&
      (decoded->color_range == AVCOL_RANGE_UNSPECIFIED || decoded->color_range == AVCOL_RANGE_MPEG) &&
      (decoded->chroma_location == AVCHROMA_LOC_UNSPECIFIED || decoded->chroma_location == AVCHROMA_LOC_CENTER);
    if (browser420) {
      auto backing = std::make_shared<VideoYuv420>();
      backing->width = width; backing->height = height;
      const int cw = (width + 1) / 2, ch = (height + 1) / 2;
      backing->planes.resize(static_cast<std::size_t>(width) * height +
                             static_cast<std::size_t>(cw) * ch * 2);
      auto* destination = backing->planes.data();
      for (int plane = 0; plane < 3; ++plane) {
        const int pw = plane == 0 ? width : cw, ph = plane == 0 ? height : ch;
        copyVideoPlane(decoded->data[plane], decoded->linesize[plane], destination,
                       pw, ph, 1, rotation);
        destination += pw * ph;
      }
      if (std::abs(rotation) == 1) std::swap(backing->width, backing->height);
      output.width = backing->width;
      output.height = backing->height;
      backing->convert(output.rgba, false);
      output.browser420 = std::move(backing);
      output.opaque = true;
    } else {
      if (!scaler || scalerWidth != width || scalerHeight != height ||
          scalerFormat != decoded->format || scalerColorspace != decoded->colorspace ||
          scalerRange != decoded->color_range) {
        scaler.reset(sws_getContext(width, height,
          static_cast<AVPixelFormat>(decoded->format), width, height,
          AV_PIX_FMT_RGBA, SWS_BILINEAR, nullptr, nullptr, nullptr));
        if (scaler && !configureVideoColors(scaler.get(), *decoded, error)) scaler.reset();
        scalerWidth = width; scalerHeight = height; scalerFormat = decoded->format;
        scalerColorspace = decoded->colorspace; scalerRange = decoded->color_range;
      }
      if (!scaler) {
        av_frame_unref(decoded.get());
        if (!error || error->empty()) fail(error, "cannot initialize video conversion");
        return std::nullopt;
      }
      const int rows = sws_scale(scaler.get(), decoded->data, decoded->linesize,
                                 0, height, planes, strides);
      if (rows != height) {
        av_frame_unref(decoded.get());
        fail(error, rows < 0 ? "video conversion failed: " + ffError(rows)
                             : "video conversion produced an incomplete frame");
        return std::nullopt;
      }
      output.opaque = decodedFrameOpaque(*decoded, output.rgba);
      rotateVideoRgba(output, rotation);
    }
    if (telemetryEnabled) stats.convertMs += std::chrono::duration<double, std::milli>(
      std::chrono::steady_clock::now() - convertStarted).count();
    av_frame_unref(decoded.get());
    if (telemetryEnabled) ++stats.convertedFrames;
    return output;
  }

  std::unique_ptr<MemoryInput> memory;
  Format format{nullptr}; Codec codec{nullptr}; Packet packet{nullptr};
  struct RawFrame { double timestamp; Frame frame; };
  Frame decoded{nullptr}; Frame selected{nullptr};
  std::deque<RawFrame> queued;
  Sws scaler{nullptr, sws_freeContext};
  AVStream* stream = nullptr; int streamIndex = -1;
  int scalerWidth = 0, scalerHeight = 0, scalerFormat = -1;
  int scalerColorspace = -1, scalerRange = -1;
  int rotation = 0;
  double timelineStart = 0.0, lastTimestamp = -1.0, lastFrameEnd = 0.0;
  bool sentEof = false;
  std::optional<double> lastRequestedTimestamp;
  bool exhausted = false;
  bool hasPresentedFrame = false;
  bool countingAfterSeek = false;
  MediaInfo info;
  VideoDecodeStats stats;
  const bool telemetryEnabled;
  const bool browserColorEnabled;
};

VideoDecoderSession::VideoDecoderSession(const std::filesystem::path& path, bool telemetry, bool browserColor)
    : impl_(std::make_unique<Impl>(path, telemetry, browserColor)) {}
VideoDecoderSession::VideoDecoderSession(std::shared_ptr<const std::vector<std::uint8_t>> bytes,
                                         bool telemetry, bool browserColor)
    : impl_(std::make_unique<Impl>(std::move(bytes), telemetry, browserColor)) {}
VideoDecoderSession::~VideoDecoderSession() = default;
const MediaInfo& VideoDecoderSession::info() const { return impl_->info; }
VideoDecodeStats VideoDecoderSession::stats() const { return impl_->stats; }

bool VideoDecoderSession::prefetchOne(std::string* error) {
  if (impl_->exhausted || impl_->queued.size() >= 3) return false;
  const auto timestamp = impl_->decodeNext(error);
  if (!timestamp) { impl_->exhausted = true; return false; }
  Frame raw{av_frame_alloc()};
  if (!raw) { fail(error, "cannot allocate queued video frame");
    impl_->exhausted = true; return false; }
  av_frame_move_ref(raw.get(), impl_->decoded.get());
  impl_->queued.push_back({*timestamp, std::move(raw)});
  if (impl_->telemetryEnabled) ++impl_->stats.prefetchedFrames;
  if (impl_->telemetryEnabled) impl_->stats.maxQueuedFrames = std::max<std::uint64_t>(
    impl_->stats.maxQueuedFrames, impl_->queued.size());
  return true;
}

std::size_t VideoDecoderSession::queuedFrames() const {
  return impl_->queued.size();
}

bool VideoDecoderSession::exhausted() const { return impl_->exhausted; }
double VideoDecoderSession::endTime() const { return impl_->lastFrameEnd; }

std::optional<VideoFrame> VideoDecoderSession::frame(double timestamp,
                                                     std::string* error) {
  std::vector<std::uint8_t> rgba;
  return frame(timestamp, rgba, error);
}

std::optional<VideoFrame> VideoDecoderSession::frame(
    double timestamp, std::vector<std::uint8_t>& reusableRgba,
    std::string* error) {
  if (!std::isfinite(timestamp) || timestamp < 0.0) {
    fail(error, "invalid video timestamp"); return std::nullopt;
  }
  constexpr double epsilon = 0.000001;
  if (impl_->lastRequestedTimestamp &&
      (timestamp + epsilon < *impl_->lastRequestedTimestamp ||
       timestamp > *impl_->lastRequestedTimestamp + 2.0)) {
    if (!impl_->seek(timestamp, error)) return std::nullopt;
  }
  impl_->lastRequestedTimestamp = timestamp;
  av_frame_unref(impl_->selected.get());
  std::optional<double> selectedTimestamp;
  while (true) {
    if (impl_->queued.empty()) {
      std::string decodeError;
      if (!prefetchOne(&decodeError)) {
        if (!decodeError.empty()) {
          fail(error, decodeError);
          return std::nullopt;
        }
        break;
      }
    }
    if (impl_->queued.empty()) break;
    if (impl_->queued.front().timestamp > timestamp + epsilon && selectedTimestamp)
      break;
    if (impl_->queued.front().timestamp > timestamp + epsilon &&
        impl_->hasPresentedFrame && !selectedTimestamp) {
      if (impl_->telemetryEnabled) ++impl_->stats.noNewFrameDue;
      return std::nullopt;
    }
    if (selectedTimestamp) {
      av_frame_unref(impl_->selected.get());
      if (impl_->telemetryEnabled) ++impl_->stats.skippedFrames;
    }
    selectedTimestamp = impl_->queued.front().timestamp;
    av_frame_move_ref(impl_->selected.get(), impl_->queued.front().frame.get());
    impl_->queued.pop_front();
  }
  if (!selectedTimestamp) {
    if (error && !error->empty()) return std::nullopt;
    if (impl_->telemetryEnabled) ++impl_->stats.noNewFrameDue;
    return std::nullopt;
  }
  av_frame_move_ref(impl_->decoded.get(), impl_->selected.get());
  impl_->countingAfterSeek = false;
  auto result = impl_->convertCurrent(*selectedTimestamp,
                                      std::move(reusableRgba), error);
  if (result) impl_->hasPresentedFrame = true;
  return result;
}

struct AudioDecoderSession::Impl {
  explicit Impl(const std::filesystem::path& path) {
    std::string error;
    auto opened = open(path, &error);
    if (!opened) throw std::runtime_error(error);
    initialize(std::move(opened));
  }

  explicit Impl(std::shared_ptr<const std::vector<std::uint8_t>> bytes)
      : memory(std::make_unique<MemoryInput>(std::move(bytes))) {
    std::string error;
    auto opened = open(memory->context, &error);
    if (!opened) throw std::runtime_error(error);
    initialize(std::move(opened));
  }

  Impl(const std::filesystem::path& path, AudioEncryptionKey key)
      : encrypted(std::make_unique<EncryptedInput>(path, key)) {
    std::string error;
    auto opened = open(encrypted->context, &error);
    if (!opened) throw std::runtime_error(error);
    initialize(std::move(opened));
  }

  void initialize(Format openedFormat) {
    if (!openedFormat) throw std::runtime_error("cannot open audio bytes");
    format = std::move(openedFormat);
    std::string error;
    auto opened = decoder(format.get(), AVMEDIA_TYPE_AUDIO, &error);
    streamIndex = opened.first; codec = std::move(opened.second);
    if (!codec) throw std::runtime_error(error);
    stream = format->streams[streamIndex];
    if (stream->start_time != AV_NOPTS_VALUE) {
      audioStart = stream->start_time * av_q2d(stream->time_base);
    } else if (format->start_time != AV_NOPTS_VALUE) {
      audioStart = static_cast<double>(format->start_time) / AV_TIME_BASE;
    }
    timelineStart = audioStart;
    AVChannelLayout layout{};
    av_channel_layout_default(&layout, 2);
    SwrContext* raw = nullptr;
    int result = swr_alloc_set_opts2(&raw, &layout, AV_SAMPLE_FMT_FLT, 48000,
      &codec->ch_layout, codec->sample_fmt, codec->sample_rate, 0, nullptr);
    av_channel_layout_uninit(&layout);
    resampler.reset(raw);
    if (result < 0 || !resampler || (result = swr_init(resampler.get())) < 0)
      throw std::runtime_error("cannot initialize audio stream: " + ffError(result));
    packet.reset(av_packet_alloc()); frame.reset(av_frame_alloc());
    if (!packet || !frame) throw std::runtime_error("cannot allocate audio stream buffers");
    if (format->duration != AV_NOPTS_VALUE)
      durationSeconds = static_cast<double>(format->duration) / AV_TIME_BASE;
    const auto points = audioLoopPoints(stream->metadata, format->metadata, codec->sample_rate, 48000);
    loopStart = points.first;
    loopEnd = points.second;
  }

  void alignToContainerTimeline() {
    const int videoIndex = av_find_best_stream(format.get(), AVMEDIA_TYPE_VIDEO, -1, -1, nullptr, 0);
    if (videoIndex < 0) return;
    timelineStart = videoTimelineStart(*format, *format->streams[videoIndex]);
    containerTimeline = true;
    aligningSeek = true;
  }

  bool seek(double timestamp, std::string* error) {
    std::int64_t requestedFrame = 0;
    if (!timeToStreamTimestamp(timestamp, {1, 48000}, &requestedFrame)) {
      fail(error, "invalid audio seek timestamp");
      return false;
    }
    const double firstSample = std::max(0.0, audioStart - timelineStart);
    const double seekTime = std::max(timestamp, firstSample);
    std::int64_t target = 0;
    if (!timeToStreamTimestamp(seekTime, stream->time_base, &target, timelineStart)) {
      fail(error, "invalid seek timestamp or stream time base");
      return false;
    }
    int result = av_seek_frame(format.get(), streamIndex, target,
                               AVSEEK_FLAG_BACKWARD);
    std::int64_t replayFrames = 0;
    // Short FLAC streams may have no usable interior seek point. Rewind and
    // discard resampled frames so recovery preserves the requested position.
    std::int64_t startTarget = 0;
    if (result < 0 && codec->codec_id == AV_CODEC_ID_FLAC &&
        timeToStreamTimestamp(firstSample, stream->time_base, &startTarget, timelineStart) &&
        target > startTarget) {
      replayFrames = std::llround((seekTime - firstSample) * 48000);
      result = av_seek_frame(format.get(), streamIndex, startTarget, AVSEEK_FLAG_BACKWARD);
    }
    if (result < 0) { fail(error, "audio seek failed: " + ffError(result)); return false; }
    avcodec_flush_buffers(codec.get()); swr_close(resampler.get());
    if (swr_init(resampler.get()) < 0) { fail(error, "audio resampler reset failed"); return false; }
    pending.clear(); pendingOffset = 0; sentEof = false;
    seekFramesToDiscard = replayFrames;
    discardUntil = replayFrames > 0 ? 0.0 : timestamp;
    nextTimelineFrame = requestedFrame;
    silenceRemaining = 0;
    aligningSeek = containerTimeline;
    return true;
  }

  void discardSeekFrames(std::size_t start) {
    const auto frames = std::min<std::uint64_t>(seekFramesToDiscard,
                                               (pending.size() - start) / 2);
    if (!frames) return;
    pending.erase(pending.begin() + start, pending.begin() + start + frames * 2);
    seekFramesToDiscard -= frames;
  }

  void alignDecodedFrame(int converted, std::int64_t delay) {
    if (converted == 0) return;
    if (frame->best_effort_timestamp != AV_NOPTS_VALUE) {
      const double time = frame->best_effort_timestamp * av_q2d(stream->time_base) - timelineStart;
      const double offset = time * 48000;
      if (std::isfinite(offset) && std::abs(offset) <= 9e18) {
        const auto first = std::llround(offset) - delay;
        const auto distance = static_cast<double>(first) - nextTimelineFrame;
        // Container timestamps can be rounded to a coarser unit than a PCM frame.
        const auto tolerance = aligningSeek ? 0 : std::ceil(av_q2d(stream->time_base) * 48000) + 1;
        if (distance > tolerance) {
          silenceRemaining = first - nextTimelineFrame;
          nextTimelineFrame = first;
        } else if (distance < -tolerance) {
          const auto discard = static_cast<std::size_t>(std::min(-distance, static_cast<double>(converted)));
          pendingOffset = discard * 2;
          converted -= static_cast<int>(discard);
        }
      }
    }
    if (converted > 0) {
      nextTimelineFrame += converted;
      aligningSeek = false;
    }
  }

  bool decodeOne(std::string* error) {
    while (true) {
      int result = avcodec_receive_frame(codec.get(), frame.get());
      if (result >= 0) {
        const auto delay = containerTimeline ? swr_get_delay(resampler.get(), 48000) : 0;
        const int capacity = av_rescale_rnd(
          swr_get_delay(resampler.get(), codec->sample_rate) + frame->nb_samples,
          48000, codec->sample_rate, AV_ROUND_UP);
        const std::size_t start = pending.size();
        pending.resize(start + static_cast<std::size_t>(capacity) * 2U);
        std::uint8_t* destination = reinterpret_cast<std::uint8_t*>(pending.data() + start);
        const int converted = swr_convert(resampler.get(), &destination, capacity,
          const_cast<const std::uint8_t**>(frame->extended_data), frame->nb_samples);
        if (converted < 0) { fail(error, "audio conversion failed: " + ffError(converted)); return false; }
        pending.resize(start + static_cast<std::size_t>(converted) * 2U);
        if (containerTimeline) {
          alignDecodedFrame(converted, delay);
        } else if (discardUntil > 0.0) {
          const auto frameTime = frame->best_effort_timestamp == AV_NOPTS_VALUE ? 0.0
            : frame->best_effort_timestamp * av_q2d(stream->time_base) - timelineStart;
          const double remaining = std::max(0.0, discardUntil - frameTime);
          std::int64_t frames = 0;
          if (!timeToStreamTimestamp(remaining, {1, 48000}, &frames)) {
            fail(error, "audio seek position is out of range");
            return false;
          }
          seekFramesToDiscard = std::llround(remaining * 48000);
          discardUntil = 0.0;
        }
        if (!containerTimeline) discardSeekFrames(start);
        av_frame_unref(frame.get());
        return true;
      }
      if (result == AVERROR_EOF) {
        if (resampler) {
          const int delay = swr_get_delay(resampler.get(), 48000);
          if (delay > 0) {
            const std::size_t start = pending.size();
            pending.resize(start + static_cast<std::size_t>(delay) * 2U);
            std::uint8_t* destination = reinterpret_cast<std::uint8_t*>(pending.data() + start);
            const int converted = swr_convert(resampler.get(), &destination, delay, nullptr, 0);
            if (converted > 0) {
              pending.resize(start + static_cast<std::size_t>(converted) * 2U);
              if (containerTimeline && aligningSeek) pendingOffset = pending.size();
              else if (!containerTimeline) discardSeekFrames(start);
              return true;
            }
            pending.resize(start);
          }
        }
        return false;
      }
      if (result != AVERROR(EAGAIN)) {
        fail(error, "audio decode failed: " + ffError(result)); return false;
      }
      while (true) {
        result = av_read_frame(format.get(), packet.get());
        if (result == AVERROR_EOF) {
          if (!sentEof) { avcodec_send_packet(codec.get(), nullptr); sentEof = true; }
          break;
        }
        if (result < 0) { fail(error, "cannot read audio: " + ffError(result)); return false; }
        if (packet->stream_index != streamIndex || packet->size == 0) {
          av_packet_unref(packet.get()); continue;
        }
        result = avcodec_send_packet(codec.get(), packet.get());
        av_packet_unref(packet.get());
        if (result < 0 && result != AVERROR(EAGAIN)) {
          fail(error, "cannot submit audio packet: " + ffError(result)); return false;
        }
        break;
      }
    }
  }

  std::unique_ptr<MemoryInput> memory;
  std::unique_ptr<EncryptedInput> encrypted;
  Format format{nullptr}; Codec codec{nullptr}; Packet packet{nullptr};
  Frame frame{nullptr}; Swr resampler{nullptr}; AVStream* stream = nullptr;
  int streamIndex = -1; double durationSeconds = 0.0, discardUntil = 0.0;
  std::uint64_t loopStart = 0, loopEnd = 0; bool sentEof = false;
  std::uint64_t seekFramesToDiscard = 0;
  double audioStart = 0.0, timelineStart = 0.0;
  std::int64_t nextTimelineFrame = 0, silenceRemaining = 0;
  bool containerTimeline = false, aligningSeek = false;
  std::vector<float> pending; std::size_t pendingOffset = 0;
};

AudioDecoderSession::AudioDecoderSession(const std::filesystem::path& path)
    : impl_(std::make_unique<Impl>(path)) {}
AudioDecoderSession::AudioDecoderSession(std::vector<std::uint8_t> bytes)
    : AudioDecoderSession(std::make_shared<const std::vector<std::uint8_t>>(std::move(bytes))) {}
AudioDecoderSession::AudioDecoderSession(std::shared_ptr<const std::vector<std::uint8_t>> bytes)
    : impl_(std::make_unique<Impl>(std::move(bytes))) {}
AudioDecoderSession::AudioDecoderSession(const std::filesystem::path& path, AudioEncryptionKey key)
    : impl_(std::make_unique<Impl>(path, key)) {}
AudioDecoderSession::~AudioDecoderSession() = default;
double AudioDecoderSession::duration() const { return impl_->durationSeconds; }
int AudioDecoderSession::sourceChannels() const { return impl_->codec->ch_layout.nb_channels; }
std::uint64_t AudioDecoderSession::loopStartFrame() const { return impl_->loopStart; }
std::uint64_t AudioDecoderSession::loopEndFrame() const { return impl_->loopEnd; }
void AudioDecoderSession::alignToContainerTimeline() { impl_->alignToContainerTimeline(); }
bool AudioDecoderSession::seek(double timestamp, std::string* error) {
  return std::isfinite(timestamp) && timestamp >= 0.0 && impl_->seek(timestamp, error);
}
std::vector<float> AudioDecoderSession::read(std::size_t frames,
                                             std::string* error) {
  const std::size_t requested = frames * 2U;
  if (impl_->containerTimeline) {
    std::vector<float> output;
    while (output.size() < requested) {
      const auto silentFrames = std::min<std::uint64_t>(
        (requested - output.size()) / 2, impl_->silenceRemaining);
      output.resize(output.size() + silentFrames * 2, 0.0F);
      impl_->silenceRemaining -= silentFrames;
      const auto available = std::min(requested - output.size(),
        impl_->pending.size() - impl_->pendingOffset);
      output.insert(output.end(), impl_->pending.begin() + impl_->pendingOffset,
                    impl_->pending.begin() + impl_->pendingOffset + available);
      impl_->pendingOffset += available;
      if (output.size() == requested) break;
      impl_->pending.clear();
      impl_->pendingOffset = 0;
      if (!impl_->decodeOne(error)) break;
    }
    return output;
  }
  while (impl_->pending.size() - impl_->pendingOffset < requested)
    if (!impl_->decodeOne(error)) break;
  const auto available = std::min(requested,
    impl_->pending.size() - impl_->pendingOffset);
  std::vector<float> output(impl_->pending.begin() + impl_->pendingOffset,
                            impl_->pending.begin() + impl_->pendingOffset + available);
  impl_->pendingOffset += available;
  if (impl_->pendingOffset > 32768U) {
    impl_->pending.erase(impl_->pending.begin(),
                         impl_->pending.begin() + impl_->pendingOffset);
    impl_->pendingOffset = 0;
  }
  return output;
}

std::optional<VideoFrame> MediaDecoder::decodeVideoFrame(
    const std::filesystem::path& path, double timestamp, std::string* error) {
  auto format = open(path, error);
  if (!format) return std::nullopt;
  auto [streamIndex, codec] = decoder(format.get(), AVMEDIA_TYPE_VIDEO, error);
  if (!codec) return std::nullopt;
  auto* stream = format->streams[streamIndex];
  const double timelineStart = videoTimelineStart(*format, *stream);
  const int rotation = videoRotation(*stream);
  if (timestamp > 0.0) {
    std::int64_t target = 0;
    if (!timeToStreamTimestamp(timestamp, stream->time_base, &target, timelineStart)) {
      fail(error, "invalid seek timestamp or stream time base");
      return std::nullopt;
    }
    const int seek = av_seek_frame(format.get(), streamIndex, target, AVSEEK_FLAG_BACKWARD);
    if (seek < 0) { fail(error, "video seek failed: " + ffError(seek)); return std::nullopt; }
    avcodec_flush_buffers(codec.get());
  }
  Packet packet(av_packet_alloc());
  Frame frame(av_frame_alloc());
  if (!packet || !frame) { fail(error, "cannot allocate video decode buffers"); return std::nullopt; }
  while (av_read_frame(format.get(), packet.get()) >= 0) {
    if (packet->stream_index == streamIndex) {
      int sent = avcodec_send_packet(codec.get(), packet.get());
      if (sent >= 0) {
        while (avcodec_receive_frame(codec.get(), frame.get()) >= 0) {
          const auto best = frame->best_effort_timestamp;
          const double frameTime = best == AV_NOPTS_VALUE ? 0.0
            : best * av_q2d(stream->time_base) - timelineStart;
          if (frameTime + 0.000001 < timestamp) continue;
          const auto extent = checkedImageExtent(frame->width, frame->height, 8192, 128 * 1024 * 1024);
          if (!extent) {
            fail(error, "invalid video frame dimensions");
            return std::nullopt;
          }
          VideoFrame output{extent->width, extent->height, frameTime, {}, {}};
          output.rgba.resize(extent->rgbaBytes);
          Sws scaler(sws_getContext(output.width, output.height, static_cast<AVPixelFormat>(frame->format),
            output.width, output.height, AV_PIX_FMT_RGBA, SWS_BILINEAR,
            nullptr, nullptr, nullptr), sws_freeContext);
          if (!scaler) { fail(error, "cannot initialize video conversion"); return std::nullopt; }
          if (!configureVideoColors(scaler.get(), *frame, error)) return std::nullopt;
          std::uint8_t* planes[] = {output.rgba.data(), nullptr, nullptr, nullptr};
          int strides[] = {output.width * 4, 0, 0, 0};
          const int rows = sws_scale(scaler.get(), frame->data, frame->linesize, 0,
                                      output.height, planes, strides);
          if (rows != output.height) {
            fail(error, rows < 0 ? "video conversion failed: " + ffError(rows)
                                 : "video conversion produced an incomplete frame");
            return std::nullopt;
          }
          output.opaque = decodedFrameOpaque(*frame, output.rgba);
          rotateVideoRgba(output, rotation);
          return output;
        }
      }
    }
    av_packet_unref(packet.get());
  }
  fail(error, "video contains no frame at requested timestamp");
  return std::nullopt;
}

}  // namespace pmjs
