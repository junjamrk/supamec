import Foundation
import Security

public enum VaultStoreError: LocalizedError, Equatable, Sendable {
  case invalidKey
  case emptySecret
  case invalidEncoding
  case keychainStatus(OSStatus)

  public var errorDescription: String? {
    switch self {
    case .invalidKey:
      return "Vault secret key must not be empty."
    case .emptySecret:
      return "Vault secret value must not be empty."
    case .invalidEncoding:
      return "Vault secret data could not be decoded as UTF-8."
    case .keychainStatus(let status):
      if let msg = SecCopyErrorMessageString(status, nil) as String? {
        return "macOS Keychain error (\(status)): \(msg)"
      }
      return "macOS Keychain error (\(status))."
    }
  }
}

public protocol SecretVaultStorage: Sendable {
  func setSecret(_ value: String, forKey key: String) throws
  func getSecret(forKey key: String) throws -> String?
  func deleteSecret(forKey key: String) throws
  func allKeys() throws -> [String]
}

extension SecretVaultStorage {
  public func exportSecretsJSON(excluding excludedKeys: Set<String> = [KeychainVaultStorage.masterKeyAccount]) throws -> String {
    var payload: [String: String] = [:]
    for key in try allKeys() where !excludedKeys.contains(key) {
      if let value = try getSecret(forKey: key), !value.isEmpty {
        payload[key] = value
      }
    }
    let data = try JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys])
    guard let json = String(data: data, encoding: .utf8) else {
      throw VaultStoreError.invalidEncoding
    }
    return json
  }
}

public final class KeychainVaultStorage: SecretVaultStorage {
  public static let defaultService = "com.supamec.mec.vault"
  public static let masterKeyAccount = "mec/vault-master-key"

  public let service: String

  public init(service: String = KeychainVaultStorage.defaultService) {
    self.service = service.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      ? Self.defaultService
      : service
  }

  public func setSecret(_ value: String, forKey key: String) throws {
    let cleanKey = key.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanKey.isEmpty else { throw VaultStoreError.invalidKey }
    guard !value.isEmpty else { throw VaultStoreError.emptySecret }
    let data = Data(value.utf8)

    let addQuery: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: cleanKey,
      kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
      kSecValueData as String: data,
    ]
    let status = SecItemAdd(addQuery as CFDictionary, nil)
    if status == errSecDuplicateItem {
      let matchQuery: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: service,
        kSecAttrAccount as String: cleanKey,
      ]
      let updateAttrs: [String: Any] = [
        kSecValueData as String: data,
        kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
      ]
      let updateStatus = SecItemUpdate(matchQuery as CFDictionary, updateAttrs as CFDictionary)
      guard updateStatus == errSecSuccess else {
        throw VaultStoreError.keychainStatus(updateStatus)
      }
      return
    }
    guard status == errSecSuccess else {
      throw VaultStoreError.keychainStatus(status)
    }
  }

  public func getSecret(forKey key: String) throws -> String? {
    let cleanKey = key.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanKey.isEmpty else { throw VaultStoreError.invalidKey }

    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: cleanKey,
      kSecReturnData as String: true,
      kSecMatchLimit as String: kSecMatchLimitOne,
    ]
    var item: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &item)
    if status == errSecItemNotFound {
      return nil
    }
    guard status == errSecSuccess else {
      throw VaultStoreError.keychainStatus(status)
    }
    guard let data = item as? Data, let text = String(data: data, encoding: .utf8) else {
      throw VaultStoreError.invalidEncoding
    }
    return text
  }

  public func deleteSecret(forKey key: String) throws {
    let cleanKey = key.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanKey.isEmpty else { throw VaultStoreError.invalidKey }

    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: cleanKey,
    ]
    let status = SecItemDelete(query as CFDictionary)
    if status == errSecItemNotFound {
      return
    }
    guard status == errSecSuccess else {
      throw VaultStoreError.keychainStatus(status)
    }
  }

  public func allKeys() throws -> [String] {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecReturnAttributes as String: true,
      kSecMatchLimit as String: kSecMatchLimitAll,
    ]
    var result: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &result)
    if status == errSecItemNotFound {
      return []
    }
    guard status == errSecSuccess else {
      throw VaultStoreError.keychainStatus(status)
    }
    guard let rows = result as? [[String: Any]] else {
      return []
    }
    return rows.compactMap { $0[kSecAttrAccount as String] as? String }.sorted()
  }

  public func loadOrCreateMasterKeyBase64() throws -> String {
    if let existing = try getSecret(forKey: Self.masterKeyAccount)?
      .trimmingCharacters(in: .whitespacesAndNewlines),
      let decoded = Data(base64Encoded: existing),
      decoded.count == 32 {
      return existing
    }
    var bytes = [UInt8](repeating: 0, count: 32)
    let status = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
    guard status == errSecSuccess else {
      throw VaultStoreError.keychainStatus(status)
    }
    let encoded = Data(bytes).base64EncodedString()
    try setSecret(encoded, forKey: Self.masterKeyAccount)
    return encoded
  }

  public func hostInjectionEnvironment() throws -> [String: String] {
    let masterKey = try loadOrCreateMasterKeyBase64()
    let secretsJSON = try exportSecretsJSON()
    return [
      "MEC_VAULT_MASTER_KEY": masterKey,
      "MEC_VAULT_SECRETS_JSON": secretsJSON,
    ]
  }
}

