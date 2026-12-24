import Foundation
import SupaMecAPI

struct NativeAutomationDirectory {
  let sessions: [SessionRecord]
  let specs: [AgentSpec]

  var agents: [AgentSpec] {
    specs.filter { spec in
      spec.enabled == true && spec.deletedAt == nil && !spec.specId.hasPrefix("app.") &&
        sessions.contains { ($0.kind == .assistant || $0.kind == .superagent) && $0.specId == spec.specId }
    }
  }

  func targets(for specID: String, origin: AutomationPlan.Origin) -> [SessionRecord] {
    let inherit = origin == .owner && agents.contains { $0.specId == specID && $0.workspaceMode == .inherit }
    return sessions.filter { row in
      switch row.kind {
      case .assistant, .superagent: return row.specId == specID
      case .worktree: return inherit && row.remote != true && row.foregroundSpecId == specID
      default: return false
      }
    }
  }

  static func canDraft(in row: SessionRecord) -> Bool {
    (row.kind == .person || row.kind == .group) && row.canDeliver == true && !row.muted && row.level != .observe
  }

  var chats: [SessionRecord] { sessions.filter(Self.canDraft) }

  func chatBlock(specID: String, routine: Routine?) -> String? {
    if routine?.plan?.origin == .pack || routine?.match?["builtin"]?.stringValue == "look_around" {
      return "auto_chat_readonly"
    }
    guard let agent = agents.first(where: { $0.specId == specID }) else { return "auto_agent_missing" }
    if agent.autonomy == .observe { return "auto_chat_observe" }
    return chats.isEmpty ? "auto_chat_missing" : nil
  }

  static func chatName(_ chat: SessionRecord) -> String {
    let kind = sessionText(chat.kind == .person ? "auto_person" : "auto_group")
    return [chat.source.map(sessionSourceLabel) ?? chat.packId, kind, chat.title].compactMap { $0 }
      .filter { !$0.isEmpty }.joined(separator: " · ")
  }

  static func targetName(_ row: SessionRecord) -> String {
    if row.kind == .worktree, let parent = row.parent { return parent + " / " + row.title }
    return row.title
  }

  @MainActor
  static func load(in scope: NativeAutomationScope) async throws -> NativeAutomationDirectory {
    let specs = try await scope.context.client.send(CoreAPI.listHarnessSpecs()).specs
    try scope.check()
    guard specs.allSatisfy({ $0.owner == scope.owner }),
          Set(specs.map(\.specId)).count == specs.count else { throw CoreError.identityChanged }
    return Self(sessions: scope.sessions, specs: specs)
  }
}

struct NativeAutomationSummary {
  let row: Routine
  let sessions: [SessionRecord]

  static func priority(_ routine: Routine) -> Int {
    guard routine.plan?.origin == .builtin else { return 3 }
    switch routine.match?["builtin"]?.stringValue {
    case "briefing": return 0
    case "look_around": return 1
    case "dream": return 2
    default: return 3
    }
  }

  var builtin: String? { row.plan?.origin == .builtin ? row.match?["builtin"]?.stringValue : nil }
  var title: String { sessionCatalogLabel(nativeAutomationCopy(row.title, builtin: builtin)) }
  var instructions: String { nativeAutomationCopy(row.plan?.instructions ?? "", builtin: builtin, body: true) }

  var by: String {
    guard let spec = row.agentSpecId else { return sessionText("setup_unbound") }
    return sessions.first { $0.specId == spec }.map { sessionCatalogLabel($0.title) } ?? spec
  }

  var state: String {
    if let unknown = row.state.undocumentedValue { return unknown }
    return sessionText("auto_state_" + row.state.rawValue)
  }

  /// The schedule as the owner reads it (web automation-ui.js trigger): clock times, daily or weekday clocks, a cadence
  /// in hours or minutes, else the expression itself.
  static func trigger(_ expr: String) -> String {
    if expr.contains(":") {
      return sessionText("auto_daily") + " " + expr.split(separator: ",")
        .map { $0.trimmingCharacters(in: .whitespaces) }.joined(separator: " · ")
    }
    let schedule = NativeAutomationSchedule(expr)
    if schedule.frequency != .custom { return schedule.label }
    let parts = expr.split(separator: " ", omittingEmptySubsequences: false)
    if parts.count == 5, parts[0] == "0", parts[1].hasPrefix("*/"), parts[2] == "*", parts[3] == "*",
       parts[4] == "*" || parts[4] == "1-5", let hours = Int(parts[1].dropFirst(2)), (0...99).contains(hours),
       parts[1].count <= 4 {
      return sessionText(parts[4] == "*" ? "auto_every_hours" : "auto_weekdays_every", ["n": String(hours)])
    }
    if parts.count == 5, parts[0].hasPrefix("*/"), parts[1...].allSatisfy({ $0 == "*" }),
       let minutes = Int(parts[0].dropFirst(2)), (1...59).contains(minutes) {
      return sessionText("auto_every_minutes", ["n": String(minutes)])
    }
    return expr
  }

