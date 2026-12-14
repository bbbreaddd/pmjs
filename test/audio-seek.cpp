#include "media/media_decoder.hpp"

#include <algorithm>
#include <cmath>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <iterator>
#include <limits>
#include <stdexcept>
#include <vector>

namespace {
void require(bool ok, const char* message) {
  if (!ok) throw std::runtime_error(message);
}

void checkSamples(pmjs::AudioDecoderSession& decoder,
                  const std::vector<float>& reference,
                  std::size_t offset, std::size_t frames) {
  std::string error;
  const auto samples = decoder.read(frames, &error);
  const auto count = std::min(frames * 2, reference.size() - offset * 2);
  // Source timestamp rounding can shift the final length by one output frame.
  const bool expectedLength = samples.size() == count || (count < frames * 2 &&
    std::abs(static_cast<std::int64_t>(samples.size()) - static_cast<std::int64_t>(count)) <= 2);
  if (!error.empty() || !expectedLength) {
    std::cerr << "offset=" << offset << " expected_samples=" << count
              << " actual_samples=" << samples.size() << " error=" << error << '\n';
    throw std::runtime_error("unexpected audio read length");
  }
  for (std::size_t index = 0; index < std::min(count, samples.size()); ++index) {
    if (!std::isfinite(samples[index]) ||
        std::abs(samples[index] - reference[offset * 2 + index]) >= 2e-5F) {
      std::cerr << "frame=" << offset + index / 2 << " expected="
                << reference[offset * 2 + index] << " actual=" << samples[index] << '\n';
      throw std::runtime_error("seek returned samples from the wrong playback position");
    }
  }
}

void checkSeek(pmjs::AudioDecoderSession& decoder,
               const std::vector<float>& reference) {
  checkSamples(decoder, reference, 0, 256);
  for (double timestamp : {0.1, 0.2, 0.2995, 0.1, 0.0}) {
    std::string error;
    require(decoder.seek(timestamp, &error) && error.empty(), "audio seek failed");
    const auto offset = static_cast<std::size_t>(std::llround(timestamp * 48000));
    checkSamples(decoder, reference, offset, 64);
  }
  require(!decoder.seek(-1) &&
    !decoder.seek(std::numeric_limits<double>::quiet_NaN()) &&
    !decoder.seek(std::numeric_limits<double>::infinity()), "invalid seek accepted");
  checkSamples(decoder, reference, 64, 64);
  std::string error;
  require(decoder.seek(0, &error), "rewind failed");
  checkSamples(decoder, reference, 0, reference.size() / 2 + 1);
  require(decoder.read(1, &error).empty(), "audio did not reach EOF");
  require(decoder.seek(0.1, &error), "seek after EOF failed");
  checkSamples(decoder, reference, 4800, 64);
}

void checkDelayedAudio(const std::filesystem::path& path) {
  std::string error;
  auto decoded = pmjs::MediaDecoder::decodeAudio(path, &error);
  require(decoded && decoded->loopStartFrame == 0 && decoded->loopEndFrame == 4800,
          "full decode defaults omitted loop start to zero");
  pmjs::AudioDecoderSession decoder(path);
  require(decoder.loopStartFrame() == 0 && decoder.loopEndFrame() == 4800,
          "stream decode defaults omitted loop start to zero");
  require(decoder.seek(0.02, &error), "standalone seek uses the audio stream origin");
  checkSamples(decoder, decoded->samples, 960, 64);
  pmjs::AudioDecoderSession videoAudio(path);
  videoAudio.alignToContainerTimeline();
  constexpr std::size_t silence = 5760;
  std::vector<float> reference(silence * 2, 0);
  reference.insert(reference.end(), decoded->samples.begin(), decoded->samples.end());
  checkSamples(videoAudio, reference, 0, silence + 64);
  require(videoAudio.seek(0.1, &error), "seek into the video lead-in succeeds");
  checkSamples(videoAudio, reference, 4800, 1024);
  require(videoAudio.seek(0.14, &error), "seek after the video lead-in succeeds");
  checkSamples(videoAudio, reference, 6720, 64);
}

void checkAudioGap(const std::filesystem::path& path) {
  std::string error;
  auto decoded = pmjs::MediaDecoder::decodeAudio(path, &error);
  require(decoded && decoded->samples.size() == 7680, "packet fixture has two 40 ms segments");
  auto reference = decoded->samples;
  reference.insert(reference.begin() + 3840, 7680, 0.0F);
  pmjs::AudioDecoderSession decoder(path);
  decoder.alignToContainerTimeline();
  checkSamples(decoder, reference, 0, 7680);
  require(decoder.seek(0.08, &error), "seek into an internal audio gap");
  checkSamples(decoder, reference, 3840, 2048);
}
}

int main(int argc, char** argv) {
  if (argc != 4) return 2;
  try {
    const std::filesystem::path path(argv[1]);
    std::string error;
    const auto reference = pmjs::MediaDecoder::decodeAudio(path, &error);
    require(reference && reference->sampleRate == 48000 && reference->channels == 2 &&
      reference->samples.size() == 28800, "short audio fixture did not decode");
    require(reference->samples[4800 * 2] - reference->samples[0] > 0.02F,
      "audio fixture must distinguish playback positions");
    pmjs::AudioDecoderSession file(path);
    checkSeek(file, reference->samples);
    std::ifstream input(path, std::ios::binary);
    std::vector<std::uint8_t> bytes((std::istreambuf_iterator<char>(input)),
                                   std::istreambuf_iterator<char>());
    pmjs::AudioDecoderSession memory(std::move(bytes));
    checkSeek(memory, reference->samples);
    checkDelayedAudio(argv[2]);
    checkAudioGap(argv[3]);
    std::cout << "audio seek position tests passed\n";
  } catch (const std::exception& error) {
    std::cerr << error.what() << '\n';
    return 1;
  }
}
