import AppKit
import CoreGraphics
import ImageIO
import SwiftUI
import Testing
import UniformTypeIdentifiers
@testable import PachatClient

private func makeTempSuperDir() throws -> URL {
  let url = FileManager.default.temporaryDirectory
    .appendingPathComponent("superagent-test-\(UUID().uuidString)", isDirectory: true)
  try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
  return url
}

private func writeSyntheticPNG(to url: URL, width: Int, height: Int) throws {
  let space = CGColorSpaceCreateDeviceRGB()
  let ctx = try #require(CGContext(
    data: nil,
    width: width,
    height: height,
    bitsPerComponent: 8,
    bytesPerRow: 0,
    space: space,
    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
  ))
  ctx.setFillColor(CGColor(red: 0.35, green: 0.27, blue: 0.78, alpha: 1))
  ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
  let cg = try #require(ctx.makeImage())
  let dest = try #require(CGImageDestinationCreateWithURL(url as CFURL, UTType.png.identifier as CFString, 1, nil))
  CGImageDestinationAddImage(dest, cg, nil)
  #expect(CGImageDestinationFinalize(dest))
}

@MainActor
@Test func firstRunBootstrapCreatesMarkdownFilesAndProtectedVault() throws {
  let root = try makeTempSuperDir()
  defer { try? FileManager.default.removeItem(at: root) }

  let store = SuperAgentStore(rootDirectory: root, autoProbe: false, demoMode: true)
  let fm = FileManager.default

  #expect(fm.fileExists(atPath: root.appendingPathComponent("Identity.md").path))
  #expect(fm.fileExists(atPath: root.appendingPathComponent("Soul.md").path))
  #expect(fm.fileExists(atPath: root.appendingPathComponent("Memory.md").path))
  #expect(fm.fileExists(atPath: root.appendingPathComponent("files").path))
  #expect(fm.fileExists(atPath: root.appendingPathComponent("skills").path))
  #expect(fm.fileExists(atPath: root.appendingPathComponent("agents").path))
  let vaultPath = root.appendingPathComponent("vault.json").path
  #expect(fm.fileExists(atPath: vaultPath))

  let attrs = try fm.attributesOfItem(atPath: vaultPath)
  let mode = (attrs[.posixPermissions] as? NSNumber)?.intValue
  #expect(mode == 0o600)
  #expect(!store.sharedFiles.isEmpty)
  #expect(store.pages.count == 3)
}

@MainActor
@Test func saveProfileCropsSquareJPEGUpdatesIdentityAndResetsCleanly() throws {
  let root = try makeTempSuperDir()
  defer { try? FileManager.default.removeItem(at: root) }

  let samplePNG = root.appendingPathComponent("wide-source.png")
  try writeSyntheticPNG(to: samplePNG, width: 320, height: 180)
  let cropped = try SuperImageHelper.cropToSquareJPEG(sourceURL: samplePNG, targetPixels: 160)
  let src = try #require(CGImageSourceCreateWithData(cropped as CFData, nil))
  let outCG = try #require(CGImageSourceCreateImageAtIndex(src, 0, nil))
  #expect(outCG.width == 160)
  #expect(outCG.height == 160)

  let store = SuperAgentStore(rootDirectory: root, autoProbe: false, demoMode: true)
  var next = store.profile
  next.name = "林川"
  next.title = "林川的 Super Agent"
  next.assistantName = "星枢"
  try store.saveProfile(next, newOwnerImage: cropped)

  let avatarPath = root.appendingPathComponent("avatar-owner.jpg").path
  #expect(FileManager.default.fileExists(atPath: avatarPath))
  #expect(store.profile.avatarKind == .file)
  #expect(store.ownerAvatarImage() != nil)

  let idMD = try String(contentsOf: root.appendingPathComponent("Identity.md"), encoding: .utf8)
  #expect(idMD.contains("林川"))
  #expect(idMD.contains("星枢"))
  #expect(idMD.contains("avatar-owner.jpg"))

  let reloaded = SuperAgentStore(rootDirectory: root, autoProbe: false, demoMode: true)
  #expect(reloaded.profile.name == "林川")
  #expect(reloaded.profile.assistantName == "星枢")
  #expect(reloaded.profile.avatarKind == .file)

  store.resetProfileToDefault()
  #expect(store.profile.name == "我")
  #expect(store.profile.assistantName == "Personal Agent")
  #expect(store.profile.avatarKind == .mono)
  #expect(!FileManager.default.fileExists(atPath: avatarPath))
}

@MainActor
@Test func connectorThreeTierEnforcesApprovalReadOnlyGuardrail() throws {
  let root = try makeTempSuperDir()
  defer { try? FileManager.default.removeItem(at: root) }

  let store = SuperAgentStore(rootDirectory: root, autoProbe: false, demoMode: true)
  let blocked = store.setConnectorLevel("conn_approval", level: .interact)
  #expect(!blocked)
  #expect(store.connectors.first(where: { $0.id == "conn_approval" })?.level == .read)

  #expect(store.setConnectorLevel("conn_calendar", level: .read))
  #expect(store.connectors.first(where: { $0.id == "conn_calendar" })?.level == .read)
  #expect(store.setConnectorLevel("conn_calendar", level: .interact))
  #expect(store.connectors.first(where: { $0.id == "conn_calendar" })?.level == .interact)

  let reloaded = SuperAgentStore(rootDirectory: root, autoProbe: false, demoMode: true)
  #expect(reloaded.connectors.first(where: { $0.id == "conn_calendar" })?.level == .interact)
}

