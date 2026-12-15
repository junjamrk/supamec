import AppKit
import Testing
@testable import SupaMecClient

private final class PathsMockCoreProtocol: URLProtocol, @unchecked Sendable {
  private static let lock = NSLock()
  private static var handlers: [Int: (String, String, [String: Any]?) -> (Int, Any)] = [:]

  static func install(port: Int, handler: @escaping (String, String, [String: Any]?) -> (Int, Any)) {
    lock.withLock { handlers[port] = handler }
  }

  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func stopLoading() {}

  override func startLoading() {
    guard let url = request.url, let port = url.port else {
      client?.urlProtocol(self, didFailWithError: URLError(.badURL))
      return
    }
    let handler = Self.lock.withLock { Self.handlers[port] }
    let (status, payload) = handler?(request.httpMethod ?? "GET", url.path, nil) ?? (404, ["error": "not found"])
    let data = (try? JSONSerialization.data(withJSONObject: payload)) ?? Data("{}".utf8)
    let resp = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!
    client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: data)
    client?.urlProtocolDidFinishLoading(self)
  }
}

@MainActor
@Test func canonicalRootURLAndLosslessSuperagentMigration() throws {
  let defaultURL = SuperAgentStore.defaultRootURL()
  #expect(defaultURL.lastPathComponent == ".mec")
  #expect(SuperAgentStore.legacyAiuSpyURL().lastPathComponent == ".aiu-spy")

  let fm = FileManager.default
  let base = fm.temporaryDirectory.appendingPathComponent("mec-mig-\(UUID().uuidString)", isDirectory: true)
  defer { try? fm.removeItem(at: base) }

  let legacy = base.appendingPathComponent("legacy-superagent", isDirectory: true)
  let canonical = base.appendingPathComponent("canonical-mec", isDirectory: true)
  try fm.createDirectory(at: legacy.appendingPathComponent("files/notes", isDirectory: true), withIntermediateDirectories: true)
  try fm.createDirectory(at: legacy.appendingPathComponent("skills", isDirectory: true), withIntermediateDirectories: true)
  try fm.createDirectory(at: legacy.appendingPathComponent("agents", isDirectory: true), withIntermediateDirectories: true)
  try fm.createDirectory(at: canonical.appendingPathComponent("files/notes", isDirectory: true), withIntermediateDirectories: true)

  // Existing canonical files MUST NOT be overwritten
  try "canonical-identity".write(to: canonical.appendingPathComponent("Identity.md"), atomically: true, encoding: .utf8)
  try "keep-existing".write(to: canonical.appendingPathComponent("files/notes/existing.md"), atomically: true, encoding: .utf8)

  // Legacy files
  try "legacy-identity".write(to: legacy.appendingPathComponent("Identity.md"), atomically: true, encoding: .utf8)
  try "legacy-soul".write(to: legacy.appendingPathComponent("Soul.md"), atomically: true, encoding: .utf8)
  try "legacy-memory".write(to: legacy.appendingPathComponent("Memory.md"), atomically: true, encoding: .utf8)
  try "[]".write(to: legacy.appendingPathComponent("vault.json"), atomically: true, encoding: .utf8)
  try "{\"vk_1\":\"secret\"}".write(to: legacy.appendingPathComponent(".vault-secrets.json"), atomically: true, encoding: .utf8)
  try "legacy-note-a".write(to: legacy.appendingPathComponent("files/notes/a.md"), atomically: true, encoding: .utf8)
  try "legacy-keep-collision".write(to: legacy.appendingPathComponent("files/notes/existing.md"), atomically: true, encoding: .utf8)
  try "# skill-1".write(to: legacy.appendingPathComponent("skills/s1.md"), atomically: true, encoding: .utf8)
  try "# agent-1".write(to: legacy.appendingPathComponent("agents/a1.md"), atomically: true, encoding: .utf8)

  let migrated = SuperAgentStore.migrateLegacySuperAgentDirectoryIfNeeded(from: legacy, to: canonical)
  #expect(migrated == true)

  // Preserved canonical files
  #expect(try String(contentsOf: canonical.appendingPathComponent("Identity.md"), encoding: .utf8) == "canonical-identity")
  #expect(try String(contentsOf: canonical.appendingPathComponent("files/notes/existing.md"), encoding: .utf8) == "keep-existing")

  // Migrated missing files & subdirs
  #expect(try String(contentsOf: canonical.appendingPathComponent("Soul.md"), encoding: .utf8) == "legacy-soul")
  #expect(try String(contentsOf: canonical.appendingPathComponent("Memory.md"), encoding: .utf8) == "legacy-memory")
  #expect(try String(contentsOf: canonical.appendingPathComponent("files/notes/a.md"), encoding: .utf8) == "legacy-note-a")
  #expect(try String(contentsOf: canonical.appendingPathComponent("skills/s1.md"), encoding: .utf8) == "# skill-1")
  #expect(try String(contentsOf: canonical.appendingPathComponent("agents/a1.md"), encoding: .utf8) == "# agent-1")

  let vaultMode = (try fm.attributesOfItem(atPath: canonical.appendingPathComponent("vault.json").path)[.posixPermissions] as? NSNumber)?.intValue
  #expect(vaultMode == 0o600)
  let secretsMode = (try fm.attributesOfItem(atPath: canonical.appendingPathComponent(".vault-secrets.json").path)[.posixPermissions] as? NSNumber)?.intValue
  #expect(secretsMode == 0o600)

  // Marker written & legacy untouched
  #expect(fm.fileExists(atPath: canonical.appendingPathComponent(".migrated-from-superagent").path))
  #expect(fm.fileExists(atPath: legacy.appendingPathComponent("Identity.md").path))

  // Idempotent on second run
  let secondRun = SuperAgentStore.migrateLegacySuperAgentDirectoryIfNeeded(from: legacy, to: canonical)
  #expect(secondRun == false)
}

