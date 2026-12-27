import AppKit
import SupaMecAPI
import SwiftUI

private enum SessionSection: String, CaseIterable {
  case work, code, github, apps

  func contains(_ row: SessionRecord) -> Bool {
    switch row.kind {
    case .person, .group: return self == .work
    case .worktree: return self == .code
    case .connection: return self == .github
    case .app: return self == .apps
    default: return false
    }
  }
}

@MainActor
struct NativeSessionSidebar: View {
  let context: SessionContext
  let reduced: Bool
  let onDrop: ([URL], SessionRecord) -> Bool
  @ObservedObject private var navigation: SessionNavigation
  @State private var collapsed = Set<SessionSection>()
  @State private var dropTarget: String?
  @State private var executions: [SupaMecAPI.HarnessSession] = []
  @Environment(\.colorScheme) private var colorScheme

  init(context: SessionContext, reduced: Bool, onDrop: @escaping ([URL], SessionRecord) -> Bool) {
    self.context = context
    self.reduced = reduced
    self.onDrop = onDrop
    navigation = context.navigation
  }

  var body: some View {
    VStack(spacing: 0) {
      header
      ScrollView {
        LazyVStack(spacing: 3) {
          DeskPinnedRows(context: context, reduced: reduced).padding(.bottom, 4)
          if !urgentRows.isEmpty {
            focusGroup(urgentRows).padding(.bottom, 3)
          }
          if navigation.failed {
            Button(sessionText("macIndexFailed") + " · " + sessionText("macRetry")) {
              Task { await context.refresh() }
            }.buttonStyle(.link).font(.caption)
          }
          ForEach(SessionSection.allCases, id: \.self) { section in
            let rows = navigation.rows.filter(section.contains)
            if !rows.isEmpty { group(section, rows: rows) }
          }
          Button { navigation.showMarket(sources: true) } label: {
            Label(sessionText("add_scenario"), systemImage: "plus")
              .font(Theme.font(12.5, .semibold)).foregroundStyle(Theme.muted)
              .padding(.horizontal, 10).frame(maxWidth: .infinity, minHeight: 34, alignment: .leading)
              .overlay(RoundedRectangle(cornerRadius: 11).stroke(Theme.line, style: StrokeStyle(lineWidth: 1, dash: [4, 3])))
              .contentShape(Rectangle())
          }
          .buttonStyle(.plain).padding(.top, 6)
          .accessibilityIdentifier("sidebar.add")
        }.padding(.horizontal, 12).padding(.bottom, 14)
      }
    }
    .background(Theme.sidebar)
    .task(id: navigation.rows.filter { $0.kind == .worktree }) { await loadExecutions() }
  }

  /// Core's executions, which carry each worktree's branch and diff stat (absent when unknown).
  private func loadExecutions() async {
    guard navigation.rows.contains(where: { $0.kind == .worktree }),
          let reply = try? await context.client.send(CoreAPI.listHarnessRuns()), !Task.isCancelled else { return }
    if executions != reply.sessions { executions = reply.sessions }
  }

  private var urgentRows: [SessionRecord] {
    navigation.rows.filter { row in
      !row.muted && (row.attention == .needs || row.attention == .undoable) &&
        row.kind != .superagent && row.kind != .assistant && row.kind != .brain
    }
  }