@MainActor
@Test func opusExecutionInvariantsUnattachedSnapshotDownstreamAllowOnceEphemeralAndStale() throws {
  let root = try makeTempSuperDir()
  defer { try? FileManager.default.removeItem(at: root) }

  let store = SuperAgentStore(rootDirectory: root, autoProbe: false, demoMode: true)
  let injected = [KnowledgeSnapshotRef(id: "聊天提醒时限", rev: 1, hours: 48)]

  // Unattached session MUST strip knowledgeSnapshot
  let unattached = try #require(store.createSession(
    runtimeId: "local:codex",
    cwd: "/tmp",
    prompt: "inspect layout bug",
    episodeId: nil,
    knowledgeSnapshot: injected,
    origin: .userDock
  ))
  #expect(unattached.turns.count == 1)
  #expect(unattached.turns[0].knowledgeSnapshot.isEmpty)

  // Session-level approval caches in Hub and ALWAYS emits downstreamSent == "allow_once"
  let approved = store.resolvePermission(permissionId: "perm_mr17_race", decision: .session)
  #expect(approved)
  let mrSess = try #require(store.sessions.first(where: { $0.id == "sess_mr17_bj02" }))
  #expect(mrSess.hubApprovalCache.contains("shell:go test"))
  #expect(mrSess.turns[0].permission?.downstreamSent == "allow_once")
  #expect(mrSess.turns[0].permission?.downstreamSent != "allow_always")

  // Ephemeral child session strictly rejects .session caching
  let child = try #require(store.createSession(
    runtimeId: "local:codex",
    cwd: "/tmp",
    prompt: "verify race",
    episodeId: "ep_test",
    episodeTitle: "测试事态",
    knowledgeSnapshot: injected,
    contextRev: 1,
    origin: .agent
  ))
  let childIdx = try #require(store.sessions.firstIndex(where: { $0.id == child.id }))
  let childPerm = SuperPermissionRequest(
    id: "perm_child_1",
    sessionId: child.id,
    turnId: child.turns[0].id,
    tool: "shell",
    command: "swift test",
    cwd: "/tmp",
    network: false,
    summary: "child check",
    options: [.once, .reject],
    decision: nil,
    downstreamSent: nil,
    autoAnsweredByHubCache: false,
    note: nil,
    decidedAt: nil
  )
  store.sessions[childIdx].turns[0].permission = childPerm
  #expect(!store.resolvePermission(permissionId: "perm_child_1", decision: .session))
  #expect(store.sessions[childIdx].turns[0].permission?.decision == nil)
  #expect(store.resolvePermission(permissionId: "perm_child_1", decision: .once))
  #expect(store.sessions[childIdx].turns[0].permission?.downstreamSent == "allow_once")

  // Knowledge revision upgrade marks bound turn stale
  store.reconcileKnowledgeStaleness(revisions: ["聊天提醒时限": 2], contextRevs: ["ep_test": 1])
  #expect(store.sessions[childIdx].turns[0].stale)
  #expect(store.sessions[childIdx].turns[0].staleReason?.contains("v2") == true)
}

@MainActor
@Test func conversationalMemoryRememberForgetAndUndoSyncsMarkdown() throws {
  let root = try makeTempSuperDir()
  defer { try? FileManager.default.removeItem(at: root) }

  let store = SuperAgentStore(rootDirectory: root, autoProbe: false, demoMode: true)
  let baseCount = store.memorySentences.count

  store.submitMemoryInput("记住 每周三下午时段不排评审")
  #expect(store.memorySentences.count == baseCount + 1)
  let added = try #require(store.memorySentences.last)
  #expect(added.section == .rhythm)
  let mdAfterAdd = try String(contentsOf: root.appendingPathComponent("Memory.md"), encoding: .utf8)
  #expect(mdAfterAdd.contains("每周三下午时段不排评审"))

  store.submitMemoryInput("忘掉 每周三")
  #expect(store.memorySentences.count == baseCount)
  #expect(store.pendingMemoryUndo != nil)

  store.undoDeleteMemory()
  #expect(store.memorySentences.count == baseCount + 1)
  #expect(store.pendingMemoryUndo == nil)
  let mdAfterUndo = try String(contentsOf: root.appendingPathComponent("Memory.md"), encoding: .utf8)
  #expect(mdAfterUndo.contains("每周三下午时段不排评审"))
}

