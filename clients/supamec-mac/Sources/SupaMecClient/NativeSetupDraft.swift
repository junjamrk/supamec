import Foundation
import SupaMecAPI

struct NativeSetupDraft: Equatable {
  static let scopes = ["owner", "work", "run", "none"]

  static func scopeName(_ scope: String) -> String {
    switch scope {
    case "owner": return sessionText("setup_all")
    case "work": return sessionText("setup_work")
    case "run": return sessionText("setup_run")
    case "none": return sessionText("setup_none")
    default: return scope
    }
  }

  var name = ""
  var program = ""
  /// One string, as Core stores it and the web edits it: `provider:model`, or a model the program knows.
  var model = ""
  var instructions = ""
  var scope = "work"
  var autonomy = HarnessPatchSpecRequest.Autonomy.ask

  init(_ spec: AgentSpec? = nil) {
    guard let spec else { return }
    name = spec.name
    program = spec.runtimeId
    model = spec.model
    instructions = spec.systemPrompt
    switch spec.memoryScope {
    case "isolated": scope = "none"
    case "shared", nil: scope = "work"
    case let value?: scope = value
    }
    if let level = spec.autonomy { autonomy = .init(rawValue: level.rawValue) }
  }

  var cleanName: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }
  var modelID: String { model.trimmingCharacters(in: .whitespacesAndNewlines) }

  func validation(creating: Bool) -> String? {
    let nameLimit = creating ? 120 : 160
    if cleanName.utf16.count > nameLimit { return sessionText("mac_assistant_tooLong", ["n": String(nameLimit)]) }
    if modelID.utf16.count > 160 { return sessionText("mac_assistant_tooLong", ["n": "160"]) }
    if instructions.utf16.count > 16000 { return sessionText("mac_assistant_tooLong", ["n": "16000"]) }
    return nil
  }

  var createRequest: CoreRequest<AgentSpecWriteResult> {
    CoreAPI.createHarnessSpec(HarnessUpsertSpecRequest(
      name: cleanName, role: cleanName, runtimeId: program, model: modelID, systemPrompt: instructions,
      memoryScope: scope, autonomy: .init(rawValue: autonomy.rawValue)
    ))
  }

  func update(_ original: GetHarnessSpecResponse, client: CoreClient) async throws -> AgentSpecWriteResult {
    guard let revision = original.revision else { throw NativeAssistantIssue.changed }
    let spec = original.spec
    let previous = NativeSetupDraft(spec)
    let change = HarnessPatchSpecRequest(
      name: cleanName == previous.cleanName ? nil : cleanName,
      runtimeId: program == previous.program ? nil : program,
      model: modelID == previous.modelID ? nil : modelID,
      systemPrompt: instructions == previous.instructions ? nil : instructions,
      memoryScope: scope == previous.scope ? nil : scope,
      autonomy: autonomy == previous.autonomy ? nil : autonomy,
      enabled: spec.enabled == false ? false : nil
    )
    let request = CoreAPI.updateHarnessSpec(specId: spec.specId, change)
    // CoreRequest has no per-request headers. Keep If-Match local to this one PATCH.
    let configuration = client.sessionConfiguration
    var headers = configuration.httpAdditionalHeaders ?? [:]
    headers["If-Match"] = String(revision)
    configuration.httpAdditionalHeaders = headers
    let guarded = try CoreClient(baseURL: client.baseURL, token: client.token, configuration: configuration)
    return try await guarded.send(request, serverMessages: true)
  }
}