  /// A schedule runs on its own zone's clock; the zone shows only when it is not the viewer's.
  var when: String {
    let expr = row.scheduleExpr ?? ""
    let trigger = !expr.isEmpty ? Self.trigger(expr) : row.match?["eventKind"]?.stringValue ?? row.kind.undocumentedValue ??
      sessionText("auto_trigger_" + row.kind.rawValue)
    let zone = row.match?["timeZone"]?.stringValue
    return [trigger, zone == TimeZone.current.identifier ? nil : zone].compactMap { $0 }.joined(separator: " · ")
  }

  /// What the owner needs to know about how it runs (web automation-ui.js notes).
  var notes: String {
    var parts: [String] = []
    if row.state != .active { parts.append(state) }
    switch builtin {
    case "look_around": parts.append(sessionText("auto_readonly"))
    case "dream": parts.append(sessionText("auto_undoable"))
    default:
      if row.plan?.origin == .pack { parts.append(sessionText("auto_from_pack")) }
      if row.plan?.silentWhenIdle == true { parts.append(sessionText("auto_silent")) }
    }
    return parts.isEmpty ? state : parts.joined(separator: " · ")
  }

  var runTarget: String? {
    if case let .session(target) = row.plan?.runsIn { return target.sessionId }
    return nil
  }

  var runName: String {
    switch row.plan?.runsIn {
    case .new: return sessionText("auto_new_session")
    case .session(let target):
      return sessions.first { $0.id == target.sessionId }.map(NativeAutomationDirectory.targetName) ??
        sessionText("auto_target_missing")
    default: return sessionText("auto_target_missing")
    }
  }

  /// Chinese running text quotes a Chinese title (「模拟交易」会话) and spaces a Latin one (GitHub 会话).
  static func sessionName(_ name: String) -> String {
    let han = name.unicodeScalars.contains { (0x3400...0x9fff).contains($0.value) }
    return sessionText(han ? "auto_session_quoted" : "auto_session_named", ["name": name])
  }

  var destinations: String {
    guard let results = row.plan?.resultsTo else { return sessionText("auto_no_plan") }
    var names: [String] = []
    if results.session {
      switch builtin {
      case "look_around": names.append(sessionText("auto_suggestions_lane"))
      case "dream": names.append(sessionText("auto_brain_learning"))
      case "briefing": names.append(sessionText("auto_chief_home"))
      default:
        if let target = runTarget {
          let name = sessions.first { $0.id == target }?.title
          names.append(name.map(Self.sessionName) ?? sessionText("auto_target_missing"))
        } else {
          names.append(sessionText("auto_here"))
        }
      }
    }
    if results.briefing { names.append(sessionText("auto_brief_line")) }
    if let id = results.chat {
      let chat = sessions.first { $0.id == id && NativeAutomationDirectory.canDraft(in: $0) }
      names.append(chat.map(NativeAutomationDirectory.chatName) ?? sessionText("auto_target_missing"))
    }
    return names.isEmpty ? sessionText("auto_none") : names.joined(separator: " + ")
  }
}

struct NativeAutomationSchedule {
  enum Frequency: String, CaseIterable { case daily, weekdays, custom }

  var frequency: Frequency = .custom
  var custom: String
  var clock = Date(timeIntervalSince1970: 9 * 3600)

  init(_ expression: String) {
    custom = expression
    let parts = expression.split(separator: " ")
    guard parts.count == 5, parts[2] == "*", parts[3] == "*", parts[4] == "*" || parts[4] == "1-5",
          let minutes = Int(parts[0]), (0...59).contains(minutes),
          let hours = Int(parts[1]), (0...23).contains(hours) else { return }
    frequency = parts[4] == "*" ? .daily : .weekdays
    clock = Date(timeIntervalSince1970: TimeInterval(hours * 3600 + minutes * 60))
  }

  private var minutes: Int { Int(clock.timeIntervalSince1970) / 60 % 1440 }

  var expression: String {
    if frequency == .custom { return custom.trimmingCharacters(in: .whitespacesAndNewlines) }
    return "\(minutes % 60) \(minutes / 60) * * " + (frequency == .weekdays ? "1-5" : "*")
  }

  var label: String {
    if frequency == .custom { return custom }
    return sessionText("auto_" + frequency.rawValue) + String(format: " %02d:%02d", minutes / 60, minutes % 60)
  }
}

