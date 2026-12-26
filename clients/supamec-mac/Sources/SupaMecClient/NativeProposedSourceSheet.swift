import SupaMecAPI
import SwiftUI

/// A source the chief suggested. Until the owner approves it here it has connected to nothing.
struct ProposedSource: Identifiable, Equatable {
  struct Field: Identifiable, Equatable {
    let key: String
    let label: String
    let secret: Bool
    let required: Bool
    let toggle: Bool
    let options: [String]
    let initial: String
    var id: String { key }
  }

  let id: String
  let name: String
  /// Written by Core from what will actually run or be contacted.
  let note: String
  let lastFailure: String?
  let fields: [Field]

  init?(_ raw: JSONValue) {
    guard case .bool(true) = raw["proposed"], let id = raw["id"]?.stringValue else { return nil }
    self.id = id
    name = raw["name"]?.stringValue ?? id
    note = raw["risk"]?["note"]?.stringValue ?? ""
    lastFailure = raw["lastFailure"]?.stringValue
    guard case .array(let declared) = raw["configFields"] else { fields = []; return }
    fields = declared.compactMap { field in
      guard let key = field["key"]?.stringValue else { return nil }
      let kind = field["kind"]?.stringValue
      var options = [String]()
      if case .array(let values) = field["options"] { options = values.compactMap { $0["value"]?.stringValue } }
      var initial = field["defaultValue"]?.stringValue ?? ""
      if case .bool(let on) = field["defaultValue"] { initial = on ? "true" : "false" }
      return Field(key: key, label: field["label"]?.stringValue ?? key,
                   secret: field["secret"] == .bool(true) || kind == "secret", required: field["required"] == .bool(true),
                   toggle: kind == "boolean", options: options, initial: initial)
    }
  }
}

@MainActor
struct NativeProposedSourceSheet: View {
  let scope: NativeMarketScope
  let source: ProposedSource
  let close: () -> Void

  @State private var values: [String: String] = [:]
  @State private var budget: NativeSourceHistoryBudgetSummary?
  @State private var budgetLoaded = false
  @State private var readHistory = false
  @State private var acknowledged = false
  @State private var busy = false
  @State private var error: String?

  private var ready: Bool {
    acknowledged && source.fields.allSatisfy { !$0.required || $0.toggle || !(values[$0.key] ?? "").isEmpty }
  }

  var body: some View {
    NativeMarketSheet(title: sessionText("settings_install") + " · " + source.name, busy: busy, close: close) {
      Text(verbatim: source.note).fixedSize(horizontal: false, vertical: true)
      ForEach(source.fields) { field in
        VStack(alignment: .leading, spacing: 5) {
          if !field.toggle { Text(verbatim: field.label).fontWeight(.medium) }
          input(field)
            .accessibilityLabel(field.label)
            .accessibilityIdentifier("settings.proposedSource.field." + field.key)
        }
      }
      NativeSourceHistoryQuestion(sourceId: source.id, budget: budget, loaded: budgetLoaded, approved: $readHistory)
      Toggle(sessionText("source_ack"), isOn: $acknowledged)
        .accessibilityIdentifier("settings.proposedSource.ack")
    } footer: {
      if let message = error ?? source.lastFailure { NativeMarketFailure(message: message) }
      Button(sessionText("settings_remove"), role: .destructive) { Task { await send("dismiss", body: [:]) } }
        .accessibilityIdentifier("settings.proposedSource.dismiss")
      Button(sessionText("settings_install")) { Task { await approve() } }
        .buttonStyle(.borderedProminent)
        .disabled(!ready)
        .accessibilityIdentifier("settings.proposedSource.approve")
    }
    .task {
      for field in source.fields where values[field.key] == nil { values[field.key] = field.initial }
      budget = await NativeSourceHistoryBudgetSummary.fetch(using: scope.client, sourceId: source.id)
      budgetLoaded = true
    }
    .onDisappear { values.removeAll() }
  }

  @ViewBuilder private func input(_ field: ProposedSource.Field) -> some View {
    let text = Binding(get: { values[field.key] ?? "" }, set: { values[field.key] = $0 })
    if field.toggle {
      Toggle(field.label, isOn: Binding(get: { text.wrappedValue == "true" }, set: { text.wrappedValue = $0 ? "true" : "false" }))
    } else if !field.options.isEmpty {
      Picker(field.label, selection: text) {
        ForEach(field.options, id: \.self) { Text(verbatim: $0).tag($0) }
      }
      .labelsHidden()
    } else if field.secret {
      SecureField(field.label, text: text, prompt: Text(verbatim: ""))
    } else {
      TextField(field.label, text: text, prompt: Text(verbatim: "")).disableAutocorrection(true)
    }
  }

  private func approve() async {
    let filled = values.filter { !$0.value.isEmpty }.mapValues { JSONValue.string($0) }
    await send("approve", body: ["fields": .object(filled), "history": .string(readHistory ? "approved" : "declined")])
  }

  private func send(_ action: String, body: [String: JSONValue]) async {
    guard !busy else { return }
    busy = true
    error = nil
    defer { busy = false }
    do {
      try scope.check(writing: true)
      _ = try await scope.client.send(CoreRequest<JSONValue>(
        method: .post, path: ["api", "sources", source.id, action], body: JSONValue.object(body)
      ), timeout: 60, serverMessages: true)
      await scope.context.refresh()
      close()
    } catch CoreError.server(422, let message, _) {
      // What the source answered, so the owner can tell a wrong key from a wrong suggestion.
      error = message
    } catch {
      self.error = scope.failure(error, "source_submit_failed")
    }
  }
}

/// Asks once before a declared source goes, with everything it delivered.
@MainActor
struct NativeRemoveSourceSheet: View {
  let scope: NativeMarketScope
  let source: RegisteredDeclarativeSource
  let close: () -> Void

  @State private var busy = false
  @State private var error: String?

  var body: some View {
    NativeMarketSheet(title: sessionText("settings_remove") + " · " + source.name, busy: busy, close: close) {
      Text(verbatim: source.name).font(.headline)
      NativeMarketFailure(message: sessionText("source_remove_note"))
    } footer: {
      if let error { NativeMarketFailure(message: error) }
      if busy { Text(sessionText("source_removing")).foregroundStyle(.secondary) }
      Button(sessionText("source_confirm_remove"), role: .destructive) { Task { await remove() } }
        .buttonStyle(.borderedProminent)
        .accessibilityIdentifier("settings.removeSource.confirm")
    }
  }

  private func remove() async {
    guard !busy else { return }
    busy = true
    error = nil
    defer { busy = false }
    do {
      try scope.check(writing: true)
      _ = try await scope.client.send(CoreAPI.removeSource(sourceId: source.id), timeout: 60)
      await scope.context.refresh()
      close()
    } catch {
      self.error = scope.failure(error, "source_remove_failed")
    }
  }
}
