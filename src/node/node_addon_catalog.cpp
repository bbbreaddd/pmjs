#include "node_addon_internal.hpp"
#include "platform/file_identity.hpp"

#include <bit>

namespace pmjs::addon {
namespace {

struct Binding {
  std::string identity, hash;
  std::uint64_t bytes = 0;
};
using Bindings = std::unordered_map<std::string, Binding>;

void rebind(Bindings* bindings, const std::filesystem::path& file, std::string& identity,
            const std::string& hash) {
  if (!bindings || identity.starts_with(file.native() + ":")) return;
  auto [it, inserted] = bindings->try_emplace(identity);
  auto& known = it->second;
  if (inserted) {
    known = {fileIdentity(file), hash};
    if (known.identity.empty() || !fileContentMatches(file, known.identity, hash, &known.bytes))
      throw std::runtime_error("relocated catalog source changed");
  } else if (known.hash != hash || !known.identity.starts_with(file.native() + ":")) {
    throw std::runtime_error("inconsistent catalog source binding");
  }
  identity = known.identity;
}

// Binary sections are length-delimited, little-endian, and contain no native
// pointers or struct padding. Keep the field order in sync with binary-catalog.cjs.
class CatalogReader {
 public:
  CatalogReader(napi_env env, napi_value input) {
    void* data = nullptr;
    std::size_t size = 0;
    bool buffer = false;
    check(env, napi_is_buffer(env, input, &buffer), "cannot inspect catalog");
    if (!buffer) throw std::runtime_error("expected catalog buffer");
    check(env, napi_get_buffer_info(env, input, &data, &size), "cannot read catalog buffer");
    if (!data || size < 4 || size > 64U * 1024U * 1024U) throw std::runtime_error("invalid catalog length");
    bytes_ = {static_cast<const std::uint8_t*>(data), size};
  }

  void finish() const {
    if (!bytes_.empty()) throw std::runtime_error("unexpected trailing catalog bytes");
  }
  std::uint32_t count(std::uint32_t limit) {
    const auto size = word();
    if (size > limit || size > bytes_.size()) throw std::runtime_error("invalid catalog count");
    return size;
  }

  void image(State& state, Bindings* bindings) {
    const auto source = state.vfs.resolve(text());
    if (!source) throw std::runtime_error("cannot resolve prepared image");
    const std::filesystem::path directory = text();
    if (!directory.is_absolute()) throw std::runtime_error("invalid prepared directory");
    auto identity = text();
    take(32); // Original source checksum, used by incremental preparation.
    const auto backing = hash();
    rebind(bindings, *source, identity, backing);
    const auto texture = flag() ? hash() : std::string{};
    const auto hashes = strings(10000, true);
    const auto identities = strings(10000);
    PreparedImageDescriptor d;
    d.version = integer();
    d.width = integer();
    d.height = integer();
    if (flag()) d.halo = integer();
    if (flag()) d.textureArtifact = text();
    if (flag()) d.compression = text();
    if (flag()) d.framePages = flag();
    if (flag()) d.safeLinearTrimmedSampling = flag();
    if (flag()) d.safePremultipliedLinearTrimmedSampling = flag();
    if (flag()) d.compactEligible = flag();
    if (flag()) d.uniform = color();
    if (flag()) d.blockGrid = integers<3>();
    if (flag()) d.blockChannels = integer();
    const auto pages = count(10000);
    if (pages != hashes.size() || pages != identities.size()) throw std::runtime_error("invalid image page count");
    d.pages.reserve(pages);
    for (std::uint32_t i = 0; i < pages; ++i) {
      PreparedImagePage page{text(), integer(), integer()};
      if (flag()) page.storage = storage(page);
      d.pages.push_back(std::move(page));
    }
    const auto cells = flag() ? count(10000) : 0;
    d.cells.reserve(cells);
    for (std::uint32_t i = 0; i < cells; ++i) {
      PreparedImageCell cell;
      cell.rect = integers<4>();
      cell.crop = integers<4>();
      cell.fill = color();
      if (flag()) cell.page = integer();
      if (flag()) cell.atlas = integers<4>();
      d.cells.push_back(cell);
    }
    skipAnnotations();
    if (!state.images.installPrepared(*source, directory, std::move(d), identity, &identities,
                                      nullptr, backing, &hashes, texture))
      throw std::runtime_error("binary image descriptor rejected");
  }

  void tileSet(State& state, Bindings* bindings) {
    PreparedTileSet tiles;
    tiles.identity = text();
    tiles.directory = text();
    const auto pages = strings(4096);
    const auto snapshots = strings(512);
    tiles.version = integer();
    tiles.halo = integer();
    const auto pageCount = count(4096);
    if (pageCount != pages.size()) throw std::runtime_error("invalid tile page count");
    for (std::uint32_t i = 0; i < pageCount; ++i) {
      tiles.pages.push_back({text(), integer(), integer()});
      tiles.pageHashes.push_back(hash());
    }
    const auto sources = count(512);
    if (sources != snapshots.size()) throw std::runtime_error("invalid snapshot count");
    tiles.sources.reserve(sources);
    for (std::uint32_t i = 0; i < sources; ++i) {
      PreparedTileSource source;
      const auto path = state.vfs.resolve(text());
      if (!path) throw std::runtime_error("cannot resolve tile source");
      source.path = *path;
      source.snapshot = text();
      source.identity = text();
      source.sourceHash = hash();
      source.backingHash = hash();
      rebind(bindings, *path, source.identity, source.backingHash);
      source.width = integer();
      source.height = integer();
      const auto regions = count(65536);
      source.regions.reserve(regions);
      for (std::uint32_t j = 0; j < regions; ++j)
        source.regions.push_back({integers<4>(), integers<4>(), integer()});
      skipAnnotations();
      tiles.sources.push_back(std::move(source));
    }
    skipAnnotations();
    skipAnnotations();
    std::string reason;
    if (!state.images.installTileSet(std::move(tiles), &pages, &snapshots, nullptr, nullptr, &reason))
      throw std::runtime_error("binary tile descriptor rejected: " + reason);
  }

