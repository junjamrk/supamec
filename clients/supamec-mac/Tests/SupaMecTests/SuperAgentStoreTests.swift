import AppKit
import CoreGraphics
import ImageIO
import SwiftUI
import Testing
import UniformTypeIdentifiers
@testable import SupaMecClient
import SupaMecAPI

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
@Test func pureApiDomainStoresStartCleanWithZeroDiskWrites() throws {
  let root = try makeTempSuperDir()
  defer { try? FileManager.default.removeItem(at: root) }

  let store = SuperAgentStore(
    rootDirectory: root,
    autoProbe: false,
    vaultStorage: InMemoryVaultStorage(),
    demoMode: false
  )

  let fm = FileManager.default
  for forbidden in [
    "Identity.md", "Soul.md", "Memory.md", "profile.json",
    "vault.json", "sessions.json", "specs.json", "hosts.json",
    "runtimes.json", "permissions.json", "connectors.json", "routines.json",
    "pages.json", "audit-log.json", "memory-sentences.json"
  ] {
    #expect(!fm.fileExists(atPath: root.appendingPathComponent(forbidden).path))
  }
  #expect(store.harness.hosts.count == 1)
  #expect(store.harness.harnessSessions.isEmpty)
  #expect(store.chief.messages.isEmpty)
  #expect(store.policy.vault.isEmpty)
}

@MainActor
@Test func saveProfileUpdatesInMemoryIdentityAndResetsCleanly() throws {
  let root = try makeTempSuperDir()
  defer { try? FileManager.default.removeItem(at: root) }

  let store = SuperAgentStore(rootDirectory: root, autoProbe: false, vaultStorage: InMemoryVaultStorage(), demoMode: true)
  var p = store.memory.profile
  p.name = "林哲"
  p.assistantName = "Orion"
  p.rhythm = "10:00 - 19:00"

  let img = NSImage(size: NSSize(width: 240, height: 140))
  img.lockFocus()
  NSColor.systemPurple.setFill()
  NSRect(x: 0, y: 0, width: 240, height: 140).fill()
  img.unlockFocus()
  let tiff = try #require(img.tiffRepresentation)
  let rep = try #require(NSBitmapImageRep(data: tiff))
  let jpeg = try #require(rep.representation(using: .jpeg, properties: [.compressionFactor: 0.9]))
  let srcURL = root.appendingPathComponent("src-avatar.jpg")
  try jpeg.write(to: srcURL)
  let cropped = try SuperImageHelper.cropToSquareJPEG(sourceURL: srcURL, targetPixels: 160)

  store.memory.saveProfile(p, newOwnerImage: cropped)
  #expect(store.memory.profile.avatarKind == .file)
  #expect(store.memory.ownerAvatarImage() != nil)
  #expect(store.memory.identityMarkdown.contains("林哲"))
  #expect(!FileManager.default.fileExists(atPath: root.appendingPathComponent("Identity.md").path))
  #expect(!FileManager.default.fileExists(atPath: root.appendingPathComponent("profile.json").path))

  store.memory.resetProfileToDefault()
  #expect(store.memory.profile.name == "我")
  #expect(store.memory.ownerAvatarImage() == nil)
}

@MainActor
@Test func connectorThreeTierEnforcesApprovalReadOnlyGuardrail() throws {
  let root = try makeTempSuperDir()
  defer { try? FileManager.default.removeItem(at: root) }

  let store = SuperAgentStore(rootDirectory: root, autoProbe: false, vaultStorage: InMemoryVaultStorage(), demoMode: true)
  store.policy.connectors = [
    SuperConnector(
      id: "conn_approval",
      name: "审批系统",
      category: "审批",
      desc: "红线锁定只读",
      level: .read,
      maxLevel: .read,
      lockReason: "审批红线永久禁止代点",
      statusText: "只读",
      accountHint: "Core",
      glyph: "checkmark.seal",
      tintHex: "9a5b13"
    ),
    SuperConnector(
      id: "conn_chat",
      name: "飞书",
      category: "IM",
      desc: "可拟稿",
      level: .read,
      maxLevel: .interact,
      lockReason: nil,
      statusText: "只读",
      accountHint: "Core",
      glyph: "bubble.left",
      tintHex: "17634e"
    ),
  ]

  let blocked = store.policy.setConnectorLevel("conn_approval", level: .interact)
  #expect(!blocked)
  #expect(store.policy.connectors.first(where: { $0.id == "conn_approval" })?.level == .read)

  let ok = store.policy.setConnectorLevel("conn_chat", level: .interact)
  #expect(ok)
  #expect(store.policy.connectors.first(where: { $0.id == "conn_chat" })?.level == .interact)
}

