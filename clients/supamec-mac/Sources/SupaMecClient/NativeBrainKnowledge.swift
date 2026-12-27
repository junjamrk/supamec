import Foundation
import SupaMecAPI
import SwiftUI

/// 知识, as brain-ui.js `knowledge` over data/workspace.js `brainView`: people Core derived from traffic, the pages
/// attached to other sessions, and the material dropped into the brain itself.
@MainActor
struct NativeBrainKnowledge: View {
  @ObservedObject var model: NativeBrainModel
  let pages: ListBrainPagesResponse
  @ObservedObject var navigation: SessionNavigation
  let owner: String
  let brainID: String
  let client: CoreClient
  let onDeleted: () -> Void

  @State private var dropTargeted = false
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

    intakeBar

    NativeBrainSection(title: sessionText("brain_people"), note: sessionText("brain_people_note"),
                       empty: pages.people.isEmpty && pages.known.isEmpty)
    if !pages.people.isEmpty || !pages.known.isEmpty {
      LazyVGrid(columns: [GridItem(.flexible(), spacing: 10), GridItem(.flexible(), spacing: 10)], spacing: 10) {
        ForEach(pages.people, id: \.sessionId) { person in
          let session = rows[person.sessionId]
          NativeBrainCard {
            HStack(spacing: 10) {
              Avatar(label: person.title, size: 36)
              VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                  Text(verbatim: person.title).font(Theme.font(14, .bold)).lineLimit(1)
                  if let src = person.source, !src.isEmpty {
                    NativeBrainTag(text: src, tint: Theme.agent)
                  }
                }
                Text(nativeBrainDay(person.lastAt)).font(.caption).foregroundStyle(.secondary)
              }
              Spacer(minLength: 4)
            }
            Text(sessionText("person_activity", ["received": String(person.received), "sent": String(person.sent)]))
              .font(.callout).foregroundStyle(.secondary)
            HStack(spacing: 8) {
              Spacer(minLength: 0)
              Button(sessionText("brain_person_page_btn")) {
                selectedPerson = (person.title, person.source ?? "", canonicalPersonSlug(for: person, session: session))
              }
              .buttonStyle(.link)
              open(person.sessionId, exists: session != nil).buttonStyle(.link)
            }
          }
        }
        ForEach(pages.known, id: \.slug) { person in
          NativeBrainCard {
            HStack(spacing: 10) {
              Avatar(label: person.title, size: 36)
              VStack(alignment: .leading, spacing: 3) {
                Text(verbatim: person.title).font(Theme.font(14, .bold)).lineLimit(1)
                Text(nativeBrainDay(person.updatedAt)).font(.caption).foregroundStyle(.secondary)
              }
              Spacer(minLength: 4)
              Button(sessionText("brain_person_page_btn")) { selectedPerson = (person.title, "", person.slug) }
                .buttonStyle(.link)
            }
            if !person.facts.isEmpty {
              Text(verbatim: person.facts).font(.callout).foregroundStyle(.secondary)
            }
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
    }

    NativeBrainSection(title: sessionText("brain_projects"), note: sessionText("brain_projects_note"), empty: projects.isEmpty)
    ForEach(projects, id: \.self) { item in
      let session = rows[item.sessionId]
      documentCard(
        badge: session?.kind == .worktree ? sessionText("brain_codebase") : item.sessionTitle,
        title: item.page.title,
        path: item.page.path,
        parts: item.page.parts,
        pageID: item.page.id,
        deleteSessionID: item.sessionId,
        sessionId: item.sessionId,
        exists: session != nil
      )
    }

    NativeBrainSection(title: sessionText("brain_materials"), note: sessionText("brain_materials_note"),
                       empty: materials.isEmpty && pages.imported.isEmpty)
    ForEach(materials, id: \.self) { item in
      documentCard(
        badge: sessionText("brain_all_sessions"),
        title: item.page.title,
        path: nil,
        parts: item.page.parts,
        pageID: item.page.id,
        deleteSessionID: nil,
        sessionId: nil,
        exists: false
      )
    }
    ForEach(pages.imported, id: \.self) { page in
      NativeBrainCard {
        HStack(alignment: .center, spacing: 12) {
          Text(verbatim: "MD")
            .font(.system(size: 10.5, weight: .bold, design: .monospaced))
            .foregroundStyle(Theme.agent)
            .frame(width: 32, height: 32)
            .background(Theme.purple, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .accessibilityHidden(true)
          VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
              NativeBrainTag(text: sessionText("brain_imported"))
              Text(verbatim: page.title).font(.body.weight(.semibold))
                .textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
            }
            Text(nativeBrainDay(page.updatedAt)).font(.caption).foregroundStyle(.secondary)
          }
          .frame(maxWidth: .infinity, alignment: .leading)
          HStack(spacing: 8) {
            Button(sessionText("brain_view")) { openedPage = page }.buttonStyle(.link)
            Button(sessionText("docs_remove"), role: .destructive) { removeImported(page) }
              .buttonStyle(.link).disabled(deletingID != nil)
          }
          .fixedSize()
        }
      }
    }
    .sheet(isPresented: Binding(get: { openedPage != nil }, set: { if !$0 { openedPage = nil } })) {
      if let openedPage { NativeImportedPageSheet(page: openedPage, client: client) { self.openedPage = nil } }
    }
  }

  private var intakeBar: some View {
    Button {
      navigation.sheet = .knowledge(brainID)
    } label: {
      HStack(spacing: 11) {
        Image(systemName: "tray.and.arrow.down.fill")
          .font(.system(size: 14, weight: .semibold))
          .foregroundStyle(Theme.agent)
          .frame(width: 32, height: 32)
          .background(Theme.purple, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
        Text(L10n.text("拖拽文件、代码目录或粘贴链接导入大脑知识库", "Import files, folders, or URLs into Brain"))
          .font(Theme.font(13, .semibold))
          .foregroundStyle(Theme.ink)
          .lineLimit(1)
        Spacer(minLength: 8)
        Text(sessionText("brain_import"))
          .font(Theme.font(11.5, .semibold))
          .foregroundStyle(Theme.agent)
          .padding(.horizontal, 10).frame(height: 25)
          .background(Theme.purple, in: Capsule())
      }
      .padding(.horizontal, 14).padding(.vertical, 10)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(dropTargeted ? Theme.agent.opacity(0.08) : DeskColors.inset.opacity(0.72),
                  in: RoundedRectangle(cornerRadius: 14, style: .continuous))
      .overlay(
        RoundedRectangle(cornerRadius: 14, style: .continuous)
          .strokeBorder(dropTargeted ? Theme.agent : Theme.line,
                        style: StrokeStyle(lineWidth: dropTargeted ? 1.5 : 1, dash: [5, 4]))
      )
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityIdentifier("brain.knowledge.intake")
    .dropDestination(for: URL.self) { urls, _ in
      guard !urls.isEmpty else { return false }
      model.present(.library(brainID, urls))
      return true
    } isTargeted: { hovering in
      dropTargeted = hovering
    }
  }

  private func documentCard(badge: String, title: String, path: String?, parts: Int,
                            pageID: String, deleteSessionID: String?,
                            sessionId: String?, exists: Bool) -> some View {
    NativeBrainCard {
      HStack(alignment: .center, spacing: 12) {
        Text(verbatim: "MD")
          .font(.system(size: 10.5, weight: .bold, design: .monospaced))
          .foregroundStyle(Theme.agent)
          .frame(width: 32, height: 32)
          .background(Theme.purple, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
          .accessibilityHidden(true)
        VStack(alignment: .leading, spacing: 4) {
          HStack(alignment: .firstTextBaseline, spacing: 8) {
            NativeBrainTag(text: badge)
            Text(verbatim: title).font(.body.weight(.semibold))
              .textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
          }
          if let path, !path.isEmpty {
            Text(verbatim: path).font(.system(.callout, design: .monospaced)).foregroundStyle(.secondary)
              .textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
          }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        HStack(spacing: 10) {
          Text(sessionText("brain_indexed", ["n": String(parts)]))
            .font(.caption.weight(.semibold)).monospacedDigit().foregroundStyle(.secondary)
            .padding(.horizontal, 9).frame(height: 23)
            .background(DeskColors.inset, in: Capsule())
            .overlay(Capsule().strokeBorder(Theme.line, lineWidth: 0.7))
          deleteButton(pageID: pageID, sessionID: deleteSessionID)
          if let sessionId {
            open(sessionId, exists: exists).buttonStyle(.link)
          }
        }
        .fixedSize()
      }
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
