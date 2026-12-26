import SupaMecAPI
import SwiftUI

/// 关于你, as brain-ui.js `aboutYou`: identity, what it learned, what you told it, and the fixed hard rule.
@MainActor
struct NativeBrainAbout: View {
  @ObservedObject var model: NativeBrainModel
  @State private var showImportSheet = false
  @State private var showCascadeForgetSheet = false

  var body: some View {
    let data = model.data
    let identity = data.identity
    let preferences = data.preferences ?? []
    let styles = (data.memory ?? []).filter { $0.section == .soul }
    let told = (data.memory ?? []).filter { $0.id != identity?.id && $0.section != .soul }
    let preferenceFailed = data.failed.contains(.preferences)
    let anyLearned = preferenceFailed || !preferences.isEmpty || !styles.isEmpty
    if data.failed.contains(.memory) {
      NativeBrainMessage(text: NativeBrainPart.memory.failure, retry: { model.start(.reload) })
      if anyLearned { learned(preferences, styles, failed: preferenceFailed) }
    } else if data.memory != nil {
      HStack(spacing: 8) {
        Spacer()
        Button(role: .destructive) {
          showCascadeForgetSheet = true
        } label: {
          Label(sessionText("brain_cascade_forget_btn"), systemImage: "trash.slash")
        }
        .buttonStyle(.bordered)
        .controlSize(.small)
        .disabled(model.busy)
        .accessibilityIdentifier("native.brain.cascadeForgetBtn")

        Button {
          showImportSheet = true
        } label: {
          Label(sessionText("brain_import_btn"), systemImage: "square.and.arrow.down")
        }
        .buttonStyle(.bordered)
        .controlSize(.small)
        .disabled(model.busy)
        .accessibilityIdentifier("native.brain.importBtn")
      }
      .sheet(isPresented: $showImportSheet) {
        NativeBrainImportSheet(
          client: model.context.client,
          onImported: { model.start(.reload) },
          onClose: { showImportSheet = false }
        )
      }
      .sheet(isPresented: $showCascadeForgetSheet) {
        NativeCascadingForgetSheet(
          client: model.context.client,
          onPurged: { model.start(.reload) },
          onClose: { showCascadeForgetSheet = false }
        )
      }
      NativeBrainCard(tint: .accentColor) {
        HStack(spacing: 8) {
          NativeBrainTag(text: sessionText("brain_identity"), tint: .accentColor)
          Text(sessionText("brain_who")).font(.headline).accessibilityAddTraits(.isHeader)
          Spacer()
          Button(sessionText("brain_edit_identity")) { model.present(.edit(.identity(identity))) }
            .buttonStyle(.link).disabled(model.busy)
            .accessibilityLabel(sessionText("mac_brain_editIdentity"))
            .accessibilityIdentifier("native.brain.identity.edit")
        }
        Text(identity?.value ?? sessionText("brain_empty")).textSelection(.enabled).lineSpacing(3)
        Text(sessionText("brain_owner_only")).font(.callout).foregroundStyle(.secondary)
      }
      learned(preferences, styles, failed: preferenceFailed)
      NativeBrainSection(title: sessionText("brain_told"))
      ForEach(told, id: \.id) { record in
        NativeBrainMemoryCard(model: model, row: record)
      }
      // Core's outbound red lines are fixed code, not memory, so they show as one constant row.
      NativeBrainCard {
        NativeBrainItem(badge: sessionText("brain_rule"), tint: .orange, title: sessionText("settings_rule_title"),
                        meta: sessionText("brain_rule_meta")) { EmptyView() }
      }
    }
  }

