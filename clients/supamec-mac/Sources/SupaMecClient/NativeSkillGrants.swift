import SupaMecAPI
import SwiftUI

@MainActor
public struct NativeSkillGrants: View {
  private let context: SessionContext
  private let specID: String
  @ObservedObject private var navigation: SessionNavigation

  public init(context: SessionContext, specID: String) {
    self.context = context
    self.specID = specID
    _navigation = ObservedObject(wrappedValue: context.navigation)
  }

  public var body: some View {
    if let owner = NativeBrainOwner(context), !specID.isEmpty {
      NativeSkillGrantEditor(context: context, owner: owner, specID: specID)
        .id(specID).id(owner)
    } else {
      NativeBrainMessage(text: sessionText("session_unavailable"))
    }
  }
}

private struct NativeSkillGrantList {
  struct Row: Equatable {
    let name: String
    let installed: ListSkillsResponse.Item?
    let enabled: Bool
  }

  let revision: Int
  let rows: [Row]

  init(owner: String, specID: String, catalog: ListSkillsResponse, settings: GetHarnessSpecResponse) throws {
    guard settings.spec.owner == owner, settings.spec.specId == specID,
          let target = catalog.assistants.first(where: { $0.specId == specID }) else {
      throw NativeBrainProblem("session_unavailable")
    }
    guard target.revision == (settings.revision ?? 0) else { throw NativeBrainProblem("mac_brain_grantChanged") }
    let names = Set(catalog.items.map(\.name))
    let grants = Set(settings.spec.skills ?? [])
    guard names.count == catalog.items.count,
          catalog.items.allSatisfy({ $0.enabledFor.contains(specID) == grants.contains($0.name) }) else {
      throw NativeBrainProblem("mac_brain_grantChanged")
    }
    revision = target.revision
    rows = catalog.items.map { Row(name: $0.name, installed: $0, enabled: grants.contains($0.name)) }
      + grants.subtracting(names).sorted().map { Row(name: $0, installed: nil, enabled: true) }
  }
}

@MainActor
private struct NativeSkillGrantEditor: View {
  enum Operation: Equatable {
    case reload
    case change(NativeSkillGrantList.Row, Int)
  }

  let context: SessionContext
  let owner: NativeBrainOwner
  let specID: String
  @State private var list: NativeSkillGrantList?
  @State private var operation: Operation? = .reload
  @State private var filter = ""
  @State private var error: String?
  @State private var saved = false

  var body: some View {
    let current = operation
    VStack(alignment: .leading, spacing: 10) {
      HStack {
        Text(sessionText("setup_skills")).font(.headline).accessibilityAddTraits(.isHeader)
        Spacer()
        if current != nil {
          ProgressView().controlSize(.small).accessibilityLabel(sessionText("mac_brain_loading"))
        } else if saved {
          Label(sessionText("computer_saved"), systemImage: "checkmark.circle").font(.caption)
        }
        Button { operation = .reload } label: {
          Label(sessionText("computer_refresh"), systemImage: "arrow.clockwise").labelStyle(.iconOnly)
        }
        .controlSize(.small).disabled(current != nil).help(sessionText("computer_refresh"))
      }
      Text(sessionText("skill_access_note")).font(.callout).foregroundStyle(.secondary)
        .fixedSize(horizontal: false, vertical: true)
      if let error {
        NativeBrainMessage(text: error, retry: { operation = .reload })
      }
      if let list {
        let rows = list.rows.filter {
          filter.isEmpty || $0.name.localizedCaseInsensitiveContains(filter)
            || $0.installed?.description.localizedCaseInsensitiveContains(filter) == true
        }
        TextField(sessionText("mac_brain_findSkill"), text: $filter).textFieldStyle(.roundedBorder)
        if rows.isEmpty {
          Text(sessionText(filter.isEmpty ? "brain_empty" : "mac_brain_noSkill")).foregroundStyle(.secondary)
        } else {
          ScrollView {
            LazyVStack(spacing: 8) {
              ForEach(rows, id: \.name) { row in
                Toggle(isOn: Binding(
                  get: { row.enabled },
                  set: { enabled in
                    guard operation == nil, enabled != row.enabled, !enabled || row.installed != nil else { return }
                    operation = .change(row, list.revision)
                  }
                )) {
                  VStack(alignment: .leading, spacing: 4) {
                    Text(row.name).font(.system(.body, design: .monospaced).weight(.medium))
                    Text(row.installed?.description ?? sessionText("skill_missing"))
                      .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    if let path = row.installed?.path {
                      Text(path).font(.caption).lineLimit(1).truncationMode(.middle).help(path).foregroundStyle(.secondary)
                    }
                  }.frame(maxWidth: .infinity, alignment: .leading)
                }
                .toggleStyle(.switch).disabled(current != nil)
                .accessibilityLabel(row.name).accessibilityIdentifier("native.skills.grant." + row.name)
                .padding(.vertical, 5).padding(.trailing, 6)
                Divider()
              }
            }
          }
          .frame(minHeight: 120, idealHeight: 260, maxHeight: 380)
        }
      }
    }
    .task(id: current) {
      if let current { await perform(current) }
    }
  }

  private func perform(_ current: Operation) async {
    defer { operation = nil }
    saved = false
    error = nil
    do {
      try owner.check(context)
      if case let .change(row, revision) = current {
        let body = SetAssistantSkillBody(specId: specID, enabled: !row.enabled, expectedRevision: revision,
                                         skillRevision: row.installed?.revision ?? "missing")
        do {
          let response = try await context.client.send(CoreAPI.setAssistantSkill(skillName: row.name, body))
          try owner.check(context)
          guard response.specId == specID, response.revision >= revision,
                response.skills.contains(row.name) == !row.enabled else { throw CoreError.badResponse }
          saved = true
          await context.refresh()
        } catch {
          try owner.check(context)
          self.error = (error as? CoreError) == .badStatus(409)
            ? sessionText("mac_brain_grantChanged") : NativeBrainProblem.message(error, fallback: "mac_brain_grantFailed")
        }
      }
      try owner.check(context)
      async let catalog = context.client.send(CoreAPI.listSkills())
      async let settings = context.client.send(CoreAPI.getHarnessSpec(specId: specID))
      let updated = try await NativeSkillGrantList(owner: owner.id, specID: specID, catalog: catalog, settings: settings)
      try owner.check(context)
      list = updated
    } catch {
      guard !Task.isCancelled else { return }
      list = nil
      self.error = NativeBrainProblem.message(error, fallback: "mac_brain_grantFailed")
    }
  }
}
