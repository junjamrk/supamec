import Foundation
import SupaMecAPI
import SwiftUI

@MainActor
extension NativeUnifiedStoreHeaderAndRegistryView {
  struct DeclaredActionSummary: Identifiable, Equatable {
    let id: String
    let title: String
    let kind: String
    let defaultAutonomy: String
    let involvesMoney: Bool
    let tradingMode: String
    let limitsDescription: String?
  }

  struct InstallCandidate: Identifiable {
    enum Source: Equatable {
      case registry(registryId: String?, entryId: String)
      case url(String)
      case bundleBase64(String)
      case enableAwaitingApproval(appId: String)
    }

    let id: String
    let name: String
    let version: String
    let author: String
    let description: String
    let publisherKeyId: String?
    let monetaryRisk: String?
    let approvedDigest: String
    let permissionsLines: [String]
    let agentQuotaLine: String?
    let declaredActions: [DeclaredActionSummary]
    let source: Source
    let money: NativeMoneyChoice
    var publisherWarning: String?
    var reason: String?
    /// What the app may do, in the owner's language. Older packages come without it.
    var plain: [String] = []
  }

  struct PendingPermissionReview: Identifiable {
    let appId: String
    let appName: String
    let grantId: String
    let reason: String
    let stagedDigest: String?
    let requested: JSONValue
    let permissionsLines: [String]
    let agentQuotaLine: String?
    let money: NativeMoneyChoice
    var plain: [String] = []

    var id: String { "\(appId):\(grantId)" }
  }

  struct RegistryItem: Identifiable, Equatable {
    let rowId: String
    let id: String
    let kind: String
    let registryId: String?
    let registryName: String?
    let publisherKeyId: String?
    let name: String
    let description: String
    let author: String
    let version: String
    let digest: String
    let packageUrl: String?
    let installed: Bool
    let isUpdate: Bool
    let enabled: Bool
    let disabledReason: String?
    let processState: String?
    let pendingPermissionRequests: Int
    let monetaryRisk: String?
    let permissions: [String]
    let agentQuotaLine: String?
    let declaredActions: [DeclaredActionSummary]
    var plain: [String] = []
  }

  // MARK: Parsing & Contract Helpers

  static func isRegistryUpdateAvailable(installedVersion: String, registryVersion: String) -> Bool {
    func normalize(_ v: String) -> String {
      var s = v.trimmingCharacters(in: .whitespacesAndNewlines)
      if s.hasPrefix("v") || s.hasPrefix("V") { s.removeFirst() }
      return s
    }
    let inst = normalize(installedVersion)
    let reg = normalize(registryVersion)
    guard !reg.isEmpty, reg != inst else { return false }

    func semverParts(_ s: String) -> ([Int], String)? {
      let mainAndPre = s.split(separator: "-", maxSplits: 1, omittingEmptySubsequences: false)
      let nums = mainAndPre[0].split(separator: ".").compactMap { Int($0) }
      guard !nums.isEmpty, nums.count == mainAndPre[0].split(separator: ".").count else { return nil }
      let pre = mainAndPre.count > 1 ? String(mainAndPre[1]) : ""
      return (nums, pre)
    }

    if let (instNums, instPre) = semverParts(inst), let (regNums, regPre) = semverParts(reg) {
      let count = max(instNums.count, regNums.count)
      for idx in 0..<count {
        let a = idx < instNums.count ? instNums[idx] : 0
        let b = idx < regNums.count ? regNums[idx] : 0
        if b != a { return b > a }
      }
      if !instPre.isEmpty && regPre.isEmpty { return true }
      if instPre.isEmpty && !regPre.isEmpty { return false }
      return regPre > instPre
    }
    return reg != inst
  }