@MainActor
@Test func vaultMasksPlaintextWithStrictPermissionsAndSkillSpecPersist() throws {
  let root = try makeTempSuperDir()
  defer { try? FileManager.default.removeItem(at: root) }

  let fm = FileManager.default
  let legacySecretsURL = root.appendingPathComponent(".vault-secrets.json")
  try Data("{\"vk_legacy\":\"legacy_secret_4321\"}".utf8).write(to: legacySecretsURL, options: .atomic)
  try fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: legacySecretsURL.path)

  let vaultStorage = InMemoryVaultStorage()
  let store = SuperAgentStore(rootDirectory: root, autoProbe: false, vaultStorage: vaultStorage, demoMode: true)
  #expect(!fm.fileExists(atPath: legacySecretsURL.path))
  #expect(try vaultStorage.getSecret(forKey: "vk_legacy") == "legacy_secret_4321")

  let rawToken = "ghp_SuperSecretTokenValue9876"
  store.addVaultSecret(name: "Test Token", kind: .token, scope: "readonly", rawSecret: rawToken)

  let added = try #require(store.vault.first(where: { $0.name == "Test Token" }))
  #expect(!added.masked.contains(rawToken))
  #expect(added.masked.hasSuffix("9876"))

  let vaultURL = root.appendingPathComponent("vault.json")
  let vaultText = try String(contentsOf: vaultURL, encoding: .utf8)
  #expect(!vaultText.contains(rawToken))

  let metaMode = (try fm.attributesOfItem(atPath: vaultURL.path)[.posixPermissions] as? NSNumber)?.intValue
  #expect(metaMode == 0o600)
  #expect(!fm.fileExists(atPath: legacySecretsURL.path))
  #expect(store.rawVaultSecret(for: added.id) == rawToken)

  store.deleteVaultSecret(added.id)
  #expect(!store.vault.contains(where: { $0.id == added.id }))
  #expect(store.rawVaultSecret(for: added.id) == nil)

  // Skill markdown save & ephemeral AgentSpec promotion write to disk
  let skill = try #require(store.skills.first)
  store.saveSkillMarkdown(skill.id, markdown: "# Updated Skill\n")
  let skillOnDisk = try String(contentsOf: root.appendingPathComponent("skills").appendingPathComponent(skill.fileName), encoding: .utf8)
  #expect(skillOnDisk == "# Updated Skill\n")

  store.promoteSpec("spec_eph_race")
  #expect(store.specs.first(where: { $0.id == "spec_eph_race" })?.kind == .configured)
  #expect(fm.fileExists(atPath: root.appendingPathComponent("agents/spec_eph_race.md").path))
}

@MainActor
@Test func draggedEpisodeParsingRequestDispatchAndLinkedSessionsOrdering() throws {
  let root = try makeTempSuperDir()
  defer { try? FileManager.default.removeItem(at: root) }

  #expect(SuperAgentStore.parseDraggedEpisodeId("pachat-episode:ep_abc123") == "ep_abc123")
  #expect(SuperAgentStore.parseDraggedEpisodeId("  pachat-episode:ep_42 \n") == "ep_42")
  #expect(SuperAgentStore.parseDraggedEpisodeId("pachat-episode:   ") == nil)
  #expect(SuperAgentStore.parseDraggedEpisodeId("other-payload") == nil)

  let store = SuperAgentStore(rootDirectory: root, autoProbe: false, demoMode: true)
  // Offline or login_required runtime must be rejected cleanly
  store.requestDispatch(runtimeId: "bj02:opencode", episodeId: "ep_1")
  #expect(store.pendingDispatch == nil)
  store.requestDispatch(runtimeId: "bj02:claude", episodeId: "ep_1")
  #expect(store.pendingDispatch == nil)

  // Online runtime opens pendingDispatch
  store.requestDispatch(runtimeId: "local:codex", episodeId: "ep_1")
  #expect(store.pendingDispatch == PendingEpisodeDispatch(runtimeId: "local:codex", episodeId: "ep_1"))

  // Linked sessions query returns exact episodeId bindings with blocked first
  let s1 = try #require(store.createSession(runtimeId: "local:codex", cwd: "/tmp", prompt: "first check", episodeId: "ep_linked", episodeTitle: "发布 A · 灰度"))
  let s2 = try #require(store.createSession(runtimeId: "local:claude", cwd: "/tmp", prompt: "second check", episodeId: "ep_linked", episodeTitle: "发布 A · 灰度"))
  if let i1 = store.sessions.firstIndex(where: { $0.id == s1.id }) { store.sessions[i1].status = .done }
  if let i2 = store.sessions.firstIndex(where: { $0.id == s2.id }) { store.sessions[i2].status = .blocked }
  let linked = store.sessions(forEpisodeId: "ep_linked", episodeTitle: "发布 A · 灰度")
  #expect(linked.count == 2)
  #expect(linked[0].id == s2.id)
  #expect(linked[1].id == s1.id)

  // Seeded router session fallback matches MR!17 title before Core id attachment
  let mrLinked = store.sessions(forEpisodeId: "ep_unseen_mr", episodeTitle: "研发项目 · demo/work!17")
  #expect(mrLinked.contains(where: { $0.id == "sess_mr17_bj02" }))
}