@MainActor
@Test func harnessSessionAndApprovalLifecycleInvariants() async throws {
  let root = try makeTempSuperDir()
  defer { try? FileManager.default.removeItem(at: root) }

  let store = SuperAgentStore(rootDirectory: root, autoProbe: false, vaultStorage: InMemoryVaultStorage(), demoMode: true)
  let ephSpec = SuperAgentSpec(
    id: "spec_eph_1",
    name: "临时核查",
    kind: .ephemeral,
    summary: "只读",
    defaultRuntimeId: "local:claude",
    iconAsset: "claude",
    enforcement: .hard,
    role: "auditor",
    model: "claude-sonnet",
    sandbox: .readOnly,
    systemPrompt: "Check read-only."
  )
  #expect(store.harness.createSpec(ephSpec))
  store.harness.promoteSpec("spec_eph_1")
  let promoted = try #require(store.harness.specs.first(where: { $0.id == "spec_eph_1" }))
  #expect(promoted.kind == .configured)
  #expect(promoted.sandbox == .workspaceWrite)

  await store.harness.handleHarnessSSEEvent(
    eventName: "approval.required",
    eventId: "ev_1",
    dataString: #"{"runId":"run_a","sessionId":"hs_a","payload":{"approvalId":"appr_1","toolName":"shell","reason":"needs owner"}}"#,
    runId: "run_a"
  )
  #expect(store.harness.pendingApprovals.count == 1)
  await store.harness.handleHarnessSSEEvent(
    eventName: "approval.resolved",
    eventId: "ev_2",
    dataString: #"{"runId":"run_a","sessionId":"hs_a","payload":{"approvalId":"appr_1","toolName":"shell","decision":"approve_once"}}"#,
    runId: "run_a"
  )
  #expect(store.harness.pendingApprovals.isEmpty)
}

@MainActor
@Test func conversationalMemoryRememberForgetAndUndoSyncsInMemoryMarkdown() throws {
  let root = try makeTempSuperDir()
  defer { try? FileManager.default.removeItem(at: root) }

  let store = SuperAgentStore(rootDirectory: root, autoProbe: false, vaultStorage: InMemoryVaultStorage(), demoMode: true)
  store.memory.submitMemoryInput("记住 我周五下午四点后不排长会")
  let added = try #require(store.memory.memorySentences.first)
  #expect(added.text.contains("周五下午四点后"))
  #expect(store.memory.memoryMarkdown.contains("周五下午四点后"))

  store.memory.deleteMemorySentence(added.id)
  #expect(!store.memory.memoryMarkdown.contains("周五下午四点后"))
  #expect(store.memory.pendingMemoryUndo != nil)

  store.memory.undoDeleteMemory()
  #expect(store.memory.memoryMarkdown.contains("周五下午四点后"))
  #expect(!FileManager.default.fileExists(atPath: root.appendingPathComponent("Memory.md").path))
}

@MainActor
@Test func vaultMasksPlaintextInMemoryKeychainAndSpecValidation() throws {
  let root = try makeTempSuperDir()
  defer { try? FileManager.default.removeItem(at: root) }

  let store = SuperAgentStore(rootDirectory: root, autoProbe: false, vaultStorage: InMemoryVaultStorage(), demoMode: true)
  let raw = "tok_live_SuperSecretValue_9876"
  store.policy.addVaultSecret(name: "Test Token", kind: .token, scope: "test", rawSecret: raw)
  let added = try #require(store.policy.vault.first(where: { $0.name == "Test Token" }))
  #expect(added.masked.hasSuffix("9876"))
  #expect(!added.masked.contains(raw))
  #expect(store.policy.rawVaultSecret(for: added.id) == raw)
  #expect(!FileManager.default.fileExists(atPath: root.appendingPathComponent("vault.json").path))

  store.memory.createSkill(command: "smoke-check", name: "冒烟核查", summary: "运行测试并汇报")
  #expect(store.memory.skills.contains { $0.command == "/smoke-check" })

  let spec = SuperAgentSpec(
    id: "spec_unit_test",
    name: "单元测试员",
    kind: .configured,
    summary: "只读核验",
    defaultRuntimeId: "local:codex",
    iconAsset: "codex",
    enforcement: .hard,
    role: "tester",
    model: "gpt-5",
    sandbox: .readOnly,
    systemPrompt: "Run tests."
  )
  #expect(store.harness.createSpec(spec))
  #expect(!FileManager.default.fileExists(atPath: root.appendingPathComponent("specs.json").path))
}

