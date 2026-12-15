import AppKit
import CoreGraphics
import Foundation

/// Background actor that resolves active window titles and Git workspace metadata
/// completely off `@MainActor`, using non-blocking `Process.terminationHandler`
/// and a TTL cache keyed by `"\(appName)|\(rawWindowTitle)"`.
public actor WorkspaceContextProbeActor {
  private struct CacheRecord {
    let context: ActiveWorkspaceContext?
    let updatedAt: Date
  }

  private let ttlSeconds: TimeInterval
  private var titleCache: [String: CacheRecord] = [:]

  public init(ttlSeconds: TimeInterval = 10.0) {
    self.ttlSeconds = max(0.5, ttlSeconds)
  }

  public func resolve(
    appName: String,
    pid: pid_t?,
    windowTitleProvider: (@Sendable (String, pid_t?) -> String?)? = nil,
    gitRunner: (@Sendable ([String]) async -> String?)? = nil
  ) async -> ActiveWorkspaceContext? {
    guard StateProbe.isWorkspaceAllowlistedApp(appName) else { return nil }
    let rawTitle = windowTitleProvider?(appName, pid)
      ?? Self.queryWindowTitleOffMain(appName: appName, pid: pid)
    let cacheKey = "\(appName)|\(rawTitle ?? "")"
    let now = Date()
    if let hit = titleCache[cacheKey], now.timeIntervalSince(hit.updatedAt) < ttlSeconds {
      return hit.context
    }

    let sanitized = rawTitle.flatMap { StateProbe.sanitizeWindowTitle($0) }
    let runner = gitRunner ?? { args in
      await Self.runGitCommandAsync(args, timeoutSeconds: 0.35)
    }
    let repoPath = await Self.resolveRepoPathAsync(fromWindowTitle: rawTitle, gitRunner: runner)
    var branch: String? = nil
    if let repoPath {
      if let rawBranch = await runner(["-C", repoPath, "rev-parse", "--abbrev-ref", "HEAD"]),
         rawBranch != "HEAD" {
        branch = rawBranch
      }
    }

    let resolved: ActiveWorkspaceContext?
    if sanitized == nil && repoPath == nil && branch == nil {
      resolved = nil
    } else {
      resolved = ActiveWorkspaceContext(
        activeRepoPath: repoPath,
        gitBranch: branch,
        sanitizedWindowTitle: sanitized
      )
    }

    if titleCache.count >= 128 {
      titleCache.removeAll(keepingCapacity: true)
    }
    titleCache[cacheKey] = CacheRecord(context: resolved, updatedAt: Date())
    return resolved
  }

  public static func queryWindowTitleOffMain(appName: String, pid: pid_t?) -> String? {
    guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
      return nil
    }
    for win in list {
      let layer = (win[kCGWindowLayer as String] as? Int) ?? 0
      guard layer == 0 else { continue }
      if let pid {
        guard let ownerPID = win[kCGWindowOwnerPID as String] as? pid_t, ownerPID == pid else { continue }
      } else {
        let ownerName = (win[kCGWindowOwnerName as String] as? String) ?? ""
        guard ownerName.localizedCaseInsensitiveCompare(appName) == .orderedSame else { continue }
      }
      if let title = win[kCGWindowName as String] as? String,
         !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        return title
      }
    }
    return nil
  }

  public static func resolveRepoPathAsync(
    fromWindowTitle title: String?,
    gitRunner: @Sendable ([String]) async -> String?
  ) async -> String? {
    guard let title else { return nil }
    let parts = title
      .components(separatedBy: CharacterSet(charactersIn: "—|•"))
      .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
    let fm = FileManager.default
    let home = fm.homeDirectoryForCurrentUser.path
    for part in parts {
      let expanded = (part as NSString).expandingTildeInPath
      var isDir: ObjCBool = false
      if expanded.hasPrefix("/"), fm.fileExists(atPath: expanded, isDirectory: &isDir), isDir.boolValue {
        let top = await gitRunner(["-C", expanded, "rev-parse", "--show-toplevel"])
        return top ?? expanded
      }
      for base in ["\(home)/Documents", "\(home)/Projects", "\(home)/Code", "\(home)/workspace", home] {
        let candidate = "\(base)/\(part)"
        if fm.fileExists(atPath: candidate, isDirectory: &isDir), isDir.boolValue, !part.isEmpty, !part.contains("/") {
          if let top = await gitRunner(["-C", candidate, "rev-parse", "--show-toplevel"]) {
            return top
          }
        }
      }
    }
    return nil
  }

  public static func runGitCommandAsync(
    _ arguments: [String],
    timeoutSeconds: TimeInterval = 0.35
  ) async -> String? {
    let gitURL = URL(fileURLWithPath: "/usr/bin/git")
    guard FileManager.default.isExecutableFile(atPath: gitURL.path) else { return nil }

    return await withCheckedContinuation { continuation in
      let proc = Process()
      proc.executableURL = gitURL
      proc.arguments = arguments
      var env = ProcessInfo.processInfo.environment
      env["GIT_CONFIG_GLOBAL"] = "/dev/null"
      env["GIT_TERMINAL_PROMPT"] = "0"
      proc.environment = env
      let pipe = Pipe()
      proc.standardOutput = pipe
      proc.standardError = FileHandle.nullDevice

      final class ResumeGate: @unchecked Sendable {
        private let lock = NSLock()
        private var resumed = false
        func tryResume(_ body: () -> Void) {
          lock.lock()
          defer { lock.unlock() }
          guard !resumed else { return }
          resumed = true
          body()
        }
      }

      let gate = ResumeGate()
      proc.terminationHandler = { finished in
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        gate.tryResume {
          guard finished.terminationStatus == 0 else {
            continuation.resume(returning: nil)
            return
          }
          let out = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines)
          continuation.resume(returning: (out?.isEmpty == false) ? out : nil)
        }
      }

      do {
        try proc.run()
      } catch {
        gate.tryResume {
          continuation.resume(returning: nil)
        }
        return
      }

      let timeoutNs = UInt64(max(0.05, timeoutSeconds) * 1_000_000_000)
      Task.detached(priority: .utility) {
        try? await Task.sleep(nanoseconds: timeoutNs)
        if proc.isRunning {
          proc.terminate()
        }
        gate.tryResume {
          continuation.resume(returning: nil)
        }
      }
    }
  }
}