private final class MockSuperAgentCoreProtocol: URLProtocol, @unchecked Sendable {
  struct RecordedCall {
    let method: String
    let path: String
    let headers: [String: String]
    let bodyJSON: [String: Any]?
  }

  private static let lock = NSLock()
  private static var callsByPort: [Int: [RecordedCall]] = [:]
  private static var handlers: [Int: (String, String, [String: Any]?) -> (Int, Any)] = [:]

  static func install(port: Int, handler: @escaping (String, String, [String: Any]?) -> (Int, Any)) {
    lock.withLock {
      callsByPort[port] = []
      handlers[port] = handler
    }
  }

  static func calls(port: Int) -> [RecordedCall] {
    lock.withLock { callsByPort[port] ?? [] }
  }

  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func stopLoading() {}

  override func startLoading() {
    guard let url = request.url, let port = url.port else {
      client?.urlProtocol(self, didFailWithError: URLError(.badURL))
      return
    }
    var rawBody = request.httpBody ?? Data()
    if rawBody.isEmpty, let stream = request.httpBodyStream {
      stream.open()
      defer { stream.close() }
      var buf = [UInt8](repeating: 0, count: 4096)
      while true {
        let n = stream.read(&buf, maxLength: buf.count)
        if n <= 0 { break }
        rawBody.append(contentsOf: buf.prefix(n))
      }
    }
    let json = (try? JSONSerialization.jsonObject(with: rawBody)) as? [String: Any]
    let method = request.httpMethod ?? "GET"
    let headers = request.allHTTPHeaderFields ?? [:]
    Self.lock.withLock {
      Self.callsByPort[port, default: []].append(
        RecordedCall(method: method, path: url.path, headers: headers, bodyJSON: json)
      )
    }

    let handler = Self.lock.withLock { Self.handlers[port] }
    let (status, payload) = handler?(method, url.path, json) ?? (404, ["error": "not found"])
    let data = (try? JSONSerialization.data(withJSONObject: payload)) ?? Data("{}".utf8)
    let resp = HTTPURLResponse(
      url: url,
      statusCode: status,
      httpVersion: "HTTP/1.1",
      headerFields: ["Content-Type": "application/json"]
    )!
    client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: data)
    client?.urlProtocolDidFinishLoading(self)
  }
}

@MainActor
@Test func executionStateHostsRuntimesSessionsPermissionsSpecsAndAuditSurviveRestart() throws {
  let root = try makeTempSuperDir()
  defer { try? FileManager.default.removeItem(at: root) }

  let vaultStorage = InMemoryVaultStorage()
  let store1 = SuperAgentStore(rootDirectory: root, autoProbe: false, vaultStorage: vaultStorage, demoMode: true)
  let rawSecret = "secret_token_never_on_disk_7777"
  store1.addVaultSecret(name: "Synthetic Vault Key", kind: .token, scope: "loopback", rawSecret: rawSecret)

  store1.addHostOrRuntime(
    hostId: "sh99",
    hostLabel: "devbox-sh-99",
    sshTarget: "owner@devbox-sh-99",
    preset: .codex,
    name: "Remote Codex 99"
  )
  store1.toggleRuntimeAuth("local:opencode", auth: .loginRequired)
  let createdSession = try #require(store1.createSession(
    runtimeId: "local:claude",
    cwd: "/tmp/synthetic-repo",
    prompt: "audit synthetic module",
    sandbox: .readOnly,
    episodeId: "ep_synth_1",
    episodeTitle: "Synthetic Episode",
    knowledgeSnapshot: [KnowledgeSnapshotRef(id: "sla", rev: 1, hours: 24)],
    contextRev: 2,
    origin: .userDock
  ))
  store1.addDiffComment(sessionId: createdSession.id, lineId: "line_1", text: "Check nil guard")
  #expect(store1.resolvePermission(permissionId: "perm_mr17_race", decision: .once))
  store1.appendAudit("Synthetic persistence checkpoint")

  // Re-instantiate SuperAgentStore against the exact same supportDir
  let store2 = SuperAgentStore(rootDirectory: root, autoProbe: false, vaultStorage: vaultStorage, demoMode: true)

  let host99 = try #require(store2.hosts.first(where: { $0.id == "sh99" }))
  #expect(host99.sshTarget == "owner@devbox-sh-99")
  let rt99 = try #require(store2.runtimes.first(where: { $0.id == "sh99:codex" }))
  #expect(rt99.name == "Remote Codex 99")
  let opencodeRt = try #require(store2.runtimes.first(where: { $0.id == "local:opencode" }))
  #expect(opencodeRt.auth == .loginRequired)

  let reloadedSess = try #require(store2.sessions.first(where: { $0.id == createdSession.id }))
  #expect(reloadedSess.cwd == "/tmp/synthetic-repo")
  let comment = try #require(reloadedSess.diffComments.first(where: { $0.lineId == "line_1" }))
  #expect(comment.text == "Check nil guard")

  let reloadedPerm = try #require(store2.permissions.first(where: { $0.id == "perm_mr17_race" }))
  #expect(reloadedPerm.decision == .once)
  #expect(reloadedPerm.downstreamSent == "allow_once")
  let auditHit = store2.hubAuditLog.contains(where: { $0.text == "Synthetic persistence checkpoint" })
  #expect(auditHit)

  // Ensure default agents/*.md exist and Vault raw secret is NEVER in any plaintext JSON on disk
  #expect(FileManager.default.fileExists(atPath: root.appendingPathComponent("agents/spec_mr_rev.md").path))
  let jsonFiles = ["hosts.json", "runtimes.json", "sessions.json", "permissions.json", "specs.json", "audit-log.json", "vault.json"]
  for file in jsonFiles {
    let url = root.appendingPathComponent(file)
    #expect(FileManager.default.fileExists(atPath: url.path))
    let contents = try String(contentsOf: url, encoding: .utf8)
    #expect(!contents.contains(rawSecret))
  }
  #expect(store2.rawVaultSecret(for: try #require(store2.vault.first?.id)) == rawSecret)
}

