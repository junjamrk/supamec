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

  let store = SuperAgentStore(rootDirectory: root, autoProbe: false)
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

  let store = SuperAgentStore(rootDirectory: root, autoProbe: false)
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

  let reloaded = SuperAgentStore(rootDirectory: root, autoProbe: false)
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

  let store = SuperAgentStore(rootDirectory: root, autoProbe: false)
  let blocked = store.setConnectorLevel("conn_approval", level: .interact)
  #expect(!blocked)
  #expect(store.connectors.first(where: { $0.id == "conn_approval" })?.level == .read)

  #expect(store.setConnectorLevel("conn_calendar", level: .read))
  #expect(store.connectors.first(where: { $0.id == "conn_calendar" })?.level == .read)
  #expect(store.setConnectorLevel("conn_calendar", level: .interact))
  #expect(store.connectors.first(where: { $0.id == "conn_calendar" })?.level == .interact)

  let reloaded = SuperAgentStore(rootDirectory: root, autoProbe: false)
  #expect(reloaded.connectors.first(where: { $0.id == "conn_calendar" })?.level == .interact)
}

@MainActor
@Test func opusExecutionInvariantsUnattachedSnapshotDownstreamAllowOnceEphemeralAndStale() throws {
  let root = try makeTempSuperDir()
  defer { try? FileManager.default.removeItem(at: root) }

  let store = SuperAgentStore(rootDirectory: root, autoProbe: false)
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

  let store = SuperAgentStore(rootDirectory: root, autoProbe: false)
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
  let store = SuperAgentStore(rootDirectory: root, autoProbe: false, vaultStorage: vaultStorage)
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
