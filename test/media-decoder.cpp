#include "media/media_decoder.hpp"

#include <algorithm>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <cmath>
#include <iostream>
#include <string>
#include <vector>

int main(int argc, char** argv) {
  if (argc != 3) return 2;
  const std::filesystem::path path(argv[1]);
  for (const auto* name : {"601", "709", "709-full", "709-odd"}) {
    const auto stem = std::string("video-matrix-") + name;
    const bool odd = std::string(name) == "709-odd";
    const auto movie = path.parent_path() / (stem + (odd ? ".mkv" : ".ts"));
    std::ifstream expectedFile(path.parent_path() / (stem + ".rgba"), std::ios::binary);
    const std::vector<std::uint8_t> expected{std::istreambuf_iterator<char>(expectedFile), {}};
    std::string colorError;
    pmjs::VideoDecoderSession colors(movie);
    const auto frame = colors.frame(0.0, &colorError);
    const auto standalone = pmjs::MediaDecoder::decodeVideoFrame(
      movie, 0.0, &colorError);
    if (expected.size() != (odd ? 17U * 13U * 4U : 32U * 24U * 4U) || !frame || !standalone ||
        frame->rgba != expected || standalone->rgba != expected) {
      std::cerr << "video color metadata mismatch: " << name << ' ' << colorError << '\n';
      return 1;
    }
  }
  const auto offsetMovie = path.parent_path() / "video-offset.mp4";
  pmjs::VideoDecoderSession offsetVideo(offsetMovie);
  for (const double time : {0.0, 0.5, 3.0, 0.25}) {
    std::string videoError;
    const auto frame = offsetVideo.frame(time, &videoError);
    if (!frame || std::abs(frame->timestamp - time) > 0.000001) {
      std::cerr << "video with a nonzero start failed at " << time << ": " << videoError << '\n';
      return 1;
    }
  }
  const auto offsetStill = pmjs::MediaDecoder::decodeVideoFrame(offsetMovie, 3.0);
  if (!offsetStill || std::abs(offsetStill->timestamp - 3.0) > 0.000001) {
    std::cerr << "standalone video seek did not use the same timeline\n";
    return 1;
  }
  const auto rotatedMovie = path.parent_path() / "video-rotated.mp4";
  const auto unrotated = pmjs::MediaDecoder::decodeVideoFrame(
    path.parent_path() / "video-unrotated.mp4", 0.0);
  pmjs::VideoDecoderSession rotatedVideo(rotatedMovie);
  const auto rotated = rotatedVideo.frame(0.0);
  const auto rotatedStill = pmjs::MediaDecoder::decodeVideoFrame(rotatedMovie, 0.0);
  if (!unrotated || !rotated || !rotatedStill || rotated->width != 16 || rotated->height != 32 ||
      rotated->width != unrotated->height || rotated->height != unrotated->width ||
      rotatedStill->width != rotated->width || rotatedStill->height != rotated->height ||
      rotatedStill->rgba != rotated->rgba) {
    std::cerr << "video display rotation did not produce the expected dimensions and frame\n";
    return 1;
  }
  for (int y = 0; y < rotated->height; ++y) {
    for (int x = 0; x < rotated->width; ++x) {
      const auto pixel = rotated->rgba.begin() + (y * rotated->width + x) * 4;
      const auto reference = unrotated->rgba.begin() + (x * unrotated->width + unrotated->width - 1 - y) * 4;
      if (!std::equal(pixel, pixel + 4, reference)) {
        std::cerr << "video display rotation placed pixels in the wrong orientation\n";
        return 1;
      }
    }
  }
  pmjs::VideoDecoderSession rotatedBrowserVideo(rotatedMovie, false, true);
  const auto rotatedBrowser = rotatedBrowserVideo.frame(0.0);
  if (!rotatedBrowser || !rotatedBrowser->browser420 ||
      rotatedBrowser->width != 16 || rotatedBrowser->height != 32) {
    std::cerr << "video display rotation did not preserve browser color backing\n";
    return 1;
  }
  pmjs::VideoDecoderSession changingColors(path.parent_path() / "video-matrix-switch.ts");
  for (int index = 0; index < 2; ++index) {
    std::ifstream expectedFile(path.parent_path() /
      (index ? "video-matrix-709.rgba" : "video-matrix-601.rgba"), std::ios::binary);
    const std::vector<std::uint8_t> expected{std::istreambuf_iterator<char>(expectedFile), {}};
    const auto frame = changingColors.frame(index * 0.5);
    if (!frame || frame->rgba != expected) {
      std::cerr << "midstream matrix change reused incompatible conversion\n";
      return 1;
    }
  }
  std::string error;
  const auto pcm = pmjs::MediaDecoder::decodeAudio(argv[2], &error);
  pmjs::AudioDecoderSession audio(argv[2]);
  std::vector<float> streamed;
  for (;;) {
    auto chunk = audio.read(512, &error);
    if (!error.empty()) { std::cerr << error << '\n'; return 1; }
    if (chunk.empty()) break;
    streamed.insert(streamed.end(), chunk.begin(), chunk.end());
  }
  if (!pcm || pcm->duration() < 0.09 || pcm->duration() > 0.15 ||
      pcm->samples.size() != streamed.size()) {
    std::cerr << "empty final packet changed audio decoding: " << error << '\n';
    return 1;
  }
  for (std::size_t i = 0; i < streamed.size(); ++i) {
    if (std::abs(streamed[i] - pcm->samples[i]) > 1e-7F) {
      std::cerr << "streamed and full audio samples differ\n"; return 1;
    }
  }
  pmjs::VideoDecoderSession ordinary(path);
  auto ordinaryFirst = ordinary.frame(0.0, &error);
  auto ordinaryLater = ordinary.frame(0.25, &error);
  const auto ordinaryStats = ordinary.stats();
  if (!ordinaryFirst || !ordinaryLater || ordinaryLater->timestamp < 0.2 ||
      ordinaryStats.decodedFrames != 0 || ordinaryStats.convertedFrames != 0 ||
      ordinaryStats.prefetchedFrames != 0 || ordinaryStats.decodeMs != 0 ||
      ordinaryStats.convertMs != 0) {
    std::cerr << "uninstrumented decoder changed playback or collected telemetry\n";
    return 1;
  }
  pmjs::VideoDecoderSession decoder(path, true);

  auto first = decoder.frame(0.0, &error);
  if (!first || first->rgba != ordinaryFirst->rgba) {
    std::cerr << error << '\n';
    return 1;
  }
  const auto* firstPixels = first->rgba.data();
  const auto before = decoder.stats();

  auto reusable = std::move(first->rgba);
  auto catchUp = decoder.frame(0.25, reusable, &error);
  if (!catchUp || catchUp->rgba != ordinaryLater->rgba) {
    std::cerr << error << '\n';
    return 1;
  }
  const auto after = decoder.stats();
  const auto decoded = after.decodedFrames - before.decodedFrames;
  const auto skipped = after.skippedFrames - before.skippedFrames;
  const auto converted = after.convertedFrames - before.convertedFrames;
  const auto allocations = after.rgbaAllocations - before.rgbaAllocations;

  if (decoded <= 1 || skipped != decoded - 1 || converted != 1 ||
      allocations != 0 || catchUp->rgba.data() != firstPixels ||
      catchUp->rgba.size() !=
        static_cast<std::size_t>(catchUp->width * catchUp->height * 4)) {
    std::cerr << "unexpected decode stats: decoded=" << decoded
              << " skipped=" << skipped << " converted=" << converted
              << " allocations=" << allocations << '\n';
    return 1;
  }

  reusable = std::move(catchUp->rgba);
  const auto beforePrefetch = decoder.stats();
  while (decoder.queuedFrames() < 3 && decoder.prefetchOne(&error)) {}
  const auto afterPrefetch = decoder.stats();
  const auto newlyQueued = 3 - 1;
  if (decoder.queuedFrames() != 3 || decoder.prefetchOne(&error) ||
      afterPrefetch.prefetchedFrames != beforePrefetch.prefetchedFrames + newlyQueued ||
      afterPrefetch.convertedFrames != beforePrefetch.convertedFrames ||
      afterPrefetch.maxQueuedFrames != 3) {
    std::cerr << "raw prefetch did not stay bounded or converted early\n";
    return 1;
  }
  const auto beforeRepeated = decoder.stats();
  if (decoder.frame(0.25, reusable, &error) ||
      decoder.stats().decodedFrames != beforeRepeated.decodedFrames ||
      decoder.stats().seeks != 0) {
    std::cerr << "repeated request decoded or sought again\n";
    return 1;
  }
  auto due = decoder.frame(0.3, reusable, &error);
  if (!due || due->timestamp < 0.299999 || due->timestamp > 0.300001 ||
      decoder.stats().decodedFrames != beforeRepeated.decodedFrames ||
      decoder.queuedFrames() != 2) {
    std::cerr << "due frame was not served from prefetched YUV queue\n";
    return 1;
  }
  reusable = std::move(due->rgba);
  for (int tick = 19; tick <= 45; ++tick) {
    const double target = static_cast<double>(tick) / 60.0;
    auto frame = decoder.frame(target, reusable, &error);
    if (frame) {
      if (frame->timestamp > target + 0.000001 ||
          frame->rgba.data() != firstPixels) {
        std::cerr << "invalid monotonic playback frame\n";
        return 1;
      }
      reusable = std::move(frame->rgba);
    }
  }
  const auto sequential = decoder.stats();
  if (sequential.seeks != 0 || sequential.backwardSeeks != 0 ||
      sequential.decodedFrames > 10 || sequential.noNewFrameDue == 0) {
    std::cerr << "monotonic playback sought or re-decoded frames\n";
    return 1;
  }
  auto backward = decoder.frame(0.1, reusable, &error);
  if (!backward || backward->timestamp > 0.100001 ||
      decoder.stats().seeks != 1 || decoder.stats().backwardSeeks != 1) {
    std::cerr << "explicit backward seek failed\n";
    return 1;
  }
}
