#pragma once

#include <filesystem>
#include <atomic>
#include <cstdint>
#include <optional>
#include <memory>
#include <mutex>
#include <unordered_set>
#include <string>
#include <unordered_map>
#include <vector>

namespace pmjs {

class FileReader {
 public:
  FileReader(int descriptor, std::uint64_t position) : descriptor_(descriptor), position_(position) {}
  ~FileReader();
  FileReader(const FileReader&) = delete;
  FileReader& operator=(const FileReader&) = delete;
  std::vector<std::uint8_t> read(std::size_t maxBytes);
  int descriptor() const { return descriptor_; }
  void close();
 private:
  int descriptor_;
  std::uint64_t position_;
};

class Vfs {
 public:
  struct ScanStats {
    std::size_t paths = 0, directories = 0, canonicalizations = 0;
    double durationMs = 0;
  };
  struct DerivedFile {
    std::string logical, source, settings;
    std::filesystem::path file;
    mutable std::string sourceIdentity, settingsIdentity, fileIdentity;
    std::string sourceHash, settingsHash, fileHash;
    std::shared_ptr<std::mutex> identityMutex = std::make_shared<std::mutex>();
  };
  explicit Vfs(std::filesystem::path root, bool logicalLinks = false);

  static std::string fileIdentity(const std::filesystem::path& path);
  void installDerivedFiles(const std::vector<DerivedFile>& files, bool catalog = false,
      std::vector<std::pair<std::string, std::string>>* rejected = nullptr);
  std::string derivedIdentity(const std::string& path) const;
  std::optional<std::filesystem::path> resolveDerived(const std::string& path) const;

  bool consumeDerivedInvalidation() { return derivedInvalidated_->exchange(false, std::memory_order_relaxed); }
  std::vector<std::string> consumeDerivedInvalidationSources();

  void mountReadOnlyOverlay(const std::filesystem::path& root);
  void mountWritableOverlay(const std::filesystem::path& root);
  void updateWritableOverlay(const std::vector<std::string>& paths,
                             const std::vector<std::string>& deletionMarkers);

  std::optional<std::filesystem::path> resolve(const std::string& path) const;
  std::optional<std::filesystem::path> resolvePath(const std::string& path) const;
  std::optional<std::string> readText(const std::string& path) const;
  std::optional<std::vector<std::uint8_t>> readBytes(const std::string& path) const;
  std::unique_ptr<FileReader> openRead(const std::string& path, std::uint64_t start = 0) const;
  std::optional<std::vector<std::string>> readDirectory(const std::string& path) const;
  std::vector<std::string> inventory() const;
  bool exists(const std::string& path) const;
  bool isDirectory(const std::string& path) const;
  const std::filesystem::path& root() const { return root_; }
  const ScanStats& scanStats() const { return scanStats_; }

 private:
  bool hasFileAncestor(const std::string& key) const;
  static std::optional<std::string> normalize(const std::string& path);
  std::optional<std::filesystem::path> resolveOriginal(const std::string& path, unsigned links = 0) const;
  void indexPath(const std::filesystem::path& path);
  void scanDirectory(const std::filesystem::path& path);
  void indexEntry(const std::filesystem::path& path, std::filesystem::file_status status);

  struct Overlay {
    std::shared_ptr<const Vfs> files;
    std::unordered_set<std::string> deleted;
    bool hides(const std::string& key) const;
  };
  std::shared_ptr<std::atomic<bool>> derivedInvalidated_ = std::make_shared<std::atomic<bool>>(false);
  struct DerivedState {
    std::mutex mutex;
    std::unordered_map<std::string, std::string> verifiedDependencies;
    std::vector<std::string> invalidationSources;
  };
  std::shared_ptr<DerivedState> derivedState_ = std::make_shared<DerivedState>();
  std::shared_ptr<const Overlay> overlay_;
  std::shared_ptr<const Vfs> readOnly_;
  std::shared_ptr<const std::unordered_map<std::string, DerivedFile>> derived_;
  std::filesystem::path root_;
  ScanStats scanStats_;
  bool logicalLinks_;
  std::unordered_map<std::string, std::string> links_;
  std::unordered_map<std::string, std::filesystem::path> files_;
  std::unordered_map<std::string, std::filesystem::path> directories_;
};

}  // namespace pmjs