  private func focusGroup(_ rows: [SessionRecord]) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 6) {
        Circle().fill(Theme.agent).frame(width: 6, height: 6)
        Text(L10n.text("待你处理", "NEEDS ATTENTION"))
          .font(Theme.font(10.5, .bold)).foregroundStyle(Theme.agent).tracking(0.3)
        Spacer()
        Text(verbatim: String(rows.count))
          .font(Theme.font(10.5, .bold)).monospacedDigit().foregroundStyle(Theme.agent)
      }
      DeskFlowLayout(spacing: 5, lineSpacing: 5) {
        ForEach(rows, id: \.id) { row in
          let active = navigation.current?.id == row.id
          Button { navigation.open(row.id) } label: {
            HStack(spacing: 5) {
              if row.attention == .undoable {
                Circle().stroke(Color.orange, lineWidth: 1.6).frame(width: 7, height: 7)
              } else {
                Circle().fill(Theme.agent).frame(width: 6, height: 6)
              }
              Text(sessionCatalogLabel(row.title))
                .font(Theme.font(11.5, .semibold)).lineLimit(1)
              if row.attention == .needs {
                Text(verbatim: String(max(1, row.attentionCount)))
                  .font(Theme.font(10, .bold)).monospacedDigit().foregroundStyle(Theme.agent)
              }
            }
            .padding(.horizontal, 8).frame(height: 25)
            .background(active ? Theme.purple : Theme.surface, in: Capsule())
            .overlay(Capsule().stroke(active ? Theme.agent : Theme.line, lineWidth: 1))
            .contentShape(Capsule())
          }
          .buttonStyle(.plain)
          .accessibilityIdentifier("focus." + row.id)
          .accessibilityAddTraits(active ? .isSelected : [])
        }
      }
    }
    .padding(8)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(Theme.agent.opacity(0.055), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(Theme.agent.opacity(0.22), lineWidth: 1))
  }

  private var header: some View {
    let name = colorScheme == .dark ? "wordmark-dark" : "wordmark"
    return HStack(spacing: 10) {
      if context.store.dockCollapsed {
        Button { context.store.dockCollapsed = false } label: {
          Image(systemName: "sidebar.left")
        }.help(sessionText("macExpandDock"))
      }
      Button { navigation.showChief() } label: {
        if let url = Bundle.main.url(forResource: name, withExtension: "png", subdirectory: "assets"),
           let image = NSImage(contentsOf: url) {
          Image(nsImage: image).resizable().scaledToFit().frame(width: 116, height: 30)
        } else {
          Text(verbatim: "SupaMec").font(Theme.font(22, .bold))
        }
      }
      .buttonStyle(.plain)
      .help(sessionText("brand_home", ["name": context.store.memory.profile.assistantName]))
      .accessibilityLabel(sessionText("brand_home", ["name": context.store.memory.profile.assistantName]))
      .accessibilityIdentifier("brand.home")
      Spacer()
    }.font(Theme.font(14, .medium))
      .padding(.horizontal, 18).frame(height: 65)
  }

  @ViewBuilder private func group(_ section: SessionSection, rows: [SessionRecord]) -> some View {
    let count = rows.reduce(0) { $0 + ($1.attention == .needs && !$1.muted ? max(1, $1.attentionCount) : 0) }
    let closed = collapsed.contains(section)
    Button {
      withAnimation(reduced ? nil : .easeOut(duration: 0.14)) {
        if closed { collapsed.remove(section) } else { collapsed.insert(section) }
      }
    } label: {
      HStack(spacing: 7) {
        Image(systemName: closed ? "chevron.right" : "chevron.down").font(.system(size: 10, weight: .bold)).frame(width: 11)
        Text(sessionText("scenario_" + section.rawValue)).font(Theme.font(13.5, .bold))
        Spacer()
        if count > 0 { NativeAttentionCount(count: count) }
      }.padding(.horizontal, 8).frame(height: 34).contentShape(Rectangle())
    }
    .accessibilityIdentifier("scenario." + section.rawValue)
    if !closed {
      switch section {
      case .work:
        subgroup("people", rows: rows.filter { $0.kind == .person })
        subgroup("groups", rows: rows.filter { $0.kind == .group })
      case .code:
        let repo = { (row: SessionRecord) in row.parent ?? sessionText("session_workspace") }
        let repos = rows.reduce(into: [String]()) { names, row in
          if !names.contains(repo(row)) { names.append(repo(row)) }
        }
        ForEach(repos, id: \.self) { name in
          Label(name, systemImage: "chevron.left.forwardslash.chevron.right")
            .font(.system(size: 11.5, weight: .semibold, design: .monospaced)).foregroundStyle(.secondary).lineLimit(1)
            .padding(.leading, 10).frame(maxWidth: .infinity, alignment: .leading)
          ForEach(rows.filter { repo($0) == name }, id: \.id) { row in
            treeEntry(row).padding(.leading, 13)
          }
        }
      default:
        ForEach(rows, id: \.id) { row in entry(row) }
      }
    }
  }

  @ViewBuilder private func subgroup(_ key: String, rows: [SessionRecord]) -> some View {
    if !rows.isEmpty {
      Text(sessionText(key)).font(Theme.font(11.5, .semibold)).foregroundStyle(.secondary)
        .padding(.leading, 10).frame(maxWidth: .infinity, alignment: .leading)
      ForEach(rows, id: \.id) { row in entry(row) }
    }
  }

  /// A person, group, connection or app row (web session-view.js row): avatar, name and marker, then the source
  /// tag and Core's sub-line.
  private func entry(_ row: SessionRecord) -> some View {
    let active = navigation.current?.id == row.id
    return Button { navigation.open(row.id) } label: {
      HStack(spacing: 10) {
        NativeSessionIcon(row: row, size: 35)
        VStack(alignment: .leading, spacing: 3) {
          HStack(spacing: 6) {
            Text(sessionCatalogLabel(row.title)).font(Theme.font(13.5, .semibold)).lineLimit(1)
            Spacer(minLength: 0)
            NativeAttention(row: row)
          }
          if let sub = row.stopped.map({ sessionText("app_stopped_" + $0.rawValue) }) ?? row.subtitle.map(sessionCatalogLabel) {
            Text(verbatim: sub).font(Theme.font(11.5)).lineLimit(1)
              .foregroundStyle(row.attention == .undoable && !row.muted ? DeskColors.warning : Color.secondary)
          }
        }
      }
      .padding(.horizontal, 10).padding(.vertical, 6)
      .frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
      .background(active || dropTarget == row.id ? Theme.agent.opacity(0.1) : Color.clear,
                  in: RoundedRectangle(cornerRadius: 12))
      .overlay(alignment: .leading) {
        if active { Capsule().fill(Theme.agent).frame(width: 3, height: 24) }
      }
    }
    .buttonStyle(.plain)
    .accessibilityIdentifier("sidebar." + row.id)
    .accessibilityAddTraits(active ? .isSelected : [])
    .dropDestination(for: URL.self) { urls, _ in
      onDrop(urls, row)
    } isTargeted: { hovering in
      if hovering { dropTarget = row.id } else if dropTarget == row.id { dropTarget = nil }
    }
  }

  /// One worktree (web session-view.js treeRow): a status light, the title, then the working assistant's icon and
  /// where it runs.
  private func treeEntry(_ row: SessionRecord) -> some View {
    let active = navigation.current?.id == row.id
    let blocked = !row.muted && row.attention == .needs
    let runs = Set(row.runIds ?? [])
    let latest = executions.filter { runs.contains($0.runId) }.max { $0.updatedAt < $1.updatedAt }
    let done = latest.map { $0.state == .stopped && ($0.exitCode ?? 0) == 0 } == true
    let light: Color = blocked ? Color(rgb: 0xd4892a)
      : latest?.state == .running ? Theme.agent : done ? Theme.green : Color(rgb: 0xa8a8ae)
    let place = [row.remote == true ? "remote" : "local", latest?.branch].compactMap { $0 }.joined(separator: " · ")
    let spec = row.foregroundSpecId ?? latest?.agentSpecId
    return Button { navigation.open(row.id) } label: {
      HStack(alignment: .top, spacing: 9) {
        Circle().fill(light).frame(width: 7, height: 7).padding(.top, 5)
        VStack(alignment: .leading, spacing: 4) {
          Text(sessionCatalogLabel(row.title)).font(Theme.font(13, .semibold)).lineLimit(1)
          HStack(spacing: 5) {
            if let spec {
              CliSpriteIconView(preset: nativeProgramPreset(navigation.programs[spec]), size: 13)
            }
            Text(verbatim: place)
              .font(.system(size: 11, design: .monospaced)).foregroundStyle(.secondary).lineLimit(1)
            if let diff = latest?.diffStat {
              (Text(verbatim: "+\(diff.additions)").foregroundColor(Theme.green) +
               Text(verbatim: " -\(diff.deletions)").foregroundColor(DeskColors.danger))
                .font(.system(size: 10.5, weight: .semibold, design: .monospaced)).fixedSize()
            }
          }
        }
        Spacer(minLength: 0)
      }
      .padding(.horizontal, 10).padding(.vertical, 8)
      .frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
      .background(blocked ? Color(rgb: 0xd4892a).opacity(0.1) : active || dropTarget == row.id ? Theme.agent.opacity(0.1) : .clear,
                  in: RoundedRectangle(cornerRadius: 12))
      .overlay(RoundedRectangle(cornerRadius: 12).stroke(blocked ? Color(rgb: 0xd4892a).opacity(0.5) : .clear, lineWidth: 1))
      .overlay(alignment: .leading) {
        if active { Capsule().fill(Theme.agent).frame(width: 3, height: 24) }
      }
    }
    .buttonStyle(.plain)
    .accessibilityIdentifier("sidebar." + row.id)
    .accessibilityAddTraits(active ? .isSelected : [])
    .dropDestination(for: URL.self) { urls, _ in
      onDrop(urls, row)
    } isTargeted: { hovering in
      if hovering { dropTarget = row.id } else if dropTarget == row.id { dropTarget = nil }
    }
  }
}