 private:
  std::span<const std::uint8_t> bytes_;
  const std::uint8_t* take(std::size_t size) {
    if (size > bytes_.size()) throw std::runtime_error("truncated catalog");
    const auto* start = bytes_.data();
    bytes_ = bytes_.subspan(size);
    return start;
  }
  std::uint32_t word() {
    const auto* data = take(4);
    return data[0] | (std::uint32_t{data[1]} << 8) | (std::uint32_t{data[2]} << 16) |
           (std::uint32_t{data[3]} << 24);
  }
  int integer() { return std::bit_cast<std::int32_t>(word()); }
  bool flag() {
    const auto value = *take(1);
    if (value > 1) throw std::runtime_error("invalid catalog flag");
    return value != 0;
  }
  std::string text() {
    const auto size = word();
    const auto* data = take(size);
    if (std::memchr(data, 0, size)) throw std::runtime_error("invalid catalog string");
    return {reinterpret_cast<const char*>(data), size};
  }
  void skipAnnotations() { take(word()); }
  std::string hash() {
    constexpr char hex[] = "0123456789abcdef";
    const auto* bytes = take(32);
    std::string result(64, '0');
    for (int i = 0; i < 32; ++i) {
      result[2*i] = hex[bytes[i] >> 4];
      result[2*i+1] = hex[bytes[i] & 15];
    }
    return result;
  }
  std::vector<std::string> strings(std::uint32_t limit, bool hashes = false) {
    const auto size = count(limit);
    std::vector<std::string> values;
    values.reserve(size);
    for (std::uint32_t i = 0; i < size; ++i) values.push_back(hashes ? hash() : text());
    return values;
  }
  template <std::size_t N> std::array<int, N> integers() {
    std::array<int, N> values{};
    for (auto& value : values) {
      value = integer();
      if (value < -1 || value > 16384) throw std::runtime_error("invalid catalog coordinate");
    }
    return values;
  }
  std::array<std::uint8_t, 4> color() {
    const auto* data = take(4);
    return {data[0], data[1], data[2], data[3]};
  }
  ImageStorageDecision storage(const PreparedImagePage& page) {
    ImageStorageDecision value;
    value.width = integer();
    value.height = integer();
    const auto channels = value.channels.channels = integer();
    if (flag()) value.paletteBits = integer();
    value.channels.source = color();
    value.channels.swizzle = color();
    skipAnnotations();
    if (value.width != page.width || value.height != page.height ||
        (channels != 1 && channels != 2 && channels != 4) ||
        (value.paletteBits != 0 && value.paletteBits != 8 && value.paletteBits != 16))
      throw std::runtime_error("invalid catalog storage");
    for (int i = 0; i < 4; ++i) {
      const auto swizzle = value.channels.swizzle[i];
      if (value.channels.source[i] >= 4 || (swizzle >= channels && swizzle != 4 && swizzle != 5))
        throw std::runtime_error("invalid catalog channel");
    }
    return value;
  }
};

napi_value installBinaryCatalog(napi_env env, napi_callback_info info) try {
  const auto args = arguments(env, info, 3);
  Bindings relocated;
  auto* bindings = args.size() > 2 ? &relocated : nullptr;
  auto& state = host(env);
  state.images.clearPreparedIndex();
  state.images.clearTileSetIndex();
  try {
    CatalogReader images(env, args.at(0)), tiles(env, args.at(1));
    const auto imageCount = images.count(100000);
    for (std::uint32_t i = 0; i < imageCount; ++i) images.image(state, bindings);
    images.finish();
    const auto tileCount = tiles.count(65536);
    for (std::uint32_t i = 0; i < tileCount; ++i) tiles.tileSet(state, bindings);
    tiles.finish();
    if (bindings) {
      const auto report = args.at(2);
      const auto identities = property(env, report, "identities");
      std::uint64_t bytes = 0;
      for (const auto& [original, binding] : relocated) {
        check(env, napi_set_property(env, identities, string(env, original), string(env, binding.identity)),
              "cannot return catalog source identity");
        bytes += binding.bytes;
      }
      check(env, napi_set_named_property(env, report, "bytes", number(env, bytes)), "cannot report verified bytes");
    }
    return number(env, imageCount);
  } catch (...) {
    state.images.clearPreparedIndex();
    state.images.clearTileSetIndex();
    throw;
  }
} catch (const std::exception& error) { napi_throw_error(env, nullptr, error.what()); return nullptr; }

} // namespace

void registerCatalogBindings(napi_env env, napi_value exports) {
  method(env, property(env, exports, "assets"), "installBinaryCatalog", installBinaryCatalog);
}
} // namespace pmjs::addon
