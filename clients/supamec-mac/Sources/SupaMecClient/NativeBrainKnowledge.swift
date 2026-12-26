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
  @State private var dropTargeted = false

  var body: some View {
    let rows = Dictionary(navigation.rows.filter { $0.owner == owner }.map { ($0.id, $0) },
                          uniquingKeysWith: { first, _ in first })
    let projects = pages.items.filter { $0.sessionId != brainID }
    let materials = pages.items.filter { $0.sessionId == brainID }

    intakeBar

    NativeBrainSection(title: sessionText("brain_people"), note: sessionText("brain_people_note"), empty: pages.people.isEmpty)
    if !pages.people.isEmpty {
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
              open(person.sessionId, exists: session != nil).buttonStyle(.link)
            }
            Text(sessionText("person_activity", ["received": String(person.received), "sent": String(person.sent)]))
              .font(.callout).foregroundStyle(.secondary)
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
        sessionId: item.sessionId,
        exists: session != nil
      )
    }

    NativeBrainSection(title: sessionText("brain_materials"), note: sessionText("brain_materials_note"), empty: materials.isEmpty)
    ForEach(materials, id: \.self) { item in
      documentCard(
        badge: sessionText("brain_all_sessions"),
        title: item.page.title,
        path: nil,
        parts: item.page.parts,
        sessionId: nil,
        exists: false
      )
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
          if let sessionId {
            open(sessionId, exists: exists).buttonStyle(.link)
          }
        }
        .fixedSize()
      }
    }
  }

  @ViewBuilder private func open(_ id: String, exists: Bool) -> some View {
    if exists { Button(sessionText("brain_open_session")) { navigation.open(id) } }
  }
}
