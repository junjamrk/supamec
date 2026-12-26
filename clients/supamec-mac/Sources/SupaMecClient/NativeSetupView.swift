import SupaMecAPI
import SwiftUI

@MainActor
struct NativeSetupView: View {
  let context: SessionContext
  let specID: String?

  var body: some View {
    if let owner = context.navigation.chief?.owner {
      NativeSetupEditor(context: context, owner: owner, specID: specID)
        .id(owner).id(specID)
        .id(ObjectIdentifier(context.client))
    } else {
      NativeAssistantNotice(message: sessionText("session_missing")).padding()
    }
  }
}

@MainActor
private struct NativeSetupEditor: View {
  let context: SessionContext
  let owner: String
  let specID: String?

  private enum Destination {
    case notes
    case history
    case reload
    case close
  }

  private enum Write: Equatable {
    case save
    case restore(Int)
  }

  @State private var pending: Destination?
  @State private var write: Write?
  @State private var original: GetHarnessSpecResponse?
  @State private var draft = NativeSetupDraft()
  @State private var programs: NativeAssistantPrograms?
  @State private var providers: [ReplaceConnectionResponse] = []
  @State private var skills: [ListSkillsResponse.Item]?
  @State private var history: [AgentSpecRevision]?
  @State private var historyError: String?
  @State private var showingHistory = false
  @State private var showingSkills = false
  @State private var version = UUID()
  @State private var catalogVersion = UUID()
  @State private var loading = false
  @State private var catalogLoading = true
  @State private var catalogFailed = false
  @State private var errorMessage: String?
  @State private var needsReload = false
  @State private var saved = false

  private var active: Bool {
    let expected = specID.map(SessionSheet.setup) ?? .customAssistant
    return !Task.isCancelled && context.navigation.sheet == expected && context.navigation.chief?.owner == owner
  }

  private var dirty: Bool { draft != NativeSetupDraft(original?.spec) }
  private var creating: Bool { specID == nil }
  private var busy: Bool { write != nil }
  private var validation: String? { draft.validation(creating: creating) }

  private var fields: Binding<NativeSetupDraft> {
    Binding(get: { draft }, set: { updated in
      var next = updated
      if next.program != draft.program && next.model == draft.model { next.model = "" }
      if next.scope == "owner" && SuperAgentSpec.isExternalCliRuntime(next.program) {
        next.scope = next.program == draft.program ? draft.scope : "work"
      }
      draft = next
    })
  }

  private var canSave: Bool {
    guard !busy, !loading, !needsReload, dirty, validation == nil, !draft.cleanName.isEmpty, !draft.program.isEmpty else {
      return false
    }
    if !creating && original?.revision == nil { return false }
    return draft.program == original?.spec.runtimeId || programs?.choices.contains(draft.program) == true
  }

  var body: some View {
    VStack(spacing: 0) {
      header
      Divider()
      if let errorMessage {
        if needsReload {
          NativeAssistantNotice(message: errorMessage, retryLabel: sessionText("mac_assistant_reload")) { navigate(.reload) }
            .padding(12)
        } else {
          NativeAssistantNotice(message: errorMessage).padding(12)
        }
      }
      if catalogFailed {
        NativeAssistantNotice(message: sessionText("mac_assistant_catalogError")) { catalogVersion = UUID() }
          .padding(12)
      }
      content
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .disabled(busy)
      Divider()
      footer
    }
    .frame(minWidth: 560, idealWidth: 620, minHeight: 480, idealHeight: 840)
    .background(Color(nsColor: .windowBackgroundColor))
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("setup.sheet")
    .interactiveDismissDisabled(dirty || busy)
    .task(id: version) { await load() }
    .task(id: catalogVersion) { await loadCatalog() }
    .task(id: write) {
      if let write { await perform(write) }
    }
    .sheet(isPresented: $showingSkills, onDismiss: { Task { await reloadSpec() } }) {
      if let specID {
        VStack(alignment: .leading, spacing: 0) {
          NativeSkillGrants(context: context, specID: specID).padding(18)
          Spacer(minLength: 0)
          Divider()
          HStack {
            Spacer()
            Button(sessionText("setup_close")) { showingSkills = false }.keyboardShortcut(.cancelAction)
          }
          .padding(14)
        }
        .frame(width: 520, height: 520)
      }
    }
    .sheet(isPresented: $showingHistory) {
      NativeSetupHistory(title: original?.spec.name ?? "", revisions: history, error: historyError,
                         restore: { revision in
                           if !busy && !needsReload { write = .restore(revision) }
                         }, close: { showingHistory = false })
        .disabled(busy || needsReload)
    }
    .confirmationDialog(sessionText("mac_assistant_dirty"), isPresented: Binding(
      get: { pending != nil }, set: { if !$0 { pending = nil } }
    ), titleVisibility: .visible, presenting: pending) { destination in
      Button(sessionText("mac_assistant_discard"), role: .destructive) { move(to: destination) }
      Button(sessionText("session_cancel"), role: .cancel) {}
    }
  }

