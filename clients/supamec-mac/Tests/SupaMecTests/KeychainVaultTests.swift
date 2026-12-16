import AppKit
import Testing
@testable import SupaMecClient

private func makeVaultTestDir() throws -> URL {
  let url = FileManager.default.temporaryDirectory
    .appendingPathComponent("keychain-vault-test-\(UUID().uuidString)", isDirectory: true)
  try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
  return url
}

@Test func inMemoryVaultStorageCrudAndValidation() throws {
  let storage = InMemoryVaultStorage()
  #expect(try storage.getSecret(forKey: "missing") == nil)
  #expect(try storage.allKeys().isEmpty)

  try storage.setSecret("tok_abc_1234", forKey: "vk_1")
  try storage.setSecret("tok_def_5678", forKey: "vk_2")
  #expect(try storage.getSecret(forKey: "vk_1") == "tok_abc_1234")
  #expect(try storage.allKeys() == ["vk_1", "vk_2"])

  try storage.setSecret("tok_abc_updated", forKey: "vk_1")
  #expect(try storage.getSecret(forKey: "vk_1") == "tok_abc_updated")

  try storage.deleteSecret(forKey: "vk_1")
  #expect(try storage.getSecret(forKey: "vk_1") == nil)
  #expect(try storage.allKeys() == ["vk_2"])

  #expect(throws: VaultStoreError.invalidKey) {
    try storage.setSecret("val", forKey: "   ")
  }
  #expect(throws: VaultStoreError.emptySecret) {
    try storage.setSecret("", forKey: "vk_3")
  }
}

@MainActor
@Test func superAgentStoreMigratesLegacyPlaintextVaultAndNeverWritesPlaintextBack() throws {
  let root = try makeVaultTestDir()
  defer { try? FileManager.default.removeItem(at: root) }

  let legacyFile = root.appendingPathComponent(".vault-secrets.json")
  let legacyPayload = ["vk_old_1": "legacy_secret_value_1111", "vk_old_2": "legacy_secret_value_2222"]
  try JSONEncoder().encode(legacyPayload).write(to: legacyFile, options: .atomic)
  try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: legacyFile.path)

  let memoryStorage = InMemoryVaultStorage()
  let store = SuperAgentStore(rootDirectory: root, autoProbe: false, vaultStorage: memoryStorage)

  #expect(!FileManager.default.fileExists(atPath: legacyFile.path))
  #expect(store.rawVaultSecret(for: "vk_old_1") == "legacy_secret_value_1111")
  #expect(store.rawVaultSecret(for: "vk_old_2") == "legacy_secret_value_2222")
  #expect(store.hubAuditLog.contains { $0.text.contains(".vault-secrets.json") })

  let rawToken = "pat_NewKeychainSecret_9999"
  store.addVaultSecret(name: "New Token", kind: .token, scope: "readonly", rawSecret: rawToken)

  let added = try #require(store.vault.first(where: { $0.name == "New Token" }))
  #expect(!added.masked.contains(rawToken))
  #expect(added.masked.hasSuffix("9999"))
  #expect(added.expiresLabel.contains("Keychain"))
  #expect(store.rawVaultSecret(for: added.id) == rawToken)
  #expect(!FileManager.default.fileExists(atPath: legacyFile.path))

  let vaultJson = try String(contentsOf: root.appendingPathComponent("vault.json"), encoding: .utf8)
  #expect(!vaultJson.contains(rawToken))

  store.deleteVaultSecret(added.id)
  #expect(store.rawVaultSecret(for: added.id) == nil)
}

@MainActor
@Test func bareProcessExecutionIsDisabledFailClosedEvenInLiveMode() throws {
  let root = try makeVaultTestDir()
  defer { try? FileManager.default.removeItem(at: root) }

  let store = SuperAgentStore(rootDirectory: root, autoProbe: false, vaultStorage: InMemoryVaultStorage(), demoMode: true)
  let rtIdx = try #require(store.runtimes.firstIndex(where: { $0.id == "local:codex" }))
  store.runtimes[rtIdx].detectedOnDisk = true
  store.runtimes[rtIdx].binaryPath = "/bin/echo"

  let sess = try #require(store.createSession(
    runtimeId: "local:codex",
    cwd: root.path,
    prompt: "inspect repo",
    sandbox: .readOnly,
    liveMode: true
  ))

  let updated = try #require(store.sessions.first(where: { $0.id == sess.id }))
  #expect(updated.status == .idle)
  #expect(updated.turns.count == 1)
  #expect(updated.turns[0].status == "interrupted")
  #expect(updated.turns[0].response?.contains(".readOnly") == true)
  #expect(updated.turns[0].response?.contains("Process()") == true)
  #expect(store.hubAuditLog.contains { $0.text.contains("拦截裸 Process()") })
}
