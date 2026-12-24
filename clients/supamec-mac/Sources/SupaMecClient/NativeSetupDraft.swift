import Foundation
import SupaMecAPI

struct NativeSetupDraft: Equatable {
  static let scopes = ["owner", "work", "run", "none"]
  private static let maxTimeoutSeconds = 2_147_483
  private static let maxTimeoutMs = 2_147_483_000
  private static let maxTurnsCeiling = 10_000
  private static let maxTokensCeiling = 100_000_000

  static func scopeName(_ scope: String) -> String {
    switch scope {
    case "owner": return sessionText("setup_all")
    case "work": return sessionText("setup_work")
    case "run": return sessionText("setup_run")
    case "none": return sessionText("setup_none")
    default: return scope
    }
  }

  static func pickerPermission(for rawPermission: String?) -> String {
    guard let clean = rawPermission?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
          !clean.isEmpty else {
      return "read_only"
    }
    switch clean {
    case "accept_edits", "ask", "auto_review", "full_access", "full_auto", "workspace_write", "worktree_write":
      return "accept_edits"
    default:
      return "read_only"
    }
  }

  static func formatTimeoutSeconds(_ ms: Int) -> String {
    if ms % 1000 == 0 { return String(ms / 1000) }
    var text = String(format: "%.3f", Double(ms) / 1000.0)
    while text.hasSuffix("0") { text.removeLast() }
    if text.hasSuffix(".") { text.removeLast() }
    return text
  }

  var name = ""
  var program = ""
  /// One string, as Core stores it and the web edits it: `provider:model`, or a model the program knows.
  var model = ""
  var descriptionText = ""
  var workspacePermission = "read_only"
  var maxTurnsText = ""
  var maxTokensText = ""
  var timeoutSecondsText = ""
  var instructions = ""
  var scope = "work"
  var autonomy = HarnessPatchSpecRequest.Autonomy.ask
  private var rawOriginalPermission: String?
  private var preservedMaxCostUsd: Double?
  private var originalTimeoutMs: Int?
  private var initialTimeoutSecondsText = ""

  init(_ spec: AgentSpec? = nil) {
    guard let spec else { return }
    name = spec.name
    program = spec.runtimeId
    model = spec.model
    descriptionText = spec.description ?? ""
    rawOriginalPermission = spec.workspacePermission
    workspacePermission = Self.pickerPermission(for: spec.workspacePermission)
    instructions = spec.systemPrompt
    if let b = spec.budget {
      if let turns = b.maxTurns { maxTurnsText = String(turns) }
      if let tokens = b.maxTokens { maxTokensText = String(tokens) }
      if let ms = b.timeoutMs, ms >= 1 {
        let formatted = Self.formatTimeoutSeconds(ms)
        timeoutSecondsText = formatted
        initialTimeoutSecondsText = formatted
        originalTimeoutMs = ms
      }
      preservedMaxCostUsd = b.maxCostUsd
    }
    switch spec.memoryScope {
    case "isolated": scope = "none"
    case "shared", nil: scope = "work"
    case let value?: scope = value
    }
    if let level = spec.autonomy { autonomy = .init(rawValue: level.rawValue) }
  }

  private static func parseStrictPositiveInt(_ raw: String, ceiling: Int) -> Int? {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty,
          trimmed.allSatisfy({ $0.isASCII && $0.isNumber }),
          let val = Int(trimmed),
          val >= 1,
          val <= ceiling else {
      return nil
    }
    return val
  }

  var resolvedTimeoutMs: Int? {
    let trimmed = timeoutSecondsText.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    if timeoutSecondsText == initialTimeoutSecondsText, let orig = originalTimeoutMs {
      return orig
    }
    guard trimmed.range(of: #"^\d+(?:\.\d{1,3})?$"#, options: .regularExpression) != nil,
          let seconds = Double(trimmed),
          seconds.isFinite,
          seconds > 0,
          seconds <= Double(Self.maxTimeoutSeconds) else {
      return nil
    }
    let ms = Int((seconds * 1000.0).rounded())
    guard ms >= 1, ms <= Self.maxTimeoutMs else { return nil }
    return ms
  }

  var hasMalformedBudgetField: Bool {
    if !maxTurnsText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
        Self.parseStrictPositiveInt(maxTurnsText, ceiling: Self.maxTurnsCeiling) == nil {
      return true
    }
    if !maxTokensText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
        Self.parseStrictPositiveInt(maxTokensText, ceiling: Self.maxTokensCeiling) == nil {
      return true
    }
    if !timeoutSecondsText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
        resolvedTimeoutMs == nil {
      return true
    }
    return false
  }

  var budgetPayload: JSONValue? {
    var obj: [String: JSONValue] = [:]
    if let turns = Self.parseStrictPositiveInt(maxTurnsText, ceiling: Self.maxTurnsCeiling) {
      obj["maxTurns"] = .number(Double(turns))
    }
    if let tokens = Self.parseStrictPositiveInt(maxTokensText, ceiling: Self.maxTokensCeiling) {
      obj["maxTokens"] = .number(Double(tokens))
    }
    if let timeoutMs = resolvedTimeoutMs {
      obj["timeoutMs"] = .number(Double(timeoutMs))
    }
    if let maxCost = preservedMaxCostUsd, maxCost.isFinite, maxCost > 0 {
      obj["maxCostUsd"] = .number(maxCost)
    }
    return obj.isEmpty ? nil : .object(obj)
  }

  var cleanName: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }
  var modelID: String { model.trimmingCharacters(in: .whitespacesAndNewlines) }
  var cleanDescription: String { descriptionText.trimmingCharacters(in: .whitespacesAndNewlines) }

