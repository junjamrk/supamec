import Foundation
import SupaMecAPI
import SwiftUI

/// Production generic `builtin:table` and `builtin:board` SwiftUI renderer (`F4`, `H4`),
/// plus live `.connection` `builtin:feed` and `builtin:conversation` renderer (`#20`),
/// graduating `prototype/release.js` with ZERO hardcoded mock data.
@MainActor
public struct NativeBuiltinSurfacesView: View {
  private enum ViewMode: String { case table, board }
  enum Lane: String, CaseIterable { case new, progress, resolved }

  private struct StructuredItem: Identifiable {
    let id: String
    let title: String
    let owner: String
    let lane: Lane
    let timestampMs: Int
    let timeLabel: String
    let body: String
  }

  let context: SessionContext
  let session: SessionRecord

  @State private var mode: ViewMode
  @State private var ownerFilter = ""
  @State private var sortAscending = false
  @State private var items: [StructuredItem] = []
  @State private var loading = true
  @State private var loadError: String?
  @State private var selectedItem: StructuredItem?

  public init(context: SessionContext, session: SessionRecord) {
    self.context = context
    self.session = session
    _mode = State(initialValue: session.surface == "builtin:board" ? .board : .table)
  }

  private var reloadToken: String {
    "\(session.id):\(session.updatedAt):\(context.navigation.invalidation)"
  }

  private var filteredItems: [StructuredItem] {
    items
      .filter { ownerFilter.isEmpty || $0.owner == ownerFilter }
      .sorted { sortAscending ? $0.timestampMs < $1.timestampMs : $0.timestampMs > $1.timestampMs }
  }

  private var distinctOwners: [String] {
    Array(Set(items.map(\.owner).filter { !$0.isEmpty })).sorted()
  }

