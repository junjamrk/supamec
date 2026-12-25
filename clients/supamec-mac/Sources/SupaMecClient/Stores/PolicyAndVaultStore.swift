import Combine
import Foundation
import SwiftUI
import SupaMecAPI

/// Domain Store 5: Orca Policy Dials, Policy Simulator, Loaded Packs, MCP Servers,
/// Connectors, Audit Log, and Keychain-backed Secret Vault.
/// Pure HTTP over Core (`/api/packs`, `/api/policy/*`, `/api/mcp/servers`, `/api/status`)
/// + Keychain `SecretVaultStorage` — zero `~/.mec/` file reads or writes.
@MainActor
public final class PolicyAndVaultStore: ObservableObject {
  @Published public var policyDials: PolicyDialResolved?
  @Published public var policyDialRows: [PolicyDialRow] = []
  @Published public var policyDialScopeKey: String = "owner"

  @Published public var activePacks: [LoadedPackInfo] = []
  @Published public var availablePacks: [LoadedPackInfo] = []
  @Published public var connectors: [SuperConnector] = []
  @Published public var mcpServers: [McpServerEntry] = []
  @Published public var vault: [VaultSecret] = []
  @Published public var hubAuditLog: [HubAuditEntry] = []

  @Published public var coreStatusOfflineReason: String?
  @Published public var coreResolvedRootPath: String?
  @Published public var lastActionError: String?

  public let transport: CoreConnection
  public let vaultStorage: any SecretVaultStorage
  public var onToast: ((String) -> Void)?

  public init(
    transport: CoreConnection,
    vaultStorage: any SecretVaultStorage = InMemoryVaultStorage(),
    demoMode: Bool = false
  ) {
    self.transport = transport
    self.vaultStorage = vaultStorage
    if demoMode {
      seedDemoPolicyState()
    }
  }

  public func migrateLegacyPlaintextVaultIfNeeded(in rootURL: URL) {
    let legacyURL = rootURL.appendingPathComponent(".vault-secrets.json")
    guard FileManager.default.fileExists(atPath: legacyURL.path),
          let data = try? Data(contentsOf: legacyURL),
          let decoded = try? JSONDecoder().decode([String: String].self, from: data) else {
      return
    }
    var migratedCount = 0
    for (key, value) in decoded where !value.isEmpty {
      if (try? vaultStorage.setSecret(value, forKey: key)) != nil {
        migratedCount += 1
      }
    }
    try? VaultMigration.secureWipeAndUnlink(fileAt: legacyURL)
    if migratedCount > 0 {
      appendAudit("已从 .vault-secrets.json 安全迁移 \(migratedCount) 条凭证至 Keychain")
    }
  }

  public func appendAudit(_ text: String) {
    hubAuditLog.insert(
      HubAuditEntry(id: "aud_\(UUID().uuidString.prefix(6).lowercased())", at: Date(), text: text),
      at: 0
    )
    if hubAuditLog.count > 40 {
      hubAuditLog = Array(hubAuditLog.prefix(40))
    }
  }

  // MARK: - Keychain-Backed Secret Vault (Zero vault.json Disk Writes)

  public func addVaultSecret(name: String, kind: VaultSecretKind, scope: String, rawSecret: String) {
    let clean = rawSecret.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !clean.isEmpty else { return }
    let id = "sec_\(UUID().uuidString.prefix(8).lowercased())"
    do {
      try vaultStorage.setSecret(clean, forKey: id)
    } catch {
      lastActionError = "写入 Keychain 失败：\(error.localizedDescription)"
      onToast?("Keychain 写入失败：\(error.localizedDescription)")
      return
    }
    let masked = clean.count <= 8
      ? String(repeating: "•", count: max(4, clean.count))
      : "\(clean.prefix(4))••••\(clean.suffix(4))"
    let entry = VaultSecret(
      id: id,
      name: name,
      kind: kind,
      masked: masked,
      scope: scope,
      lastUsedAt: Date(),
      expiresLabel: "长期有效 · Keychain"
    )
    vault.insert(entry, at: 0)
    appendAudit("Vault 新增密钥（Keychain）：\(name)")
    onToast?("已存入 Keychain：\(name)")
  }

  public func deleteVaultSecret(_ id: String) {
    guard let idx = vault.firstIndex(where: { $0.id == id }) else { return }
    let removed = vault.remove(at: idx)
    try? vaultStorage.deleteSecret(forKey: id)
    appendAudit("删除密钥：\(removed.name)")
    onToast?("已移除：\(removed.name)")
  }

  // MARK: - Core Status & Packs

