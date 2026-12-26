import SupaMecAPI
import SwiftUI

/// A session page's header as the web draws it (session-view.js sessionHeader): avatar, title, source and scenario
/// badges and the page's subtitle, then the session's own controls with the page's label (conversation-ui.js,
/// worktree-ui.js, workspace-ui.js).
@MainActor
struct NativeSessionHeader: View {
  let context: SessionContext
  let row: SessionRecord
  /// The person's role from their card; the web puts it before `conv_separate`.
  var role: String? = nil

  private var page: (subtitle: String, label: String, tools: [NativeSessionTool]) {
    switch row.kind {
    case .person:
      let parts = [role ?? "", sessionText("conv_separate")].filter { !$0.isEmpty }
      return (parts.joined(separator: " · "), "conv_person", [.mute])
    case .group: return (sessionText("conv_audience"), "conv_group", [.mute])
    case .connection: return (sessionText("conv_connection"), "conv_github", [])
    case .app: return (sessionText("conv_pack_header"), "conv_pack", [])
    default: return (row.parent ?? "", "level_title", [.documents, .mute, .pin])
    }
  }

  private var scenario: String {
    switch row.kind {
    case .app: return "apps"
    case .connection: return "github"
    default: return row.scenario
    }
  }

  var body: some View {
    let page = page
    VStack(spacing: 0) {
      HStack(spacing: 12) {
        NativeSessionIcon(row: row, size: 44)
        VStack(alignment: .leading, spacing: 3) {
          HStack(spacing: 8) {
            Text(verbatim: sessionCatalogLabel(row.title)).font(Theme.font(18, .bold)).lineLimit(1)
            if let source = sessionSourceBadge(row) {
              Badge(text: source, foreground: Theme.muted, background: Theme.ink.opacity(0.07))
            }
            Badge(text: sessionText("scenario_" + scenario), foreground: Theme.agent, background: Theme.purple)
          }
          if !page.subtitle.isEmpty {
            Text(verbatim: page.subtitle).font(Theme.font(12)).foregroundStyle(.secondary).lineLimit(1)
          }
        }
        Spacer(minLength: 0)
      }
      .padding(.horizontal, 20).padding(.top, 16)
      NativeSessionControls(context: context, row: row, title: sessionText(page.label), tools: page.tools)
    }
  }
}

enum NativeSessionTool {
  case documents, mute, pin
}

@MainActor
struct NativeSessionControls: View {
  let context: SessionContext
  let row: SessionRecord?
  let title: String?
  let tools: [NativeSessionTool]
  let compact: Bool
  @ObservedObject private var navigation: SessionNavigation
  @State private var saving = false
  @State private var notice: String?

  init(context: SessionContext, row: SessionRecord? = nil, title: String? = nil,
       tools: [NativeSessionTool] = [], compact: Bool = false) {
    self.context = context
    self.row = row
    self.title = title
    self.tools = tools
    self.compact = compact
    _navigation = ObservedObject(wrappedValue: context.navigation)
  }

  private var inherited: String? {
    guard let defaults = navigation.defaults else { return nil }
    switch row?.kind {
    case .person: return defaults.person.rawValue
    case .group: return defaults.group.rawValue
    default: return defaults.level.rawValue
    }
  }

  var body: some View {
    HStack(spacing: 12) {
      if let value = row?.level?.rawValue ?? inherited {
        let bar = NativeLevelBar(value: value, inherited: row != nil && row?.level == nil,
                                 global: row == nil, update: setLevel, title: title)
        if let row {
          bar.accessibilityElement(children: .contain).accessibilityIdentifier("eager." + row.id)
        } else {
          bar
        }
        if row?.level != nil {
          Button { setLevel(nil) } label: {
            Image(systemName: "arrow.uturn.backward").frame(width: 23, height: 24).contentShape(Rectangle())
          }
          .buttonStyle(.plain).help(sessionText("level_reset"))
          .accessibilityLabel(sessionText("level_reset")).accessibilityIdentifier("level.reset")
        }
      } else {
        Button(sessionText("macPolicyUnavailable")) {
          Task { await navigation.refreshPolicy(context.client) }
        }.buttonStyle(.link)
      }
      if saving { ProgressView().controlSize(.small) }
      if !compact { Spacer(minLength: 0) }
      if let row, [.person, .group].contains(row.kind), row.canDeliver == true {
        NativeSessionAiLabelToggle(session: row, client: context.client) {
          await context.refresh()
        }
      }
      if let row {
        ForEach(tools, id: \.self) { tool in
          switch tool {
          case .documents:
            Button(sessionText("brain_knowledge")) { navigation.sheet = .knowledge(row.id) }
              .accessibilityIdentifier("session.documents")
          case .mute:
            Button(sessionText(row.muted ? "conv_unmute" : "conv_mute")) { patch(row, SessionPatch(muted: !row.muted)) }
              .accessibilityIdentifier("session.mute")
          case .pin:
            Button(sessionText(row.pinned ? "tree_unpin" : "tree_pin")) { patch(row, SessionPatch(pinned: !row.pinned)) }
              .accessibilityIdentifier("session.pin")
          }
        }
        .buttonStyle(.bordered).controlSize(.small)
      }
    }
    .disabled(saving)
    .font(Theme.font(12, .medium))
    .padding(.horizontal, compact ? 4 : 20).padding(.vertical, compact ? 0 : 10)
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier(row == nil ? "chief.default" : "session.controls")
    if let notice {
      Text(notice).font(.caption).foregroundStyle(.red).padding(.bottom, 6)
        .accessibilityIdentifier("session.notice")
    }
  }

