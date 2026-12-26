import SupaMecAPI
import SwiftUI

/// The one setup sheet's rows, the same for the superagent and every assistant (07 §16.6, web assistant-ui.js
/// renderSetup): program, model, standing instructions, skills, brain scope, eagerness, automations, then history.
/// A new assistant has only what the web's new-assistant form asks: name, program, model and instructions.
@MainActor
struct NativeSetupFields<Automations: View>: View {
  @Binding var draft: NativeSetupDraft
  let programs: NativeAssistantPrograms?
  let providers: [ReplaceConnectionResponse]
  let original: AgentSpec?
  let skills: String
  let editSkills: () -> Void
  let openNotes: () -> Void
  let openHistory: () -> Void
  @ViewBuilder let automations: () -> Automations

  @State private var editingModel = false
  @State private var showingHelp = false

  var body: some View {
    Form {
      if original == nil {
        Section {
          TextField(sessionText("setup_name"), text: $draft.name)
            .accessibilityIdentifier("setup.name")
        }
      }
      row("program", "setup_program") { programField } action: { launchHelp }
      row("model", "setup_model") { modelField } action: {
        Button(sessionText("setup_change")) { editingModel.toggle() }
      }
      row("description", "setup_description") {
        TextField("", text: $draft.descriptionText, prompt: Text(sessionText("setup_description_ph")), axis: .vertical)
          .labelsHidden()
          .lineLimit(1...3)
          .accessibilityLabel(sessionText("setup_description"))
          .accessibilityIdentifier("setup.description")
      }
      row("permission", "setup_permission") {
        Picker(sessionText("setup_permission"), selection: $draft.workspacePermission) {
          Text(sessionText("setup_perm_readonly")).tag("read_only")
          Text(sessionText("setup_perm_worktree")).tag("accept_edits")
        }
        .labelsHidden()
        .accessibilityIdentifier("setup.permission")
      }
      row("brief", "setup_brief") {
        TextEditor(text: $draft.instructions)
          .font(.body)
          .scrollContentBackground(.hidden)
          .frame(minHeight: 64)
          .accessibilityLabel(sessionText("setup_brief"))
          .accessibilityIdentifier("setup.instructions")
      }
      row("limits", "setup_turn_limits") {
        HStack(spacing: 10) {
          limitField("setup_limit_steps", standard: "12", text: $draft.maxTurnsText)
          limitField("setup_limit_tokens", standard: "160000", text: $draft.maxTokensText)
          limitField("setup_limit_seconds", standard: "120", text: $draft.timeoutSecondsText)
        }
      } action: {
        Button(sessionText("setup_limit_restore")) {
          draft.maxTurnsText = ""
          draft.maxTokensText = ""
          draft.timeoutSecondsText = ""
        }
      }
      if original != nil {
        row("skills", "setup_skills") {
          Text(verbatim: skills)
        } action: {
          Button(sessionText("setup_edit"), action: editSkills)
        }
        row("scope", "setup_scope") { scopeField } action: {
          Button(sessionText("docs_notes") + " →", action: openNotes)
            .accessibilityIdentifier("setup.notes")
        }
        row("level", "level_title") {
          NativeLevelBar(value: draft.autonomy.rawValue, inherited: false, global: false, update: { raw in
            let level = HarnessPatchSpecRequest.Autonomy(rawValue: raw)
            if level.undocumentedValue == nil { draft.autonomy = level }
          }, title: sessionText("setup_eager"), inForm: true, choices: HarnessPatchSpecRequest.Autonomy.wireValues.map(\.1))
        }
        Section {
          automations()
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("setup.row.automations")
        }
        Section {
          Button(sessionText("setup_history"), action: openHistory)
            .buttonStyle(.borderless).foregroundStyle(Theme.agent)
            .frame(maxWidth: .infinity)
            .accessibilityIdentifier("setup.history")
        }
      }
    }
    .formStyle(.grouped)
  }

  /// The default shows inside the empty box, so there is one place to type.
  private func limitField(_ title: String, standard: String, text: Binding<String>) -> some View {
    VStack(alignment: .leading, spacing: 3) {
      Text(sessionText(title)).font(.caption2).foregroundStyle(.secondary)
      TextField("", text: text, prompt: Text(verbatim: standard)).textFieldStyle(.roundedBorder).labelsHidden()
        .accessibilityLabel(sessionText(title))
    }
  }

  private func row<Content: View, Action: View>(
    _ id: String, _ title: String, @ViewBuilder content: () -> Content,
    @ViewBuilder action: () -> Action = { EmptyView() }
  ) -> some View {
    Section {
      VStack(alignment: .leading, spacing: 8) {
        HStack {
          Text(sessionText(title)).font(.caption.weight(.semibold)).foregroundStyle(Theme.muted)
          Spacer()
          action().font(.caption.weight(.semibold)).buttonStyle(.borderless).foregroundStyle(Theme.agent)
        }
        content()
      }
      .accessibilityElement(children: .contain)
      .accessibilityIdentifier("setup.row." + id)
    }
  }

