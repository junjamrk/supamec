import Combine
import SupaMecAPI
import SwiftUI

@MainActor
public struct NativeBrainView: View {
  private let context: SessionContext
  @ObservedObject private var navigation: SessionNavigation

  public init(context: SessionContext) {
    self.context = context
    _navigation = ObservedObject(wrappedValue: context.navigation)
  }

  public var body: some View {
    if let owner = NativeBrainOwner(context),
       let brain = navigation.rows.first(where: { $0.owner == owner.id && $0.kind == .brain }) {
      NativeBrainWorkspace(model: NativeBrainModel(context: context, owner: owner),
                           navigation: navigation, sessionID: brain.id)
        .id(brain.id).id(owner)
    } else {
      NativeBrainMessage(text: sessionText("tree_unavailable"), retry: {
        Task { await context.refresh() }
      }).padding()
    }
  }
}

@MainActor
private struct NativeBrainWorkspace: View {
  @StateObject var model: NativeBrainModel
  @ObservedObject var navigation: SessionNavigation
  let sessionID: String
  @Environment(\.scenePhase) private var phase
  @State private var showInspector = false

  var body: some View {
    let job = model.job
    GeometryReader { geometry in
      let sideBySide = geometry.size.width >= 810
      VStack(spacing: 0) {
        header(wide: geometry.size.width >= 920)
        Divider()
        HStack(spacing: 0) {
          VStack(spacing: 0) {
            NativeBrainPauseControlBar(client: model.context.client) {
              model.start(.reload)
            }
            notices
            ScrollView {
              LazyVStack(alignment: .leading, spacing: 12) {
                counters
                if !sideBySide {
                  DisclosureGroup(sessionText("brain_readers"), isExpanded: $showInspector) {
                    inspector
                  }.font(.callout.weight(.medium))
                }
                tabContent(wide: geometry.size.width >= 720)
              }
              .frame(maxWidth: 900, alignment: .leading).padding(18)
              .frame(maxWidth: .infinity)
            }
            .id(navigation.brainTab)
            Divider()
            NativeBrainComposer(model: model, sessionID: sessionID)
          }
          .frame(maxWidth: .infinity)
          if sideBySide {
            Divider()
            ScrollView { inspector.padding(16) }
              .frame(width: min(290, geometry.size.width * 0.27))
              .background(Color.secondary.opacity(0.035))
          }
        }
      }
    }
    .background(Color(nsColor: .windowBackgroundColor))
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("native.brain")
    .dropDestination(for: URL.self) { urls, _ in
      guard !model.busy, !model.context.desk.privacyMasked, NativeLibraryDrop(urls) != nil else { return false }
      model.present(.library(sessionID, urls))
      return true
    }
    .sheet(item: $model.panel) { panel in
      switch panel {
      case .edit(let edit): NativeBrainEditor(model: model, edit: edit)
      case .matches(let response): NativeBrainMatches(response: response)
      case .library(let id, let urls):
        NativeLibraryView(context: model.context, sessionID: id, specID: nil, initialURLs: urls)
          .onDisappear { model.start(.reload) }
      }
    }
    .task(id: job?.id) {
      if let job { await model.perform(job) }
    }
    .onChange(of: navigation.sheet) { sheet in
      if sheet == nil { model.start(.reload) }
    }
    .onChange(of: phase) { phase in
      if phase == .active { model.refreshIfIdle() }
    }
    .onReceive(Timer.publish(every: 45, on: .main, in: .common).autoconnect()) { _ in
      if phase == .active { model.refreshIfIdle() }
    }
  }

