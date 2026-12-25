import Foundation
import Testing
@testable import SupaMecClient

private func makeVaultTestDir() throws -> URL {
  let url = FileManager.default.temporaryDirectory
    .appendingPathComponent("keychain-vault-test-\(UUID().uuidString)", isDirectory: true)
  try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
  return url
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
  #expect((try memoryStorage.getSecret(forKey: "vk_old_1")) == "legacy_secret_value_1111")
  #expect((try memoryStorage.getSecret(forKey: "vk_old_2")) == "legacy_secret_value_2222")
  #expect(store.policy.hubAuditLog.contains { $0.text.contains(".vault-secrets.json") })

  let rawToken = "pat_NewKeychainSecret_9999"
  store.policy.addVaultSecret(name: "New Token", kind: .token, scope: "readonly", rawSecret: rawToken)

  let added = try #require(store.policy.vault.first(where: { $0.name == "New Token" }))
  #expect(!added.masked.contains(rawToken))
  #expect(added.masked.hasSuffix("9999"))
  #expect(added.expiresLabel.contains("Keychain"))
  #expect((try memoryStorage.getSecret(forKey: added.id)) == rawToken)
  #expect(!FileManager.default.fileExists(atPath: legacyFile.path))
  #expect(!FileManager.default.fileExists(atPath: root.appendingPathComponent("vault.json").path))

  store.policy.deleteVaultSecret(added.id)
  #expect((try memoryStorage.getSecret(forKey: added.id)) == nil)
}
