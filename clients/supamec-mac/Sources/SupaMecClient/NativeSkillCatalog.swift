import SupaMecAPI
import SwiftUI

enum NativeSkillSource: String, CaseIterable {
  case all, shared, cli, repo, learned, pack

  var label: String { sessionText("brain_source_" + rawValue) }

  var tint: Color {
    switch self {
    case .repo: return .purple
    case .learned: return .green
    case .pack: return .orange
    default: return .secondary
    }
  }

  init?(_ source: ListSkillsResponse.Item.Source) {
    switch source {
    case .shared, .builtin: self = .shared
    case .cli: self = .cli
    case .workspace: self = .repo
    case .learned: self = .learned
    case .pack: self = .pack
    case .undocumented: return nil
    }
  }
}

/// Who may use a skill and where it was found, as data/workspace.js `skillRow`: a skill folder sits two levels under
/// the root that was scanned.
struct NativeSkillPlace {
  let who: String
  let place: String

  fileprivate static let home = #"^/(?:Users|home)/[^/]+(?=/)"#

  @MainActor init(_ skill: ListSkillsResponse.Item, assistants: [ListSkillsResponse.Assistant], navigation: SessionNavigation) {
    let root = skill.path.split(separator: "/", omittingEmptySubsequences: false).dropLast(2).joined(separator: "/")
    let repo = root.split(separator: "/", omittingEmptySubsequences: false).suffix(3).map(String.init)
    let pack = navigation.rows.first { $0.kind == .app && $0.packId != nil && $0.packId == skill.sourceId }?.title
      ?? skill.sourceId ?? ""
    let granted = assistants.filter { skill.enabledFor.contains($0.specId) }
    switch skill.source {
    case .workspace:
      who = sessionText("brain_who_code", ["repo": repo.first ?? ""])
      place = repo.joined(separator: "/")
    case .pack:
      who = sessionText("brain_who_session", ["name": pack])
      place = sessionText("brain_pack_where", ["name": pack])
    default:
      who = !granted.isEmpty && granted.count == assistants.count
        ? sessionText("brain_everyone") : granted.map { assistant in
          guard let runtime = navigation.programs[assistant.specId],
                let label = navigation.probed?.programLabel(runtime) else { return assistant.name }
          return sessionText("brain_who_program", ["name": assistant.name, "program": label])
        }.joined(separator: " · ")
      place = skill.source == .builtin
        ? sessionText("skill_builtin") : root.replacingOccurrences(of: Self.home, with: "~", options: .regularExpression)
    }
  }
}

/// 技能, as brain-ui.js `skills`: one table filtered by source. Each assistant picks its skills in its own setup
/// (07 §16.3), so nothing here grants or installs.
@MainActor
struct NativeSkillCatalog: View {
  @ObservedObject var model: NativeBrainModel
  let catalog: ListSkillsResponse
  @ObservedObject var navigation: SessionNavigation
  @State private var showFolders = false

  var body: some View {
    let places = Dictionary(catalog.items.map { ($0.name, NativeSkillPlace($0, assistants: catalog.assistants, navigation: navigation)) },
                            uniquingKeysWith: { first, _ in first })
    let folders = Self.folders(catalog.items, places)
      + Set(catalog.inherited.map { Self.short($0.path.components(separatedBy: "/").dropLast(2).joined(separator: "/")) }).sorted()
    let visible = catalog.items.filter { model.skillFilter == .all || NativeSkillSource($0.source) == model.skillFilter }
    NativeBrainCard {
      HStack(alignment: .firstTextBaseline, spacing: 12) {
        Text(sessionText("brain_skills_note")).font(.callout).frame(maxWidth: .infinity, alignment: .leading)
        HStack(spacing: 12) {
          Button(sessionText("brain_folders")) { showFolders.toggle() }
            .disabled(folders.isEmpty).help(folders.isEmpty ? sessionText("brain_empty") : "")
        }
        .buttonStyle(.link).fixedSize()
      }
      if showFolders && !folders.isEmpty {
        VStack(alignment: .leading, spacing: 6) {
          Text(sessionText("brain_locations")).foregroundStyle(.secondary)
          ForEach(folders, id: \.self) { folder in
            Text(folder).font(.system(.callout, design: .monospaced)).textSelection(.enabled)
          }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
      }
    }
    DeskFlowLayout {
      ForEach(NativeSkillSource.allCases, id: \.self) { source in
        let selected = source == model.skillFilter
        NativeBrainChoice(title: source.label,
                          count: source == .all ? nil : count(source),
                          selected: selected) { model.skillFilter = source }
          .background(selected ? Color.clear : Color.secondary.opacity(0.08), in: Capsule())
          .accessibilityIdentifier("brain.source." + source.rawValue)
      }
    }
    .padding(.vertical, 3)
    let inherited = model.skillFilter == .all || model.skillFilter == .cli ? catalog.inherited : []
    if visible.isEmpty && inherited.isEmpty {
      Text(sessionText("brain_empty")).foregroundStyle(.secondary)
    } else {
      LazyVGrid(columns: [GridItem(.flexible(), spacing: 10), GridItem(.flexible(), spacing: 10)], spacing: 10) {
        ForEach(visible, id: \.name) { skill in
          NativeSkillCard(model: model, skill: skill, place: places[skill.name])
            .id(skill.revision)
        }
        ForEach(inherited, id: \.path) { skill in
          NativeInheritedSkillCard(skill: skill, client: model.context.client)
        }
      }
    }
  }

  private func count(_ source: NativeSkillSource) -> Int {
    catalog.items.filter { NativeSkillSource($0.source) == source }.count + (source == .cli ? catalog.inherited.count : 0)
  }

  private static func short(_ path: String) -> String {
    path.replacingOccurrences(of: NativeSkillPlace.home, with: "~", options: .regularExpression)
  }

  /// The places skills were found, each once; a pack's skills live in the pack, not a scanned folder.
  private static func folders(_ items: [ListSkillsResponse.Item], _ places: [String: NativeSkillPlace]) -> [String] {
    var seen = Set<String>()
    return items.filter { $0.source != .pack }.compactMap { places[$0.name]?.place }
      .filter { !$0.isEmpty && seen.insert($0).inserted }
  }
}

@MainActor
private struct NativeSkillCard: View {
  @ObservedObject var model: NativeBrainModel
  let skill: ListSkillsResponse.Item
  let place: NativeSkillPlace?
  @State private var confirm = false
  @State private var expanded = false