  public var body: some View {
    VStack(spacing: 0) {
      NativeSessionHeader(context: context, row: session)
      Divider()
      toolbar
      Divider()
      if loading {
        ProgressView(sessionText("tree_loading"))
          .frame(maxWidth: .infinity, maxHeight: .infinity)
      } else if let loadError {
        VStack(spacing: 12) {
          Text(verbatim: loadError).foregroundStyle(.secondary)
          Button(sessionText("tree_retry")) { Task { await loadItems() } }.buttonStyle(.bordered)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
      } else if filteredItems.isEmpty {
        Text(sessionText("conv_pack_empty"))
          .foregroundStyle(.secondary)
          .frame(maxWidth: .infinity, maxHeight: .infinity)
      } else if mode == .board {
        boardView
      } else {
        tableView
      }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .background(Color(nsColor: .windowBackgroundColor))
    .task(id: reloadToken) { await loadItems() }
    .sheet(item: $selectedItem) { item in
      VStack(alignment: .leading, spacing: 12) {
        HStack {
          Text(verbatim: item.title).font(.title3.bold())
          Spacer()
          Button(sessionText("settings_close")) { selectedItem = nil }
        }
        HStack(spacing: 8) {
          Badge(text: Self.laneLabel(item.lane), foreground: Self.laneColor(item.lane), background: Self.laneColor(item.lane).opacity(0.14))
          Text(verbatim: item.owner).font(.callout).foregroundStyle(.secondary)
          Text(verbatim: item.timeLabel).font(.caption.monospaced()).foregroundStyle(.secondary)
        }
        Divider()
        ScrollView {
          Text(verbatim: item.body)
            .font(.body)
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .frame(minHeight: 140, maxHeight: 320)
      }
      .padding(20)
      .frame(width: 480)
    }
  }

  private var toolbar: some View {
    HStack(spacing: 10) {
      Picker("", selection: $mode) {
        Text(sessionText("btable_view_table")).tag(ViewMode.table)
        Text(sessionText("btable_view_board")).tag(ViewMode.board)
      }
      .pickerStyle(.segmented)
      .frame(width: 180)

      Spacer()

      Text(verbatim: "\(filteredItems.count)")
        .font(.caption.monospacedDigit())
        .foregroundStyle(.secondary)

      Menu(ownerFilter.isEmpty ? sessionText("btable_all_owners") : ownerFilter) {
        Button(sessionText("btable_all_owners")) { ownerFilter = "" }
        ForEach(distinctOwners, id: \.self) { owner in
          Button(owner) { ownerFilter = owner }
        }
      }
      .fixedSize()

      Button("\(sessionText("btable_col_time")) \(sortAscending ? "↑" : "↓")") {
        sortAscending.toggle()
      }
      .buttonStyle(.bordered)
      .controlSize(.small)
    }
    .padding(.horizontal, 18)
    .padding(.vertical, 9)
  }

  private var tableView: some View {
    ScrollView {
      VStack(spacing: 0) {
        HStack {
          Text(sessionText("btable_col_title")).frame(maxWidth: .infinity, alignment: .leading)
          Text(sessionText("btable_col_owner")).frame(width: 150, alignment: .leading)
          Text(sessionText("btable_col_status")).frame(width: 110, alignment: .leading)
          Text(sessionText("btable_col_time")).frame(width: 130, alignment: .trailing)
        }
        .font(.caption.weight(.semibold))
        .foregroundStyle(.secondary)
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        Divider()

        ForEach(filteredItems) { item in
          Button { selectedItem = item } label: {
            HStack {
              Text(verbatim: item.title)
                .fontWeight(.medium)
                .lineLimit(1)
                .frame(maxWidth: .infinity, alignment: .leading)
              Text(verbatim: item.owner)
                .foregroundStyle(.secondary)
                .lineLimit(1)
                .frame(width: 150, alignment: .leading)
              Badge(text: Self.laneLabel(item.lane), foreground: Self.laneColor(item.lane), background: Self.laneColor(item.lane).opacity(0.14))
                .frame(width: 110, alignment: .leading)
              Text(verbatim: item.timeLabel)
                .font(.caption.monospaced())
                .foregroundStyle(.secondary)
                .frame(width: 130, alignment: .trailing)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          Divider()
        }
      }
      .padding(16)
    }
  }

  private var boardView: some View {
    ScrollView {
      HStack(alignment: .top, spacing: 14) {
        ForEach(Lane.allCases, id: \.self) { lane in
          let laneItems = filteredItems.filter { $0.lane == lane }
          VStack(alignment: .leading, spacing: 10) {
            HStack {
              Badge(text: Self.laneLabel(lane), foreground: Self.laneColor(lane), background: Self.laneColor(lane).opacity(0.14))
              Spacer()
              Text(verbatim: "\(laneItems.count)").font(.caption.monospacedDigit()).foregroundStyle(.secondary)
            }
            if laneItems.isEmpty {
              Text(sessionText("setup_empty")).font(.caption).foregroundStyle(.secondary)
            }
            ForEach(laneItems) { item in
              Button { selectedItem = item } label: {
                VStack(alignment: .leading, spacing: 5) {
                  Text(verbatim: item.title).font(.callout.weight(.semibold)).lineLimit(2)
                  HStack {
                    Text(verbatim: item.owner).lineLimit(1)
                    Spacer()
                    Text(verbatim: item.timeLabel).font(.caption.monospaced())
                  }
                  .font(.caption)
                  .foregroundStyle(.secondary)
                }
                .padding(11)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 10))
                .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Color.secondary.opacity(0.2)))
              }
              .buttonStyle(.plain)
            }
          }
          .padding(12)
          .frame(maxWidth: .infinity, alignment: .topLeading)
          .background(Color.secondary.opacity(0.05), in: RoundedRectangle(cornerRadius: 14))
        }
      }
      .padding(16)
    }
  }

  static func laneLabel(_ lane: Lane) -> String {
    switch lane {
    case .new: return sessionText("btable_lane_new")
    case .progress: return sessionText("btable_lane_progress")
    case .resolved: return sessionText("btable_lane_resolved")
    }
  }

  static func laneColor(_ lane: Lane) -> Color {
    switch lane {
    case .new: return .orange
    case .progress: return Theme.agent
    case .resolved: return Theme.green
    }
  }

  static func mapStatusTagToLane(_ rawStatus: String) -> Lane {
    let norm = rawStatus.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    switch norm {
    case "resolved", "closed", "done", "completed", "merged", "cancelled", "canceled", "ignored":
      return .resolved
    case "in_progress", "in-progress", "progress", "updated", "working", "running", "assigned", "review", "watching", "waiting":
      return .progress
    default:
      return .new
    }
  }

  static func deriveLaneAndCleanTitle(from text: String, explicitStatus: String? = nil, fallbackId: String = "") -> (lane: Lane, title: String) {
    let firstLine = text.split(whereSeparator: \.isNewline).first.map(String.init) ?? fallbackId
    var cleanLine = firstLine.trimmingCharacters(in: .whitespaces)
    var extractedTag: String? = explicitStatus

    if cleanLine.hasPrefix("["), let closeIdx = cleanLine.firstIndex(of: "]") {
      let tag = String(cleanLine[cleanLine.index(after: cleanLine.startIndex)..<closeIdx])
      let rest = String(cleanLine[cleanLine.index(after: closeIdx)...]).trimmingCharacters(in: .whitespaces)
      if !tag.isEmpty && tag.count <= 32 {
        if extractedTag == nil || extractedTag?.isEmpty == true { extractedTag = tag }
        if !rest.isEmpty { cleanLine = rest }
      }
    }
    let lane = extractedTag.map(mapStatusTagToLane) ?? .new
    return (lane, String(cleanLine.prefix(120)))
  }

  private func loadItems() async {
    loading = true
    loadError = nil
    defer { loading = false }
    let matchingEpisodes = context.desk.episodes.filter { ep in
      ep.room?.id == session.id || ep.members.contains { (session.episodeIds ?? []).contains($0.id) }
    }
    if !matchingEpisodes.isEmpty {
      let nowMs = Int(Date().timeIntervalSince1970 * 1000)
      items = matchingEpisodes.map { ep in
        let lane: Lane = ep.status == .done ? .resolved : (ep.job?.status == .running || ep.status == .watching) ? .progress : .new
        return StructuredItem(
          id: ep.id,
          title: ep.title,
          owner: ep.person,
          lane: lane,
          timestampMs: nowMs - ep.ageHours * 3_600_000,
          timeLabel: ep.tag,
          body: ep.wiki.map(\.text).joined(separator: "\n")
        )
      }
      return
    }
    do {
      let raw = try await context.client.send(CoreRequest<JSONValue>(method: .get, path: ["api", "sessions", session.id]))
      if case .array(let rawMessages) = raw["messages"] {
        items = rawMessages.compactMap { m in
          guard let id = m["id"]?.stringValue else { return nil }
          let text = m["text"]?.stringValue ?? ""
          let explicit = m["status"]?.stringValue ?? m["state"]?.stringValue ?? m["verificationBadge"]?.stringValue
          let derived = Self.deriveLaneAndCleanTitle(from: text, explicitStatus: explicit, fallbackId: id)
          let name = m["name"]?.stringValue ?? ""
          let author = m["author"]?.stringValue ?? ""
          let at: Int = {
            if case .number(let n) = m["at"] { return Int(n) }
            return 0
          }()
          return StructuredItem(
            id: id,
            title: derived.title,
            owner: name.isEmpty ? author : name,
            lane: derived.lane,
            timestampMs: at,
            timeLabel: DeskProjection.shortTime(Date(timeIntervalSince1970: Double(at) / 1000)),
            body: text
          )
        }
      } else {
        items = []
      }
    } catch {
      if !Task.isCancelled {
        loadError = error.localizedDescription
      }
    }
  }
}

/// Dedicated feed & conversation renderer for declarative / MCP `.connection` sessions (`builtin:feed`, `builtin:conversation`) (`#20`).
@MainActor
struct NativeConnectionFeedConversationView: View {
  let context: SessionContext
  let session: SessionRecord