@MainActor
@Test func draggedEpisodeParsingRequestDispatchAndLinkedSessionsOrdering() throws {
  #expect(SuperAgentStore.parseDraggedEpisodeId("supamec-episode:ep_123") == "ep_123")
  #expect(SuperAgentStore.parseDraggedEpisodeId("invalid-prefix") == nil)

  let root = try makeTempSuperDir()
  defer { try? FileManager.default.removeItem(at: root) }

  let store = SuperAgentStore(rootDirectory: root, autoProbe: false, vaultStorage: InMemoryVaultStorage(), demoMode: false)
  store.requestDispatch(runtimeId: "local:codex", episodeId: "ep_linked")
  #expect(store.pendingDispatch?.runtimeId == "local:codex")
  #expect(store.pendingDispatch?.episodeId == "ep_linked")

  store.harness.harnessRuns = [
    HarnessRun(runId: "run_linked", owner: "owner", title: "Linked", goal: "g", state: .running, originStream: "episode", originRef: "ep_linked")
  ]
  store.harness.harnessSessions = [
    HarnessSession(sessionId: "hs_1", runId: "run_linked", runtimeId: "local:codex", model: "gpt-5", role: "reviewer", state: .running),
    HarnessSession(sessionId: "hs_2", runId: "run_other", runtimeId: "local:claude", model: "claude", role: "helper", state: .completed),
  ]
  let linked = store.harness.sessions(forEpisodeId: "ep_linked")
  #expect(linked.map(\.sessionId) == ["hs_1"])
}

@MainActor
@Test func domainStoreIsolationPreventsGlobalRerenderOnStreamingTokens() async throws {
  let root = try makeTempSuperDir()
  defer { try? FileManager.default.removeItem(at: root) }

  let store = SuperAgentStore(rootDirectory: root, autoProbe: false, vaultStorage: InMemoryVaultStorage(), demoMode: false)
  var coordinatorFires = 0
  let cancellable = store.objectWillChange.sink { _ in coordinatorFires += 1 }
  defer { cancellable.cancel() }

  await store.harness.handleHarnessSSEEvent(
    eventName: "session.delta",
    eventId: "1",
    dataString: #"{"runId":"r1","sessionId":"s1","payload":{"channel":"text","text":"streaming token"}}"#,
    runId: "r1"
  )
  store.chief.appendLocalSystemMessage(text: "Proactive note", ref: nil)
  store.voice.voiceCapturedChunkCount += 1

  #expect(store.harness.sessionStreamingBuffers["s1"] == "streaming token")
  #expect(store.chief.messages.count == 1)
  #expect(store.voice.voiceCapturedChunkCount == 1)
  #expect(coordinatorFires == 0)
}

