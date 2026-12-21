import Combine
import Foundation
import SupaMecAPI

struct MarketApp: Decodable, Identifiable, Equatable {
  struct Agent: Decodable, Identifiable, Equatable {
    let id: String
    let name: String
    let task: String
    let after: [String]?
    let when: Predicate?
    let route: String?
  }
  enum Scalar: Decodable, Equatable {
    case text(String), number(Double), flag(Bool)
    init(from decoder: Decoder) throws {
      let value = try decoder.singleValueContainer()
      if let b = try? value.decode(Bool.self) { self = .flag(b) }
      else if let n = try? value.decode(Double.self) { self = .number(n) }
      else { self = .text(try value.decode(String.self)) }
    }
    var label: String {
      switch self {
      case .text(let s): return String(reflecting: s)
      case .number(let n): return String(n)
      case .flag(let b): return String(b)
      }
    }
  }
  struct Predicate: Decodable, Equatable {
    let agent: String?
    let field: String
    let equals: Scalar
  }
  struct Memory: Decodable, Equatable { let recent: Int }
  struct Learning: Decodable, Equatable {
    let feature, fallback: String
    let allowed: [String]
    let autoBatchSize: Int?
  }
  struct Workflow: Decodable, Equatable {
    let capability: String
    let transfer: Bool?

    var title: String? {
      switch capability {
      case "ci-repair": return sessionText("mac_settings_repair")
      case "commitment-audit": return sessionText("mac_settings_audit")
      default: return nil
      }
    }
  }

  let id, name, description, author, version, digest: String
  let trust: AppCatalogEntry.Trust
  let installed, enabled, active, restartRequired: Bool
  let producerEnabled: Bool?
  let permissions: [String]
  let agents: [Agent]
  let pollIntervalMs: Int
  let updateAvailable: Bool
  let installedVersion: String?
  let journalPath: String
  let publisher, installedDigest: String?
  let maxRunsPerHour: Int?
  let memory: Memory?
  let acceptance: Predicate?
  let learning: Learning?
  let workflow: Workflow?
  let localInputDir: String?
  let localExecutionAvailable: Bool?

  var versionLabel: String {
    guard updateAvailable, let installedVersion else { return "v\(version)" }
    return "v\(installedVersion) → v\(version)"
  }

  var inputPath: String? {
    installed && !journalPath.isEmpty ? journalPath : nil
  }

  var supportsPermissions: Bool {
    var required: Set<String> = ["observations:read"]
    switch trust {
    case .sandboxedUi: required.insert("ui:sandboxed")
    case .data, .declarative: break
    case .trustedWorker, .undocumented: return false
    }
    var declarations = Set<String>()
    for permission in permissions where permission.hasPrefix("action:") || permission.hasPrefix("schedule:") {
      let fields = permission.split(separator: ":", maxSplits: 4, omittingEmptySubsequences: false).map(String.init)
      guard trust != .data, fields.count == 5, !fields.contains(""),
            declarations.insert(fields[0] + ":" + fields[1]).inserted else { return false }
      if fields[0] == "action" {
        guard fields[1].wholeMatch(of: #/[a-z][a-z0-9._-]{0,79}/#) != nil,
              ["reply", "review", "order", "local_work"].contains(fields[2]), fields[3] == "simulation",
              PutAutonomyBody.Level(rawValue: fields[4]).undocumentedValue == nil,
              fields[2] != "order" || !["auto_undo", "silent_auto"].contains(fields[4]) else { return false }
      } else {
        guard fields[1].wholeMatch(of: #/[a-z][a-z0-9-]{0,39}/#) != nil,
              agents.contains(where: { $0.id == fields[2] }),
              !permission.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }) else { return false }
      }
      required.insert(permission)
    }
    if !agents.isEmpty { required.insert("agents:trigger") }
    if memory != nil { required.insert("history:subject") }
    if let acceptance, !agents.contains(where: { $0.id == acceptance.agent }) { return false }
    if let learning {
      guard acceptance != nil, learning.allowed.contains(learning.fallback) else { return false }
      required.insert("decisions:learn")
      if let count = learning.autoBatchSize {
        guard workflow != nil, (3...64).contains(count) else { return false }
        required.insert("decisions:trial")
      }
    }
    if let workflow {
      guard workflow.title != nil, let learning, let acceptance, acceptance.equals == .flag(true),
            agents.count <= (maxRunsPerHour ?? 10), agents.allSatisfy({ $0.when == nil }) else { return false }
      required.insert("workflow:" + workflow.capability)
      if workflow.transfer == true { required.insert("history:verified") }
      for agent in agents {
        if let route = agent.route, agent.id == acceptance.agent || !learning.allowed.contains(route) { return false }
      }
    } else if agents.contains(where: { $0.route != nil }) { return false }
    return permissions.count == required.count && Set(permissions) == required
  }

