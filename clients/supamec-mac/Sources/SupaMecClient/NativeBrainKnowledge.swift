import Foundation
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
  let client: CoreClient
  let onDeleted: () -> Void

  @State private var selectedPerson: (title: String, source: String, canonicalSlug: String?)?
  @State private var openedPage: ListBrainPagesResponse.ImportedItem?
  @State private var deletingID: String?
  @State private var deleteError: String?

  private func canonicalPersonSlug(for person: ListBrainPagesResponse.PeopleItem, session: SessionRecord?) -> String? {
    if let matchedPage = pages.items.first(where: { $0.sessionId == person.sessionId && $0.page.path.hasPrefix("people/") }) {
      return matchedPage.page.path
    }
    if let authorSlug = session?.authors?.first(where: { $0.hasPrefix("people/") || $0.hasPrefix("person:") }) {
      return authorSlug
    }
    if person.sessionId.hasPrefix("people/") || person.sessionId.hasPrefix("person:") {
      return person.sessionId
    }
    return nil
  }

  var body: some View {
    let rows = Dictionary(navigation.rows.filter { $0.owner == owner }.map { ($0.id, $0) },
                          uniquingKeysWith: { first, _ in first })
    let projects = pages.items.filter { $0.sessionId != brainID }
    let materials = pages.items.filter { $0.sessionId == brainID }
    if let deleteError {
      NativeBrainMessage(text: deleteError)
    }
    NativeBrainSection(title: sessionText("brain_people"), note: sessionText("brain_people_note"),
                       empty: pages.people.isEmpty && pages.known.isEmpty)
    ForEach(pages.people, id: \.sessionId) { person in
      let session = rows[person.sessionId]
      NativeBrainCard {
        NativeBrainItem(badge: person.source, title: person.title,
                        desc: sessionText("person_activity", ["received": String(person.received), "sent": String(person.sent)]),
                        meta: nativeBrainDay(person.lastAt)) {
          HStack(spacing: 8) {
            Button(sessionText("brain_person_page_btn")) {
              selectedPerson = (person.title, person.source ?? "", canonicalPersonSlug(for: person, session: session))
            }
            .buttonStyle(.link)
            open(person.sessionId, exists: session != nil)
          }
        }
      }
    }
    ForEach(pages.known, id: \.slug) { person in
      NativeBrainCard {
        NativeBrainItem(title: person.title, desc: person.facts, meta: nativeBrainDay(person.updatedAt)) {
          Button(sessionText("brain_person_page_btn")) { selectedPerson = (person.title, "", person.slug) }
            .buttonStyle(.link)
        }
      }
    }
    .sheet(isPresented: Binding(get: { selectedPerson != nil }, set: { if !$0 { selectedPerson = nil } })) {
      if let selectedPerson {
        NativePersonPageSheet(
          personTitle: selectedPerson.title,
          personSource: selectedPerson.source,
          preferredSlug: selectedPerson.canonicalSlug,
          client: client
        ) {
          self.selectedPerson = nil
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
          HStack(spacing: 8) {
            deleteButton(pageID: item.page.id, sessionID: item.sessionId)
            open(item.sessionId, exists: session != nil)
          }
        }
      }
    }
    NativeBrainSection(title: sessionText("brain_materials"), note: sessionText("brain_materials_note"),
                       empty: materials.isEmpty && pages.imported.isEmpty)
    ForEach(materials, id: \.self) { item in
      NativeBrainCard {
        NativeBrainItem(badge: sessionText("brain_all_sessions"), title: item.page.title,
                        meta: sessionText("brain_indexed", ["n": String(item.page.parts)])) {
          deleteButton(pageID: item.page.id, sessionID: nil)
        }
      }
    }
    ForEach(pages.imported, id: \.self) { page in
      NativeBrainCard {
        NativeBrainItem(badge: sessionText("brain_imported"), title: page.title, meta: nativeBrainDay(page.updatedAt)) {
          HStack(spacing: 8) {
            Button(sessionText("brain_view")) { openedPage = page }.buttonStyle(.link)
            Button(sessionText("docs_remove"), role: .destructive) { removeImported(page) }
              .buttonStyle(.link).disabled(deletingID != nil)
          }
        }
      }
    }
    .sheet(isPresented: Binding(get: { openedPage != nil }, set: { if !$0 { openedPage = nil } })) {
      if let openedPage { NativeImportedPageSheet(page: openedPage, client: client) { self.openedPage = nil } }
    }
  }

  private func removeImported(_ page: ListBrainPagesResponse.ImportedItem) {
    guard deletingID == nil else { return }
    deletingID = page.slug
    Task {
      defer { deletingID = nil }
      do {
        _ = try await client.send(
          CoreRequest<JSONValue>(method: .delete, path: ["api", "memory", "pages", page.brain.rawValue] + page.slug.components(separatedBy: "/")),
          serverMessages: true
        )
        deleteError = nil
        onDeleted()
      } catch {
        deleteError = NativeBrainProblem.message(error, fallback: "docs_unavailable")
      }
    }
  }

  private func deleteButton(pageID: String, sessionID: String?) -> some View {
    Button(sessionText("docs_remove"), role: .destructive) {
      guard deletingID == nil else { return }
      deletingID = pageID
      Task {
        defer { deletingID = nil }
        do {
          let query = sessionID.map { [URLQueryItem(name: "sessionId", value: $0)] } ?? []
          _ = try await client.send(
            CoreRequest<JSONValue>(method: .delete, path: ["api", "brain", "documents", pageID], query: query),
            serverMessages: true
          )
          deleteError = nil
          onDeleted()
        } catch {
          deleteError = NativeBrainProblem.message(error, fallback: "docs_unavailable")
        }
      }
    }
    .buttonStyle(.link)
    .disabled(deletingID != nil)
  }

  @ViewBuilder private func open(_ id: String, exists: Bool) -> some View {
    if exists { Button(sessionText("brain_open_session")) { navigation.open(id) } }
  }
}

/// The text of a page imported from another tool.
@MainActor
private struct NativeImportedPageSheet: View {
  let page: ListBrainPagesResponse.ImportedItem
  let client: CoreClient
  let close: () -> Void
  @State private var text: String?

  var body: some View {
    NativeMarketSheet(title: page.title, busy: false, close: close) {
      Text(verbatim: text ?? "…").textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading)
    } footer: {
      Button(sessionText("docs_close"), action: close)
    }
    .task {
      do {
        let payload = try await client.send(CoreRequest<JSONValue>(
          method: .get, path: ["api", "memory", "pages", page.brain.rawValue] + page.slug.components(separatedBy: "/")))
        text = payload["page"]?["compiledTruth"]?.stringValue ?? ""
      } catch { text = NativeBrainProblem.message(error) }
    }
  }
}
