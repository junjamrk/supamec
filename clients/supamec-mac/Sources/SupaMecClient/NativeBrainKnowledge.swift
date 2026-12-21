import SupaMecAPI
import SwiftUI

/// 知识, as brain-ui.js `knowledge` over data/workspace.js `brainView`: people Core derived from traffic, the pages
/// attached to other sessions, and the material dropped into the brain itself.
@MainActor
struct NativeBrainKnowledge: View {
  let pages: ListBrainPagesResponse
  @ObservedObject var navigation: SessionNavigation
  let owner: String
  let brainID: String

  var body: some View {
    let rows = Dictionary(navigation.rows.filter { $0.owner == owner }.map { ($0.id, $0) },
                          uniquingKeysWith: { first, _ in first })
    let projects = pages.items.filter { $0.sessionId != brainID }
    let materials = pages.items.filter { $0.sessionId == brainID }
    NativeBrainSection(title: sessionText("brain_people"), note: sessionText("brain_people_note"), empty: pages.people.isEmpty)
    ForEach(pages.people, id: \.sessionId) { person in
      let session = rows[person.sessionId]
      NativeBrainCard {
        NativeBrainItem(badge: person.source, title: person.title,
                        desc: sessionText("person_activity", ["received": String(person.received), "sent": String(person.sent)]),
                        meta: nativeBrainDay(person.lastAt)) {
          open(person.sessionId, exists: session != nil)
        }
      }
    }
    NativeBrainSection(title: sessionText("brain_projects"), note: sessionText("brain_projects_note"), empty: projects.isEmpty)
    ForEach(projects, id: \.self) { item in
      let session = rows[item.sessionId]
      NativeBrainCard {
        NativeBrainItem(badge: session?.kind == .worktree ? sessionText("brain_codebase") : item.sessionTitle,
                        title: item.page.title, desc: item.page.path,
                        meta: sessionText("brain_indexed", ["n": String(item.page.parts)])) {
          open(item.sessionId, exists: session != nil)
        }
      }
    }
    NativeBrainSection(title: sessionText("brain_materials"), note: sessionText("brain_materials_note"), empty: materials.isEmpty)
    ForEach(materials, id: \.self) { item in
      NativeBrainCard {
        NativeBrainItem(badge: sessionText("brain_all_sessions"), title: item.page.title,
                        meta: sessionText("brain_indexed", ["n": String(item.page.parts)])) { EmptyView() }
      }
    }
  }

  @ViewBuilder private func open(_ id: String, exists: Bool) -> some View {
    if exists { Button(sessionText("brain_open_session")) { navigation.open(id) } }
  }
}