public final class InMemoryVaultStorage: SecretVaultStorage, @unchecked Sendable {
  private let lock = NSLock()
  private var secrets: [String: String] = [:]

  public init(initialSecrets: [String: String] = [:]) {
    self.secrets = initialSecrets
  }

  public func setSecret(_ value: String, forKey key: String) throws {
    let cleanKey = key.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanKey.isEmpty else { throw VaultStoreError.invalidKey }
    guard !value.isEmpty else { throw VaultStoreError.emptySecret }
    lock.lock()
    defer { lock.unlock() }
    secrets[cleanKey] = value
  }

  public func getSecret(forKey key: String) throws -> String? {
    let cleanKey = key.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanKey.isEmpty else { throw VaultStoreError.invalidKey }
    lock.lock()
    defer { lock.unlock() }
    return secrets[cleanKey]
  }

  public func deleteSecret(forKey key: String) throws {
    let cleanKey = key.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanKey.isEmpty else { throw VaultStoreError.invalidKey }
    lock.lock()
    defer { lock.unlock() }
    secrets.removeValue(forKey: cleanKey)
  }

  public func allKeys() throws -> [String] {
    lock.lock()
    defer { lock.unlock() }
    return Array(secrets.keys).sorted()
  }
}

public enum VaultMigration {
  public static func secureWipeAndUnlink(fileAt url: URL) throws {
    let fm = FileManager.default
    guard fm.fileExists(atPath: url.path) else { return }
    try? fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
    let attrs = try? fm.attributesOfItem(atPath: url.path)
    let fileSize = (attrs?[.size] as? NSNumber)?.intValue ?? 0
    let wipeSize = max(fileSize, 64)
    if let handle = try? FileHandle(forUpdating: url) {
      try? handle.seek(toOffset: 0)
      try? handle.write(contentsOf: Data(repeating: 0, count: wipeSize))
      try? handle.synchronize()
      try? handle.close()
    } else {
      try Data(repeating: 0, count: wipeSize).write(to: url, options: .atomic)
    }
    try fm.removeItem(at: url)
  }

  @discardableResult
  public static func migratePlaintextSecretsIfPresent(
    at legacyFileURL: URL,
    into storage: any SecretVaultStorage
  ) throws -> [String] {
    let fm = FileManager.default
    guard fm.fileExists(atPath: legacyFileURL.path) else { return [] }
    let data = try Data(contentsOf: legacyFileURL)
    let decoded = try JSONDecoder().decode([String: String].self, from: data)
    var migrated: [String] = []
    for key in decoded.keys.sorted() {
      if let value = decoded[key], !value.isEmpty {
        try storage.setSecret(value, forKey: key)
        migrated.append(key)
      }
    }
    try secureWipeAndUnlink(fileAt: legacyFileURL)
    return migrated
  }
}