struct NativeAutomationDraft {
  let original: Routine?
  let originalTitle: String
  let originalInstructions: String
  var title: String
  var instructions: String
  var specID: String
  var schedule: NativeAutomationSchedule
  var zone: String
  var runID: String
  var chatID: String
  var inSession: Bool
  var inBriefing: Bool
  var silent: Bool

  var origin: AutomationPlan.Origin { original?.plan?.origin ?? .owner }
  var scheduled: Bool { original == nil || original?.kind == .cron }

  init(row: Routine?, specID: String, timeZone: String) {
    original = row
    let summary = row.map { NativeAutomationSummary(row: $0, sessions: []) }
    originalTitle = summary?.title ?? ""
    originalInstructions = summary?.instructions ?? ""
    title = originalTitle
    instructions = originalInstructions
    self.specID = row?.agentSpecId ?? specID
    schedule = NativeAutomationSchedule(row?.scheduleExpr ?? (row == nil ? "0 9 * * 1-5" : ""))
    zone = row == nil ? timeZone : row?.match?["timeZone"]?.stringValue ?? ""
    runID = summary?.runTarget ?? ""
    chatID = row?.plan?.resultsTo.chat ?? ""
    inSession = row?.plan?.resultsTo.session ?? true
    inBriefing = row?.plan?.resultsTo.briefing ?? true
    silent = row?.plan?.silentWhenIdle ?? true
  }

  func request(in directory: NativeAutomationDirectory) throws -> NativeAutomationSave {
    let name = title.trimmingCharacters(in: .whitespacesAndNewlines)
    let body = instructions.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !name.isEmpty, !body.isEmpty else { throw NativeAutomationError("auto_fields_required") }
    guard name.utf16.count <= 240 else { throw NativeAutomationError("mac_automation_nameLength") }
    guard directory.agents.contains(where: { $0.specId == specID }) else { throw NativeAutomationError("auto_agent_missing") }
    if !runID.isEmpty && !directory.targets(for: specID, origin: origin).contains(where: { $0.id == runID }) {
      throw NativeAutomationError("auto_target_missing")
    }
    if !chatID.isEmpty {
      if let key = directory.chatBlock(specID: specID, routine: original) { throw NativeAutomationError(key) }
      guard directory.chats.contains(where: { $0.id == chatID }) else { throw NativeAutomationError("auto_target_missing") }
    }

    let expr = schedule.expression
    let timeZone = zone.trimmingCharacters(in: .whitespacesAndNewlines)
    if scheduled {
      guard !expr.isEmpty, expr.utf16.count <= 120 else { throw NativeAutomationError("auto_schedule_required") }
      let optional = original != nil && original?.match?["timeZone"] == nil
      guard (timeZone.isEmpty && optional) || (timeZone.utf16.count <= 80 && TimeZone(identifier: timeZone) != nil)
      else { throw NativeAutomationError("auto_invalid_zone") }
    }

    let chat = chatID.isEmpty ? nil : chatID
    guard let row = original else {
      let plan = RoutineCreateRequest.Plan(
        instructions: body, runsIn: runID.isEmpty ? .new(.init()) : .session(.init(sessionId: runID)),
        resultsTo: .init(session: inSession, briefing: inBriefing, chat: chat), silentWhenIdle: silent)
      return .create(.init(title: name, agentSpecId: specID, kind: .cron, scheduleExpr: expr,
                           match: .init(timeZone: timeZone), plan: plan))
    }

    guard var plan = row.plan, origin == .owner || (origin == .builtin && row.agentSpecId == specID) else {
      throw NativeAutomationError("auto_unavailable")
    }
    if case .undocumented = plan.runsIn { throw NativeAutomationError("auto_target_missing") }
    if instructions != originalInstructions { plan.instructions = body }
    plan.runsIn = runID.isEmpty ? .new(.init()) : .session(.init(sessionId: runID))
    plan.resultsTo = .init(session: inSession, briefing: inBriefing, chat: chat)
    plan.silentWhenIdle = silent
    let unchanged = row.scheduleExpr.map { NativeAutomationSchedule($0).expression == expr } ?? false
    var patch = RoutinePatchRequest(title: title == originalTitle ? row.title : name, agentSpecId: specID,
                                    scheduleExpr: scheduled && !unchanged ? expr : nil, plan: plan)
    if scheduled, !timeZone.isEmpty, timeZone != row.match?["timeZone"]?.stringValue {
      var match = try JSONValue.object(row.match ?? [:]).decode(as: RoutinePatchRequest.Match.self)
      match.timeZone = timeZone
      patch.match = match
    }
    return .update(row, patch)
  }
}

enum NativeAutomationSave {
  case create(RoutineCreateRequest)
  case update(Routine, RoutinePatchRequest)
}