@MainActor
@Test func refreshCoreStatusAlignsWithCorePathsRootDir() async throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent("aiu-paths-\(UUID().uuidString)", isDirectory: true)
  try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
  defer { try? FileManager.default.removeItem(at: root) }

  let port = 29488
  PathsMockCoreProtocol.install(port: port) { method, path, _ in
    if method == "GET" && path == "/api/status" {
      return (200, [
        "connectors": [],
        "capabilities": [],
        "paths": [
          "rootDir": root.path,
          "stateDir": root.path,
          "configPath": "\(root.path)/config.json",
          "dbPath": "\(root.path)/super-agent.sqlite",
          "agentsDir": "\(root.path)/agents",
          "skillsDir": "\(root.path)/skills",
          "pluginsDir": "\(root.path)/plugins",
          "brainsDir": "\(root.path)/brains",
          "workBrainDir": "\(root.path)/brains/work-brain",
          "privateBrainDir": "\(root.path)/brains/private-brain",
          "vmDir": "\(root.path)/vm",
          "filesDir": "\(root.path)/files",
        ],
      ])
    }
    return (404, ["error": "not found"])
  }

  let cfg = URLSessionConfiguration.ephemeral
  cfg.protocolClasses = [PathsMockCoreProtocol.self]
  let store = SuperAgentStore(
    rootDirectory: root,
    autoProbe: false,
    vaultStorage: InMemoryVaultStorage(),
    coreBaseURL: URL(string: "http://127.0.0.1:\(port)")!,
    bearerToken: "path-token",
    urlSessionConfiguration: cfg,
    demoMode: false
  )

  await store.policy.refreshCoreStatus()
  #expect(store.policy.coreResolvedRootPath == root.path)
}