/// Zero-blocking O(1) snapshot cache read by `@MainActor` `StateProbe.collectSnapshot()`,
/// backed by `WorkspaceContextProbeActor`.
public final class WorkspaceContextProbeCache: @unchecked Sendable {
  private struct AppSnapshotEntry {
    var context: ActiveWorkspaceContext?
    var updatedAt: Date
    var inflight: Bool
  }

  private let lock = NSLock()
  private let ttlSeconds: TimeInterval
  private let actor: WorkspaceContextProbeActor
  private var entriesByApp: [String: AppSnapshotEntry] = [:]

  public init(ttlSeconds: TimeInterval = 10.0) {
    self.ttlSeconds = max(0.5, ttlSeconds)
    self.actor = WorkspaceContextProbeActor(ttlSeconds: ttlSeconds)
  }

  /// Immediate O(1) lookup safe for `@MainActor` (0ms main-thread block).
  /// Schedules an asynchronous refresh if missing or older than `ttlSeconds`.
  public func cachedOrScheduleRefresh(appName: String, pid: pid_t?) -> ActiveWorkspaceContext? {
    guard StateProbe.isWorkspaceAllowlistedApp(appName) else { return nil }
    let now = Date()
    var shouldSchedule = false
    var cached: ActiveWorkspaceContext? = nil

    lock.lock()
    if var existing = entriesByApp[appName] {
      cached = existing.context
      if !existing.inflight && now.timeIntervalSince(existing.updatedAt) >= ttlSeconds {
        existing.inflight = true
        entriesByApp[appName] = existing
        shouldSchedule = true
      }
    } else {
      entriesByApp[appName] = AppSnapshotEntry(context: nil, updatedAt: .distantPast, inflight: true)
      shouldSchedule = true
    }
    lock.unlock()

    if shouldSchedule {
      Task.detached(priority: .utility) { [weak self] in
        guard let self else { return }
        _ = await self.refreshNow(appName: appName, pid: pid)
      }
    }
    return cached
  }

  private func checkOrMarkInflight(appName: String, force: Bool, now: Date) -> ActiveWorkspaceContext?? {
    lock.withLock {
      if !force,
         let existing = entriesByApp[appName],
         existing.updatedAt != .distantPast,
         now.timeIntervalSince(existing.updatedAt) < ttlSeconds {
        return .some(existing.context)
      }
      var mark = entriesByApp[appName] ?? AppSnapshotEntry(context: nil, updatedAt: .distantPast, inflight: true)
      mark.inflight = true
      entriesByApp[appName] = mark
      return nil
    }
  }

  private func storeResolved(appName: String, resolved: ActiveWorkspaceContext?) {
    lock.withLock {
      entriesByApp[appName] = AppSnapshotEntry(context: resolved, updatedAt: Date(), inflight: false)
    }
  }

  /// Off-`@MainActor` async refresh used by `StateProbe.start()` and `StateProbe.reportNow()`.
  @discardableResult
  public func refreshNow(
    appName: String,
    pid: pid_t?,
    force: Bool = false,
    windowTitleProvider: (@Sendable (String, pid_t?) -> String?)? = nil,
    gitRunner: (@Sendable ([String]) async -> String?)? = nil
  ) async -> ActiveWorkspaceContext? {
    guard StateProbe.isWorkspaceAllowlistedApp(appName) else { return nil }
    if let hit = checkOrMarkInflight(appName: appName, force: force, now: Date()) {
      return hit
    }

    let resolved = await actor.resolve(
      appName: appName,
      pid: pid,
      windowTitleProvider: windowTitleProvider,
      gitRunner: gitRunner
    )
    storeResolved(appName: appName, resolved: resolved)
    return resolved
  }
}