  var actions: [MarketAction] {
    guard installed else { return supportsPermissions ? [.install] : [] }
    var actions: [MarketAction] = []
    if updateAvailable && supportsPermissions { actions.append(.update) }
    if enabled { actions.append(.disable) }
    else if !updateAvailable && supportsPermissions { actions.append(.enable) }
    actions.append(.uninstall)
    return actions
  }

  var status: String? {
    guard installed else { return nil }
    if restartRequired { return sessionText("package_restart") }
    return sessionText(enabled ? "settings_installed" : "settings_disabled")
  }
}

enum MarketAction: String, Identifiable {
  case install, update, enable, disable, uninstall
  var id: String { rawValue }

  var title: String {
    sessionText(self == .install ? "settings_install" : "package_" + rawValue)
  }

  var explanation: String {
    sessionText("package_" + rawValue + "_note")
  }
}

@MainActor
final class AppMarketModel: ObservableObject {
  struct Review {
    let app: MarketApp
    let action: MarketAction
  }
  private struct Catalog: Decodable { let items: [MarketApp] }
  private let policy: PolicyAndVaultStore
  private let scope: NativeMarketScope?
  private var connectionID: UUID?

  @Published private(set) var items: [MarketApp] = []
  @Published private(set) var review: Review?
  @Published private(set) var busy = false
  @Published private(set) var errorMessage: String?
  @Published private(set) var receipt: String?

  init(policy: PolicyAndVaultStore, scope: NativeMarketScope? = nil) {
    self.policy = policy
    self.scope = scope
  }

  func refresh() async {
    guard !busy, review == nil else { return }
    await request(nil)
  }

  func prepare(_ action: MarketAction, for app: MarketApp) {
    guard !busy, review == nil, items.contains(app), app.actions.contains(action) else { return }
    review = Review(app: app, action: action)
  }

  func cancel() {
    guard !busy else { return }
    review = nil
  }

  func confirm() async {
    guard !busy, let review else { return }
    await request(review)
  }

  private func request(_ change: Review?) async {
    let transport = policy.transport
    let currentID = transport.configurationID
    busy = true
    receipt = nil
    errorMessage = nil
    defer { busy = false; review = nil }
    do {
      try scope?.check(writing: change != nil)
      guard let client = scope?.client ?? transport.client else { throw CoreError.unavailable }
      let result: Catalog
      if let change {
        guard currentID == connectionID else { throw CoreError.identityChanged }
        if change.app.installed {
          let current = try await client.decode(CoreAPI.listApps(), as: Catalog.self)
          try scope?.check(writing: true)
          guard transport.configurationID == currentID else { throw CoreError.identityChanged }
          guard current.items.filter({ $0.id == change.app.id }) == [change.app] else { throw CoreError.badStatus(409) }
        }
        let request = CoreAPI.applyAppAction(appId: change.app.id, action: change.action.rawValue,
                                             AppApproval(digest: change.app.digest))
        result = try await client.decode(request, as: Catalog.self)
      } else {
        result = try await client.decode(CoreAPI.listApps(), as: Catalog.self)
      }
      try scope?.check()
      guard transport.configurationID == currentID else { throw CoreError.identityChanged }
      guard Set(result.items.map(\.id)).count == result.items.count,
            result.items.allSatisfy({ !$0.id.isEmpty && !$0.digest.isEmpty && $0.pollIntervalMs > 0 &&
              Set($0.agents.map(\.id)).count == $0.agents.count })
      else { throw CoreError.badResponse }

      if let change {
        let next = result.items.first { $0.id == change.app.id }
        switch change.action {
        case .uninstall:
          guard next?.installed != true, next?.enabled != true else { throw CoreError.badResponse }
        case .disable:
          guard next?.installed == true, next?.enabled == false, next?.installedDigest == change.app.installedDigest
          else { throw CoreError.badResponse }
        case .install, .enable, .update:
          guard next?.installed == true, next?.installedDigest == change.app.digest,
                next?.enabled == (change.action == .update ? change.app.enabled : true) else { throw CoreError.badResponse }
        }
        receipt = sessionText("mac_settings_receipt", ["action": change.action.title, "name": sessionCatalogLabel(change.app.name)])
          + (next?.restartRequired == true ? " · " + sessionText("package_restart") : "")
        let version = change.action == .uninstall || change.action == .disable
          ? change.app.installedVersion ?? change.app.version : change.app.version
        policy.appendAudit([sessionText("settings_market"), change.action.title, change.app.id, "v" + version].joined(separator: " · "))
      }
      items = result.items
      connectionID = currentID
    } catch {
      // Never retry a mutation or keep a stale grant available after an uncertain outcome.
      items = []
      connectionID = nil
      switch error {
      case CoreError.badStatus(409):
        errorMessage = sessionText("package_catalog_changed")
      case CoreError.identityChanged:
        errorMessage = sessionText("mac_settings_identity")
      case CoreError.forbidden:
        errorMessage = sessionText("settings_owner_only")
      default:
        errorMessage = sessionText(change == nil ? "package_catalog_failed" : "package_grant_failed")
      }
    }
  }
}
