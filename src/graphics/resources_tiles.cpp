#include "resources.hpp"
#include "core/checked_bounds.hpp"
#include "platform/file_identity.hpp"
#include "canvas/canvas_pixels.hpp"

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <fcntl.h>
#include <unordered_set>
#include <mutex>

namespace pmjs {
namespace {
constexpr std::uint32_t tileIndexMask = 0xffffU;
std::string tileKey(const std::string& source, const std::string& identity) {
  return source + '\n' + identity;
}
bool inside(const std::array<int, 4>& r, int width, int height) {
  return r[0] >= 0 && r[1] >= 0 && r[2] > 0 && r[3] > 0 &&
    r[0] <= width-r[2] && r[1] <= height-r[3];
}
void encodeTileSlotPixels(ImagePixels& pixels, bool premultiplied) {
  if (!premultiplied) return;
  for (std::size_t offset = 0; offset < pixels.rgba.size(); offset += 4)
    convertPixel(pixels.rgba.data() + offset, PixelEncoding::StraightRGBA8,
      pixels.rgba.data() + offset, PixelEncoding::PremultipliedRGBA8);
}
}
namespace {
struct TileDecoded {
  std::mutex mutex;
  std::vector<ImagePixels> pixels;
  std::atomic<bool> reported{false};
  bool validated = false;
};
}
struct ImageStore::TilePrototype {
  mutable std::mutex mutex;
  std::weak_ptr<TileDecoded> decoded;
  std::weak_ptr<TilePages> pageOwner;
  std::weak_ptr<TileCatalog> catalog;
  PreparedTileSet descriptor;
  std::vector<std::shared_ptr<ImageFileSource>> pages, snapshots;
  std::vector<std::string> pageIdentities, snapshotIdentities;
  std::shared_ptr<std::atomic<std::size_t>> accounting;
  std::size_t metadataBytes = 0;
  ~TilePrototype() {
    if (accounting) accounting->fetch_sub(metadataBytes, std::memory_order_relaxed);
  }
};
struct ImageStore::TileCatalog {
  PreparedTileSet descriptor;
  std::vector<std::string> pageIdentities, snapshotIdentities;
  std::weak_ptr<TilePrototype> captured;
  std::shared_ptr<std::atomic<std::size_t>> accounting;
  std::size_t metadataBytes = 0;
  mutable bool failureReported = false;
  mutable std::mutex failureMutex;
  void reportFailure(const char* reason, const std::string& expected,
      const std::string& actual) const {
    const std::lock_guard lock(failureMutex);
    if (failureReported) return;
    failureReported = true;
    std::fprintf(stderr, "[pmjs] preparation invalidation kind=tiles reason=%s identity=%s expected=\"%s\" actual=\"%s\"\n",
      reason, descriptor.identity.c_str(), expected.c_str(), actual.c_str());
  }
  ~TileCatalog() {
    if (accounting) accounting->fetch_sub(metadataBytes, std::memory_order_relaxed);
  }
};
struct ImageStore::TilePages {
  ImageStore* store = nullptr;
  std::shared_ptr<bool> alive;
  std::vector<ImageHandle> images;
  ~TilePages() {
    if (alive && *alive) for (const auto image : images) store->release(image);
  }
};
struct ImageStore::TileBacking {
  std::shared_ptr<TilePrototype> prototype;
  std::shared_ptr<TilePages> pages;
  std::size_t source = 0;
};
void ImageStore::visitResidentTileImages(const TileBacking& tiles, const ResidentImageVisitor& visitor) const {
  if (!tiles.pages) return;
  for (const auto child : tiles.pages->images) if (child)
    visitResidentImages(child, [&](const auto& kind, const auto* pixels, const auto& reason) {
      visitor("tile-" + std::to_string(child) + "-" + kind, pixels, reason);
    });
}
struct ImageStore::TileLoad {
  std::shared_ptr<TilePrototype> prototype;
  std::shared_ptr<ImageFileSource> sourceFile;
  std::size_t source = 0;
  std::string identity;
  std::string key;
  std::shared_ptr<TileDecoded> decoded;
  std::shared_ptr<TilePages> cachedPages;
  std::optional<ImagePixels> ordinary;
};
void ImageStore::collectTileFiles(const Slot& slot,
    std::unordered_set<const ImageFileSource*>& files) const {
  if (!slot.tiles) return;
  const auto& prototype = *slot.tiles->prototype;
  for (const auto& file : prototype.pages) if (file) files.insert(file.get());
  for (const auto& file : prototype.snapshots) if (file) files.insert(file.get());
}
void ImageStore::clearTileSetIndex() {
  tileSets_.clear();
  {
    const std::lock_guard lock(tileFileMutex_);
    std::erase_if(tileFiles_, [](const auto& entry) { return entry.second.expired(); });
  }
  {
    const std::lock_guard lock(tileVerificationMutex_);
    verifiedTileFiles_.clear();
    verifiedTileFiles_.rehash(0);
    tileVerificationCacheEstimatedBytes_ = verifiedTileFiles_.bucket_count() * sizeof(void*);
  }
}
std::shared_ptr<ImageFileSource> ImageStore::captureTileFile(const std::filesystem::path& path) const {
  auto file = openFile(path);
  if (!file) return nullptr;
  const std::lock_guard lock(tileFileMutex_);
  if (auto shared = tileFiles_[file->key()].lock()) return shared;
  std::shared_ptr<ImageFileSource> shared(std::move(file));
  tileFiles_[shared->key()] = shared;
  return shared;
}
namespace {
std::size_t descriptorBytes(const PreparedTileSet& descriptor) {
  std::size_t bytes = descriptor.identity.capacity()+descriptor.directory.native().capacity()+
    descriptor.sources.capacity()*sizeof(PreparedTileSource)+descriptor.pages.capacity()*sizeof(PreparedImagePage)+
    descriptor.pageHashes.capacity()*sizeof(std::string);
  for (const auto& hash : descriptor.pageHashes) bytes += hash.capacity();
  for (const auto& source : descriptor.sources) bytes +=
    source.regions.capacity()*sizeof(PreparedTileRegion)+source.identity.capacity()+
      source.sourceHash.capacity()+source.backingHash.capacity()+source.path.native().capacity()+source.snapshot.native().capacity();
  for (const auto& page : descriptor.pages) bytes += page.path.native().capacity();
  return bytes;
}
std::size_t tileVerificationEntryBytes(const std::string& key) {
  return key.capacity() + sizeof(std::string) + 2 * sizeof(void*);
}
}
std::size_t ImageStore::tileVerificationCacheEntries() const {
  const std::lock_guard lock(tileVerificationMutex_);
  return verifiedTileFiles_.size();
}
std::size_t ImageStore::tileVerificationCacheEstimatedBytes() const {
  const std::lock_guard lock(tileVerificationMutex_);
  return tileVerificationCacheEstimatedBytes_;
}
ImageStore::TileIdentityState ImageStore::tileIdentityState(
    const std::string& expected, const ImageFileSource& file, const std::string& hash) const {
  if (file.fileIdentity() == expected && (!file.coarseTime_ || hash.empty())) {
    return TileIdentityState::exact;
  }
  if (!validContentHash(hash) || !canVerifyContent(expected, file.fileIdentity())) {
    return TileIdentityState::changed;
  }
  const auto verified = file.key() + '\n' + hash;
  const std::lock_guard lock(tileVerificationMutex_);
  if (verifiedTileFiles_.contains(verified)) return TileIdentityState::verified;
  return TileIdentityState::needsVerification;
}

bool ImageStore::tileContentMatches(const std::string& expectedIdentity,
    const ImageFileSource& file, const std::string& hash,
    std::span<const std::uint8_t> bytes) const {
  if ((!file.coarseTime_ && file.fileIdentity() == expectedIdentity) || !validContentHash(hash) ||
      !canVerifyContent(expectedIdentity, file.fileIdentity())) return false;
  const auto verified = file.key() + '\n' + hash;
  {
    const std::lock_guard lock(tileVerificationMutex_);
    if (verifiedTileFiles_.contains(verified)) return true;
  }
  if (file.encryptionKey_) {
    if (bytes.size() < 32) return false;
    // Verification describes the physical file, while captured reads expose
    // its decrypted PNG prefix to the image decoder.
    std::vector<std::uint8_t> encoded(bytes.begin(), bytes.end());
    for (std::size_t i = 0; i < 16; ++i) encoded[16 + i] ^= (*file.encryptionKey_)[i];
    if (!contentHashMatches(encoded, hash)) return false;
  } else if (!contentHashMatches(bytes, hash)) return false;
  const auto entryBytes = tileVerificationEntryBytes(verified);
  if (entryBytes > tileVerificationCacheByteLimit) return true;
  {
    const std::lock_guard lock(tileVerificationMutex_);
    if (verifiedTileFiles_.contains(verified)) return true;
    if (verifiedTileFiles_.size() >= tileVerificationCacheEntryLimit ||
        tileVerificationCacheEstimatedBytes_ > tileVerificationCacheByteLimit - entryBytes) {
      verifiedTileFiles_.clear();
      verifiedTileFiles_.rehash(0);
      tileVerificationCacheEstimatedBytes_ = verifiedTileFiles_.bucket_count() * sizeof(void*);
    }
    if (tileVerificationCacheEstimatedBytes_ > tileVerificationCacheByteLimit - entryBytes) return true;
    const auto oldBucketCount = verifiedTileFiles_.bucket_count();
    const auto [_, inserted] = verifiedTileFiles_.insert(verified);
    if (inserted) {
      tileVerificationCacheEstimatedBytes_ += entryBytes +
        (verifiedTileFiles_.bucket_count() - oldBucketCount) * sizeof(void*);
      if (verifiedTileFiles_.size() > tileVerificationCacheEntryLimit ||
          tileVerificationCacheEstimatedBytes_ > tileVerificationCacheByteLimit) {
        verifiedTileFiles_.clear();
        verifiedTileFiles_.rehash(0);
        tileVerificationCacheEstimatedBytes_ = verifiedTileFiles_.bucket_count() * sizeof(void*);
      }
    }
  }
  return true;
}

std::string ImageStore::effectiveTileSet(const ImageFileSource& source, const std::string& identity) const {
  const auto set = tileSets_.find(identity);
  if (set != tileSets_.end()) {
    const auto& catalog = *set->second;
    const auto expected = std::find_if(catalog.descriptor.sources.begin(), catalog.descriptor.sources.end(),
      [&](const auto& entry) { return entry.path == source.path(); });
    if (expected != catalog.descriptor.sources.end() &&
        tileIdentityState(expected->identity, source, expected->backingHash.empty() ? expected->sourceHash : expected->backingHash) !=
          TileIdentityState::changed) return identity;
    catalog.reportFailure(expected == catalog.descriptor.sources.end() ? "source-not-in-map" : "source-identity-changed",
      expected == catalog.descriptor.sources.end() ? "" : expected->identity, source.fileIdentity());
    preparationInvalidations_->fetch_or(2, std::memory_order_relaxed); preparationFailures_->record(identity);
  }
  return {};
}
bool ImageStore::installTileSet(PreparedTileSet descriptor,
    const std::vector<std::string>* pageIdentities, const std::vector<std::string>* snapshotIdentities,
    std::vector<std::string>* capturedPages, std::vector<std::string>* capturedSnapshots,
    std::string* rejectionReason) {
  auto reject = [&](const char* reason) {
    if (rejectionReason) *rejectionReason = reason;
    return false;
  };
  if (pageIdentities && (!snapshotIdentities || pageIdentities->size() != descriptor.pages.size() ||
      snapshotIdentities->size() != descriptor.sources.size())) return reject("identity-count-mismatch");
  if (descriptor.version != 1 || descriptor.halo < 1 || descriptor.halo > 32 || descriptor.identity.empty() ||
      descriptor.identity.size() > 256 || descriptor.pages.empty() || descriptor.pages.size() > 4096 ||
      descriptor.sources.empty() || descriptor.sources.size() > 512 || !descriptor.directory.is_absolute())
    return reject("invalid-descriptor");
  auto catalog = std::make_shared<TileCatalog>();
  for (const auto& page : descriptor.pages) {
    if (page.width <= 0 || page.height <= 0 || page.width > 2048 || page.height > 2048 ||
        page.path.empty() || page.path.is_absolute() || page.path.has_parent_path())
      return reject("invalid-page");
    std::string identity;
    if (pageIdentities) identity = pageIdentities->at(catalog->pageIdentities.size());
    else {
      auto path = descriptor.directory/page.path;
      if (!identifyImageFile(path, identity)) return reject("missing-page");
    }
    if (identity.empty()) return reject("missing-page");
    catalog->pageIdentities.push_back(identity);
  }
  std::unordered_set<std::string> sources;
  for (const auto& source : descriptor.sources) {
    if (!checkedImageExtent(source.width, source.height, 8192, 128U*1024U*1024U) ||
        source.regions.size() > 65536 || !source.snapshot.is_absolute()) return reject("invalid-source");
    std::string snapshotIdentity;
    if (pageIdentities) snapshotIdentity = snapshotIdentities->at(catalog->snapshotIdentities.size());
    else {
      auto path = source.path, snapshot = source.snapshot;
      std::string original;
      if (!identifyImageFile(path, original)) return reject("missing-source");
      if (original != source.identity) return reject("source-identity-mismatch");
      if (source.path == source.snapshot) snapshotIdentity = std::move(original);
      else if (!identifyImageFile(snapshot, snapshotIdentity)) return reject("missing-snapshot");
    }
    if (source.identity.empty() || !sources.insert(source.identity).second)
      return reject("duplicate-source-identity");
    for (const auto& region : source.regions) {
      if (!inside(region.rect, source.width, source.height) || region.page < 0 ||
          static_cast<std::size_t>(region.page) >= descriptor.pages.size()) return reject("invalid-region");
      const auto& page = descriptor.pages[region.page];
      if (!inside(region.atlas, page.width, page.height) || region.atlas[0] < descriptor.halo || region.atlas[1] < descriptor.halo ||
          region.atlas[0]+region.atlas[2]+descriptor.halo > page.width || region.atlas[1]+region.atlas[3]+descriptor.halo > page.height ||
          region.atlas[2] != region.rect[2] || region.atlas[3] != region.rect[3]) return reject("invalid-region-atlas");
    }
    if (snapshotIdentity.empty()) return reject("empty-snapshot-identity");
    catalog->snapshotIdentities.push_back(snapshotIdentity);
  }
  if (capturedPages) *capturedPages = catalog->pageIdentities;
  if (capturedSnapshots) *capturedSnapshots = catalog->snapshotIdentities;
  catalog->descriptor = std::move(descriptor);
  catalog->metadataBytes = sizeof(TileCatalog)+descriptorBytes(catalog->descriptor)+
    (catalog->pageIdentities.capacity()+catalog->snapshotIdentities.capacity())*sizeof(std::string);
  for (const auto& key : catalog->pageIdentities) catalog->metadataBytes += key.capacity();
  for (const auto& key : catalog->snapshotIdentities) catalog->metadataBytes += key.capacity();
  catalog->accounting = tileMetadataBytes_;
  tileMetadataBytes_->fetch_add(catalog->metadataBytes, std::memory_order_relaxed);
  tileSets_[catalog->descriptor.identity] = std::move(catalog);
  return true;
}
std::shared_ptr<ImageStore::TileLoad> ImageStore::captureTileLoad(
    const ImageFileSource& source, const std::string& identity) const {
  if (!source.validEncryptionKey()) return nullptr;
  const auto found = tileSets_.find(identity);
  if (found == tileSets_.end()) return nullptr;
  const auto& catalog = *found->second;
  std::vector<std::size_t> byPath;
  for (std::size_t i = 0; i < catalog.descriptor.sources.size(); ++i)
    if (catalog.descriptor.sources[i].path == source.path()) byPath.push_back(i);
  if (byPath.empty()) {
    catalog.reportFailure("source-not-in-map", "", source.fileIdentity());
    preparationInvalidations_->fetch_or(2, std::memory_order_relaxed);
    preparationFailures_->record(identity);
    return nullptr;
  }
  std::optional<std::size_t> sourceIndex;
  for (const auto candidate : byPath) {
    const auto& expected = catalog.descriptor.sources[candidate];
    if (tileIdentityState(expected.identity, source, expected.backingHash.empty() ? expected.sourceHash : expected.backingHash) !=
        TileIdentityState::changed) { sourceIndex = candidate; break; }
  }
  if (!sourceIndex) {
    const auto& expected = catalog.descriptor.sources[byPath.front()];
    catalog.reportFailure("source-identity-changed", expected.identity, source.fileIdentity());
    preparationInvalidations_->fetch_or(2, std::memory_order_relaxed);
    preparationFailures_->record(identity);
    return nullptr;
  }

  auto load = std::make_shared<TileLoad>();
  load->sourceFile = std::shared_ptr<ImageFileSource>(new ImageFileSource());
  load->sourceFile->descriptor_ = fcntl(source.descriptor_, F_DUPFD_CLOEXEC, 0);
  if (load->sourceFile->descriptor_ < 0) return nullptr;
  load->sourceFile->size_ = source.size_;
  load->sourceFile->fileSize_ = source.fileSize_;
  load->sourceFile->offset_ = source.offset_;
  load->sourceFile->modifiedSeconds_ = source.modifiedSeconds_;
  load->sourceFile->modifiedNanoseconds_ = source.modifiedNanoseconds_;
  load->sourceFile->path_ = source.path_;
  load->sourceFile->key_ = source.key_;
  load->sourceFile->fileIdentity_ = source.fileIdentity_;
  load->sourceFile->encryptionKey_ = source.encryptionKey_;

  auto prototype = found->second->captured.lock();
  if (!prototype) {
    const auto& descriptor = catalog.descriptor;
    prototype = std::make_shared<TilePrototype>();
    prototype->catalog = found->second;
    prototype->descriptor = descriptor;
    prototype->pageIdentities = catalog.pageIdentities;
    prototype->snapshotIdentities = catalog.snapshotIdentities;
    prototype->snapshots.resize(descriptor.sources.size());
    prototype->pages.reserve(descriptor.pages.size());
    for (std::size_t page = 0; page < descriptor.pages.size(); ++page) {
      auto file = captureTileFile(descriptor.directory/descriptor.pages[page].path);
      const auto& hash = page < descriptor.pageHashes.size() ? descriptor.pageHashes[page] : std::string();
      if (!file || tileIdentityState(catalog.pageIdentities[page], *file, hash) == TileIdentityState::changed) {
        catalog.reportFailure("page-identity-changed", catalog.pageIdentities[page], file ? file->key() : "missing");
        preparationInvalidations_->fetch_or(2, std::memory_order_relaxed);
        preparationFailures_->record(identity);
        return nullptr;
      }
      prototype->pages.push_back(std::move(file));
    }
    prototype->metadataBytes = sizeof(TilePrototype)+descriptorBytes(prototype->descriptor)+
      (prototype->pages.capacity()+prototype->snapshots.capacity())*sizeof(std::shared_ptr<ImageFileSource>)+
      (prototype->pageIdentities.capacity()+prototype->snapshotIdentities.capacity())*sizeof(std::string);
    for (const auto& value : prototype->pageIdentities) prototype->metadataBytes += value.capacity();
    for (const auto& value : prototype->snapshotIdentities) prototype->metadataBytes += value.capacity();
    prototype->accounting = tileMetadataBytes_;
    tileMetadataBytes_->fetch_add(prototype->metadataBytes, std::memory_order_relaxed);
    found->second->captured = prototype;
  }
  load->prototype = std::move(prototype);
  load->source = *sourceIndex;
  load->identity = identity;
  load->key = tileKey(source.key(), identity);
  load->cachedPages = load->prototype->pageOwner.lock();
  {
    std::lock_guard lock(load->prototype->mutex);
    load->decoded = load->prototype->decoded.lock();
    if (!load->decoded) {
      load->decoded = std::make_shared<TileDecoded>();
      load->prototype->decoded = load->decoded;
    }
  }
  return load;
}
std::optional<ImagePixels> ImageStore::decodeTileFallback(const TileLoad& load) const {
  return decodeTileSnapshot(*load.prototype, load.source);
}

std::shared_ptr<ImageFileSource> ImageStore::captureTileSnapshot(
    TilePrototype& prototype, std::size_t sourceIndex) const {
  if (sourceIndex >= prototype.descriptor.sources.size()) return nullptr;
  const std::lock_guard lock(prototype.mutex);
  auto& file = prototype.snapshots[sourceIndex];
  if (file) return file;
  file = captureTileFile(prototype.descriptor.sources[sourceIndex].snapshot);
  const auto& source = prototype.descriptor.sources[sourceIndex];
  if (!file) {
    if (auto catalog = prototype.catalog.lock())
      catalog->reportFailure("snapshot-missing", prototype.snapshotIdentities[sourceIndex], "missing");
    preparationInvalidations_->fetch_or(2, std::memory_order_relaxed);
    preparationFailures_->record(prototype.descriptor.identity);
    return nullptr;
  }
  if (tileIdentityState(prototype.snapshotIdentities[sourceIndex], *file,
      source.sourceHash) == TileIdentityState::changed) {
    if (auto catalog = prototype.catalog.lock())
      catalog->reportFailure("snapshot-identity-changed", prototype.snapshotIdentities[sourceIndex], file->key());
    preparationInvalidations_->fetch_or(2, std::memory_order_relaxed);
    preparationFailures_->record(prototype.descriptor.identity);
    file.reset();
  }
  return file;
}

std::optional<ImagePixels> ImageStore::decodeTileSnapshot(
    TilePrototype& prototype, std::size_t sourceIndex) const {
  auto file = captureTileSnapshot(prototype, sourceIndex);
  if (!file) return std::nullopt;
  const auto& source = prototype.descriptor.sources[sourceIndex];
  const auto state = tileIdentityState(prototype.snapshotIdentities[sourceIndex], *file,
      source.sourceHash);
  if (state == TileIdentityState::changed) return std::nullopt;
  const auto bytes = readCapturedBytes(*file);
  if (!bytes || (state == TileIdentityState::needsVerification && !tileContentMatches(
        prototype.snapshotIdentities[sourceIndex], *file, source.sourceHash, *bytes))) {
    if (auto catalog = prototype.catalog.lock())
      catalog->reportFailure("snapshot-content-mismatch", prototype.snapshotIdentities[sourceIndex], file->key());
    preparationInvalidations_->fetch_or(2, std::memory_order_relaxed);
    preparationFailures_->record(prototype.descriptor.identity);
    return std::nullopt;
  }
  auto pixels = decodeMemory(bytes->data(), bytes->size());
  if (!pixels || pixels->width != source.width || pixels->height != source.height) return std::nullopt;
  return pixels;
}

bool ImageStore::tileBytesMatch(const TileLoad& load, std::span<const std::uint8_t> bytes) {
  return contentHashMatches(bytes, load.prototype->descriptor.sources[load.source].sourceHash);
}

bool ImageStore::validateTileLoad(TileLoad& load, bool retainCpu) {
  const auto& prototype = *load.prototype;
  std::lock_guard lock(load.decoded->mutex);
  const auto invalidate = [&](const char* reason, const std::string& expected,
                              const std::string& actual) {
    if (auto catalog = prototype.catalog.lock()) catalog->reportFailure(reason, expected, actual);
    preparationInvalidations_->fetch_or(2, std::memory_order_relaxed);
    preparationFailures_->record(load.identity);
  };
  const auto& source = prototype.descriptor.sources[load.source];
  const auto& backingHash = source.backingHash.empty() ? source.sourceHash : source.backingHash;
  const auto sourceState = tileIdentityState(source.identity, *load.sourceFile, backingHash);
  if (sourceState == TileIdentityState::changed) {
    invalidate("source-identity-changed", source.identity, load.sourceFile->fileIdentity());
    return false;
  }
  if (sourceState == TileIdentityState::needsVerification) {
    const auto bytes = readCapturedBytes(*load.sourceFile);
    if (!bytes || !tileContentMatches(source.identity, *load.sourceFile,
        backingHash, *bytes)) {
      invalidate("source-content-mismatch", source.identity, load.sourceFile->fileIdentity());
      return false;
    }
  }
  if (!load.cachedPages && !load.decoded->validated) {
    std::vector<ImagePixels> decoded;
    for (std::size_t i = 0; i < prototype.pages.size(); ++i) {
      const auto& page = prototype.descriptor.pages[i];
      const auto& pageHash = i < prototype.descriptor.pageHashes.size() ? prototype.descriptor.pageHashes[i] : std::string();
      const auto identityState = tileIdentityState(prototype.pageIdentities[i], *prototype.pages[i], pageHash);
      if (identityState == TileIdentityState::changed) {
        invalidate("page-identity-changed", prototype.pageIdentities[i], prototype.pages[i]->key());
        return false;
      }
      const auto bytes = readCapturedBytes(*prototype.pages[i]);
      if (!bytes || (identityState == TileIdentityState::needsVerification && !tileContentMatches(
            prototype.pageIdentities[i], *prototype.pages[i], pageHash, *bytes))) {
        invalidate("page-content-mismatch", prototype.pageIdentities[i], prototype.pages[i]->key());
        return false;
      }
      auto pixels = decodeMemory(bytes->data(), bytes->size());
      if (!pixels || pixels->width != page.width || pixels->height != page.height) {
        invalidate("page-decode-failed", prototype.pageIdentities[i], prototype.pages[i]->key());
        return false;
      }
      decoded.push_back(std::move(*pixels));
    }
    load.decoded->pixels = std::move(decoded); load.decoded->validated = true;
  } else {
    for (std::size_t i = 0; i < prototype.pages.size(); ++i) {
      const auto& hash = i < prototype.descriptor.pageHashes.size() ? prototype.descriptor.pageHashes[i] : std::string();
      const auto state = tileIdentityState(prototype.pageIdentities[i], *prototype.pages[i], hash);
      if (state == TileIdentityState::changed) {
        invalidate("page-identity-changed", prototype.pageIdentities[i], prototype.pages[i]->key());
        return false;
      }
      if (state == TileIdentityState::needsVerification) {
        const auto bytes = readCapturedBytes(*prototype.pages[i]);
        if (!bytes || !tileContentMatches(prototype.pageIdentities[i], *prototype.pages[i], hash, *bytes)) {
          invalidate("page-content-mismatch", prototype.pageIdentities[i], prototype.pages[i]->key());
          return false;
        }
      }
    }
  }
  if (retainCpu && !load.ordinary) {
    load.ordinary = decodeTileSnapshot(*load.prototype, load.source);
    if (!load.ordinary) return false;
  }
  return true;
}
std::optional<ImageInfo> ImageStore::insertTileView(std::shared_ptr<TileBacking> backing,
    int width, int height, const std::string& cacheKey) {
  auto key = cacheKey;
  auto sourcePath = backing->prototype->descriptor.sources[backing->source].path;
  std::size_t index = 0;
  while (index < slots_.size() && slots_[index].live) ++index;
  if (index >= tileIndexMask) return std::nullopt;
  if (index == slots_.size()) slots_.emplace_back();
  auto& slot = slots_[index];
  slot.tiles = std::move(backing); slot.width = width; slot.height = height;
  slot.texture = slot.premultipliedTexture = 0; slot.storage = {};
  slot.references = 1; slot.pins = 0; slot.inFlight.store(0);
  slot.cacheKey = std::move(key); slot.sourcePath = std::move(sourcePath);
  slot.gpuOnly = slot.renderTarget = slot.premultiplied = slot.knownAllZero = false;
  slot.retainCpuPixels = false; setCachedPixels(slot, std::nullopt); slot.cpuPixelFrames = 0;
  slot.mipmapsReady = slot.premultipliedMipmapsReady = false;
  slot.mipmapBytes = slot.premultipliedMipmapBytes = 0;
  slot.live = true; markUsed(slot); ++liveCount_;
  const auto handle = makeHandle(index, slot.generation);
  try {
    if (!slot.cacheKey.empty()) pathCache_.emplace(slot.cacheKey, handle);
  } catch (...) {
    destroySlot(index);
    throw;
  }
  return inspect(handle);
}
std::optional<ImageInfo> ImageStore::installTileLoad(std::shared_ptr<TileLoad> load, bool retainCpu) {
  auto existing = pathCache_.find(load->key);
  if (existing != pathCache_.end() && retain(existing->second)) {
    const auto image = inspect(existing->second);
    if (retainCpu) {
      auto& slot = slots_[(image->handle & tileIndexMask)-1U];
      if (!slot.cachedPixels && load->ordinary) setCachedPixels(slot, std::move(load->ordinary));
      retainCpuPixels(image->handle);
    }
    if (tileDiagnostics_) ++tileHits_; return image;
  }
  const auto& descriptor = load->prototype->descriptor;
  auto pages = load->cachedPages ? load->cachedPages : load->prototype->pageOwner.lock();
  if (!pages) {
    pages = std::make_shared<TilePages>(); pages->store = this; pages->alive = alive_;
    pages->images.reserve(load->decoded->pixels.size());
    // Both sampling modes are prewarmed before the image's ready event. Logical
    // views share these allocations; page ownership is independent of display trees.
    for (const auto& pixels : load->decoded->pixels) {
      auto image = createDecoded(pixels);
      if (!image) { if (tileDiagnostics_) ++tileFallbacks_["page-allocation"]; return std::nullopt; }
      pages->images.push_back(image->handle);
      // The decoded straight pixels are still available: build the second
      // sampling form directly instead of reading the first texture back.
      auto& slot = slots_[(image->handle & tileIndexMask)-1U];
      if (!installPremultipliedPixels(slot, pixels.rgba, false)) {
        if (tileDiagnostics_) ++tileFallbacks_["page-allocation"];
        return std::nullopt;
      }
      if (tileDiagnostics_) ++tilePageUploads_;
    }
    load->prototype->pageOwner = pages;
  }
  if (tileDiagnostics_ && !load->cachedPages && !load->decoded->reported.exchange(true)) tilePageDecodes_ += load->decoded->pixels.size();
  auto backing = std::make_shared<TileBacking>(); backing->prototype = load->prototype;
  backing->pages = std::move(pages); backing->source = load->source;
  const auto& source = descriptor.sources[load->source];
  auto image = insertTileView(std::move(backing), source.width, source.height, load->key);
  if (!image) return std::nullopt;
  auto& slot = slots_[(image->handle & tileIndexMask)-1U];
  slot.retainCpuPixels = retainCpu; setCachedPixels(slot, std::move(load->ordinary));
  if (tileDiagnostics_) ++tileHits_; return image;
}
std::optional<ImageInfo> ImageStore::createTileSlot(ImageHandle handle, int width, int height) {
  auto info = inspect(handle);
  if (!info || !hasTileBacking(handle) || width < info->width || height < info->height ||
      !checkedImageExtent(width, height)) return std::nullopt;
  auto slot = insertTileView(slots_[(handle & tileIndexMask)-1U].tiles, width, height, {});
  if (slot) slots_[(slot->handle & tileIndexMask)-1U].premultiplied = true;
  return slot ? inspect(slot->handle) : std::nullopt;
}
bool ImageStore::hasTileBacking(ImageHandle handle) const {
  return inspect(handle) && slots_[(handle & tileIndexMask)-1U].tiles != nullptr;
}
std::optional<ImagePixels> ImageStore::readTileRegion(const Slot& slot, int x, int y, int width, int height) const {
  const auto& backing = *slot.tiles;
  const auto& source = backing.prototype->descriptor.sources[backing.source];
  if (!slot.cachedPixels) {
    for (const auto& region : source.regions) {
      const auto& r = region.rect;
      if (x >= r[0] && y >= r[1] && x+width <= r[0]+r[2] && y+height <= r[1]+r[3]) {
        auto pixels = readPixelsRegion(backing.pages->images[region.page],
          region.atlas[0]+x-r[0], region.atlas[1]+y-r[1], width, height);
        if (pixels) encodeTileSlotPixels(*pixels, slot.premultiplied);
        return pixels;
      }
    }
    auto ordinary = decodeTileSnapshot(*backing.prototype, backing.source);
    if (!ordinary || ordinary->width != source.width || ordinary->height != source.height) return std::nullopt;
    encodeTileSlotPixels(*ordinary, slot.premultiplied);
    if (ordinary->width != slot.width || ordinary->height != slot.height) {
      ImagePixels padded{slot.width, slot.height,
        std::vector<std::uint8_t>(static_cast<std::size_t>(slot.width)*slot.height*4)};
      const auto rows = std::min(slot.height, ordinary->height);
      const auto columns = std::min(slot.width, ordinary->width);
      for (int row = 0; row < rows; ++row)
        std::copy_n(ordinary->rgba.data()+static_cast<std::size_t>(row)*ordinary->width*4,
          static_cast<std::size_t>(columns)*4, padded.rgba.data()+static_cast<std::size_t>(row)*slot.width*4);
      setCachedPixels(slot, std::move(padded));
    } else setCachedPixels(slot, std::move(ordinary));
  }
  if (!slot.retainCpuPixels) slot.cpuPixelFrames = 60;
  const auto& ordinary = *slot.cachedPixels;
  ImagePixels result{width, height, std::vector<std::uint8_t>(static_cast<std::size_t>(width)*height*4)};
  // Fixed logical slots include transparent padding beyond the source image.
  for (int row = 0; row < height && y+row < source.height; ++row) {
    if (x >= source.width) break;
    const int count = std::min(width, source.width-x);
    std::copy_n(ordinary.rgba.data()+(static_cast<std::size_t>(y+row)*ordinary.width+x)*4,
      static_cast<std::size_t>(count)*4, result.rgba.data()+static_cast<std::size_t>(row)*width*4);
  }
  return result;
}
std::optional<SpriteImageRegion> ImageStore::resolveTileRegion(Slot& slot,
    float x, float y, float width, float height, bool premultiplied) {
  const auto& backing = *slot.tiles;
  if (x < 0 || y < 0 || x+width > slot.width || y+height > slot.height) {
    if (tileDiagnostics_) ++tileFallbacks_["logical-bounds"]; return std::nullopt;
  }
  const auto& source = backing.prototype->descriptor.sources[backing.source];
  for (const auto& region : source.regions) {
    const auto& r = region.rect;
    if (x < r[0] || y < r[1] || x+width > r[0]+r[2] || y+height > r[1]+r[3]) continue;
    auto image = (premultiplied || slot.premultiplied) ? lookupPremultiplied(backing.pages->images[region.page]) : lookup(backing.pages->images[region.page]);
    if (!image) return std::nullopt;
    if (tileDiagnostics_) { ++tileRegions_; ++tileRegionSets_[backing.prototype->descriptor.identity]; }
    return SpriteImageRegion{*image,
      {static_cast<float>(r[0]), static_cast<float>(r[1]), static_cast<float>(r[2]), static_cast<float>(r[3])},
      {static_cast<float>(region.atlas[0]), static_cast<float>(region.atlas[1]), static_cast<float>(r[2]), static_cast<float>(r[3])},
      slot.width, slot.height, backing.prototype->descriptor.halo};
  }
  if (tileDiagnostics_) ++tileFallbacks_["unknown-region"];
  return std::nullopt;
}
std::pair<std::size_t, std::size_t> ImageStore::tileWarmBudgetUpperBound(const Slot& slot) const {
  std::size_t bytes = 0;
  for (const auto image : slot.tiles->pages->images) if (inspect(image))
    bytes += residentBytes(slots_[(image & tileIndexMask)-1U]);
  const auto& prototype = *slot.tiles->prototype;
  return {bytes, prototype.pages.size() + prototype.snapshots.size()};
}

std::size_t ImageStore::tileWarmBytes() const {
  std::unordered_set<const TilePages*> active, warm;
  std::size_t bytes = 0;
  for (const auto& slot : slots_) if (slot.live && slot.tiles) {
    auto* pages = slot.tiles->pages.get();
    if (slot.references || slot.pins || slot.inFlight.load(std::memory_order_acquire)) active.insert(pages);
    else warm.insert(pages);
  }
  for (const auto* pages : warm) if (!active.contains(pages))
    for (const auto image : pages->images) if (inspect(image))
      bytes += residentBytes(slots_[(image & tileIndexMask)-1U]);
  return bytes;
}
}