  static func parseRegistryItems(v2: JSONValue?, registry: JSONValue?) -> [RegistryItem] {
    var list: [RegistryItem] = []
    var seenKeys = Set<String>()
    var installedAppsById: [String: (version: String, digest: String)] = [:]

    if case .array(let installedArr) = v2?["items"] {
      for raw in installedArr {
        guard let id = raw["id"]?.stringValue, seenKeys.insert("installed:app:" + id).inserted else { continue }
        let digest = raw["snapshotSha256"]?.stringValue ?? raw["digest"]?.stringValue ?? ""
        let version = raw["version"]?.stringValue ?? "1.0.0"
        let enabled: Bool = { if case .bool(let flag) = raw["enabled"] { return flag }; return true }()
        let pendingReqs: Int = {
          if case .number(let n) = raw["pendingPermissionRequests"], n > 0 { return Int(n) }
          return 0
        }()
        let permsVal = raw["approvedPermissions"] ?? raw["permissions"]
        installedAppsById[id] = (version: version, digest: digest)
        list.append(RegistryItem(
          rowId: "installed:app:\(id)",
          id: id, kind: "app", registryId: nil, registryName: nil,
          publisherKeyId: raw["publisherKeyId"]?.stringValue,
          name: raw["name"]?.stringValue ?? id, description: raw["description"]?.stringValue ?? "",
          author: raw["author"]?.stringValue ?? "Local", version: version,
          digest: digest, packageUrl: nil, installed: true, isUpdate: false, enabled: enabled,
          disabledReason: raw["disabledReason"]?.stringValue, processState: raw["processState"]?.stringValue,
          pendingPermissionRequests: pendingReqs, monetaryRisk: nil,
          permissions: extractPermissions(permsVal), agentQuotaLine: extractAgentQuota(permsVal),
          declaredActions: extractDeclaredActions(raw["actions"])
        ))
      }
    }

    if case .array(let regArr) = registry?["items"] ?? registry?["entries"] {
      for wrapper in regArr {
        let entry = wrapper["entry"] ?? wrapper
        let kind = entry["kind"]?.stringValue ?? "app"
        guard let id = entry["id"]?.stringValue else { continue }
        let version = entry["version"]?.stringValue ?? "1.0.0"
        let digest = entry["snapshotSha256"]?.stringValue ?? entry["sha256"]?.stringValue ?? entry["digest"]?.stringValue ?? ""
        var isUpdate = false
        if kind == "app", let inst = installedAppsById[id] {
          guard isRegistryUpdateAvailable(installedVersion: inst.version, registryVersion: version) else {
            continue
          }
          isUpdate = true
        }
        let regId = wrapper["registryId"]?.stringValue ?? entry["registryId"]?.stringValue
        let dedupeKey = "\(isUpdate ? "update" : "registry"):\(regId ?? ""):\(kind):\(id)"
        guard seenKeys.insert(dedupeKey).inserted else { continue }

        let permsVal = entry["permissions"] ?? entry["permissionsSummary"]
        let monetaryRisk = entry["monetaryRisk"]?.stringValue
        list.append(RegistryItem(
          rowId: dedupeKey,
          id: id, kind: kind,
          registryId: regId,
          registryName: wrapper["registryName"]?.stringValue,
          publisherKeyId: wrapper["publisherKeyId"]?.stringValue ?? entry["publisherKeyId"]?.stringValue,
          name: entry["name"]?.stringValue ?? id, description: entry["description"]?.stringValue ?? "",
          author: entry["author"]?.stringValue ?? wrapper["publisher"]?.stringValue ?? "Registry",
          version: version, digest: digest,
          packageUrl: entry["packageUrl"]?.stringValue, installed: false, isUpdate: isUpdate, enabled: false,
          disabledReason: nil, processState: nil, pendingPermissionRequests: 0, monetaryRisk: monetaryRisk,
          permissions: extractPermissions(permsVal, fallbackEgress: entry["egressDomains"]),
          agentQuotaLine: extractAgentQuota(entry["permissions"]),
          declaredActions: extractDeclaredActions(entry["actions"], fallbackMonetaryRisk: monetaryRisk),
          plain: plainLines(entry["permissionsPlain"])
        ))
      }
    }
    return list
  }

  static func plainLines(_ value: JSONValue?) -> [String] {
    guard case .array(let lines) = value else { return [] }
    return lines.compactMap { $0[L10n.isEnglish ? "en" : "zh"]?.stringValue }
  }

  static func extractPermissions(_ val: JSONValue?, fallbackEgress: JSONValue? = nil) -> [String] {
    if case .array(let arr) = val { return arr.compactMap(\.stringValue) }
    var out: [String] = []
    if case .object(let obj) = val {
      if case .array(let doms) = obj["egressDomains"] {
        out += doms.compactMap { $0.stringValue.map { "egress:" + $0 } }
      }
      if case .array(let srcs) = obj["sourceIdsReadOnly"] {
        out += srcs.compactMap { $0.stringValue.map { "source:read:" + $0 } }
      }
      if case .bool(true) = obj["notifications"] {
        out.append("notifications:allow")
      }
      if case .bool(true) = obj["agent"]?["enabled"] {
        out.append("agent:scoped")
      }
    } else if case .array(let doms) = fallbackEgress {
      out += doms.compactMap { $0.stringValue.map { "egress:" + $0 } }
    }
    return out
  }

  static func mergePermissionLines(_ primary: [String], _ secondary: [String]) -> [String] {
    var seen = Set<String>()
    var merged: [String] = []
    for line in primary + secondary where seen.insert(line).inserted {
      merged.append(line)
    }
    return merged
  }

  static func extractAgentQuota(_ perms: JSONValue?) -> String? {
    guard case .object(let agent) = perms?["agent"], case .bool(true) = agent["enabled"] else { return nil }
    var parts = ["enabled"]
    if case .number(let tok) = agent["maxTokensPerHour"] {
      parts.append("maxTokensPerHour=\(Int(tok))")
    }
    if case .number(let usd) = agent["maxCostUsdPerDay"] ?? agent["maxDailyCostUsd"] {
      parts.append(String(format: "maxCostUsdPerDay=$%.2f", usd))
    }
    return parts.joined(separator: " · ")
  }