@MainActor
@Test func createSpecAndSaveSpecValidateFieldsCleanly() throws {
  let root = try makeTempSuperDir()
  defer { try? FileManager.default.removeItem(at: root) }

  let store = SuperAgentStore(rootDirectory: root, autoProbe: false, vaultStorage: InMemoryVaultStorage(), demoMode: false)
  let invalid = SuperAgentSpec(
    id: "",
    name: "",
    kind: .configured,
    summary: "",
    defaultRuntimeId: "local:claude",
    iconAsset: nil,
    enforcement: .hard,
    role: "",
    model: "",
    sandbox: .readOnly,
    systemPrompt: ""
  )
  #expect(!store.harness.createSpec(invalid))

  var valid = invalid
  valid = SuperAgentSpec(
    id: "spec_valid_1",
    name: "有效审查员",
    kind: .configured,
    summary: "检查边界",
    defaultRuntimeId: "local:claude",
    iconAsset: "claude",
    enforcement: .hard,
    role: "reviewer",
    model: "claude-sonnet",
    sandbox: .readOnly,
    systemPrompt: "Review carefully."
  )
  #expect(store.harness.createSpec(valid))
  valid.model = "claude-opus"
  #expect(store.harness.saveSpec(valid))
  #expect(store.harness.specs.first?.model == "claude-opus")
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
  #expect(CoreClient.loopbackOrigin(URL(string: "https://example.com:8766")) == nil)

  await store.harness.refreshHarnessState()
  #expect(store.harness.harnessRuns.count == 1)
  #expect(store.harness.harnessRuns[0].runId == "run_synth_1")
  #expect(store.harness.harnessSessions.count == 1)
  #expect(store.harness.harnessBoardMessages.count == 1)
  #expect(store.harness.harnessTasks.count == 1)

  let addedOk = await store.harness.addAgentToBoard(
    runId: "run_synth_1",
    specId: "spec_mr_rev",
    runtimeId: "local:codex",
    model: "aiden/reviewer",
    prompt: "Verify retry bounds"
  )
  #expect(addedOk)
  let addedSession = try #require(store.harness.harnessSessions.first(where: { $0.sessionId == "hs_synth_2" }))
  #expect(addedSession.agentSpecId == "spec_mr_rev")

  let steerOk = await store.harness.steerSession(sessionId: "hs_synth_2", message: "focus on retry bounds", action: "steer")
  #expect(steerOk)
  let steeredSession = try #require(store.harness.harnessSessions.first(where: { $0.sessionId == "hs_synth_2" }))
  #expect(steeredSession.state == .waiting)

  let interruptOk = await store.harness.steerSession(sessionId: "hs_synth_2", message: "Interrupt requested from UI", action: "interrupt")
  #expect(interruptOk)

  let modelOk = await store.harness.switchSessionModel(sessionId: "hs_synth_2", model: "aiden/model-v2")
  #expect(modelOk)
  let modelSession = try #require(store.harness.harnessSessions.first(where: { $0.sessionId == "hs_synth_2" }))
  #expect(modelSession.model == "aiden/model-v2")

  let stopOk = await store.harness.stopHarnessRun(runId: "run_synth_1")
  #expect(stopOk)
  #expect(store.harness.harnessRuns.first?.state == .stopped)
  #expect(store.harness.harnessRuns.first?.outboxFrozen == true)
  let allStopped = store.harness.harnessSessions.allSatisfy { $0.state == .stopped }
  #expect(allStopped)

  let pauseOk = await store.memory.setPauseMemory(true, reason: "focus_window")
  #expect(pauseOk)
  #expect(store.memory.profile.pauseMemory == true)
  #expect(!FileManager.default.fileExists(atPath: root.appendingPathComponent("profile.json").path))
  let reloadedPaused = SuperAgentStore(
    rootDirectory: root,
    autoProbe: false,
    vaultStorage: InMemoryVaultStorage(),
    coreBaseURL: URL(string: "http://127.0.0.1:\(port)")!,
    bearerToken: "synthetic-bearer-token",
    urlSessionConfiguration: cfg,
    demoMode: false
  )
  await reloadedPaused.memory.refreshMemoryStatus()
  #expect(reloadedPaused.memory.profile.pauseMemory == true)

  let dreamOk = await store.memory.organizeMemoryNow()
  #expect(dreamOk)
  #expect(store.memory.dreamRuns.first?.dreamId == "dream_synth_1")
  let briefText = store.memory.latestDreamBrief?.summaryText ?? ""
  #expect(briefText.contains("昨晚自动更新了 3 页"))

  let diffText = await store.memory.fetchDreamDiff(dreamId: "dream_synth_1")
  #expect(diffText?.contains("+Consolidated truth") == true)

  let revertOk = await store.memory.revertDreamRun(dreamId: "dream_synth_1")
  #expect(revertOk)
  #expect(store.memory.dreamRuns.first?.status == "manual_reverted")

  // Verify exact HTTP payloads sent to Core: addAgentToBoard passes per-session runtimeId override WITHOUT mutating/syncing spec
  let calls = MockSuperAgentCoreProtocol.calls(port: port)
  #expect(!calls.contains { $0.path == "/api/harness/specs" && ($0.method == "POST" || $0.method == "PATCH") })
  #expect(store.harness.specs.first(where: { $0.id == "spec_mr_rev" })?.defaultRuntimeId == "bj02:codex")
  let addIdx = try #require(calls.firstIndex { $0.method == "POST" && $0.path == "/api/harness/runs/run_synth_1/agents" })

  let addCall = calls[addIdx]
  #expect((addCall.bodyJSON?["source"] as? String) == "owner_ui")
  #expect((addCall.bodyJSON?["specId"] as? String) == "spec_mr_rev")
  #expect((addCall.bodyJSON?["runtimeId"] as? String) == "local:codex")
  #expect(addCall.headers["X-MEC-Token"] == "synthetic-bearer-token")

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

  // Verify Core-only launch fails closed when Core is disconnected (no bare Process() spawning)
  let offlineStore = SuperAgentStore(rootDirectory: root, autoProbe: false, vaultStorage: InMemoryVaultStorage(), demoMode: false)
  let launched = await offlineStore.harness.launchRuntimeSession(runtimeId: "local:claude", prompt: "must not spawn bare process")
  #expect(launched == nil)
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
  #expect(store.harness.createSpec(spec))

  var updated = spec
  updated.model = "aiden/model-v2"
  updated.sandbox = .workspaceWrite
  updated.systemPrompt = "Check invariants and write patch."
  #expect(store.harness.saveSpec(updated))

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

@MainActor
@Test func memoryInputRoutesToCoreWhenConnectedAndUsesMemoryMdOnlyAsOfflineFallback() async throws {
  let root = try makeTempSuperDir()
  defer { try? FileManager.default.removeItem(at: root) }

  let port = 29413
  MockSuperAgentCoreProtocol.install(port: port) { method, path, body in
    if method == "POST" && path == "/api/memory" {
      return (200, [
        "record": [
          "id": "mem_core_1",
          "section": body?["section"] as? String ?? "user",
          "project": body?["project"] as? String ?? "global",
          "key": body?["key"] as? String ?? "每周三下午不排评审",
          "value": body?["value"] as? String ?? "每周三下午不排评审。",
        ],
      ])
    }
    if method == "POST" && path == "/api/memory/mem_core_1/undo" {
      return (200, ["record": ["id": "mem_core_1", "revertedAt": 1700000000000]])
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
    bearerToken: "synthetic-mem-token",
    urlSessionConfiguration: cfg,
    demoMode: false
  )

  let memoryMDURL = root.appendingPathComponent("Memory.md")
  #expect(!FileManager.default.fileExists(atPath: memoryMDURL.path))

  let ok = await store.memory.submitMemoryInputAsync("记住 每周三下午时段不排评审")
  #expect(ok)
  let memCall = try #require(MockSuperAgentCoreProtocol.calls(port: port).first { $0.method == "POST" && $0.path == "/api/memory" })
  #expect((memCall.bodyJSON?["section"] as? String) == "user")
  #expect(((memCall.bodyJSON?["value"] as? String)?.contains("每周三下午时段不排评审")) == true)
  #expect(!FileManager.default.fileExists(atPath: memoryMDURL.path))

  // Forget routes to /api/memory/:id/undo
  let forgotOk = await store.memory.submitMemoryInputAsync("忘掉 每周三")
  #expect(forgotOk)
  #expect(MockSuperAgentCoreProtocol.calls(port: port).contains { $0.method == "POST" && $0.path == "/api/memory/mem_core_1/undo" })

  // Offline mode surfaces error/temp in-memory only and NEVER writes Memory.md to disk
  let offlineStore = SuperAgentStore(
    rootDirectory: root,
    autoProbe: false,
    vaultStorage: InMemoryVaultStorage(),
    demoMode: false
  )
  let fallbackOk = await offlineStore.memory.submitMemoryInputAsync("记住 离线兜底测试条目")
  #expect(!fallbackOk)
  #expect(!FileManager.default.fileExists(atPath: memoryMDURL.path))
  #expect(offlineStore.memory.memorySentences.contains { $0.text.contains("离线兜底测试条目") })
}

@MainActor
@Test func coreAudioProcessTapHookFailsCleanlyWithDiagnosticsWhenUnavailable() async throws {
  let root = try makeTempSuperDir()
  defer { try? FileManager.default.removeItem(at: root) }

  let oldHook = CoreAudioProcessTapHook(
    osVersionProvider: { OperatingSystemVersion(majorVersion: 13, minorVersion: 5, patchVersion: 0) },
    runtimeSymbolCheck: { true }
  )
  let store = SuperAgentStore(rootDirectory: root, autoProbe: false, demoMode: false, voiceCaptureHook: oldHook)
  store.voice.setVoiceCaptureConsent(systemAudioOptIn: true)
  let started = await store.voice.startVoiceCapture()
  #expect(!started)
  #expect(!store.voice.voiceCaptureActive)
  #expect(store.voice.voiceCaptureError?.contains("14.2.0") == true)

  // Live CoreAudioProcessTapHook with impossible PID must fail cleanly (not silent no-op)
  let liveHook = CoreAudioProcessTapHook()
  if liveHook.checkAvailability().isSupported {
    do {
      try await liveHook.startCapture(configuration: ProcessTapConfiguration(targetProcessIDs: [-99999])) { _ in }
      Issue.record("Expected CoreAudioProcessTapHook to reject invalid PID without silent no-op")
    } catch let err as VoiceCaptureHookError {
      #expect(err.errorDescription?.isEmpty == false)
    }
    await liveHook.stopCapture()
  }
}