  private func setLevel(_ value: String?) {
    if let row {
      patch(row, SessionPatch(level: value.map(SessionPatch.Level.init(rawValue:))), clear: value == nil)
    } else if let value {
      perform {
        let change = PolicyDialPatchRequest(scopeKey: "sessions", field: "autonomyLevel", value: .string(value))
        let answer = try await context.client.send(CoreAPI.patchPolicyDial(change))
        await navigation.refreshPolicy(context.client)
        guard navigation.defaults?.level.rawValue == value else { throw CoreError.badResponse }
        return answer.recheck
      }
    }
  }

  private func patch(_ row: SessionRecord, _ patch: SessionPatch, clear: Bool = false) {
    guard navigation.current == row else { return }
    perform {
      var request = CoreAPI.patchSession(sessionId: row.id, patch)
      // An omitted field leaves the preference unchanged. JSON null clears the override.
      if clear { request.body = .value(["level": JSONValue.null]) }
      let answer = try await context.client.send(request)
      await context.refresh()
      guard answer.session.id == row.id, answer.session.owner == row.owner,
            !clear || answer.session.level == nil else { throw CoreError.badResponse }
      return answer.recheck
    }
  }

  private func perform(_ action: @escaping @MainActor () async throws -> AutoUndoRecheck?) {
    guard !saving else { return }
    notice = nil
    saving = true
    Task {
      defer { saving = false }
      do { notice = recheckNotice(try await action()) } catch { notice = sessionText("macUpdateFailed") }
    }
  }
}

struct NativeLevelBar: View {
  let value: String
  let inherited: Bool
  let global: Bool
  let update: (String) -> Void
  /// The bar's label; the page names it ("对这个人", "这个助手"), else the default for its scope.
  var title: String? = nil
  /// A form row always has room for the bar. The setup form hung whenever something read the window's accessibility
  /// tree, and rows that choose between two layouts were what set it apart from the new-assistant form, which did not.
  var inForm = false
  /// A session's five levels; an assistant has no draft level (web agentLevels).
  var choices: [String] = SessionPatch.Level.wireValues.map(\.1)

  var body: some View {
    if inForm { bar } else {
      ViewThatFits(in: .horizontal) {
        bar
        Menu(label) {
          ForEach(choices, id: \.self) { choice in
            Button(sessionText("level_" + choice)) { update(choice) }
          }
        }
      }
    }
  }

  private var bar: some View {
    HStack(spacing: 9) {
      Text(title ?? sessionText(global ? "settings_default" : "level_title")).foregroundStyle(.secondary)
      HStack(spacing: 3) {
        ForEach(choices.indices, id: \.self) { index in
          let choice = choices[index]
          let filled = (choices.firstIndex(of: value) ?? -1) >= index
          Button { update(choice) } label: {
            Capsule().fill(filled ? Theme.agent : Theme.muted.opacity(0.8))
              .frame(width: 20, height: choice == value ? 9 : 6)
              .opacity(filled && inherited ? 0.86 : 1).frame(height: 24).contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .accessibilityIdentifier("level." + choice)
          .accessibilityLabel(sessionText("level_" + choice))
          .accessibilityAddTraits(choice == value ? .isSelected : [])
          .help(sessionText("level_" + choice) + " · " + sessionText("hint_" + choice))
        }
      }
      Text(label).foregroundStyle(Theme.agent)
    }.fixedSize()
  }

  private var label: String {
    let name = choices.contains(value) ? sessionText("level_" + value) : value
    return inherited ? name + " · " + sessionText("level_default") : name
  }
}

/// Core saved the setting but could not hold some pending automatic sends for approval; they will not be sent.
func recheckNotice(_ recheck: AutoUndoRecheck?) -> String? {
  let count = recheck?.failed.count ?? 0
  guard count > 0 else { return nil }
  return sessionText(count == 1 ? "recheck_failed_one" : "recheck_failed_many", ["n": String(count)])
}

extension PatchPolicyDialResponse {
  var recheck: AutoUndoRecheck? {
    switch self {
    case let .option1(reset): return reset.recheck
    case let .option2(saved): return saved.recheck
    }
  }
}

func autonomyLevelLabel(_ raw: String) -> String {
  let key = "level_" + raw
  let translated = sessionText(key)
  return translated == key ? raw : translated
}
