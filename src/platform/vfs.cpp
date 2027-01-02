#include "vfs.hpp"
#include "file_identity.hpp"

#include <algorithm>
#include <array>
#include <cctype>
#include <fstream>
#include <sstream>
#include <stdexcept>
#include <sys/stat.h>
#include <fcntl.h>
#include <unistd.h>
#include <cerrno>
#include <system_error>
#include <limits>
#include <chrono>

namespace pmjs {

namespace {

bool identicalFiles(const std::filesystem::path& leftPath, const std::filesystem::path& rightPath) {
  if (std::filesystem::file_size(leftPath) != std::filesystem::file_size(rightPath)) return false;
  std::ifstream left(leftPath, std::ios::binary), right(rightPath, std::ios::binary);
  if (!left || !right) return false;
  std::array<char, 16384> a{}, b{};
  do {
    left.read(a.data(), a.size()); right.read(b.data(), b.size());
    if (left.gcount() != right.gcount() || !std::equal(a.begin(), a.begin() + left.gcount(), b.begin())) return false;
  } while (left.gcount());
  return !left.bad() && !right.bad();
}

bool isContainedBy(const std::filesystem::path& root,
                   const std::filesystem::path& target) {
  const auto relative = target.lexically_relative(root);
  if (relative.empty()) return target == root;
  for (const auto& component : relative) {
    if (component == "..") return false;
  }
  return !relative.is_absolute();
}

struct UniqueFd {
  explicit UniqueFd(int value) noexcept : fd(value) {}
  ~UniqueFd() { if (fd >= 0) ::close(fd); }
  UniqueFd(const UniqueFd&) = delete;
  UniqueFd& operator=(const UniqueFd&) = delete;
  int fd = -1;
};

template <typename Buffer>
std::optional<Buffer> readAllFile(const std::filesystem::path& path) {
  UniqueFd descriptor(::open(path.c_str(), O_RDONLY | O_CLOEXEC));
  if (descriptor.fd < 0) return std::nullopt;
  struct stat info{};
  if (::fstat(descriptor.fd, &info) != 0 || !S_ISREG(info.st_mode) || info.st_size < 0) {
    return std::nullopt;
  }
  const auto fileSize = static_cast<std::uint64_t>(info.st_size);
  if (fileSize > std::numeric_limits<std::size_t>::max()) return std::nullopt;
  const auto size = static_cast<std::size_t>(fileSize);
  Buffer contents;
  if (size > contents.max_size()) return std::nullopt;
  contents.resize(size);
  std::size_t done = 0;
  while (done < size) {
    const auto chunk = std::min<std::size_t>(
      size - done, static_cast<std::size_t>(std::numeric_limits<ssize_t>::max()));
    const ssize_t count = ::read(descriptor.fd, contents.data() + done, chunk);
    if (count < 0) {
      if (errno == EINTR) continue;
      return std::nullopt;
    }
    if (count == 0) return std::nullopt;
    done += static_cast<std::size_t>(count);
  }
  return contents;
}

}  // namespace

FileReader::~FileReader() { close(); }

void FileReader::close() {
  if (descriptor_ >= 0) { ::close(descriptor_); descriptor_ = -1; }
}

std::vector<std::uint8_t> FileReader::read(std::size_t maxBytes) {
  if (descriptor_ < 0) throw std::system_error(EBADF, std::generic_category(), "read");
  if (maxBytes > static_cast<std::size_t>(std::numeric_limits<ssize_t>::max()) ||
      position_ > static_cast<std::uint64_t>(std::numeric_limits<off_t>::max()))
    throw std::system_error(EINVAL, std::generic_category(), "read range");
  std::vector<std::uint8_t> bytes(maxBytes);
  ssize_t count;
  do { count = ::pread(descriptor_, bytes.data(), maxBytes, static_cast<off_t>(position_)); }
  while (count < 0 && errno == EINTR);
  if (count < 0) throw std::system_error(errno, std::generic_category(), "read");
  position_ += static_cast<std::uint64_t>(count);
  bytes.resize(static_cast<std::size_t>(count));
  return bytes;
}

std::unique_ptr<FileReader> Vfs::openRead(const std::string& path, std::uint64_t start) const {
  const auto resolved = resolve(path);
  if (!resolved) {
    if (isDirectory(path)) throw std::system_error(EISDIR, std::generic_category(), "open");
    return nullptr;
  }
  const int descriptor = ::open(resolved->c_str(), O_RDONLY | O_CLOEXEC);
  if (descriptor < 0) {
    if (errno == ENOENT) return nullptr;
    throw std::system_error(errno, std::generic_category(), "open");
  }
  try { return std::make_unique<FileReader>(descriptor, start); }
  catch (...) { ::close(descriptor); throw; }
}

Vfs::Vfs(std::filesystem::path root, bool logicalLinks)
    : root_(std::filesystem::canonical(root)), logicalLinks_(logicalLinks) {
  const auto started = std::chrono::steady_clock::now();
  scanDirectory(root_);
  scanStats_.durationMs = std::chrono::duration<double, std::milli>(
    std::chrono::steady_clock::now() - started).count();
}

void Vfs::scanDirectory(const std::filesystem::path& path) {
  std::error_code error;
  ++scanStats_.canonicalizations;
  const auto target = std::filesystem::canonical(path, error);
  if (error || !isContainedBy(root_, target)) return;
  ++scanStats_.directories;
  for (const auto& entry : std::filesystem::directory_iterator(
         path, std::filesystem::directory_options::skip_permission_denied)) {
    ++scanStats_.paths;
    const auto status = entry.symlink_status(error);
    if (error) continue;
    if (std::filesystem::is_symlink(status)) indexPath(entry.path());
    else {
      indexEntry(entry.path(), status);
      if (std::filesystem::is_directory(status)) scanDirectory(entry.path());
    }
  }
}

void Vfs::indexPath(const std::filesystem::path& path) {
  std::error_code error;
  ++scanStats_.canonicalizations;
  const auto target = std::filesystem::canonical(path, error);
  std::error_code linkError;
  if (logicalLinks_ && std::filesystem::is_symlink(std::filesystem::symlink_status(path, linkError))) {
    const auto relative = path.lexically_relative(root_);
    const auto link = std::filesystem::read_symlink(path, linkError);
    if (!linkError && !link.is_absolute()) {
      const auto key = normalize(relative.generic_string());
      const auto destination = normalize((relative.parent_path() / link).generic_string());
      if (key && destination && (error || isContainedBy(root_, target))) {
        if (files_.contains(*key) || directories_.contains(*key) || links_.contains(*key))
          throw std::runtime_error("case-insensitive path collision: " + path.string());
        links_.emplace(*key, *destination);
        return;
      }
    }
  }
  if (error || !isContainedBy(root_, target)) return;
  const auto status = std::filesystem::status(path, error);
  if (error) return;
  indexEntry(path, status);
}

void Vfs::indexEntry(const std::filesystem::path& path, std::filesystem::file_status status) {
  const auto key = normalize(path.lexically_relative(root_).generic_string());
  if (!key) return;

  const bool directory = std::filesystem::is_directory(status);
  const bool file = std::filesystem::is_regular_file(status);
  if ((directory || file) && links_.contains(*key))
    throw std::runtime_error("case-insensitive path collision: " + path.string());
  const auto& other = directory ? files_ : directories_;
  if ((directory || file) && other.contains(*key)) {
    throw std::runtime_error("case-insensitive path collision: " +
                             other.at(*key).string() + " and " + path.string());
  }
  auto insert = [&](auto& entries) {
    const auto logicalPath = path.lexically_normal();
    const auto [position, inserted] = entries.emplace(*key, logicalPath);
    if (!inserted && position->second != logicalPath) {
      if (std::filesystem::is_regular_file(status) && identicalFiles(position->second, logicalPath)) {
        position->second = std::min(position->second, logicalPath);
        return;
      }
      throw std::runtime_error("case-insensitive path collision: " +
                               position->second.string() + " and " +
                               logicalPath.string());
    }
  };
  if (directory) {
    insert(directories_);
    return;
  }
  if (file) insert(files_);
}

std::optional<std::string> Vfs::normalize(const std::string& path) {
  std::filesystem::path parsed(path);
  if (parsed.is_absolute()) return std::nullopt;
  std::string result;
  for (const auto& component : parsed.lexically_normal()) {
    const std::string part = component.generic_string();
    if (part.empty() || part == ".") continue;
    if (part == "..") return std::nullopt;
    if (!result.empty()) result.push_back('/');
    for (unsigned char character : part) {
      result.push_back(static_cast<char>(std::tolower(character)));
    }
  }
  if (result.empty()) return std::nullopt;
  return result;
}

bool Vfs::Overlay::hides(const std::string& key) const {
  auto prefix = key;
  while (!prefix.empty()) {
    if (deleted.contains(prefix)) return true;
    const auto slash = prefix.rfind('/');
    if (slash == std::string::npos) break;
    prefix.resize(slash);
  }
  return false;
}

bool Vfs::hasFileAncestor(const std::string& key) const {
  auto prefix = key;
  while (prefix.find('/') != std::string::npos) {
    prefix.resize(prefix.rfind('/'));
    if (files_.contains(prefix)) return true;
  }
  return false;
}

void Vfs::mountReadOnlyOverlay(const std::filesystem::path& root) {
  auto files = std::make_shared<const Vfs>(root);
  std::atomic_store(&readOnly_, std::move(files));
}

void Vfs::mountWritableOverlay(const std::filesystem::path& root) {
  auto overlay = std::make_shared<Overlay>();
  overlay->files = std::make_shared<Vfs>(root / "files", true);
  for (const auto& entry : std::filesystem::directory_iterator(root / "deleted")) {
    if (!entry.is_regular_file()) continue;
    const auto name = entry.path().filename().string();
    if (name.size() != 64 || !std::all_of(name.begin(), name.end(), [](char value) {
          return (value >= '0' && value <= '9') || (value >= 'a' && value <= 'f');
        })) continue;
    std::ifstream input(entry.path(), std::ios::binary);
    std::ostringstream contents;
    contents << input.rdbuf();
    const auto key = normalize(contents.str());
    if (key) overlay->deleted.insert(*key);
  }
  // Async asset decoders retain an immutable view while mutations publish the next one.
  std::atomic_store(&overlay_, std::shared_ptr<const Overlay>(std::move(overlay)));
}

void Vfs::updateWritableOverlay(const std::vector<std::string>& paths,
                               const std::vector<std::string>& deletionMarkers) {
  const auto previous = std::atomic_load(&overlay_);
  if (!previous) throw std::runtime_error("writable overlay is not mounted");
  auto overlay = std::make_shared<Overlay>(*previous);
  auto files = std::make_shared<Vfs>(*previous->files);
  for (const auto& relative : paths) {
    const auto key = normalize(relative);
    if (!key) throw std::runtime_error("invalid overlay update path: " + relative);
    files->files_.erase(*key);
    files->links_.erase(*key);
    if (files->directories_.erase(*key)) {
      const auto prefix = *key + '/';
      std::erase_if(files->files_, [&](const auto& entry) { return entry.first.starts_with(prefix); });
      std::erase_if(files->directories_, [&](const auto& entry) { return entry.first.starts_with(prefix); });
      std::erase_if(files->links_, [&](const auto& entry) { return entry.first.starts_with(prefix); });
    }
    const auto path = (files->root_ / relative).lexically_normal();
    files->indexPath(path);
    for (auto parent = path.parent_path(); parent != files->root_; parent = parent.parent_path()) {
      files->indexPath(parent);
    }
    if (files->directories_.contains(*key)) {
      for (const auto& entry : std::filesystem::recursive_directory_iterator(path)) files->indexPath(entry.path());
    }
  }
  for (const auto& name : deletionMarkers) {
    if (name.size() != 64 || !std::all_of(name.begin(), name.end(), [](char value) {
          return (value >= '0' && value <= '9') || (value >= 'a' && value <= 'f');
        })) throw std::runtime_error("invalid overlay deletion marker");
    std::ifstream input(files->root_.parent_path() / "deleted" / name, std::ios::binary);
    if (!input) continue;
    std::ostringstream contents;
    contents << input.rdbuf();
    if (const auto key = normalize(contents.str())) overlay->deleted.insert(*key);
  }
  overlay->files = std::move(files);
  std::atomic_store(&overlay_, std::shared_ptr<const Overlay>(std::move(overlay)));
}

std::string Vfs::fileIdentity(const std::filesystem::path& path) {
  return pmjs::fileIdentity(path);
}

namespace {
bool matchesDependency(const std::filesystem::path& path, std::string& expected, const std::string& hash,
    std::mutex* cacheMutex = nullptr, std::unordered_map<std::string, std::string>* cache = nullptr) {
  bool coarse = false;
  const auto actual = pmjs::fileIdentity(path, &coarse);
  if (actual.empty()) return false;
  if (actual == expected && (!cache || !coarse || hash.empty())) return true;
  if (!canVerifyContent(expected, actual)) return false;
  const auto cacheKey = actual + '\0' + hash;
  if (cacheMutex && cache) {
    std::lock_guard lock(*cacheMutex);
    if (cache->contains(cacheKey)) { expected = actual; return true; }
  }
  if (!fileContentMatches(path, actual, hash)) return false;
  if (cacheMutex && cache) {
    std::lock_guard lock(*cacheMutex);
    cache->emplace(cacheKey, actual);
  }
  expected = actual;
  return true;
}
}

void Vfs::installDerivedFiles(const std::vector<DerivedFile>& files, bool catalog,
    std::vector<std::pair<std::string, std::string>>* rejected) {
  auto index = std::make_shared<std::unordered_map<std::string, DerivedFile>>();
  for (auto file : files) {
    try {
      file.identityMutex = std::make_shared<std::mutex>();
      if ((!file.sourceHash.empty() && !validContentHash(file.sourceHash)) ||
          (!file.settingsHash.empty() && !validContentHash(file.settingsHash)) ||
          (!file.fileHash.empty() && !validContentHash(file.fileHash)))
        throw std::runtime_error("invalid derived content hash");
      const auto key = normalize(file.logical);
      const auto source = catalog ? std::optional<std::filesystem::path>{} : resolveOriginal(file.source);
      const auto settings = catalog ? std::optional<std::filesystem::path>{} : resolveOriginal(file.settings);
      if (catalog) {
        if (!key || !normalize(file.source) || !normalize(file.settings) || !file.file.is_absolute() ||
            file.sourceIdentity.empty() || file.settingsIdentity.empty() || file.fileIdentity.empty())
          throw std::runtime_error("invalid derived catalog entry");
      } else {
        if (!key || !source || !settings || !file.file.is_absolute() ||
            file.sourceIdentity.empty() || file.settingsIdentity.empty() ||
            !matchesDependency(*source, file.sourceIdentity, file.sourceHash) ||
            !matchesDependency(*settings, file.settingsIdentity, file.settingsHash)) {
          if (rejected) rejected->emplace_back(file.source, "derived source or settings changed");
          continue;
        }
        file.fileIdentity = fileIdentity(file.file);
      }
      if (!file.fileIdentity.empty() && !index->emplace(*key, std::move(file)).second)
        throw std::runtime_error("duplicate derived file path");
    } catch (const std::exception& error) {
      if (!rejected) throw;
      rejected->emplace_back(file.source, error.what());
    }
  }
  std::atomic_store(&derived_, std::shared_ptr<const std::unordered_map<std::string, DerivedFile>>(std::move(index)));
}

std::string Vfs::derivedIdentity(const std::string& path) const {
  const auto key = normalize(path);
  const auto index = std::atomic_load(&derived_);
  if (!key || !index) return {};
  const auto entry = index->find(*key);
  if (entry == index->end()) return {};
  std::lock_guard lock(*entry->second.identityMutex);
  return entry->second.fileIdentity;
}

std::optional<std::filesystem::path> Vfs::resolveDerived(const std::string& path) const {
  const auto key = normalize(path);
  const auto index = std::atomic_load(&derived_);
  if (!key || !index) return std::nullopt;
  const auto found = index->find(*key);
  if (found == index->end()) return std::nullopt;
  if (const auto original = resolveOriginal(path)) return original;
  if (isDirectory(path)) return std::nullopt;
  const auto readOnly = std::atomic_load(&readOnly_);
  if (readOnly && readOnly->hasFileAncestor(*key)) return std::nullopt;
  const auto overlay = std::atomic_load(&overlay_);
  if (overlay && overlay->hides(*key)) return std::nullopt;
  if (overlay) {
    if (overlay->files->links_.contains(*key)) return std::nullopt;
    auto prefix = *key;
    while (prefix.find('/') != std::string::npos) {
      prefix.resize(prefix.rfind('/'));
      if (overlay->files->files_.contains(prefix)) return std::nullopt;
    }
  }
  for (auto prefix = *key; prefix.find('/') != std::string::npos;) {
    prefix.resize(prefix.rfind('/'));
    if (files_.contains(prefix) && resolveOriginal(prefix)) return std::nullopt;
  }
  const auto& entry = found->second;
  std::lock_guard lock(*entry.identityMutex);
  const auto source = resolveOriginal(entry.source), settings = resolveOriginal(entry.settings);
  if (!source || !settings ||
      !matchesDependency(*source, entry.sourceIdentity, entry.sourceHash,
          &derivedState_->mutex, &derivedState_->verifiedDependencies) ||
      !matchesDependency(*settings, entry.settingsIdentity, entry.settingsHash,
          &derivedState_->mutex, &derivedState_->verifiedDependencies) ||
      !matchesDependency(entry.file, entry.fileIdentity, entry.fileHash,
          &derivedState_->mutex, &derivedState_->verifiedDependencies)) {
    derivedInvalidated_->store(true, std::memory_order_relaxed);
    std::lock_guard stateLock(derivedState_->mutex);
    derivedState_->invalidationSources.push_back(entry.source);
    return std::nullopt;
  }
  return entry.file;
}

std::vector<std::string> Vfs::consumeDerivedInvalidationSources() {
  std::lock_guard lock(derivedState_->mutex);
  std::vector<std::string> out;
  out.swap(derivedState_->invalidationSources);
  return out;
}

std::optional<std::filesystem::path> Vfs::resolve(const std::string& path) const {
  if (auto original = resolveOriginal(path)) return original;
  return resolveDerived(path);
}

std::optional<std::filesystem::path> Vfs::resolvePath(const std::string& path) const {
  if (path.empty() || path == ".") return root_;
  if (const auto file = resolve(path)) return file;
  const auto key = normalize(path);
  if (!key) return std::nullopt;
  const auto overlay = std::atomic_load(&overlay_);
  if (overlay) {
    if (overlay->files->directories_.contains(*key)) return overlay->files->directories_.at(*key);
    if (overlay->files->links_.contains(*key)) return std::nullopt;
    if (overlay->hides(*key)) return std::nullopt;
    auto prefix = *key;
    while (prefix.find('/') != std::string::npos) {
      prefix.resize(prefix.rfind('/'));
      if (overlay->files->files_.contains(prefix)) return std::nullopt;
    }
  }
  const auto readOnly = std::atomic_load(&readOnly_);
  if (readOnly) {
    if (auto selected = readOnly->resolvePath(path)) return selected;
    if (readOnly->hasFileAncestor(*key)) return std::nullopt;
  }
  const auto directory = directories_.find(*key);
  return directory == directories_.end() ? std::nullopt :
    std::optional<std::filesystem::path>{directory->second};
}

std::optional<std::filesystem::path> Vfs::resolveOriginal(const std::string& path, unsigned links) const {
  const auto key = normalize(path);
  if (!key) return std::nullopt;
  const auto overlay = std::atomic_load(&overlay_);
  if (overlay) {
    auto prefix = *key;
    while (prefix.find('/') != std::string::npos) {
      prefix.resize(prefix.rfind('/'));
      if (overlay->files->files_.contains(prefix)) return std::nullopt;
    }
    if (overlay->files->exists(*key)) return overlay->files->resolve(*key);
    if (const auto link = overlay->files->links_.find(*key); link != overlay->files->links_.end())
      return links < 40 ? resolveOriginal(link->second, links + 1) : std::nullopt;
    if (overlay->hides(*key)) return std::nullopt;
  }
  const auto readOnly = std::atomic_load(&readOnly_);
  if (readOnly) {
    if (readOnly->exists(*key)) return readOnly->resolve(*key);
    if (readOnly->hasFileAncestor(*key)) return std::nullopt;
  }
  const auto found = files_.find(*key);
  if (found == files_.end()) return std::nullopt;
  return found->second;
}

std::optional<std::string> Vfs::readText(const std::string& path) const {
  const auto resolved = resolve(path);
  return resolved ? readAllFile<std::string>(*resolved) : std::nullopt;
}

std::optional<std::vector<std::uint8_t>> Vfs::readBytes(const std::string& path) const {
  const auto resolved = resolve(path);
  return resolved ? readAllFile<std::vector<std::uint8_t>>(*resolved) : std::nullopt;
}

std::optional<std::vector<std::string>> Vfs::readDirectory(const std::string& path) const {
  const bool root = path.empty() || path == ".";
  const auto key = root ? std::optional<std::string>("") : normalize(path);
  if (!key || !isDirectory(root ? "." : *key)) return std::nullopt;
  const auto overlay = std::atomic_load(&overlay_);
  std::unordered_map<std::string, std::string> merged;
  auto add = [&](const std::filesystem::path& directory) {
    for (const auto& entry : std::filesystem::directory_iterator(directory)) {
      const auto name = entry.path().filename().string();
      const auto child = key->empty() ? name : *key + "/" + name;
      const auto childKey = normalize(child);
      if (childKey && exists(child)) merged[*childKey] = name;
    }
  };
  const auto base = directories_.find(*key);
  if (!overlay || !overlay->hides(*key)) {
    if (root) add(root_);
    else if (base != directories_.end()) add(base->second);
  }
  const auto readOnly = std::atomic_load(&readOnly_);
  if (readOnly) {
    const auto directory = readOnly->directories_.find(*key);
    if (root) add(readOnly->root());
    else if (directory != readOnly->directories_.end()) add(directory->second);
  }
  if (overlay) {
    const auto directory = overlay->files->directories_.find(*key);
    if (root) add(overlay->files->root());
    else if (directory != overlay->files->directories_.end()) add(directory->second);
  }
  const auto derived = std::atomic_load(&derived_);
  if (derived) {
    for (const auto& [childKey, entry] : *derived) {
      const auto slash = childKey.rfind('/');
      const auto parent = slash == std::string::npos ? std::string{} : childKey.substr(0, slash);
      if (parent == *key && exists(entry.logical))
        merged[childKey] = std::filesystem::path(entry.logical).filename().string();
    }
  }
  std::vector<std::string> entries;
  for (const auto& [child, name] : merged) entries.push_back(name);
  std::sort(entries.begin(), entries.end());
  return entries;
}

std::vector<std::string> Vfs::inventory() const {
  std::unordered_map<std::string, std::string> files;
  const auto overlay = std::atomic_load(&overlay_);
  const auto collect = [&](const Vfs& owner) {
    for (const auto& [key, file] : owner.files_) {
      const auto selected = resolveOriginal(key);
      if (selected && *selected == file)
        files[key] = file.lexically_relative(owner.root_).generic_string();
    }
  };
  collect(*this);
  const auto readOnly = std::atomic_load(&readOnly_);
  if (readOnly) collect(*readOnly);
  if (overlay) collect(*overlay->files);
  std::vector<std::string> result;
  result.reserve(files.size());
  for (const auto& [key, logical] : files) result.push_back(logical);
  std::sort(result.begin(), result.end());
  return result;
}

bool Vfs::exists(const std::string& path) const {
  if (path.empty() || path == ".") return true;
  const auto key = normalize(path);
  if (!key) return false;
  const auto overlay = std::atomic_load(&overlay_);
  if (overlay) {
    auto prefix = *key;
    while (prefix.find('/') != std::string::npos) {
      prefix.resize(prefix.rfind('/'));
      if (overlay->files->files_.contains(prefix)) return false;
    }
    if (overlay->files->exists(*key)) return true;
    if (overlay->hides(*key)) return false;
  }
  return isDirectory(path) || resolve(path).has_value();
}

bool Vfs::isDirectory(const std::string& path) const {
  if (path.empty() || path == ".") return true;
  const auto key = normalize(path);
  if (!key) return false;
  const auto overlay = std::atomic_load(&overlay_);
  if (overlay) {
    auto prefix = *key;
    while (prefix.find('/') != std::string::npos) {
      prefix.resize(prefix.rfind('/'));
      if (overlay->files->files_.contains(prefix)) return false;
    }
    if (overlay->files->exists(*key)) return overlay->files->isDirectory(*key);
    if (overlay->files->links_.contains(*key)) return false;
    if (overlay->hides(*key)) return false;
  }
  const auto readOnly = std::atomic_load(&readOnly_);
  if (readOnly) {
    if (readOnly->exists(*key)) return readOnly->isDirectory(*key);
    if (readOnly->hasFileAncestor(*key)) return false;
  }
  return directories_.contains(*key);
}

}  // namespace pmjs