  private var programField: some View {
    let choices = programs?.choices.filter { original?.role != "chief" || $0 != "default" } ?? []
    let name = { (id: String) in
      if let providerID = NativeAssistantPrograms.providerID(id) {
        return providers.first { $0.id == providerID }?.name ?? sessionText("settings_provider")
      }
      return programs?.name(id) ?? NativeAssistantPrograms.label(id)
    }
    return Picker(sessionText("setup_program"), selection: $draft.program) {
      if original == nil { Text(sessionText("mac_assistant_program")).tag("") }
      ForEach(choices, id: \.self) { id in
        Text(verbatim: name(id)).tag(id)
      }
      if !draft.program.isEmpty && !choices.contains(draft.program) {
        Text(verbatim: name(draft.program)).tag(draft.program)
      }
    }
    .labelsHidden()
    .fixedSize()
    .disabled(programs == nil)
    .accessibilityIdentifier("setup.program")
  }

  @ViewBuilder private var launchHelp: some View {
    if let supported = programs?.probe.programs, !supported.isEmpty {
      Button { showingHelp.toggle() } label: { Image(systemName: "questionmark.circle") }
        .buttonStyle(.borderless)
        .help(sessionText("setup_local_programs", ["n": String(supported.count)]))
        .accessibilityLabel(sessionText("setup_local_programs", ["n": String(supported.count)]))
        .popover(isPresented: $showingHelp, arrowEdge: .trailing) {
          VStack(alignment: .leading, spacing: 10) {
            Text(sessionText("setup_local_programs", ["n": String(supported.count)])).font(.headline)
            Text(sessionText("setup_local_instructions")).font(.callout).foregroundStyle(.secondary)
              .fixedSize(horizontal: false, vertical: true)
            Text(verbatim: supported.map(\.label).joined(separator: " · ")).font(.callout)
          }
          .textSelection(.enabled)
          .padding(16).frame(width: 380, alignment: .leading)
        }
    }
  }

  /// web data/workspace.js modelName.
  private var defaultModel: String {
    sessionText(NativeAssistantPrograms.followsMec(draft.program) ? "setup_main_model" : "setup_default_model")
  }

  @ViewBuilder private var modelField: some View {
    let model = draft.modelID
    Text(verbatim: model.isEmpty ? defaultModel : sessionText("setup_model_bound", ["model": model]))
    if editingModel {
      HStack {
        TextField(sessionText("setup_model"), text: $draft.model, prompt: Text(defaultModel))
          .textFieldStyle(.roundedBorder)
          .labelsHidden()
          .accessibilityIdentifier("setup.model")
        Menu {
          Button(defaultModel) { draft.model = "" }
          ForEach(providers.filter { $0.id == NativeAssistantPrograms.providerID(draft.program) }, id: \.id) { provider in
            let models = ([provider.defaultModel].compactMap { $0 } + provider.models).reduce(into: [String]()) {
              if !$1.isEmpty && !$0.contains($1) { $0.append($1) }
            }
            if !models.isEmpty {
              Section(provider.name) {
                ForEach(models, id: \.self) { id in
                  Button(provider.name + " · " + id) { draft.model = id }
                }
              }
            }
          }
        } label: {
          Image(systemName: "list.bullet")
        }
        .menuStyle(.borderlessButton).fixedSize()
        .help(sessionText("mac_assistant_models")).accessibilityLabel(sessionText("mac_assistant_models"))
      }
    }
  }

  @ViewBuilder private var scopeField: some View {
    let limited = SuperAgentSpec.isExternalCliRuntime(draft.program)
    HStack(spacing: 2) {
      ForEach(NativeSetupDraft.scopes, id: \.self) { value in
        let selected = draft.scope == value
        Button { draft.scope = value } label: {
          Text(NativeSetupDraft.scopeName(value))
            .font(.callout.weight(selected ? .semibold : .regular))
            .foregroundStyle(selected ? Theme.ink : Theme.muted)
            .padding(.horizontal, 12).frame(height: 26)
            .background(selected ? Color(nsColor: .controlBackgroundColor) : .clear, in: Capsule())
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .disabled(limited && value == "owner")
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityIdentifier("setup.scope." + value)
      }
    }
    .padding(3)
    .background(Theme.ink.opacity(0.07), in: Capsule())
    if limited {
      Text(sessionText("assistant_cli_scope_limit")).font(.caption).foregroundStyle(.secondary)
        .fixedSize(horizontal: false, vertical: true)
    }
  }
}

/// The skills a spec may use, counted by where they live (07 §16.3, web data/workspace.js skillSummary).
func nativeSkillSummary(_ names: [String], catalog: [ListSkillsResponse.Item]?) -> String {
  guard let catalog else { return names.isEmpty ? sessionText("setup_empty") : names.joined(separator: " · ") }
  let enabled = catalog.filter { names.contains($0.name) }
  if !enabled.isEmpty && enabled.count == catalog.count {
    return sessionText("setup_skills_all", ["n": String(catalog.count)])
  }
  func count(_ sources: ListSkillsResponse.Item.Source...) -> Int { enabled.filter { sources.contains($0.source) }.count }
  let shared = count(.shared, .learned, .builtin), own = count(.cli), packs = count(.pack)
  let parts = [
    shared > 0 ? sessionText("setup_skills_shared", ["n": String(shared)]) : nil,
    own > 0 ? sessionText("setup_skills_own", ["n": String(own)]) : nil,
    count(.workspace) > 0 ? sessionText("setup_skills_repo") : nil,
    packs > 0 ? sessionText("setup_skills_pack", ["n": String(packs)]) : nil,
  ].compactMap { $0 }
  return parts.isEmpty ? sessionText("setup_empty") : parts.joined(separator: " · ")
}
