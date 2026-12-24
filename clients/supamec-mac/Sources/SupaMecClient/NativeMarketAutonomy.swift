import SwiftUI
import SupaMecAPI

@MainActor
struct NativeMarketAutonomy: View {
  typealias Cell = GetAutonomyResponse.Cell
  typealias Level = PutAutonomyBody.Level
  /// Core's own actions and audiences, in the web's order; each action a pack declares gets its own row below.
  private static let actions = ["local_work", "draft", "reply_1to1", "group_post", "pr_comment_push", "calendar_change", "computer_use"]
  private static let audiences = ["self", "known_1to1", "group", "external"]
  private static let levels = Level.wireValues.map(\.1)
  let scope: NativeMarketScope
  let packs: [ScenarioPackSummary]
  let apps: [MarketApp]
  let sessions: [SessionRecord]
  @StateObject private var policy = NativeMarketResource<GetAutonomyResponse>()
  @State private var saving = false
  @State private var error: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      if let problem = policy.error { NativeMarketFailure(message: problem, retry: load) }
      if let error { NativeMarketFailure(message: error).accessibilityIdentifier("settings.notice") }
      note
      if let result = policy.value {
        let rows = Self.actions.filter { action in result.cells.contains { $0.action == action } }
        if rows.isEmpty {
          Text(sessionText("settings_empty_matrix")).font(.callout).foregroundStyle(.secondary)
        } else {
          matrix(rows, result.cells)
        }
      }
      NativeMarketRow(symbol: "hand.raised", title: sessionText("settings_rule_title"),
                      badge: NativeMarketPill(text: sessionText("settings_rule"), color: .orange),
                      detail: sessionText("settings_rule_meta")) { EmptyView() }
      ForEach(packActions, id: \.action) { item in packAction(item.action, level: item.level) }
    }
    .disabled(saving || policy.loading)
    .task { await load() }
    NativeMarketComputer(scope: scope)
    NativeOutboundDaemonSettingsSection(scope: scope)
    NativeWeeklyDecisionLogSection(scope: scope)
  }

  private var note: some View {
    let bar = HStack(spacing: 0) {
      if let current = policy.value?.sessionDefaults.level.rawValue {
        NativeLevelBar(value: current, inherited: false, global: true) { raw in
          if raw != current { Task { await setDefault(raw) } }
        }
      } else if policy.loading || saving {
        ProgressView().controlSize(.small)
      }
    }
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("settings.default")
    let text = Text(sessionText("settings_eager_note")).font(.callout).fixedSize(horizontal: false, vertical: true)
    return ViewThatFits(in: .horizontal) {
      HStack(spacing: 16) { text; Spacer(minLength: 0); bar }
      VStack(alignment: .leading, spacing: 10) { text; bar }
    }
    .nativeMarketCard()
  }

  private func matrix(_ rows: [String], _ cells: [Cell]) -> some View {
    Grid(alignment: .leading, horizontalSpacing: 8, verticalSpacing: 8) {
      GridRow {
        Color.clear.frame(width: 1, height: 1)
        ForEach(Self.audiences, id: \.self) { audience in
          Text(sessionText("settings_audience_" + audience)).accessibilityAddTraits(.isHeader)
            .frame(maxWidth: .infinity)
        }
      }
      .font(.callout.weight(.medium)).foregroundStyle(.secondary)
      ForEach(rows, id: \.self) { action in
        GridRow {
          Text(sessionText("settings_action_" + action))
            .font(.callout).foregroundStyle(.secondary).lineLimit(nil).fixedSize(horizontal: false, vertical: true)
            .frame(minWidth: 96, alignment: .leading)
          ForEach(Self.audiences, id: \.self) { audience in
            if let cell = cells.first(where: { $0.action == action && $0.audience.rawValue == audience }) {
              cellMenu(cell)
            } else {
              Text(verbatim: "—").foregroundStyle(.secondary).frame(maxWidth: .infinity)
            }
          }
        }
      }
    }
    .nativeMarketCard()
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("settings.autonomy")
  }

  private func cellMenu(_ cell: Cell) -> some View {
    let title = sessionText("settings_action_" + cell.action) + " · " + audienceName(cell.audience)
    let level = nativeMarketLevel(cell.level.rawValue)
    let capped = cell.configured.rawValue != cell.level.rawValue
    let notice = capped ? sessionText("settings_capped", ["level": level]) : ""
    let tint = [0, 0.08, 0.16, 0.28, 0.42][Self.levels.firstIndex(of: cell.level.rawValue) ?? 0]
    return Menu {
      Text(verbatim: title)
      if capped { Text(verbatim: notice) }
      ForEach(Level.wireValues.map(\.0), id: \.self) { option in
        Button {
          Task { await set(cell, level: option) }
        } label: {
          if option.rawValue == cell.configured.rawValue {
            Label(nativeMarketLevel(option.rawValue), systemImage: "checkmark")
          } else {
            Text(nativeMarketLevel(option.rawValue))
          }
        }
      }
      Divider()
      Button(sessionText("settings_reset")) { Task { await set(cell, level: nil) } }
    } label: {
      Text(verbatim: level).font(.callout.weight(.semibold)).frame(maxWidth: .infinity)
    }
    .menuStyle(.borderlessButton)
    .menuIndicator(.hidden)
    .padding(.vertical, 7)
    .frame(minWidth: 86, maxWidth: .infinity)
    .background(Theme.agent.opacity(tint), in: RoundedRectangle(cornerRadius: 10))
    .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Color(nsColor: .separatorColor), lineWidth: 0.5))
    .help([title, sessionText(cell.source == .owner ? "mac_settings_custom" : "mac_settings_factory"), notice]
      .filter { !$0.isEmpty }.joined(separator: " · "))
    .accessibilityLabel(title)
    .accessibilityValue(level)
    .accessibilityIdentifier("settings.cell." + cell.action + "." + cell.audience.rawValue)
  }

  /// One entry per pack action, with the level all its cells share while none was changed by the owner.
  private struct PackAction { let action: String; let level: String? }

  private var packActions: [PackAction] {
    let cells = (policy.value?.cells ?? []).filter { $0.action.hasPrefix("scenario.") }
    var order = [String]()
    for cell in cells where !order.contains(cell.action) { order.append(cell.action) }
    return order.map { action in
      let group = cells.filter { $0.action == action }
      let shared = Set(group.map(\.configured.rawValue))
      let level = shared.count == 1 && group.allSatisfy { $0.source == .factory } ? shared.first : nil
      return PackAction(action: action, level: level.flatMap { Self.levels.contains($0) ? $0 : nil })
    }
  }

  /// "「下模拟单」 · 模拟交易": the action's label from its pack, and the pack's session where its own bar lives.
  private func packAction(_ action: String, level: String?) -> some View {
    let owners = packs.map { (id: $0.id, name: sessionCatalogLabel($0.displayName), labels: $0.uiLabels) } +
      apps.map { (id: $0.id, name: sessionCatalogLabel($0.name), labels: [String: String]()) }
    let owner = owners.filter { action.hasPrefix("scenario." + $0.id + ".") }.max { $0.id.count < $1.id.count }
    let id = String(action.dropFirst(("scenario." + (owner.map { $0.id + "." } ?? "")).count))
    let label = owner?.labels["action." + id] ?? (["reply", "review"].contains(id) ? sessionText("settings_pack_action_" + id) : id)
    let session = owner.flatMap { owner in sessions.first { $0.packId == owner.id } }
    let detail = owner.map { sessionText("settings_pack_action", ["action": label, "pack": $0.name]) }
      ?? id.split(separator: ".").joined(separator: " · ")
    let meta = level.map { sessionText("settings_pack_action_note", ["level": nativeMarketLevel($0)]) }
      ?? sessionText("settings_pack_action_each")
    return NativeMarketRow(symbol: "puzzlepiece.extension", title: sessionText("settings_pack_actions"), detail: detail, meta: meta) {
      if let session {
        Button(sessionText("settings_open_session")) { scope.open(session) }
          .accessibilityIdentifier("settings.packAction.open." + action)
      }
    }
  }

  private func audienceName(_ audience: Cell.Audience) -> String {
    audience.undocumentedValue ?? sessionText("settings_audience_" + audience.rawValue)
  }

  private func load() async {
    await policy.load(scope, "settings_empty_matrix") {
      try await scope.client.send(CoreAPI.getAutonomy())
    }
  }

  private func setDefault(_ value: String) async {
    await save {
      let body = PolicyDialPatchRequest(scopeKey: "sessions", field: "autonomyLevel", value: .string(value))
      let answer = try await scope.client.send(CoreAPI.patchPolicyDial(body))
      try scope.check()
      let updated = try await scope.client.send(CoreAPI.getAutonomy())
      guard updated.sessionDefaults.level.rawValue == value else { throw CoreError.badResponse }
      return (updated, answer.recheck)
    }
  }

  private func set(_ cell: Cell, level: Level?) async {
    await save {
      guard policy.value?.cells.contains(cell) == true else { throw CoreError.badResponse }
      let body = PutAutonomyBody(action: cell.action, audience: .init(rawValue: cell.audience.rawValue), level: level)
      let updated = try await scope.client.send(CoreAPI.putAutonomy(body))
      guard let match = updated.cells.first(where: { $0.action == cell.action && $0.audience == cell.audience }),
            level.map({ match.configured.rawValue == $0.rawValue }) ?? (match.source == .factory)
      else { throw CoreError.badResponse }
      return (updated, updated.recheck)
    }
  }

  private func save(operation: () async throws -> (GetAutonomyResponse, AutoUndoRecheck?)) async {
    guard !saving else { return }
    saving = true
    error = nil
    defer { saving = false }
    do {
      try scope.check(writing: true)
      let (updated, recheck) = try await operation()
      try scope.check()
      policy.replace(updated)
      error = recheckNotice(recheck)
      await scope.context.refresh()
    } catch {
      self.error = scope.failure(error, "mac_settings_policyFailed")
      await load()
    }
  }
}