  static func extractDeclaredActions(_ rawActions: JSONValue?, fallbackMonetaryRisk: String? = nil) -> [DeclaredActionSummary] {
    if case .array(let arr) = rawActions {
      return arr.compactMap { act in
        guard let id = act["id"]?.stringValue else { return nil }
        let title = act["title"]?.stringValue ?? id
        let kind = act["kind"]?.stringValue ?? "local_state"
        let autonomy = act["defaultAutonomy"]?.stringValue ?? "ask"
        let mon = act["monetary"]
        let involvesMoney: Bool = {
          if case .bool(true) = mon?["involvesMoney"] { return true }
          return mon?["risk"]?.stringValue == "money"
        }()
        let mode = mon?["tradingMode"]?.stringValue ?? "none"
        let cur = mon?["currency"]?.stringValue ?? "USD"
        var limitParts: [String] = []
        if involvesMoney { limitParts.append("real-money (\(mode))") }
        else if mode != "none" { limitParts.append(mode) }
        if case .number(let maxAct) = mon?["maxAmountPerAction"] {
          limitParts.append(String(format: "maxAction=%.2f %@", maxAct, cur))
        }
        if case .number(let maxDay) = mon?["maxDailyAmount"] {
          limitParts.append(String(format: "maxDaily=%.2f %@", maxDay, cur))
        }
        return DeclaredActionSummary(
          id: id, title: title, kind: kind, defaultAutonomy: autonomy,
          involvesMoney: involvesMoney, tradingMode: mode,
          limitsDescription: limitParts.isEmpty ? nil : limitParts.joined(separator: " · ")
        )
      }
    }
    if let risk = fallbackMonetaryRisk, risk != "none" {
      return [DeclaredActionSummary(
        id: "monetary_risk", title: "Monetary Policy", kind: "financial_order",
        defaultAutonomy: "ask", involvesMoney: risk == "live_ask_every_time",
        tradingMode: risk, limitsDescription: risk
      )]
    }
    return []
  }

  static func parseInspectCandidate(
    _ inspected: JSONValue,
    source: InstallCandidate.Source,
    fallbackPublisherKeyId: String? = nil,
    fallbackMonetaryRisk: String? = nil,
    approved: JSONValue? = nil
  ) throws -> InstallCandidate {
    let manifest = inspected["manifest"] ?? inspected
    guard let digest = inspected["snapshotSha256"]?.stringValue ?? inspected["digest"]?.stringValue,
          digest.count == 64,
          digest.allSatisfy({ ("0"..."9").contains($0) || ("a"..."f").contains($0) }) else {
      throw CoreError.badResponse
    }
    let id = inspected["id"]?.stringValue ?? manifest["id"]?.stringValue ?? "package"
    let permsObj = inspected["permissions"] ?? manifest["permissions"]
    var perms = extractPermissions(permsObj)
    if perms.isEmpty, case .array(let summaryArr) = inspected["permissionsSummary"] {
      perms = summaryArr.compactMap(\.stringValue)
    }
    let monetaryRisk = inspected["monetaryRisk"]?.stringValue
      ?? manifest["monetaryRisk"]?.stringValue
      ?? fallbackMonetaryRisk
    return InstallCandidate(
      id: id,
      name: inspected["name"]?.stringValue ?? manifest["name"]?.stringValue ?? id,
      version: inspected["version"]?.stringValue ?? manifest["version"]?.stringValue ?? "1.0.0",
      author: inspected["author"]?.stringValue ?? manifest["author"]?.stringValue ?? "Unknown",
      description: inspected["description"]?.stringValue ?? manifest["description"]?.stringValue ?? "",
      publisherKeyId: inspected["publisherKeyId"]?.stringValue ?? fallbackPublisherKeyId,
      monetaryRisk: monetaryRisk,
      approvedDigest: digest,
      permissionsLines: perms,
      agentQuotaLine: extractAgentQuota(permsObj),
      declaredActions: extractDeclaredActions(inspected["actions"] ?? manifest["actions"], fallbackMonetaryRisk: monetaryRisk),
      source: source,
      money: NativeMoneyChoice(requested: permsObj ?? inspected["permissionsSummary"], approved: approved),
      publisherWarning: inspected["publisherWarning"]?.stringValue,
      plain: plainLines(inspected["permissionsPlain"])
    )
  }

  static func parseExportResult(_ exported: JSONValue) throws -> (findings: [String], outputPath: String?, bundleData: Data?) {
    let audit = exported["audit"] ?? exported["lint"]
    var findings: [String] = []
    for key in ["embeddedSecretFindings", "undeclaredEgressFindings", "undeclaredPermissionFindings"] {
      if case .array(let arr) = audit?[key] { findings += arr.compactMap(\.stringValue) }
    }
    if audit?["passed"] == .bool(false) && findings.isEmpty {
      findings.append(sessionText("store_export_failed"))
    }
    if !findings.isEmpty {
      return (findings, nil, nil)
    }
    let outputPath = exported["outputPath"]?.stringValue
    if let bundleObj = exported["bundle"], case .object = bundleObj {
      let encoded = try CoreJSON.encode(bundleObj)
      return ([], outputPath, encoded)
    }
    if let b64 = exported["bundleBase64"]?.stringValue, let decoded = Data(base64Encoded: b64) {
      return ([], outputPath, decoded)
    }
    throw CoreError.badResponse
  }
}