  @discardableResult
  public func refreshCoreStatus() async -> (runtimesRaw: Any?, providersRaw: Any?) {
    guard transport.isCoreAPIConfigured else {
      coreStatusOfflineReason = "未连接 Core API"
      return (nil, nil)
    }
    do {
      let data = try await transport.performCoreRequest(method: "GET", segments: ["api", "status"])
      coreStatusOfflineReason = nil
      guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        return (nil, nil)
      }
      if let rootStr = ((obj["paths"] as? [String: Any])?["rootDir"] as? String)
        ?? (obj["rootDir"] as? String)
        ?? (obj["root_dir"] as? String),
         !rootStr.isEmpty {
        coreResolvedRootPath = rootStr
      }
      if let connArr = obj["connectors"] as? [[String: Any]] {
        var mapped: [SuperConnector] = []
        for item in connArr {
          let id = (item["id"] as? String) ?? (item["name"] as? String) ?? ""
          let name = (item["name"] as? String) ?? id
          guard !id.isEmpty else { continue }
          let link = (item["link"] as? String)?.lowercased()
          let errText = (item["error"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
          let gapCount: Int = (item["gaps"] as? [[String: Any]])?.count ?? (item["gaps"] as? Int) ?? 0
          let category = (item["category"] as? String) ?? "Channel Pack"
          let derivedDesc: String = {
            if let explicit = (item["desc"] as? String) ?? (item["description"] as? String), !explicit.isEmpty {
              return explicit
            }
            if let errText, !errText.isEmpty { return "错误：\(errText)" }
            if gapCount > 0 { return "当前连接状态 \(link ?? "unknown")，存在 \(gapCount) 段历史缺口待补齐。" }
            return "Core 实时连接器（\(link ?? "online")）"
          }()
          let level: ConnectorLevel = {
            if let levelRaw = item["level"] as? String, let parsed = ConnectorLevel(rawValue: levelRaw) { return parsed }
            if link == "offline" || (errText != nil && !errText!.isEmpty) { return .off }
            return .read
          }()
          let maxRaw = (item["maxLevel"] as? String) ?? (item["max_level"] as? String) ?? "interact"
          let maxLevel = ConnectorLevel(rawValue: maxRaw) ?? .interact
          let statusText: String = {
            if let explicit = (item["statusText"] as? String) ?? (item["status"] as? String), !explicit.isEmpty {
              return explicit
            }
            if let errText, !errText.isEmpty { return "异常 · \(errText)" }
            switch link {
            case "online": return gapCount > 0 ? "在线 · \(gapCount) 缺口" : "在线"
            case "catching_up": return "补齐历史中"
            case "offline": return "离线"
            default: return link ?? "在线"
            }
          }()
          mapped.append(SuperConnector(
            id: id,
            name: name,
            category: category,
            desc: derivedDesc,
            level: level,
            maxLevel: maxLevel,
            lockReason: item["lockReason"] as? String,
            statusText: statusText,
            accountHint: (item["accountHint"] as? String) ?? (link ?? ""),
            glyph: (item["glyph"] as? String) ?? String(name.prefix(1)).uppercased(),
            tintHex: (item["tintHex"] as? String) ?? (level == .off ? "#fdeeed" : "#e8f3ec")
          ))
        }
        connectors = mapped
      }
      if let rawPacks = obj["packs"] as? [[String: Any]] {
        activePacks = rawPacks.compactMap { p in
          guard let id = p["id"] as? String else { return nil }
          return LoadedPackInfo(
            id: id,
            name: (p["name"] as? String) ?? id,
            label: (p["label"] as? String) ?? (p["name"] as? String) ?? id,
            channelPrefix: p["channelPrefix"] as? String ?? p["channel_prefix"] as? String
          )
        }
      }
      return (obj["runtimes"], obj["providers"])
    } catch {
      coreStatusOfflineReason = error.localizedDescription
      return (nil, nil)
    }
  }

  public func fetchPacksFromCore() async {
    guard transport.isCoreAPIConfigured else { return }
    do {
      let data = try await transport.performCoreRequest(method: "GET", segments: ["api", "packs"])
      guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
      if let rawAvail = obj["available"] ?? obj["items"] ?? obj["packs"],
         let availData = try? JSONSerialization.data(withJSONObject: rawAvail),
         let decodedAvail = try? JSONDecoder().decode([LoadedPackInfo].self, from: availData) {
        availablePacks = decodedAvail
        activePacks = decodedAvail.filter { $0.enabled }
      } else if let rawItems = obj["items"] ?? obj["packs"],
                let itemsData = try? JSONSerialization.data(withJSONObject: rawItems),
                let decodedItems = try? JSONDecoder().decode([LoadedPackInfo].self, from: itemsData) {
        activePacks = decodedItems
        availablePacks = decodedItems
      }
    } catch {
      appendAudit("拉取 Core Packs 失败：\(error.localizedDescription)")
    }
  }

  // MARK: - Orca Policy Dials

  public func fetchPolicyDials(scopeKey: String = "owner", scopeChain: [String]? = nil) async {
    let cleanScope = scopeKey.trimmingCharacters(in: .whitespacesAndNewlines)
    let resolvedScope = cleanScope.isEmpty ? "owner" : cleanScope
    policyDialScopeKey = resolvedScope
    guard transport.isCoreAPIConfigured else { return }
    let chain = (scopeChain ?? (resolvedScope == "owner" ? ["owner"] : [resolvedScope, "owner"]))
      .joined(separator: ",")
    do {
      let data = try await transport.performCoreRequest(
        method: "GET",
        segments: ["api", "policy", "dials"],
        query: [
          URLQueryItem(name: "scopeKey", value: resolvedScope),
          URLQueryItem(name: "scopeChain", value: chain),
        ]
      )
      guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
      if let res = obj["resolved"] as? [String: Any] {
        func parseStr(_ key: String, fallback: String) -> PolicyDialChosenString {
          if let entry = res[key] as? [String: Any] {
            return PolicyDialChosenString(
              value: (entry["value"] as? String) ?? fallback,
              source: (entry["source"] as? String) ?? "default",
              revision: (entry["revision"] as? Int) ?? 0
            )
          }
          return PolicyDialChosenString(value: fallback, source: "default", revision: 0)
        }
        func parseInitiative(_ key: String, fallback: Int) -> PolicyDialChosenInt {
          if let entry = res[key] as? [String: Any] {
            let rawVal = entry["value"]
            let resolved: Int = {
              if let i = rawVal as? Int { return i }
              if let d = rawVal as? Double { return Int(d) }
              if let n = rawVal as? NSNumber { return n.intValue }
              if let s = rawVal as? String {
                if let i = Int(s) { return i }
                switch s.lowercased() {
                case "strict": return 0
                case "normal": return 1
                case "proactive": return 2
                default: return fallback
                }
              }
              return fallback
            }()
            return PolicyDialChosenInt(
              value: resolved,
              source: (entry["source"] as? String) ?? "default",
              revision: (entry["revision"] as? Int) ?? 0
            )
          }
          return PolicyDialChosenInt(value: fallback, source: "default", revision: 0)
        }
        policyDials = PolicyDialResolved(
          autonomyLevel: parseStr("autonomyLevel", fallback: "ask"),
          initiative: parseInitiative("initiative", fallback: 1)
        )
      }
      if let rows = obj["dials"] as? [[String: Any]] {
        policyDialRows = rows.compactMap { row in
          guard let sk = (row["scopeKey"] as? String) ?? (row["scope_key"] as? String),
                let field = row["field"] as? String else { return nil }
          let rawVal = row["value"] ?? row["valueJson"] ?? row["value_json"] ?? ""
          return PolicyDialRow(
            scopeKey: sk,
            field: field,
            valueDescription: String(describing: rawVal),
            revision: (row["revision"] as? Int) ?? 1,
            updatedAt: (row["updatedAt"] as? Int64) ?? (row["updated_at"] as? Int64)
          )
        }
      }
    } catch {
      appendAudit("拉取 Orca Policy Dials 失败：\(error.localizedDescription)")
    }
  }

  // MARK: - MCP Servers

  public func fetchMcpServersFromCore() async {
    guard transport.isCoreAPIConfigured else { return }
    do {
      let data = try await transport.performCoreRequest(method: "GET", segments: ["api", "mcp", "servers"])
      if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
         let raw = obj["servers"] ?? obj["items"],
         let listData = try? JSONSerialization.data(withJSONObject: raw),
         let decoded = try? JSONDecoder().decode([McpServerEntry].self, from: listData) {
        mcpServers = decoded
      }
    } catch {
      appendAudit("拉取 MCP Servers 失败：\(error.localizedDescription)")
    }
  }

  // MARK: - White-Box Policy Simulator (POST /api/policy/simulate)

  private func seedDemoPolicyState() {
    connectors = [
      SuperConnector(
        id: "conn_lark",
        name: "飞书 / Lark",
        category: "IM · 协作",
        desc: "读取会话与起草回复（对外发送受 Orca 60 秒撤销窗与红线审批保护）",
        level: .interact,
        maxLevel: .interact,
        lockReason: nil,
        statusText: "已授权只读与拟稿",
        accountHint: "Core Session",
        glyph: "bubble.left.and.bubble.right.fill",
        tintHex: "17634e"
      )
    ]
  }
}