  private func header(wide: Bool) -> some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack(spacing: 12) {
        Image(systemName: "brain.head.profile").font(.title2).foregroundStyle(.tint)
          .frame(width: 42, height: 42)
          .background(Color.accentColor.opacity(0.12), in: RoundedRectangle(cornerRadius: 12))
          .accessibilityHidden(true)
        VStack(alignment: .leading, spacing: 4) {
          HStack(spacing: 8) {
            Text(sessionText("brain_title")).font(.title2.bold()).accessibilityAddTraits(.isHeader)
            NativeBrainTag(text: sessionText("brain_owner"), tint: .purple)
          }
          Text(sessionText("brain_subtitle")).font(.callout).foregroundStyle(.secondary)
            .fixedSize(horizontal: false, vertical: true)
        }
        Spacer(minLength: 0)
        if wide { tabs }
      }
      if !wide { tabs }
    }
    .padding(.vertical, 14).padding(.horizontal, 18)
  }

  /// One button per page, so each page carries its own identifier (`brain.tab.*`, the web's `data-sx-brain-tab`).
  private var tabs: some View {
    HStack(spacing: 2) {
      ForEach(SessionBrainTab.allCases, id: \.self) { tab in
        NativeBrainChoice(title: sessionText("brain_" + tab.rawValue), selected: navigation.brainTab == tab) {
          navigation.brainTab = tab
        }
        .accessibilityIdentifier("brain.tab." + tab.rawValue)
      }
    }
    .padding(3)
    .background(Color.secondary.opacity(0.10), in: Capsule())
    .fixedSize()
  }

  @ViewBuilder private var notices: some View {
    if let error = model.error {
      NativeBrainMessage(text: error, retry: { model.start(.reload) })
        .padding(.horizontal, 18).padding(.top, 10)
    } else if let notice = model.notice {
      HStack {
        NativeBrainMessage(text: notice, failure: false)
        Button { model.notice = nil } label: {
          Label(sessionText("docs_close"), systemImage: "xmark").labelStyle(.iconOnly)
        }.buttonStyle(.borderless)
      }.padding(.horizontal, 18).padding(.top, 10)
    }
  }

  /// A part that failed to load shows its counter in amber, as `brain_load_failed`, instead of a count.
  private var counters: some View {
    let data = model.data
    func count(_ key: String, _ n: Int, tint: Color = .secondary) -> NativeBrainTag {
      NativeBrainTag(text: sessionText(key, ["n": String(n)]), tint: tint)
    }
    func failed(_ label: String) -> NativeBrainTag {
      NativeBrainTag(text: sessionText("brain_load_failed", ["section": sessionText(label)]), tint: .orange)
    }
    return ScrollView(.horizontal, showsIndicators: false) {
      HStack(spacing: 6) {
        if data.failed.contains(.memory) || data.failed.contains(.preferences) {
          failed("brain_you")
        } else if let records = data.memory, let preferences = data.preferences {
          count("brain_about_count", records.count + preferences.count)
        }
        if data.failed.contains(.knowledge) {
          failed("brain_knowledge")
        } else if let pages = data.pages {
          let n = pages.items.count + pages.people.count + pages.known.count + pages.imported.count
          count(n == 1 ? "brain_one_page" : "brain_page_count", n)
        }
        if data.failed.contains(.skills) {
          failed("brain_skills")
        } else if let skills = data.skills {
          let n = skills.items.count + skills.inherited.count
          count(n == 1 ? "brain_one_skill" : "brain_skill_count", n)
        }
        if data.failed.contains(.learning) {
          failed("brain_learning")
        } else if let feed = data.feed {
          let n = feed.items.filter { $0.state == .candidate && $0.kind == .skill }.count
          count(n == 1 ? "brain_one_candidate" : "brain_candidate_count", n, tint: n > 0 ? .orange : .secondary)
        }
      }
    }
  }

  @ViewBuilder private func tabContent(wide: Bool) -> some View {
    switch navigation.brainTab {
    case .you: NativeBrainAbout(model: model, wide: wide)
    case .knowledge:
      if model.data.failed.contains(.knowledge) {
        failure(.knowledge)
      } else if let pages = model.data.pages {
        NativeBrainKnowledge(
          model: model,
          pages: pages,
          navigation: navigation,
          owner: model.owner.id,
          brainID: sessionID,
          client: model.context.client,
          onDeleted: { model.start(.reload) }
        )
      }
    case .skills:
      if model.data.failed.contains(.skills) {
        failure(.skills)
      } else if let skills = model.data.skills {
        NativeSkillCatalog(model: model, catalog: skills, navigation: navigation)
      }
    case .learning:
      if model.data.failed.contains(.learning) {
        failure(.learning)
      } else if let feed = model.data.feed {
        NativeBrainLearning(model: model, feed: feed)
      }
    }
  }

  private func failure(_ part: NativeBrainPart) -> some View {
    NativeBrainMessage(text: part.failure, retry: { model.start(.reload) })
  }

  private var inspector: some View {
    let readers = model.data.readers?.filter { spec in
      navigation.rows.contains { row in
        row.owner == model.owner.id && (row.kind == .assistant || row.kind == .superagent) && row.specId == spec.specId
      }
    } ?? []
    return VStack(alignment: .leading, spacing: 12) {
      NativeBrainSection(title: sessionText("brain_readers"), empty: readers.isEmpty && model.data.readers != nil)
      if model.data.failed.contains(.readers) { failure(.readers) }
      ForEach(readers, id: \.specId) { spec in
        HStack(spacing: 8) {
          (Text(spec.name).fontWeight(.medium) + Text(" · " + scopeLabel(spec)).font(.caption).foregroundColor(.secondary))
            .lineLimit(2).help(spec.name)
          Spacer()
          Button(sessionText("brain_change")) { navigation.sheet = .setup(spec.specId) }
            .buttonStyle(.link).controlSize(.small)
            .accessibilityLabel(sessionText("mac_brain_setup", ["name": spec.name]))
        }
      }
      Divider()
      NativeBrainSection(title: sessionText("brain_scopes"))
      scope("brain_you", "brain_you_scope")
      scope("brain_knowledge", "brain_knowledge_scope")
      scope("brain_assistant_notes", "brain_notes_scope")
      Divider()
      NativeBrainSection(title: sessionText("brain_location"))
      Text(sessionText("brain_storage")).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
    }
    .font(.callout).frame(maxWidth: .infinity, alignment: .leading)
  }

  private func scope(_ title: String, _ detail: String) -> some View {
    (Text(sessionText(title)).fontWeight(.semibold) + Text(sessionText(detail)).foregroundColor(.secondary))
      .fixedSize(horizontal: false, vertical: true)
  }

  private func scopeLabel(_ spec: AgentSpec) -> String {
    switch spec.memoryScope ?? "work" {
    case "owner": return sessionText("setup_all")
    case "work": return sessionText("setup_work")
    case "run": return sessionText("setup_run")
    default: return sessionText("setup_none")
    }
  }
}