/// The one place a session's avatar is drawn (web workspace-ui.js avatar, data/session-model.js sessionAvatar). Code,
/// GitHub and app sessions show their kind's glyph; every other session shows the avatar Core derived: a monogram on
/// its colour, a picture the client ships, or, for a picture it does not ship, that program's own mark.
struct NativeSessionIcon: View {
  let row: SessionRecord
  var size: CGFloat = 37

  var body: some View {
    Group {
      if let glyph {
        Image(systemName: glyph).font(.system(size: size * 0.43, weight: .semibold))
          .foregroundStyle(Theme.agent).frame(width: size, height: size)
          .background(Theme.purple, in: RoundedRectangle(cornerRadius: size * 0.32))
      } else {
        switch row.avatar {
        case let .monogram(mark) where Self.color(mark.color) != nil && !mark.text.isEmpty:
          Text(verbatim: mark.text).font(Theme.font(max(10, size * (mark.text.count > 1 ? 0.36 : 0.44)), .semibold))
            .foregroundStyle(.white).frame(width: size, height: size)
            .background(Self.color(mark.color) ?? Theme.agent, in: Circle())
        case let .image(picture) where Self.ships(picture.asset):
          DeskAssetAvatar(assetName: picture.asset, label: row.title, color: Theme.agent, size: size)
        case let .image(picture):
          if let preset = CliPreset(rawValue: picture.asset), preset != .custom {
            CliSpriteIconView(preset: preset, size: size * 0.86).frame(width: size, height: size)
          } else {
            initials(picture.asset)
          }
        default:
          initials(row.title)
        }
      }
    }
    .overlay(alignment: .bottomTrailing) {
      if size >= 24, let badge = platformBadge {
        Text(verbatim: badge.mark)
          .font(.system(size: 8.5, weight: .bold))
          .foregroundStyle(.white)
          .frame(width: 15, height: 15)
          .background(badge.color, in: Circle())
          .overlay(Circle().stroke(Theme.sidebar, lineWidth: 1.5))
          .offset(x: 2, y: 2)
      }
    }
    .accessibilityHidden(true)
  }

