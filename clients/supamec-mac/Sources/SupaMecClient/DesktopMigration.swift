import Foundation

public enum DesktopMigration {
  public static let appDomain = "com.supamec.mac"
  private static let migrationKey = "supamec.preferencesMigration.v1"
  private static let permissionNoticeKey = "supamec.privacyNoticeAcknowledged.v1"

  static let coreLaunchKeys: Set<String> = ["MEC_CORE_TOKEN", "MEC_CORE_URL", "AIU_CORE_TOKEN", "AIU_CORE_URL"]
  public static let currentLaunchEnvironment = launchEnvironment(in: ProcessInfo.processInfo.environment)

  private static let warnAboutPreviousEnvironment: Void = {
    FileHandle.standardError.write(Data("Deprecated SupaMec launch environment. Use MEC_CORE_URL, MEC_CORE_TOKEN and MEC_HEADLESS.\n".utf8))
  }()

  public static func launchEnvironment(in environment: [String: String]) -> (url: String?, token: String?, headless: Bool) {
    func read(_ suffix: String) -> String? {
      let previous = environment["AIU_" + suffix]
      if previous != nil { _ = warnAboutPreviousEnvironment }
      return environment["MEC_" + suffix] ?? previous
    }
    return (read("CORE_URL"), read("CORE_TOKEN"), read("HEADLESS") == "1" || environment["SUPAMEC_HEADLESS"] == "1")
  }

  public static func migrateAppPreferences() {
    migratePreferences(to: appDomain, from: ["local.supamec.core.native", "local.pachat.lark.inbox"])
  }

  public static func workspaceDomain(for profile: String) -> String {
    appDomain + ".workspace." + profile
  }

  private static func previousWorkspaceDomains(for profile: String) -> [String] {
    ["local.supamec.core.workspace." + profile, "local.pachat.core.workspace." + profile]
  }

  public static func migrateWorkspacePreferences(for profile: String) {
    migratePreferences(to: workspaceDomain(for: profile), from: previousWorkspaceDomains(for: profile))
  }

  // Attachments are indexed by a filename relative to the workspace directory.
  public static func workspaceAttachments(for profile: String, under parent: URL) -> URL {
    let domains = [workspaceDomain(for: profile)] + previousWorkspaceDomains(for: profile)
    let directories = domains.map { parent.appendingPathComponent($0).appendingPathComponent("MessageAttachments") }
    return directories.first { FileManager.default.fileExists(atPath: $0.path) } ?? directories[0]
  }

  static func migratePreferences(to domain: String, from previousDomains: [String],
                                 defaults: UserDefaults = .standard) {
    var current = defaults.persistentDomain(forName: domain) ?? [:]
    guard current[migrationKey] as? Bool != true else { return }
    for previousDomain in previousDomains {
      if let settings = defaults.persistentDomain(forName: previousDomain) {
        current.merge(settings) { existing, _ in existing }
      }
    }
    current[migrationKey] = true
    defaults.setPersistentDomain(current, forName: domain)
  }

  public static func needsPermissionNotice(defaults: UserDefaults = .standard) -> Bool {
    !defaults.bool(forKey: permissionNoticeKey)
  }

  public static func acknowledgePermissionNotice(defaults: UserDefaults = .standard) {
    defaults.set(true, forKey: permissionNoticeKey)
  }
}

extension SuperAgentStore {
  public nonisolated static func legacyAiuSpyURL() -> URL {
    FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".aiu-spy", isDirectory: true)
  }

  public nonisolated static func legacySuperAgentURL() -> URL {
    FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".superagent", isDirectory: true)
  }

  /// Losslessly copies user files from legacy `~/.aiu-spy/` or `~/.superagent/` to canonical `~/.mec/`
  /// without overwriting newer/existing destination files or deleting legacy directories.
  @discardableResult
  public nonisolated static func migrateLegacySuperAgentDirectoryIfNeeded(
    from legacyURL: URL? = nil,
    to canonicalURL: URL = defaultRootURL()
  ) -> Bool {
    if let legacyURL {
      return migrateSingleLegacyDirectory(from: legacyURL, to: canonicalURL, markerName: ".migrated-from-superagent")
    }
    var didMigrate = false
    if migrateSingleLegacyDirectory(from: legacyAiuSpyURL(), to: canonicalURL, markerName: ".migrated-from-aiu-spy") {
      didMigrate = true
    }
    if migrateSingleLegacyDirectory(from: legacySuperAgentURL(), to: canonicalURL, markerName: ".migrated-from-superagent") {
      didMigrate = true
    }
    return didMigrate
  }

  private nonisolated static func migrateSingleLegacyDirectory(
    from legacyURL: URL,
    to canonicalURL: URL,
    markerName: String
  ) -> Bool {
    let fm = FileManager.default
    var legacyIsDir: ObjCBool = false
    guard fm.fileExists(atPath: legacyURL.path, isDirectory: &legacyIsDir), legacyIsDir.boolValue else {
      return false
    }
    guard legacyURL.standardizedFileURL != canonicalURL.standardizedFileURL else {
      return false
    }
    let markerURL = canonicalURL.appendingPathComponent(markerName)
    if fm.fileExists(atPath: markerURL.path) {
      return false
    }
    try? fm.createDirectory(at: canonicalURL, withIntermediateDirectories: true)

    let singleFiles = [
      "Identity.md", "Soul.md", "Memory.md", "vault.json", ".vault-secrets.json", "profile.json",
      "avatar-owner.jpg", "avatar-assistant.jpg", "skills-meta.json",
      "pages.json", "routines.json", "connectors.json", "hosts.json",
      "runtimes.json", "sessions.json", "permissions.json", "specs.json",
      "audit-log.json", "memory-sentences.json",
    ]
    for name in singleFiles {
      let src = legacyURL.appendingPathComponent(name)
      let dst = canonicalURL.appendingPathComponent(name)
      guard fm.fileExists(atPath: src.path), !fm.fileExists(atPath: dst.path) else { continue }
      try? fm.copyItem(at: src, to: dst)
      if name == "vault.json" || name == ".vault-secrets.json" {
        try? fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: dst.path)
      }
    }

    for dirName in ["files", "skills", "agents"] {
      let srcDir = legacyURL.appendingPathComponent(dirName, isDirectory: true)
      let dstDir = canonicalURL.appendingPathComponent(dirName, isDirectory: true)
      var isSubDir: ObjCBool = false
      guard fm.fileExists(atPath: srcDir.path, isDirectory: &isSubDir), isSubDir.boolValue else { continue }
      copyDirectoryLosslessly(from: srcDir, to: dstDir, fileManager: fm)
    }

    let markerText = "migrated_at=\(ISO8601DateFormatter().string(from: Date()))\nsource=\(legacyURL.path)\n"
    try? markerText.write(to: markerURL, atomically: true, encoding: .utf8)
    return true
  }

  private nonisolated static func copyDirectoryLosslessly(
    from srcDir: URL,
    to dstDir: URL,
    fileManager fm: FileManager
  ) {
    try? fm.createDirectory(at: dstDir, withIntermediateDirectories: true)
    guard let entries = try? fm.contentsOfDirectory(at: srcDir, includingPropertiesForKeys: [.isDirectoryKey]) else {
      return
    }
    for entry in entries {
      let target = dstDir.appendingPathComponent(entry.lastPathComponent)
      let isDir = (try? entry.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) ?? false
      if isDir {
        copyDirectoryLosslessly(from: entry, to: target, fileManager: fm)
      } else if !fm.fileExists(atPath: target.path) {
        try? fm.copyItem(at: entry, to: target)
      }
    }
  }
}