@Test func activeWorkspaceSensorFiltersBlocklistedAppsAndSanitizesTitles() {
  #expect(StateProbe.isWorkspaceAllowlistedApp("Cursor"))
  #expect(StateProbe.isWorkspaceAllowlistedApp("Visual Studio Code"))
  #expect(StateProbe.isWorkspaceAllowlistedApp("Code"))
  #expect(StateProbe.isWorkspaceAllowlistedApp("Xcode"))
  #expect(StateProbe.isWorkspaceAllowlistedApp("Terminal"))
  #expect(StateProbe.isWorkspaceAllowlistedApp("iTerm2"))
  #expect(StateProbe.isWorkspaceAllowlistedApp("Ghostty"))
  #expect(StateProbe.isWorkspaceAllowlistedApp("Warp"))
  #expect(StateProbe.isWorkspaceAllowlistedApp("Antigravity"))
  #expect(StateProbe.isWorkspaceAllowlistedApp("Zed"))

  #expect(!StateProbe.isWorkspaceAllowlistedApp("QR Code Reader"))
  #expect(!StateProbe.isWorkspaceAllowlistedApp("MyCode"))
  #expect(!StateProbe.isWorkspaceAllowlistedApp("Safari"))
  #expect(!StateProbe.isWorkspaceAllowlistedApp("Google Chrome"))
  #expect(!StateProbe.isWorkspaceAllowlistedApp("1Password"))
  #expect(!StateProbe.isWorkspaceAllowlistedApp("Keychain Access"))
  #expect(!StateProbe.isWorkspaceAllowlistedApp("Lark"))

  let filenameTitle = "SuperAgentStore+VoiceAndPresence.swift — SuperAgentSettingsAndProfile.swift — aiu-spy"
  let cleanFilenames = StateProbe.sanitizeWindowTitle(filenameTitle)
  #expect(cleanFilenames == filenameTitle)

  let raw = "aiu-spy — dev@example.com — https://secret.internal/auth?token=abc — ghp_1234567890abcdef123456 — " + String(repeating: "x", count: 150)
  let clean = StateProbe.sanitizeWindowTitle(raw)
  #expect(clean != nil)
  #expect(clean!.count <= 120)
  #expect(!clean!.contains("dev@example.com"))
  #expect(!clean!.contains("https://secret.internal"))
  #expect(!clean!.contains("ghp_1234567890abcdef123456"))
}

@Test func desktopPreferenceUpgradePreservesCurrentAndWorkspaceSettings() throws {
  let scope = "com.supamec.test." + UUID().uuidString
  let defaults = try #require(UserDefaults(suiteName: scope))
  let older = scope + ".older", newer = scope + ".newer"
  defer {
    for domain in [scope, older, newer] { defaults.removePersistentDomain(forName: domain) }
  }
  defaults.setPersistentDomain(["language": "en", "sound": false, "draft": Data([42])], forName: older)
  defaults.setPersistentDomain(["language": "zh", "font": 17], forName: newer)
  defaults.setPersistentDomain(["sound": true], forName: scope)
  DesktopMigration.migratePreferences(to: scope, from: [newer, older], defaults: defaults)
  #expect(defaults.bool(forKey: "sound"))
  #expect(defaults.string(forKey: "language") == "zh")
  #expect(defaults.data(forKey: "draft") == Data([42]))
  defaults.removeObject(forKey: "language")
  DesktopMigration.migratePreferences(to: scope, from: [newer, older], defaults: defaults)
  #expect(defaults.string(forKey: "language") == nil)
  #expect(DesktopMigration.needsPermissionNotice(defaults: defaults))
  DesktopMigration.acknowledgePermissionNotice(defaults: defaults)
  #expect(!DesktopMigration.needsPermissionNotice(defaults: defaults))

  let profile = UUID().uuidString
  let other = UUID().uuidString
  let oldWorkspace = "local.pachat.core.workspace." + profile
  let newWorkspace = DesktopMigration.workspaceDomain(for: profile)
  defer { for domain in [oldWorkspace, newWorkspace] { defaults.removePersistentDomain(forName: domain) } }
  defaults.setPersistentDomain(["receipt": "cursor"], forName: oldWorkspace)
  DesktopMigration.migrateWorkspacePreferences(for: profile)
  #expect(defaults.persistentDomain(forName: newWorkspace)?["receipt"] as? String == "cursor")
  #expect(defaults.persistentDomain(forName: DesktopMigration.workspaceDomain(for: other)) == nil)
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(scope)
  defer { try? FileManager.default.removeItem(at: root) }
  let oldFolder = root.appendingPathComponent(oldWorkspace).appendingPathComponent("MessageAttachments")
  try FileManager.default.createDirectory(at: oldFolder, withIntermediateDirectories: true)
  #expect(DesktopMigration.workspaceAttachments(for: profile, under: root).path == oldFolder.path)
}