  private var platformBadge: (mark: String, color: Color)? {
    guard row.kind == .person || row.kind == .group, let raw = row.source?.id.lowercased(), !raw.isEmpty else {
      return nil
    }
    if raw.contains("feishu") || raw.contains("lark") { return ("飞", Color(rgb: 0x2563eb)) }
    if raw.contains("slack") { return ("S", Color(rgb: 0x7c3aed)) }
    if raw.contains("github") { return ("G", Color(rgb: 0x18181b)) }
    if raw.contains("telegram") { return ("T", Color(rgb: 0x0284c7)) }
    if raw.contains("wechat") || raw.contains("wecom") { return ("微", Color(rgb: 0x16a34a)) }
    if raw.contains("ding") { return ("钉", Color(rgb: 0x2563eb)) }
    return ("✦", Color(rgb: 0x0f766e))
  }

  /// A name with no picture: its first two characters on a neutral tile (web session-view.js cliIconHtml).
  private func initials(_ name: String) -> some View {
    Text(verbatim: String(name.prefix(2)).uppercased()).font(Theme.font(max(9, size * 0.36), .bold))
      .foregroundStyle(Theme.ink).frame(width: size, height: size)
      .background(Theme.ink.opacity(0.08), in: RoundedRectangle(cornerRadius: size * 0.2))
  }

  /// Whether the client ships the picture (Resources/assets, web data/pictures.js); a name it lacks is never loaded.
  static func ships(_ asset: String) -> Bool {
    asset.range(of: "^[a-z0-9-]+$", options: .regularExpression) != nil &&
      Bundle.main.url(forResource: asset, withExtension: "png", subdirectory: "assets") != nil
  }

  static func color(_ hex: String) -> Color? {
    guard hex.count == 7, hex.hasPrefix("#"), let value = Int(hex.dropFirst(), radix: 16) else { return nil }
    return Color(rgb: value)
  }

  private var glyph: String? {
    switch row.kind {
    case .connection: return "arrow.triangle.branch"
    case .app: return "chart.xyaxis.line"
    case .worktree: return "chevron.left.forwardslash.chevron.right"
    default: return nil
    }
  }
}

/// A session's marker (web session-view.js marker): a count when it needs you, a ring when something can still be
/// undone, a dot for a suggestion, a light while it works; nothing when muted.
struct NativeAttention: View {
  let row: SessionRecord

  var body: some View {
    if !row.muted {
      switch row.attention {
      case .needs: NativeAttentionCount(count: max(row.attentionCount, 1))
      case .undoable: Circle().stroke(Color.orange, lineWidth: 1.8).frame(width: 9, height: 9)
      case .suggest: Circle().fill(Theme.agent).frame(width: 7, height: 7)
      case .working: Circle().fill(Theme.agent).frame(width: 7, height: 7).shadow(color: Theme.agent.opacity(0.6), radius: 3)
      default: EmptyView()
      }
    }
  }
}

struct NativeAttentionCount: View {
  let count: Int

  var body: some View {
    Text(String(count)).font(Theme.font(11, .bold)).monospacedDigit()
      .padding(.horizontal, 6).frame(minWidth: 18, minHeight: 18)
      .foregroundStyle(DeskColors.isDark ? Theme.bg : Color.white).background(Theme.agent, in: Capsule())
  }
}
