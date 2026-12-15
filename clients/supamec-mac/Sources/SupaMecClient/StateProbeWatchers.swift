import Foundation
#if os(macOS)
import AppKit
import UserNotifications
#endif

/// Watches `.git/HEAD` and `.git/refs/heads/` for commits and branch switches without spawning git.
public final class WorkspaceGitBranchWatcher: @unchecked Sendable {
  private let lock = NSLock()
  private var signatureByRepo: [String: String] = [:]
  private var watchedRepoPath: String?
  private var pendingFsChange = false
  #if os(macOS)
  private var sources: [DispatchSourceFileSystemObject] = []
  private let watchQueue = DispatchQueue(label: "com.supamec.stateprobe.gitwatch", qos: .utility)
  #endif

  public init() {}
  deinit { stopWatching() }

  public func stopWatching() {
    #if os(macOS)
    let activeSources = lock.withLock { () -> [DispatchSourceFileSystemObject] in
      let copy = sources
      sources.removeAll()
      watchedRepoPath = nil
      return copy
    }
    activeSources.forEach { $0.cancel() }
    #endif
  }

  public func reset() {
    stopWatching()
    lock.withLock {
      signatureByRepo.removeAll()
      pendingFsChange = false
    }
  }

  @discardableResult
  public func checkDidChange(forRepoPath repoPath: String?) -> Bool {
    guard let repo = repoPath?.trimmingCharacters(in: .whitespacesAndNewlines), !repo.isEmpty else { return false }
    attachWatchersIfNeeded(repoPath: repo)
    guard let sig = Self.computeGitSignature(repoPath: repo) else { return false }
    return lock.withLock {
      let fsTriggered = pendingFsChange
      pendingFsChange = false
      guard let prev = signatureByRepo[repo] else {
        signatureByRepo[repo] = sig
        return false
      }
      if prev != sig {
        signatureByRepo[repo] = sig
        return true
      }
      return fsTriggered
    }
  }

  private func attachWatchersIfNeeded(repoPath: String) {
    #if os(macOS)
    guard !StateProbe.isHeadlessEnvironment(), lock.withLock({ watchedRepoPath != repoPath }) else { return }
    stopWatching()
    guard let gitDir = Self.resolveGitDir(repoPath: repoPath) else { return }
    let created = ["HEAD", "refs/heads"].compactMap { makeWatchSource(path: (gitDir as NSString).appendingPathComponent($0)) }
    lock.withLock {
      watchedRepoPath = repoPath
      sources = created
    }
    #endif
  }

  #if os(macOS)
  private func makeWatchSource(path: String) -> DispatchSourceFileSystemObject? {
    let fd = open(path, O_EVTONLY)
    guard fd >= 0 else { return nil }
    let src = DispatchSource.makeFileSystemObjectSource(fileDescriptor: fd, eventMask: [.write, .rename, .delete, .attrib, .extend], queue: watchQueue)
    src.setEventHandler { [weak self] in self?.lock.withLock { self?.pendingFsChange = true } }
    src.setCancelHandler { close(fd) }
    src.resume()
    return src
  }
  #endif

  public static func resolveGitDir(repoPath: String) -> String? {
    let fm = FileManager.default
    let dotGit = (repoPath as NSString).appendingPathComponent(".git")
    var isDir: ObjCBool = false
    guard fm.fileExists(atPath: dotGit, isDirectory: &isDir) else { return nil }
    if isDir.boolValue { return dotGit }
    guard let raw = try? String(contentsOfFile: dotGit, encoding: .utf8) else { return nil }
    let line = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard line.lowercased().hasPrefix("gitdir:") else { return nil }
    let target = line.dropFirst(7).trimmingCharacters(in: .whitespacesAndNewlines)
    return target.hasPrefix("/") ? target : ((repoPath as NSString).appendingPathComponent(target) as NSString).standardizingPath
  }

  public static func computeGitSignature(repoPath: String) -> String? {
    guard let gitDir = resolveGitDir(repoPath: repoPath) else { return nil }
    let fm = FileManager.default
    let headPath = (gitDir as NSString).appendingPathComponent("HEAD")
    let headVal = (try? String(contentsOfFile: headPath, encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    var targetSig = ""
    if headVal.hasPrefix("ref:") {
      let rel = headVal.dropFirst(4).trimmingCharacters(in: .whitespacesAndNewlines)
      let p = (gitDir as NSString).appendingPathComponent(rel)
      let v = (try? String(contentsOfFile: p, encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      targetSig = "\(rel)=\(v)@\(fileMtimeMs(p, fm: fm))"
    }
    let refsDir = (gitDir as NSString).appendingPathComponent("refs/heads")
    var heads: [String] = []
    if let en = fm.enumerator(atPath: refsDir) {
      while let rel = en.nextObject() as? String {
        let full = (refsDir as NSString).appendingPathComponent(rel)
        var isDir: ObjCBool = false
        guard fm.fileExists(atPath: full, isDirectory: &isDir), !isDir.boolValue else { continue }
        let sha = (try? String(contentsOfFile: full, encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        heads.append("\(rel):\(sha):\(fileMtimeMs(full, fm: fm))")
      }
    }
    return "\(headVal)|\(fileMtimeMs(headPath, fm: fm))|\(targetSig)|\(fileMtimeMs((gitDir as NSString).appendingPathComponent("packed-refs"), fm: fm))|\(heads.sorted().joined(separator: ";"))"
  }

  private static func fileMtimeMs(_ path: String, fm: FileManager) -> Int64 {
    guard let d = (try? fm.attributesOfItem(atPath: path))?[.modificationDate] as? Date else { return 0 }
    return Int64((d.timeIntervalSince1970 * 1000.0).rounded())
  }
}

@MainActor
public final class NotificationAuthorizationTracker {
  public private(set) var systemAuthorized = false
  private let isBundled: () -> Bool
  private let preferencesEnabled: @MainActor () -> Bool
  private var observer: NSObjectProtocol?
  #if os(macOS)
  private let fetchStatus: @Sendable () async -> UNAuthorizationStatus

  public init(
    isBundled: @escaping () -> Bool = { Bundle.main.bundleURL.pathExtension == "app" || Bundle.main.bundleIdentifier != nil },
    fetchStatus: (@Sendable () async -> UNAuthorizationStatus)? = nil,
    preferencesEnabled: @escaping @MainActor () -> Bool = { true }
  ) {
    self.isBundled = isBundled
    self.preferencesEnabled = preferencesEnabled
    self.fetchStatus = fetchStatus ?? { await UNUserNotificationCenter.current().notificationSettings().authorizationStatus }
    if !StateProbe.isHeadlessEnvironment() {
      observer = NotificationCenter.default.addObserver(forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
        Task { @MainActor in await self?.refresh() }
      }
      Task { @MainActor [weak self] in await self?.refresh() }
    }
  }
  #else
  public init(isBundled: @escaping () -> Bool = { false }, preferencesEnabled: @escaping @MainActor () -> Bool = { true }) {
    self.isBundled = isBundled
    self.preferencesEnabled = preferencesEnabled
  }
  #endif

  public var canNotify: Bool { systemAuthorized && preferencesEnabled() }
  deinit { if let observer { NotificationCenter.default.removeObserver(observer) } }

  @discardableResult
  public func refresh() async -> Bool {
    #if os(macOS)
    guard !StateProbe.isHeadlessEnvironment(), isBundled() else {
      systemAuthorized = false
      return false
    }
    let status = await fetchStatus()
    systemAuthorized = (status == .authorized || status == .provisional)
    return systemAuthorized
    #else
    systemAuthorized = false
    return false
    #endif
  }
}