  @ViewBuilder
  private func learned(_ preferences: [LearnedPreference], _ styles: [MemoryRecord], failed: Bool) -> some View {
    NativeBrainSection(title: sessionText("brain_learned"), note: sessionText("brain_learned_note"),
                       empty: !failed && preferences.isEmpty && styles.isEmpty)
    if failed { NativeBrainMessage(text: NativeBrainPart.preferences.failure, retry: { model.start(.reload) }) }
    ForEach(preferences, id: \.preferenceId) { row in
      let kind = row.kind.undocumentedValue ?? sessionText("pref_kind_" + row.kind.rawValue)
      let origin = row.kind.undocumentedValue == nil
        ? sessionText("pref_origin_" + row.kind.rawValue, ["n": String(row.evidence.count)]) : nil
      NativeBrainCard {
        NativeBrainItem(badge: kind, tint: .green, title: row.statement, meta: origin) {
          Button(sessionText("brain_incorrect")) { model.start(.retract(row)) }
            .disabled(model.busy)
            .accessibilityIdentifier("native.brain.preference." + row.preferenceId)
        }
      }
    }
    ForEach(styles, id: \.id) { record in
      NativeBrainMemoryCard(model: model, row: record)
    }
  }
}

@MainActor
private struct NativeBrainMemoryCard: View {
  @ObservedObject var model: NativeBrainModel
  let row: MemoryRecord
  @State private var confirm = false

  var body: some View {
    let learned = row.section == .soul
    let editable = !row.key.isEmpty && row.section.undocumentedValue == nil
    let kind = row.section.undocumentedValue ?? sessionText("memory_section_" + row.section.rawValue)
    let origin = nativeBrainSource(row.sourceRef)
    let readonly = editable ? "" : sessionText("brain_readonly")
    NativeBrainCard {
      NativeBrainItem(badge: kind, tint: learned ? .green : .secondary, title: row.value, meta: origin) {
        if !learned {
          Button(sessionText("brain_edit")) { model.present(.edit(.record(row))) }
            .disabled(model.busy || !editable).help(readonly)
        }
        Button(sessionText(learned ? "brain_incorrect" : "brain_forget")) { confirm = true }
          .disabled(model.busy || !editable).help(readonly)
          .confirmationDialog(sessionText("brain_confirm_forget"), isPresented: $confirm, titleVisibility: .visible) {
            Button(sessionText("brain_forget"), role: .destructive) { model.start(.forget(row)) }
            Button(sessionText("brain_cancel"), role: .cancel) {}
          } message: { Text(row.value) }
      }
    }
  }
}

@MainActor
struct NativeBrainEditor: View {
  @ObservedObject var model: NativeBrainModel
  let edit: NativeBrainEdit
  @State private var draft: String
  @FocusState private var focused: Bool

  init(model: NativeBrainModel, edit: NativeBrainEdit) {
    self.model = model
    self.edit = edit
    _draft = State(initialValue: edit.original?.value ?? "")
  }

  private var label: String {
    if case .identity = edit { return sessionText("mac_brain_editIdentity") }
    return sessionText("brain_edit_memory")
  }

  var body: some View {
    let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
    let valid = !text.isEmpty && text.utf16.count <= 2_000
    VStack(alignment: .leading, spacing: 14) {
      Text(label).font(.title3.bold()).accessibilityAddTraits(.isHeader)
      if case .identity = edit {
        Label(sessionText("brain_owner_only"), systemImage: "lock").foregroundStyle(.secondary)
      }
      TextEditor(text: $draft).font(.body).focused($focused)
        .frame(minHeight: 140, idealHeight: 180).padding(6)
        .background(Color(nsColor: .textBackgroundColor), in: RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Color.secondary.opacity(0.3)))
        .accessibilityLabel(label).accessibilityIdentifier("native.brain.editor")
        .disabled(model.busy)
      if !valid && !draft.isEmpty {
        Text(sessionText("brain_memory_length", ["max": "2000"])).foregroundStyle(.red)
      }
      if let error = model.error { NativeBrainMessage(text: error) }
      HStack {
        Text(sessionText("mac_brain_length", ["n": String(text.utf16.count), "max": "2000"]))
          .font(.caption.monospacedDigit()).foregroundStyle(.secondary)
        Spacer()
        if model.busy { ProgressView().controlSize(.small) }
        Button(sessionText("brain_cancel")) { model.panel = nil; model.error = nil }
          .keyboardShortcut(.cancelAction).disabled(model.busy)
        Button(sessionText("brain_save")) { model.start(.save(edit, text)) }
          .keyboardShortcut(.defaultAction).disabled(model.busy || !valid)
      }
    }.padding(22).frame(width: 490).interactiveDismissDisabled(model.busy)
      .onAppear { focused = true }
  }
}
