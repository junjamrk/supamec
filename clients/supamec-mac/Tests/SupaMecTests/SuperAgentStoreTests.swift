import AppKit
import Combine
import CoreGraphics
import ImageIO
import SwiftUI
import Testing
import UniformTypeIdentifiers
@testable import SupaMecClient
import SupaMecAPI

func makeTempSuperDir() throws -> URL {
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

  let srcURL = root.appendingPathComponent("src-avatar.png")
  try writeSyntheticPNG(to: srcURL, width: 240, height: 140)
  let cropped = try SuperImageHelper.cropToSquareJPEG(sourceURL: srcURL, targetPixels: 160)

  store.memory.saveProfile(p, newOwnerImage: cropped)
  #expect(store.memory.profile.avatarKind == .file)
  #expect(store.memory.ownerAvatarImage() != nil)
  #expect(store.memory.identityMarkdown.contains("林哲"))
  #expect(!FileManager.default.fileExists(atPath: root.appendingPathComponent("Identity.md").path))
  #expect(!FileManager.default.fileExists(atPath: root.appendingPathComponent("profile.json").path))

  store.memory.resetProfileToDefault()
  #expect(store.memory.profile.name.isEmpty)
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

  #expect(store.harness.lastHarnessEventId == "1")
  #expect(store.chief.messages.count == 1)
  #expect(store.chief.messages.first?.text == "Proactive note")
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

  var valid = SuperAgentSpec(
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

  let forgotOk = await store.memory.submitMemoryInputAsync("忘掉 每周三")
  #expect(forgotOk)
  #expect(MockSuperAgentCoreProtocol.calls(port: port).contains { $0.method == "POST" && $0.path == "/api/memory/mem_core_1/undo" })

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
