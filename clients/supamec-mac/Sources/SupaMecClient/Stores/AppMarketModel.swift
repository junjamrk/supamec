import Combine
import Foundation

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
      case "ci-repair": return "CI 修复"
      case "commitment-audit": return "承诺台账核对"
      default: return nil
      }
    }
  }

  let id, name, description, author, version, digest: String
  let installed, enabled, active, restartRequired: Bool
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
    guard updateAvailable else { return "v\(version)" }
    let current = installedVersion.map { "已安装 v\($0)  ·  " } ?? ""
    return current + "可升级至 v\(version)"
  }

  var inputPath: String? {
    installed && !journalPath.isEmpty ? journalPath : nil
  }

  var supportsPermissions: Bool {
    var required: Set<String> = ["observations:read"]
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

  var allowsOwnerVerification: Bool {
    supportsPermissions && acceptance != nil && workflow == nil && active && !updateAvailable && installedDigest == digest
  }

  var allowsForgettingLessons: Bool {
    supportsPermissions && workflow?.transfer == true && active && !updateAvailable && installedDigest == digest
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

  var status: String {
    if !installed { return "未安装" }
    if !enabled { return "已停用" }
    if active { return "运行中" }
    return "已启用，尚未运行"
  }
}

enum MarketAction: String, Identifiable {
  case install, update, enable, disable, uninstall
  var id: String { rawValue }

  var title: String {
    switch self {
    case .install: return "安装"
    case .update: return "升级"
    case .enable: return "启用"
    case .disable: return "停用"
    case .uninstall: return "移除"
    }
  }

  var explanation: String {
    switch self {
    case .install: return "安装后立即启用并读取观测文件，首批历史记录仅作基线。"
    case .update: return "升级后保留当前启停设置。已启用的应用会立即切换到新版本，并重新建立基线。"
    case .enable: return "启用后立即建立基线。停用期间的记录不会补发给助手。"
    case .disable: return "停用后不再读取新记录，已保存的历史记录会保留。"
    case .uninstall: return "移除后不再读取新记录。此操作不会删除历史记录。"
    }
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
  private var connectionID: UUID?
  private var lessonEvents: (appID: String, digest: String, ids: Set<String>)?

  @Published private(set) var items: [MarketApp] = []
  @Published private(set) var review: Review?
  @Published private(set) var busy = false
  @Published private(set) var errorMessage: String?
  @Published private(set) var receipt: String?

  init(policy: PolicyAndVaultStore) {
    self.policy = policy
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

  func activity(for app: MarketApp, submit: [String: Any]? = nil) async throws -> MarketActivity {
    let transport = policy.transport
    let current = transport.configurationID
    guard current == connectionID, items.contains(app), app.active,
          let digest = app.installedDigest else { throw CoreReadError.identityChanged }
    let path = ["api", "apps", app.id]
    if var body = submit {
      switch body["operation"] as? String {
      case "forget" where app.allowsForgettingLessons:
        guard let id = body["eventId"] as? String, !id.isEmpty,
              lessonEvents?.appID == app.id, lessonEvents?.digest == digest,
              lessonEvents?.ids.remove(id) != nil else { throw CoreReadError.forbidden }
        body = ["operation": "forget", "eventId": id]
      case "verify" where app.allowsOwnerVerification: break
      case "advance" where app.learning != nil && app.learning?.autoBatchSize == nil && !app.updateAvailable: break
      case "rollback" where app.learning != nil && !app.updateAvailable: break
      default: throw CoreReadError.forbidden
      }
      body["digest"] = digest
      _ = try await transport.performCoreRequest(method: "POST", segments: path + ["review"], jsonBody: body)
      guard current == transport.configurationID else { throw CoreReadError.identityChanged }
      policy.appendAudit("应用市场 复核 " + app.id + " " + (body["operation"] as? String ?? ""))
    }
    let data = try await transport.performCoreRequest(method: "GET", segments: path + ["activity"])
    let value = try JSONDecoder().decode(MarketActivity.self, from: data)
    guard current == transport.configurationID, digest == value.digest else { throw CoreReadError.identityChanged }
    lessonEvents = (app.id, digest, Set(value.items.compactMap { $0.reusableLesson == nil ? nil : $0.id }))
    return value
  }

  private func request(_ change: Review?) async {
    let transport = policy.transport
    let currentID = transport.configurationID
    busy = true
    lessonEvents = nil
    receipt = nil
    errorMessage = nil
    defer { busy = false; review = nil }
    do {
      guard transport.isCoreAPIConfigured else { throw CoreReadError.unavailable }
      let data: Data
      if let change {
        guard currentID == connectionID else { throw CoreReadError.identityChanged }
        data = try await transport.performCoreRequest(
          method: "POST", segments: ["api", "apps", change.app.id, change.action.rawValue],
          jsonBody: ["digest": change.app.digest]
        )
      } else {
        data = try await transport.performCoreRequest(method: "GET", segments: ["api", "apps"])
      }
      guard transport.configurationID == currentID else { throw CoreReadError.identityChanged }
      let result = try JSONDecoder().decode(Catalog.self, from: data)
      guard Set(result.items.map(\.id)).count == result.items.count,
            result.items.allSatisfy({ !$0.id.isEmpty && !$0.digest.isEmpty && $0.pollIntervalMs > 0 })
      else { throw CoreReadError.badResponse }

      items = result.items
      connectionID = currentID
      if let change {
        let needsRestart = items.first { $0.id == change.app.id }?.restartRequired == true
        receipt = "已\(change.action.title)「\(change.app.name)」" + (needsRestart ? "，请重启 Core 使更改生效。" : "。")
        let version = change.action == .uninstall || change.action == .disable
          ? change.app.installedVersion ?? change.app.version : change.app.version
        policy.appendAudit("应用市场 \(change.action.title) \(change.app.id) v\(version)")
      }
    } catch {
      // Never retry a mutation or keep a stale grant available after an uncertain outcome.
      items = []
      connectionID = nil
      switch error {
      case CoreReadError.badStatus(409):
        errorMessage = "应用内容或安装状态已变化，请刷新并重新核对权限。"
      case CoreReadError.identityChanged:
        errorMessage = "Core 连接已变化，请刷新并重新确认。"
      case CoreReadError.missing:
        errorMessage = "找不到应用或市场接口，请检查本机 Core 版本并刷新。"
      case is DecodingError:
        errorMessage = "应用目录格式异常，请检查本机 Core 版本并刷新。"
      default:
        errorMessage = error.localizedDescription + " 请刷新确认当前状态。"
      }
    }
  }
}