@MainActor
@Test func createSpecAndSaveSpecValidateAndPersistAcrossRestarts() throws {
  let root = try makeTempSuperDir()
  defer { try? FileManager.default.removeItem(at: root) }

  let store1 = SuperAgentStore(rootDirectory: root, autoProbe: false, demoMode: true)

  // Validation rejects empty id, empty name, empty role, and duplicate id
  #expect(!store1.createSpec(SuperAgentSpec(id: "   ", name: "valid", role: "reviewer")))
  #expect(!store1.createSpec(SuperAgentSpec(id: "spec_invalid_name", name: "   ", role: "reviewer")))
  #expect(!store1.createSpec(SuperAgentSpec(id: "spec_invalid_role", name: "valid", role: "   ")))
  #expect(!store1.createSpec(SuperAgentSpec(id: "spec_mr_rev", name: "dup", role: "reviewer")))

  let custom = SuperAgentSpec(
    id: "spec_custom_synth",
    name: "synth-reviewer",
    kind: .configured,
    summary: "Synthetic reviewer summary",
    defaultRuntimeId: "local:codex",
    iconAsset: "codex",
    enforcement: .hard,
    role: "security-reviewer",
    model: "aiden/model-v1",
    sandbox: .readOnly,
    systemPrompt: "Always check taint bounds and read-only constraints.",
    tools: ["search_events", "get_thread"]
  )
  #expect(store1.createSpec(custom))
  #expect(!store1.createSpec(custom)) // Duplicate id rejected on createSpec

  var updated = custom
  updated.model = "aiden/model-v2"
  updated.sandbox = .workspaceWrite
  updated.systemPrompt = "Updated system prompt for synth-reviewer."
  #expect(store1.saveSpec(updated))

  let agentMD = try String(contentsOf: root.appendingPathComponent("agents/spec_custom_synth.md"), encoding: .utf8)
  #expect(agentMD.contains("synth-reviewer"))
  #expect(agentMD.contains("aiden/model-v2"))
  #expect(agentMD.contains("Updated system prompt for synth-reviewer."))

  let store2 = SuperAgentStore(rootDirectory: root, autoProbe: false, demoMode: true)
  let reloaded = try #require(store2.specs.first(where: { $0.id == "spec_custom_synth" }))
  #expect(reloaded.role == "security-reviewer")
  #expect(reloaded.model == "aiden/model-v2")
  #expect(reloaded.sandbox == .workspaceWrite)
  #expect(reloaded.systemPrompt == "Updated system prompt for synth-reviewer.")
  #expect(reloaded.tools == ["search_events", "get_thread"])
}