  var canonicalPermissionForWrite: String {
    workspacePermission == "read_only" ? "read_only" : "accept_edits"
  }

  func validation(creating: Bool) -> String? {
    let nameLimit = creating ? 120 : 160
    if cleanName.utf16.count > nameLimit { return sessionText("mac_assistant_tooLong", ["n": String(nameLimit)]) }
    if modelID.utf16.count > 160 { return sessionText("mac_assistant_tooLong", ["n": "160"]) }
    if instructions.utf16.count > 16000 { return sessionText("mac_assistant_tooLong", ["n": "16000"]) }
    if hasMalformedBudgetField { return sessionText("source_invalid") }
    return nil
  }

  var createRequest: CoreRequest<AgentSpecWriteResult> {
    var body: [String: JSONValue] = [
      "name": .string(cleanName),
      "role": .string(cleanName),
      "runtimeId": .string(program),
      "model": .string(modelID),
      "systemPrompt": .string(instructions),
      "memoryScope": .string(scope),
      "autonomy": .string(autonomy.rawValue),
      "workspacePermission": .string(canonicalPermissionForWrite),
    ]
    if !cleanDescription.isEmpty { body["description"] = .string(cleanDescription) }
    if let budgetPayload { body["budget"] = budgetPayload }
    return CoreRequest<AgentSpecWriteResult>(method: .post, path: ["api", "harness", "specs"], body: JSONValue.object(body))
  }

  func update(_ original: GetHarnessSpecResponse, client: CoreClient) async throws -> AgentSpecWriteResult {
    guard validation(creating: false) == nil else { throw CoreError.badResponse }
    guard let revision = original.revision else { throw NativeAssistantIssue.changed }
    let spec = original.spec
    let previous = NativeSetupDraft(spec)
    var patchObj: [String: JSONValue] = [:]
    if cleanName != previous.cleanName { patchObj["name"] = .string(cleanName) }
    if program != previous.program { patchObj["runtimeId"] = .string(program) }
    if modelID != previous.modelID { patchObj["model"] = .string(modelID) }
    if instructions != previous.instructions { patchObj["systemPrompt"] = .string(instructions) }
    if scope != previous.scope { patchObj["memoryScope"] = .string(scope) }
    if autonomy != previous.autonomy { patchObj["autonomy"] = .string(autonomy.rawValue) }
    if spec.enabled == false { patchObj["enabled"] = .bool(false) }
    if cleanDescription != previous.cleanDescription {
      patchObj["description"] = .string(cleanDescription)
    }
    if canonicalPermissionForWrite != previous.canonicalPermissionForWrite ||
        spec.workspacePermission == "worktree_write" {
      patchObj["workspacePermission"] = .string(canonicalPermissionForWrite)
    }
    if budgetPayload != previous.budgetPayload {
      patchObj["budget"] = budgetPayload ?? .null
    }
    let request = CoreRequest<AgentSpecWriteResult>(
      method: .patch, path: ["api", "harness", "specs", spec.specId], body: JSONValue.object(patchObj)
    )
    // CoreRequest has no per-request headers. Keep If-Match local to this one PATCH.
    let configuration = client.sessionConfiguration
    var headers = configuration.httpAdditionalHeaders ?? [:]
    headers["If-Match"] = String(revision)
    configuration.httpAdditionalHeaders = headers
    let guarded = try CoreClient(baseURL: client.baseURL, token: client.token, configuration: configuration)
    return try await guarded.send(request, serverMessages: true)
  }
}