  @State private var messages: [SessionMessage] = []
  @State private var loading = true
  @State private var failed = false

  private var isFeed: Bool { session.surface == "builtin:feed" }
  private var reloadToken: String {
    "\(session.id):\(session.updatedAt):\(context.navigation.invalidation)"
  }

  var body: some View {
    VStack(spacing: 0) {
      NativeSessionHeader(context: context, row: session)
      Divider()
      if loading {
        ProgressView(sessionText("tree_loading"))
          .frame(maxWidth: .infinity, maxHeight: .infinity)
      } else if failed {
        VStack(spacing: 12) {
          Text(sessionText("macIndexFailed")).foregroundStyle(.secondary)
          Button(sessionText("tree_retry")) { Task { await load() } }.buttonStyle(.bordered)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
      } else if messages.isEmpty {
        Text(sessionText("conv_pack_empty"))
          .foregroundStyle(.secondary)
          .frame(maxWidth: .infinity, maxHeight: .infinity)
      } else {
        ScrollView {
          LazyVStack(alignment: .leading, spacing: 12) {
            ForEach(isFeed ? Array(messages.reversed()) : messages, id: \.id) { msg in
              if isFeed {
                feedCard(msg)
              } else {
                conversationBubble(msg)
              }
            }
          }
          .frame(maxWidth: 790, alignment: .leading)
          .padding(18)
          .frame(maxWidth: .infinity)
        }
      }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .background(Color(nsColor: .windowBackgroundColor))
    .task(id: reloadToken) { await load() }
  }

  private func feedCard(_ msg: SessionMessage) -> some View {
    let derived = NativeBuiltinSurfacesView.deriveLaneAndCleanTitle(
      from: msg.text,
      explicitStatus: msg.verificationBadge,
      fallbackId: msg.id
    )
    let color = NativeBuiltinSurfacesView.laneColor(derived.lane)
    let bodyLines = msg.text.split(separator: "\n", omittingEmptySubsequences: false).dropFirst().joined(separator: "\n")
    let sender = msg.name.isEmpty ? msg.author : msg.name
    let stamp = DeskProjection.shortTime(Date(timeIntervalSince1970: Double(msg.at) / 1000))

    return VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 8) {
        Badge(
          text: NativeBuiltinSurfacesView.laneLabel(derived.lane),
          foreground: color,
          background: color.opacity(0.14)
        )
        Text(verbatim: derived.title).font(.headline).lineLimit(2)
        Spacer()
        Text(verbatim: stamp).font(.caption.monospaced()).foregroundStyle(.secondary)
      }
      if !bodyLines.isEmpty {
        Text(verbatim: bodyLines).font(.callout).textSelection(.enabled)
      }
      Text(verbatim: sender).font(.caption).foregroundStyle(.secondary)
    }
    .padding(14)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 12))
    .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Color.secondary.opacity(0.16)))
  }

  private func conversationBubble(_ msg: SessionMessage) -> some View {
    let sender = msg.isSelf ? sessionText("conv_you") : (msg.name.isEmpty ? msg.author : msg.name)
    let stamp = DeskProjection.shortTime(Date(timeIntervalSince1970: Double(msg.at) / 1000))
    return VStack(alignment: msg.isSelf ? .trailing : .leading, spacing: 4) {
      Text(verbatim: "\(sender) · \(stamp)")
        .font(.caption)
        .foregroundStyle(.secondary)
      Text(verbatim: msg.text)
        .textSelection(.enabled)
        .padding(.horizontal, 13)
        .padding(.vertical, 9)
        .background(
          msg.isSelf ? Color.accentColor.opacity(0.15) : Color(nsColor: .controlBackgroundColor),
          in: RoundedRectangle(cornerRadius: 13)
        )
        .overlay(RoundedRectangle(cornerRadius: 13).strokeBorder(Color.secondary.opacity(0.12)))
    }
    .frame(maxWidth: .infinity, alignment: msg.isSelf ? .trailing : .leading)
  }

  private func load() async {
    loading = true
    failed = false
    defer { loading = false }
    do {
      let detail = try await context.client.send(CoreAPI.getSession(sessionId: session.id))
      messages = detail.messages
    } catch {
      if !Task.isCancelled { failed = true }
    }
  }
}