@MainActor
@Test func harnessAndMemoryControlsCallCoreLoopbackEndpointsWithoutPopupsOrBareProcess() async throws {
  let root = try makeTempSuperDir()
  defer { try? FileManager.default.removeItem(at: root) }

  let port = 29411
  MockSuperAgentCoreProtocol.install(port: port) { method, path, body in
    if method == "GET" && path == "/api/harness/runs" {
      return (200, [
        "runs": [[
          "runId": "run_synth_1",
          "owner": "owner",
          "title": "Synthetic Review Run",
          "goal": "Audit patch",
          "state": "running",
          "outboxFrozen": false,
          "createdAt": 1700000000000,
          "updatedAt": 1700000001000,
        ]],
        "sessions": [[
          "sessionId": "hs_synth_1",
          "runId": "run_synth_1",
          "runtimeId": "local:claude",
          "model": "aiden/base-model",
          "role": "coordinator",
          "state": "running",
          "createdAt": 1700000000000,
          "updatedAt": 1700000001000,
        ]],
        "boardMessages": [[
          "msgId": "bm_1",
          "runId": "run_synth_1",
          "fromSessionId": "hs_synth_1",
          "topic": "status",
          "body": "Initialized board",
          "trustTag": "owner_verified",
          "taintTags": [],
          "createdAt": 1700000001000,
        ]],
        "tasks": [[
          "taskId": "task_1",
          "runId": "run_synth_1",
          "title": "Verify sandbox bounds",
          "status": "open",
          "version": 1,
          "createdAt": 1700000000000,
          "updatedAt": 1700000001000,
        ]],
      ])
    }
    if method == "POST" && path == "/api/harness/specs" {
      return (200, [
        "spec": [
          "specId": body?["spec_id"] as? String ?? "spec_mr_rev",
          "name": body?["name"] as? String ?? "mr-reviewer",
          "role": body?["role"] as? String ?? "reviewer",
          "runtimeId": body?["runtime_id"] as? String ?? "local:codex",
          "model": body?["model"] as? String ?? "",
          "sandboxTier": body?["sandbox_tier"] as? String ?? "seatbelt_ro",
          "maxSensitivity": body?["max_sensitivity"] as? String ?? "normal",
          "systemPrompt": body?["system_prompt"] as? String ?? "",
          "tools": body?["tools"] as? [String] ?? [],
        ],
      ])
    }
    if method == "POST" && path == "/api/harness/runs/run_synth_1/agents" {
      return (201, [
        "session": [
          "sessionId": "hs_synth_2",
          "runId": "run_synth_1",
          "agentSpecId": body?["specId"] as? String ?? "spec_mr_rev",
          "runtimeId": body?["runtimeId"] as? String ?? "local:codex",
          "model": body?["model"] as? String ?? "aiden/reviewer",
          "role": "reviewer",
          "state": "running",
          "createdAt": 1700000002000,
          "updatedAt": 1700000002000,
        ],
      ])
    }
    if method == "POST" && path == "/api/harness/sessions/hs_synth_2/steer" {
      return (200, [
        "session": [
          "sessionId": "hs_synth_2",
          "runId": "run_synth_1",
          "runtimeId": "local:codex",
          "model": "aiden/reviewer",
          "role": "reviewer",
          "state": "waiting",
          "createdAt": 1700000002000,
          "updatedAt": 1700000003000,
        ],
      ])
    }
    if method == "POST" && path == "/api/harness/sessions/hs_synth_2/model" {
      return (200, [
        "session": [
          "sessionId": "hs_synth_2",
          "runId": "run_synth_1",
          "runtimeId": "local:codex",
          "model": body?["model"] as? String ?? "aiden/model-v2",
          "role": "reviewer",
          "state": "running",
          "createdAt": 1700000002000,
          "updatedAt": 1700000004000,
        ],
      ])
    }
    if method == "POST" && path == "/api/harness/runs/run_synth_1/stop" {
      return (200, [
        "run": [
          "runId": "run_synth_1",
          "owner": "owner",
          "title": "Synthetic Review Run",
          "state": "stopped",
          "outboxFrozen": true,
          "stoppedAt": 1700000005000,
        ],
      ])
    }
    if method == "POST" && path == "/api/memory/pause" {
      return (200, ["paused": body?["paused"] as? Bool ?? true])
    }
    if method == "POST" && path == "/api/memory/dream" {
      return (200, [
        "dreamRun": [
          "dreamId": "dream_synth_1",
          "triggerKind": body?["trigger_kind"] as? String ?? "manual",
          "status": "committed",
          "pagesUpdated": 3,
          "diffSummary": "+3 pages consolidated",
          "filesChanged": ["work-brain/notes.md"],
          "createdAt": 1700000006000,
        ],
      ])
    }
    if method == "GET" && path == "/api/memory/status" {
      return (200, [
        "paused": true,
        "dreamRuns": [[
          "dreamId": "dream_synth_1",
          "triggerKind": "manual",
          "status": "committed",
          "pagesUpdated": 3,
          "diffSummary": "+3 pages consolidated",
          "filesChanged": ["work-brain/notes.md"],
          "createdAt": 1700000006000,
        ]],
      ])
    }
    if method == "GET" && path == "/api/memory/dream/dream_synth_1/diff" {
      return (200, ["diff": "--- a/notes.md\n+++ b/notes.md\n+Consolidated truth"])
    }
    if method == "POST" && path == "/api/memory/dream/dream_synth_1/revert" {
      return (200, [
        "dreamRun": [
          "dreamId": "dream_synth_1",
          "triggerKind": "manual",
          "status": "manual_reverted",
          "pagesUpdated": 3,
          "diffSummary": "+3 pages consolidated",
          "filesChanged": ["work-brain/notes.md"],
          "revertedAt": 1700000007000,
        ],
      ])
    }
    return (404, ["error": "unexpected \(method) \(path)"])
  }

  let cfg = URLSessionConfiguration.ephemeral
  cfg.protocolClasses = [MockSuperAgentCoreProtocol.self]
  let store = SuperAgentStore(
    rootDirectory: root,
    autoProbe: false,
    vaultStorage: InMemoryVaultStorage(),
    coreBaseURL: URL(string: "http://127.0.0.1:\(port)")!,
    bearerToken: "synthetic-bearer-token",
    urlSessionConfiguration: cfg,
    demoMode: true
  )

  // Non-loopback URLs are rejected fail-closed
  #expect(SuperAgentStore.validatedLoopbackURL(URL(string: "https://example.com:8766")) == nil)

  await store.refreshHarnessState()
  #expect(store.harnessRuns.count == 1)
  #expect(store.harnessRuns[0].runId == "run_synth_1")
  #expect(store.harnessSessions.count == 1)
  #expect(store.harnessBoardMessages.count == 1)
  #expect(store.harnessTasks.count == 1)

  let addedOk = await store.addAgentToBoard(
    runId: "run_synth_1",
    specId: "spec_mr_rev",
    runtimeId: "local:codex",
    model: "aiden/reviewer",
    prompt: "Verify retry bounds"
  )
  #expect(addedOk)
  let addedSession = try #require(store.harnessSessions.first(where: { $0.sessionId == "hs_synth_2" }))
  #expect(addedSession.agentSpecId == "spec_mr_rev")

  let steerOk = await store.steerSession(sessionId: "hs_synth_2", message: "focus on retry bounds", action: "steer")
  #expect(steerOk)
  let steeredSession = try #require(store.harnessSessions.first(where: { $0.sessionId == "hs_synth_2" }))
  #expect(steeredSession.state == .waiting)

  let interruptOk = await store.steerSession(sessionId: "hs_synth_2", message: "Interrupt requested from UI", action: "interrupt")
  #expect(interruptOk)

  let modelOk = await store.switchSessionModel(sessionId: "hs_synth_2", model: "aiden/model-v2")
  #expect(modelOk)
  let modelSession = try #require(store.harnessSessions.first(where: { $0.sessionId == "hs_synth_2" }))
  #expect(modelSession.model == "aiden/model-v2")

  let stopOk = await store.stopHarnessRun(runId: "run_synth_1")
  #expect(stopOk)
  #expect(store.harnessRuns.first?.state == .stopped)
  #expect(store.harnessRuns.first?.outboxFrozen == true)
  let allStopped = store.harnessSessions.allSatisfy { $0.state == .stopped }
  #expect(allStopped)

  let pauseOk = await store.setPauseMemory(true, reason: "focus_window")
  #expect(pauseOk)
  #expect(store.profile.pauseMemory == true)
  let reloadedPaused = SuperAgentStore(rootDirectory: root, autoProbe: false, demoMode: true)
  #expect(reloadedPaused.profile.pauseMemory == true)

  let dreamOk = await store.organizeMemoryNow()
  #expect(dreamOk)
  #expect(store.dreamRuns.first?.dreamId == "dream_synth_1")
  let briefText = store.latestDreamBrief?.summaryText ?? ""
  #expect(briefText.contains("昨晚自动更新了 3 页"))

  let diffText = await store.fetchDreamDiff(dreamId: "dream_synth_1")
  #expect(diffText?.contains("+Consolidated truth") == true)

  let revertOk = await store.revertDreamRun(dreamId: "dream_synth_1")
  #expect(revertOk)
  #expect(store.dreamRuns.first?.status == "manual_reverted")

  // Verify exact HTTP payloads and ordering sent to Core
  let calls = MockSuperAgentCoreProtocol.calls(port: port)
  let specIdx = try #require(calls.firstIndex { $0.method == "POST" && $0.path == "/api/harness/specs" })
  let addIdx = try #require(calls.firstIndex { $0.method == "POST" && $0.path == "/api/harness/runs/run_synth_1/agents" })
  #expect(specIdx < addIdx)
  let specBody = try #require(calls[specIdx].bodyJSON)
  #expect((specBody["spec_id"] as? String) == "spec_mr_rev")
  #expect((specBody["sandbox_tier"] as? String) == "seatbelt_ro")
  #expect((specBody["max_sensitivity"] as? String) == "l4")

  let addCall = calls[addIdx]
  #expect((addCall.bodyJSON?["source"] as? String) == "owner_ui")
  #expect((addCall.bodyJSON?["specId"] as? String) == "spec_mr_rev")
  #expect((addCall.bodyJSON?["runtimeId"] as? String) == "local:codex")
  #expect(addCall.headers["X-AIU-Token"] == "synthetic-bearer-token")

  let steerCalls = calls.filter { $0.method == "POST" && $0.path == "/api/harness/sessions/hs_synth_2/steer" }
  #expect(steerCalls.count == 2)
  #expect((steerCalls[0].bodyJSON?["action"] as? String) == "steer")
  #expect((steerCalls[0].bodyJSON?["message"] as? String) == "focus on retry bounds")
  #expect((steerCalls[1].bodyJSON?["action"] as? String) == "interrupt")
  #expect((steerCalls[1].bodyJSON?["message"] as? String) == "Interrupt requested from UI")

  let modelCall = try #require(calls.first { $0.method == "POST" && $0.path == "/api/harness/sessions/hs_synth_2/model" })
  #expect((modelCall.bodyJSON?["model"] as? String) == "aiden/model-v2")

  let pauseCall = try #require(calls.first { $0.method == "POST" && $0.path == "/api/memory/pause" })
  #expect((pauseCall.bodyJSON?["paused"] as? Bool) == true)
  #expect((pauseCall.bodyJSON?["reason"] as? String) == "focus_window")

  let dreamCall = try #require(calls.first { $0.method == "POST" && $0.path == "/api/memory/dream" })
  #expect((dreamCall.bodyJSON?["trigger_kind"] as? String) == "manual")

  #expect(calls.contains { $0.method == "POST" && $0.path == "/api/memory/dream/dream_synth_1/revert" })
  #expect(calls.contains { $0.method == "GET" && $0.path == "/api/memory/dream/dream_synth_1/diff" })

  // Verify bare unsandboxed Process() execution remains disabled fail-closed even in .workspaceWrite liveMode
  let rtIdx = try #require(store.runtimes.firstIndex(where: { $0.id == "local:claude" }))
  store.runtimes[rtIdx].detectedOnDisk = true
  store.runtimes[rtIdx].binaryPath = "/bin/echo"
  let liveSess = try #require(store.createSession(
    runtimeId: "local:claude",
    cwd: root.path,
    prompt: "must not spawn bare process",
    sandbox: .workspaceWrite,
    liveMode: true
  ))
  #expect(liveSess.turns[0].status == "interrupted")
  #expect(liveSess.turns[0].response?.contains("fail-closed") == true)
  #expect(liveSess.turns[0].response?.contains("Process()") == true)
}