  var body: some View {
    let source = NativeSkillSource(skill.source)
    let learned = skill.source == .learned
    let publication = learned ? model.publication(in: model.data.feed?.items ?? [], for: skill) : nil
    let canLookUp = publication == nil && model.data.feed?.nextCursor != nil
    let usage = [place.flatMap { $0.who.isEmpty ? nil : sessionText("brain_usage", ["who": $0.who]) }, place?.place]
      .compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
    let proof = learned
      ? [nativeBrainReplay(publication?.replay) ?? sessionText("skill_verified"),
         publication?.canUndo == true ? sessionText("brain_undoable") : nil].compactMap { $0 }.joined(separator: " · ")
      : nil
    NativeBrainCard {
      HStack(alignment: .firstTextBaseline, spacing: 8) {
        Text(verbatim: skill.name)
          .font(.system(size: 13.5, weight: .bold, design: .monospaced))
          .textSelection(.enabled)
          .lineLimit(1)
        Spacer(minLength: 4)
        NativeBrainTag(text: source?.label ?? skill.source.rawValue, tint: source?.tint ?? .secondary)
      }
      if !skill.description.isEmpty {
        Text(verbatim: skill.description)
          .font(Theme.font(12.5))
          .textSelection(.enabled)
          .fixedSize(horizontal: false, vertical: true)
      }
      if let proof, !proof.isEmpty {
        Text(verbatim: "✓ " + proof)
          .font(Theme.font(11.5, .semibold))
          .foregroundStyle(Theme.green)
          .padding(.horizontal, 8).padding(.vertical, 4)
          .background(Theme.green.opacity(0.09), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
      }
      Divider().opacity(0.55)
      HStack(alignment: .center, spacing: 8) {
        if !usage.isEmpty {
          Text(verbatim: usage)
            .font(.caption)
            .foregroundStyle(.secondary)
            .textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
        }
        Spacer(minLength: 4)
        HStack(spacing: 10) {
          if learned && (publication?.canUndo == true || canLookUp) {
            Button(sessionText("brain_undo")) { confirm = true }
              .disabled(model.busy)
              .confirmationDialog(sessionText("learning_undo_pair"), isPresented: $confirm, titleVisibility: .visible) {
                Button(sessionText("brain_undo"), role: .destructive) { model.start(.rollback(skill)) }
                Button(sessionText("brain_cancel"), role: .cancel) {}
              } message: { Text(skill.name) }
          }
          Button(sessionText("brain_view")) { expanded.toggle() }
            .accessibilityAddTraits(expanded ? .isSelected : [])
        }
        .buttonStyle(.link).fixedSize()
      }
      if expanded {
        VStack(alignment: .leading, spacing: 6) {
          Text(skill.path).font(.system(.callout, design: .monospaced))
          if let summary = publication?.summary, !summary.isEmpty { Text(summary) }
          Text(sessionText("brain_skill_readonly")).foregroundStyle(.secondary)
          NativeSkillText(path: skill.path, client: model.context.client)
        }
        .font(.callout).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading)
      }
    }
    .frame(maxHeight: .infinity, alignment: .topLeading)
    .accessibilityIdentifier("native.skills.item." + skill.name)
  }
}

/// A skill in one of the agents' own folders. That agent loads it by itself, so there is nothing to change here.
@MainActor
private struct NativeInheritedSkillCard: View {
  let skill: ListSkillsResponse.InheritedItem
  let client: CoreClient
  @State private var expanded = false

  var body: some View {
    NativeBrainCard {
      NativeBrainItem(badge: NativeSkillSource.cli.label, title: skill.name, mono: true, desc: skill.description,
                      meta: [skill.program, skill.plugin].compactMap { $0 }.joined(separator: " · ")) {
        Button(sessionText("brain_view")) { expanded.toggle() }
          .accessibilityAddTraits(expanded ? .isSelected : [])
      }
      if expanded {
        VStack(alignment: .leading, spacing: 6) {
          Text(skill.path).font(.system(.callout, design: .monospaced))
          Text(sessionText("brain_skill_readonly")).foregroundStyle(.secondary)
          NativeSkillText(path: skill.path, client: client)
        }
        .font(.callout).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading)
      }
    }
  }
}

@MainActor
private struct NativeSkillText: View {
  let path: String
  let client: CoreClient
  @State private var text: String?

  var body: some View {
    Text(text ?? "…").font(.system(.callout, design: .monospaced)).frame(maxWidth: .infinity, alignment: .leading)
      .task {
        do { text = try await client.send(CoreAPI.readSkillText(path: path)).text }
        catch { text = NativeBrainProblem.message(error) }
      }
  }
}