  private var header: some View {
    VStack(alignment: .leading, spacing: 4) {
      Text(creating ? sessionText("setup_new_assistant") :
        [sessionText("setup_title"), original?.spec.name].compactMap { $0 }.joined(separator: " · "))
        .font(.title3.weight(.semibold)).lineLimit(1).accessibilityAddTraits(.isHeader)
      Text(sessionText("setup_note")).font(.callout).foregroundStyle(.secondary)
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .padding(.horizontal, 18).padding(.vertical, 14)
  }

  @ViewBuilder
  private var content: some View {
    if loading || (!creating && original == nil) {
      if errorMessage == nil { ProgressView(sessionText("tree_loading")) }
    } else {
      NativeSetupFields(
        draft: fields, programs: programs, providers: providers, original: original?.spec,
        skills: nativeSkillSummary(original?.spec.skills ?? [], catalog: skills),
        editSkills: { showingSkills = true },
        openNotes: { navigate(.notes) },
        openHistory: { navigate(.history) }
      ) {
        if let specID { NativeAutomationList(context: context, specID: specID) }
      }
    }
  }

  private var footer: some View {
    HStack(spacing: 10) {
      if busy || catalogLoading { ProgressView().controlSize(.small) }
      if let validation {
        Text(validation).font(.callout).foregroundStyle(.red)
      } else if saved && !dirty {
        Label(sessionText("session_edited"), systemImage: "checkmark.circle.fill").foregroundStyle(.secondary)
      }
      Spacer()
      Button(sessionText(dirty || creating ? "session_cancel" : "setup_close")) { navigate(.close) }
        .keyboardShortcut(.cancelAction)
        .accessibilityIdentifier("setup.close")
      Button(sessionText(creating ? "session_add" : "setup_save")) {
        if canSave { write = .save }
      }
      .keyboardShortcut(.return, modifiers: .command)
      .buttonStyle(.borderedProminent)
      .disabled(!canSave)
      .accessibilityIdentifier("setup.save")
    }
    .padding(16).disabled(busy)
  }

  private func navigate(_ destination: Destination) {
    guard !busy else { return }
    if dirty { pending = destination } else { move(to: destination) }
  }

  private func move(to destination: Destination) {
    guard active else { return }
    draft = NativeSetupDraft(original?.spec)
    errorMessage = nil
    saved = false
    switch destination {
    case .close: context.navigation.sheet = nil
    case .notes:
      if let specID { context.navigation.sheet = .notes(specID) }
    case .reload:
      version = UUID()
      catalogVersion = UUID()
    case .history:
      showingHistory = true
      Task { await loadHistory() }
    }
  }

  private func loadCatalog() async {
    catalogLoading = true
    catalogFailed = false
    async let runtime = context.client.send(CoreAPI.probeRuntimes(), timeout: 45)
    async let models = context.client.send(CoreAPI.listConnections())
    async let catalog = context.client.send(CoreAPI.listSkills())
    do {
      let value = try await models
      guard active else { return }
      providers = value.providers
    } catch {
      guard active else { return }
      catalogFailed = true
    }
    do {
      let value = try await runtime
      guard active else { return }
      programs = NativeAssistantPrograms(probe: value)
    } catch {
      guard active else { return }
      catalogFailed = true
    }
    let items = try? await catalog.items
    guard active else { return }
    skills = items
    catalogLoading = false
  }

  /// The spec as the web reads it (`/api/harness/specs`); its revision comes from the spec's own read.
  private func fetchSpec(_ specID: String) async throws -> GetHarnessSpecResponse {
    async let list = context.client.send(CoreAPI.listHarnessSpecs())
    async let detail = context.client.send(CoreAPI.getHarnessSpec(specId: specID))
    let (specs, current) = try await (list.specs, detail)
    let spec = specs.first { $0.specId == specID } ?? current.spec
    guard spec.owner == owner, current.spec.specId == specID else { throw CoreError.identityChanged }
    return GetHarnessSpecResponse(revision: current.revision, spec: spec)
  }

  private func load() async {
    guard let specID else { return }
    loading = true
    needsReload = false
    do {
      let result = try await fetchSpec(specID)
      guard active else { return }
      original = result
      draft = NativeSetupDraft(result.spec)
      needsReload = result.revision == nil
      errorMessage = needsReload ? sessionText("mac_assistant_noRevision") : nil
    } catch {
      guard active else { return }
      needsReload = true
      errorMessage = NativeAssistantIssue.describe(error)
    }
    loading = false
  }

  /// Skill grants write the spec, so its revision moves; edits in progress stay.
  private func reloadSpec() async {
    guard let specID, !busy else { return }
    do {
      let result = try await fetchSpec(specID)
      guard active else { return }
      let edited = dirty ? draft : nil
      original = result
      draft = edited ?? NativeSetupDraft(result.spec)
      if result.revision == nil {
        needsReload = true
        errorMessage = sessionText("mac_assistant_noRevision")
      }
    } catch {
      guard active else { return }
      errorMessage = NativeAssistantIssue.describe(error)
    }
  }

  private func loadHistory() async {
    guard let specID else { return }
    history = nil
    historyError = nil
    do {
      let revisions = try await context.client.send(CoreAPI.listHarnessSpecRevisions(specId: specID)).items
        .sorted { $0.revision > $1.revision }
      guard active else { return }
      guard revisions.allSatisfy({ $0.spec.specId == specID && $0.spec.owner == owner }),
            Set(revisions.map(\.revision)).count == revisions.count else { throw CoreError.badResponse }
      guard revisions.first?.revision == original?.revision else { throw NativeAssistantIssue.changed }
      history = revisions
    } catch {
      guard active else { return }
      historyError = NativeAssistantIssue.describe(error)
    }
  }

  private func perform(_ operation: Write) async {
    defer { write = nil }
    guard active else { return }
    errorMessage = nil
    saved = false
    do {
      let result: GetHarnessSpecResponse
      switch operation {
      case .save:
        let updated: AgentSpecWriteResult
        if let specID {
          guard let original, original.spec.specId == specID else { throw CoreError.identityChanged }
          updated = try await draft.update(original, client: context.client)
        } else {
          updated = try await context.client.send(draft.createRequest, serverMessages: true)
        }
        result = GetHarnessSpecResponse(revision: updated.revision, spec: updated.spec)
      case .restore(let revision):
        guard let specID, let latest = original?.revision, history?.first?.revision == latest,
              history?.dropFirst().contains(where: { $0.revision == revision }) == true else {
          throw NativeAssistantIssue.changed
        }
        let body = RollbackHarnessSpecBody(revision: revision, expectedRevision: latest)
        let restored = try await context.client.send(CoreAPI.rollbackHarnessSpec(specId: specID, body),
                                                     serverMessages: true)
        result = GetHarnessSpecResponse(revision: restored.revision, spec: restored.spec)
        showingHistory = false
      }
      guard active else { return }
      guard result.spec.owner == owner, !result.spec.specId.isEmpty, specID == nil || result.spec.specId == specID else {
        throw NativeAssistantIssue.unconfirmed
      }
      original = result
      draft = NativeSetupDraft(result.spec)
      saved = true
      await context.refresh()
      guard active else { return }
      if creating {
        context.navigation.sheet = .setup(result.spec.specId)
      } else if result.revision == nil {
        needsReload = true
        errorMessage = sessionText("mac_assistant_noRevision")
      }
    } catch {
      guard active else { return }
      if case .restore = operation { historyError = NativeAssistantIssue.describe(error) }
      switch error {
      case CoreError.badStatus(409) where !creating, CoreError.server(409, _, _) where !creating, NativeAssistantIssue.changed:
        needsReload = true
        errorMessage = sessionText("mac_assistant_conflict")
      default:
        errorMessage = NativeAssistantIssue.describe(error)
      }
    }
  }
}