@MainActor
@Test func createSpecAndSaveSpecSyncToCoreSpecsEndpoint() async throws {
  let root = try makeTempSuperDir()
  defer { try? FileManager.default.removeItem(at: root) }

  let port = 29412
  MockSuperAgentCoreProtocol.install(port: port) { method, path, body in
    if (method == "POST" && path == "/api/harness/specs") || (method == "PATCH" && path == "/api/harness/specs/spec_sync_1") {
      return (200, [
        "spec": [
          "specId": body?["spec_id"] as? String ?? "",
          "name": body?["name"] as? String ?? "",
          "role": body?["role"] as? String ?? "",
          "runtimeId": body?["runtime_id"] as? String ?? "",
          "model": body?["model"] as? String ?? "",
          "sandboxTier": body?["sandbox_tier"] as? String ?? "seatbelt_ro",
          "maxSensitivity": body?["max_sensitivity"] as? String ?? "l4",
          "systemPrompt": body?["system_prompt"] as? String ?? "",
          "tools": body?["tools"] as? [String] ?? [],
        ],
      ])
    }
    if method == "GET" && path == "/api/harness/specs" {
      return (200, ["specs": []])
    }
    return (404, ["error": "unexpected \(method) \(path)"])
  }

  let cfg = URLSessionConfiguration.ephemeral
  cfg.protocolClasses = [MockSuperAgentCoreProtocol.self]
  let store = SuperAgentStore(
    rootDirectory: root,
    autoProbe: false,
    vaultStorage: InMemoryVaultStorage(),
    coreBaseURL: URL(string: "http://127.0.0.1:\(port)")!,
    bearerToken: "synthetic-spec-token",
    urlSessionConfiguration: cfg
  )

  let spec = SuperAgentSpec(
    id: "spec_sync_1",
    name: "sync-auditor",
    kind: .configured,
    summary: "Sync test spec",
    defaultRuntimeId: "local:codex",
    iconAsset: "codex",
    enforcement: .hard,
    role: "auditor",
    model: "aiden/model-v1",
    sandbox: .readOnly,
    systemPrompt: "Check invariants.",
    tools: ["search_events"]
  )
  #expect(store.createSpec(spec))

  var updated = spec
  updated.model = "aiden/model-v2"
  updated.sandbox = .workspaceWrite
  updated.systemPrompt = "Check invariants and write patch."
  #expect(store.saveSpec(updated))

  // Allow fire-and-forget sync Tasks to complete
  for _ in 0..<25 {
    let syncHits = MockSuperAgentCoreProtocol.calls(port: port).filter {
      ($0.method == "POST" && $0.path == "/api/harness/specs")
        || ($0.method == "PATCH" && $0.path == "/api/harness/specs/spec_sync_1")
    }
    if syncHits.count >= 2 { break }
    try await Task.sleep(nanoseconds: 20_000_000)
  }

  let calls = MockSuperAgentCoreProtocol.calls(port: port)
  let postCall = try #require(calls.first { $0.method == "POST" && $0.path == "/api/harness/specs" })
  let patchCall = try #require(calls.first { $0.method == "PATCH" && $0.path == "/api/harness/specs/spec_sync_1" })
  #expect((postCall.bodyJSON?["spec_id"] as? String) == "spec_sync_1")
  #expect((postCall.bodyJSON?["runtime_id"] as? String) == "local:codex")
  #expect((postCall.bodyJSON?["sandbox_tier"] as? String) == "seatbelt_ro")
  let latest = try #require(patchCall.bodyJSON)
  #expect((latest["model"] as? String) == "aiden/model-v2")
  #expect((latest["sandbox_tier"] as? String) == "seatbelt_rw")
  #expect((latest["system_prompt"] as? String) == "Check invariants and write patch.")
}
