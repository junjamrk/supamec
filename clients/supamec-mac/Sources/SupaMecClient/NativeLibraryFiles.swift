import Darwin
import Foundation
import SupaMecAPI
import UniformTypeIdentifiers

enum NativeLibraryFiles {
  static let limit = 2_000
  private static let byteLimit = 8 * 1_024 * 1_024
  private static let ignored: Set<String> = ["node_modules", "__pycache__", "dist", "target", "coverage", "vendor"]

  struct Item: Sendable {
    let path: String
    let url: URL
    var skipped: String?
  }

  static func publicLink(_ url: URL) -> Bool {
    url.scheme?.lowercased() == "https" && url.host?.contains(".") == true &&
      url.user == nil && url.password == nil && url.query == nil && url.fragment == nil &&
      (url.port == nil || url.port == 443) && url.absoluteString.utf16.count <= 2_048
  }

  static func scan(_ url: URL, remaining: Int) async throws -> [Item] {
    guard url.isFileURL else {
      let valid = publicLink(url)
      return [Item(path: valid ? url.absoluteString : (url.host ?? ""), url: url,
                   skipped: valid ? nil : "mac_brain_https")]
    }
    guard url.host == nil || url.host == "" || url.host == "localhost" else {
      throw NativeBrainProblem("docs_unsafe_path")
    }
    guard !url.lastPathComponent.isEmpty, url.lastPathComponent != "/",
          let parent = realpath(url.deletingLastPathComponent().path, nil) else {
      throw NativeBrainProblem("docs_unavailable")
    }
    defer { free(parent) }
    let root = URL(fileURLWithPath: String(cString: parent), isDirectory: true)
      .appendingPathComponent(url.lastPathComponent)
    let keys: Set<URLResourceKey> = [.isDirectoryKey, .isRegularFileKey, .isSymbolicLinkKey, .isHiddenKey]
    var items: [Item] = []
    func include(_ file: URL, depth: Int, enumerator: FileManager.DirectoryEnumerator? = nil) -> Bool {
      let path = file.pathComponents.suffix(depth + 1).joined(separator: "/")
      var item = Item(path: path, url: file)
      do {
        let info = try file.resourceValues(forKeys: keys)
        let name = file.lastPathComponent.precomposedStringWithCompatibilityMapping.lowercased()
        if name.isEmpty || name.hasPrefix(".") || ignored.contains(name) ||
            info.isSymbolicLink == true || info.isHidden == true || path.utf16.count > 4_096 {
          item.skipped = "docs_unsafe_path"
          if info.isDirectory == true { enumerator?.skipDescendants() }
        } else if info.isDirectory == true {
          return true
        } else if info.isRegularFile != true {
          item.skipped = "docs_unsupported"
        }
      } catch {
        item.skipped = "docs_unavailable"
        if file.hasDirectoryPath { enumerator?.skipDescendants() }
      }
      items.append(item)
      return false
    }
    guard include(root, depth: 0) else { return items }
    let children = FileManager.default.enumerator(
      at: root, includingPropertiesForKeys: Array(keys), options: [],
      errorHandler: { file, _ in
        items.append(Item(path: file.lastPathComponent, url: file, skipped: "docs_unavailable"))
        return items.count <= remaining
      })
    guard let children else { throw NativeBrainProblem("docs_unavailable") }
    while let child = children.nextObject() as? URL {
      try Task.checkCancellation()
      if items.count >= remaining {
        items.append(Item(path: root.lastPathComponent, url: root, skipped: "docs_too_many"))
        break
      }
      _ = include(child, depth: children.level, enumerator: children)
    }
    if items.isEmpty { throw NativeBrainProblem("docs_empty") }
    return items
  }

  static func source(_ item: Item) async throws -> ImportDocumentBody.Source {
    try Task.checkCancellation()
    if let reason = item.skipped { throw NativeBrainProblem(reason) }
    if !item.url.isFileURL { return .url(.init(url: item.url.absoluteString)) }

    let fd = item.url.withUnsafeFileSystemRepresentation { path -> Int32 in
      guard let path else { return -1 }
      return Darwin.open(path, O_RDONLY | O_CLOEXEC | O_NONBLOCK | O_NOFOLLOW_ANY)
    }
    guard fd >= 0 else { throw NativeBrainProblem("docs_unavailable") }
    let file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    defer { file.closeFile() }
    var info = stat()
    guard fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFREG else {
      throw NativeBrainProblem("docs_unsafe_path")
    }
    guard info.st_size <= byteLimit else { throw NativeBrainProblem("docs_too_large") }
    var bytes = Data()
    while let block = try file.read(upToCount: byteLimit + 1 - bytes.count), !block.isEmpty {
      try Task.checkCancellation()
      bytes.append(block)
      guard bytes.count <= byteLimit else { throw NativeBrainProblem("docs_too_large") }
    }
    guard !bytes.isEmpty else { throw NativeBrainProblem("docs_empty") }
    let type = UTType(filenameExtension: item.url.pathExtension)?.preferredMIMEType
    return .file(.init(path: item.path, mediaType: type, data: bytes.base64EncodedString()))
  }
}
