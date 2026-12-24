import SwiftUI
import SupaMecAPI

@MainActor
public struct NativeRoomView: View {
  private let context: SessionContext
  private let session: SessionRecord
  @ObservedObject private var navigation: SessionNavigation
  @ObservedObject private var desk: DeskStore
  @AppStorage(L10n.languageKey) private var language = "system"

  public init(context: SessionContext, session: SessionRecord) {
    self.context = context
    self.session = session
    navigation = context.navigation
    desk = context.desk
  }

  public var body: some View {
    if !desk.privacyMasked, navigation.selection == .session(session.id),
       let current = navigation.current, current.owner == session.owner, current.kind == session.kind {
      NativeRoomStage(context: context, session: current)
        .id(NativeRoomIdentity(context, current))
        .environment(\.locale, Locale(identifier: L10n.isEnglish(language: language) ? "en_US" : "zh_CN"))
    }
  }
}

@MainActor
private struct NativeRoomStage: View {
  @StateObject private var room: NativeRoomModel
  @ObservedObject private var navigation: SessionNavigation
  @ObservedObject private var desk: DeskStore
  @State private var inspecting = false
  @State private var reading: NativeRoomReading?
  @State private var readingEditor: NativeRoomReading?
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  private let row: SessionRecord

  init(context: SessionContext, session: SessionRecord) {
    _room = StateObject(wrappedValue: NativeRoomModel(context: context, session: session))
    navigation = context.navigation
    desk = context.desk
    row = session
  }

  var body: some View {
    VStack(spacing: 0) {
      NativeSessionHeader(context: room.context, row: row, role: room.detail?.person?.title)
      Divider()
      stage
    }
    // The room suspends when a sheet opens. Keep the editor outside the suspended room content.
    .sheet(item: $readingEditor) { selected in
      NativeRoomReadingSheet(context: room.context, reading: selected) { saved in
        if let saved { reading = saved }
        readingEditor = nil
      }
    }
  }

  private var stage: some View {
    ZStack {
      if navigation.failed {
        NativeRoomError(message: sessionText("tree_unavailable"), retry: room.retryNavigation)
          .disabled(room.busy)
      } else if let error = room.failure {
        NativeRoomError(message: error, retry: room.load)
      } else if let detail = room.detail, room.current {
        GeometryReader { geometry in
          let size = geometry.size
          let wide = size.width >= 720
          let panel = room.review != nil || room.handoff != nil
          let side = hasInspector(detail)
          HStack(spacing: 0) {
            VStack(spacing: 0) {
              if !panel {
                if detail.session.kind == .worktree {
                  toolbar(detail, wide: wide)
                } else {
                  hud(detail, inspector: side && !wide)
                }
                Divider()
              }
              if let notice = room.notice {
                banner(notice)
                  .task(id: notice.key) {
                    // A confirmation has been read after a while. A warning stays until it is closed.
                    guard !notice.warning, (try? await Task.sleep(for: .seconds(6))) != nil,
                          room.notice?.key == notice.key else { return }
                    room.notice = nil
                  }
              }
              if let review = room.review {
                NativeRoomReviewView(room: room, item: review, session: detail.session)
                  .id(review.id)
              } else if room.handoff != nil {
                NativeRoomHandoffView(room: room)
              } else if inspecting && !wide && side {
                inspector(detail)
              } else if detail.session.kind == .worktree {
                NativeRoomWorktree(room: room, detail: detail)
              } else {
                NativeRoomConversation(room: room, detail: detail, desk: desk)
              }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            if wide && !panel && side {
              Divider()
              inspector(detail)
                .frame(width: min(310, max(230, size.width * 0.285)))
            }
          }
        }
      } else if navigation.sheet == nil {
        ProgressView(sessionText("tree_loading"))
          .controlSize(.small)
          .frame(maxWidth: .infinity, maxHeight: .infinity)
      } else {
        Color.clear
      }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .background(Color(nsColor: .windowBackgroundColor))
    .background(NativeRoomHost(visibility: room.visibility).accessibilityHidden(true))
    .task {
      while !Task.isCancelled {
        room.tick()
        do { try await Task.sleep(for: .milliseconds(room.detail?.delivery?.undo == nil ? 500 : 200)) }
        catch { return }
      }
    }
    .onDisappear { room.suspend(clearInput: true) }
  }

  /// The web's status row (conversation-ui.js workHud, reviewFeed, packFeed): open loops or the session's subtitle,
  /// and the way to its clue on the canvas.
  private func hud(_ detail: SessionDetail, inspector: Bool) -> some View {
    let session = detail.session
    let locate: Bool = switch session.kind {
    case .group: true
    case .person: !room.episodes.isEmpty || room.draft != nil || detail.delivery?.channel == .suggest
    case .connection: !room.episodes.isEmpty
    default: false
    }
    return HStack(spacing: 8) {
      NativeRoomActions {
        ForEach(Array(pills(detail).enumerated()), id: \.offset) { _, pill in
          NativeRoomPill(text: pill.text, tone: pill.tone)
        }
        if let reading, reading.identity == room.identity {
          Button(reading.label) {
            guard room.current, !room.busy else { return }
            readingEditor = reading
          }
          .controlSize(.small)
          .disabled(room.busy)
          .accessibilityIdentifier("room.reading.depth")
        }
      }
      Spacer(minLength: 8)
      if locate {
        Button(sessionText("conv_canvas")) {
          desk.selectedId = room.episodes.first?.id
          desk.subView = .canvas
          navigation.showDesk()
        }
        .buttonStyle(.link)
        .accessibilityIdentifier("room.canvas")
      }
      if inspector { inspectorToggle }
    }
    .font(.callout)
    .padding(.horizontal, 16).padding(.vertical, 8)
    .frame(minHeight: 40)
    .task(id: readingEditor?.id) {
      guard readingEditor == nil else { return }
      let result = await NativeRoomReading.load(room, session: session)
      guard !Task.isCancelled, room.current, readingEditor == nil else { return }
      reading = result
    }
  }

  private func pills(_ detail: SessionDetail) -> [(text: String, tone: Color)] {
    let session = detail.session
    switch session.kind {
    case .connection:
      let count = room.episodes.count
      guard count > 0 else { return [] }
      return [(sessionText(count == 1 ? "conv_review" : "conv_reviews", ["n": String(count)]), .red)]
    case .app:
      let text = session.subtitle.map(sessionCatalogLabel) ?? session.source.map(sessionSourceLabel) ?? session.packId
      return text.map { [($0, Theme.green)] } ?? []
    default:
      if session.kind == .person, let card = detail.person {
        guard card.waitingOnMe > 0 || card.waitingOnThem > 0 else { return [(sessionText("conv_nothing_open"), Theme.green)] }
        var pills: [(text: String, tone: Color)] = [
          (sessionText("conv_waiting_on_you", ["n": String(card.waitingOnMe)]), .red),
          (sessionText("conv_waiting_on_others", ["n": String(card.waitingOnThem)]), .orange),
        ]
        if let last = detail.messages.last {
          pills.append((sessionText("conv_last_contact", ["when": NativeRoomStamp.ago(last.at)]), Theme.green))
        }
        return pills
      }
      let first = room.episodes.first.map { $0.title }
      return (session.subtitle ?? first).map { [($0, Theme.green)] } ?? []
    }
  }

  private var inspectorToggle: some View {
    Button {
      withAnimation(reduceMotion ? nil : .easeOut(duration: 0.16)) { inspecting.toggle() }
    } label: {
      Label(sessionText(inspecting ? "btn_close" : "mobile_details"), systemImage: "sidebar.right")
    }
    .buttonStyle(.borderless)
    .labelStyle(.iconOnly)
    .help(sessionText(inspecting ? "btn_close" : "mobile_details"))
    .foregroundStyle(inspecting ? Color.accentColor : Color.primary)
  }

  private func toolbar(_ detail: SessionDetail, wide: Bool) -> some View {
    let session = detail.session
    return HStack(spacing: 10) {
      Image(systemName: "folder")
        .foregroundStyle(Color.accentColor)
        .accessibilityHidden(true)
      Text(verbatim: detail.cwd ?? session.parent ?? session.title)
        .font(.system(.caption, design: .monospaced))
        .truncationMode(.middle)
        .textSelection(.enabled)
        .help(detail.cwd ?? session.title)
      Spacer(minLength: 0)
      if let first = room.episodes.first {
        Button(sessionText("conv_task")) { room.context.openEpisode(first.id) }
          .buttonStyle(.link)
          .help(L10n.isEnglish ? first.primary.conclusionEn ?? first.primary.conclusion : first.primary.conclusion)
      }
      if room.busy {
        ProgressView().controlSize(.small).accessibilityLabel(sessionText("tree_loading"))
      } else {
        Button {
          room.notice = nil
          room.load()
        } label: {
          Label(sessionText("computer_refresh"), systemImage: "arrow.clockwise")
        }
        .labelStyle(.iconOnly)
        .help(sessionText("computer_refresh"))
      }
      if !wide { inspectorToggle }
    }
    .buttonStyle(.borderless)
    .font(.callout)
    .lineLimit(1)
    .padding(.horizontal, 16)
    .frame(height: 40)
  }

  private func people(_ detail: SessionDetail) -> [SessionRecord] {
    guard detail.session.kind == .group else { return [] }
    let authors = Set(detail.session.authors ?? [])
    return navigation.rows.filter {
      $0.kind == .person && $0.owner == detail.session.owner &&
        $0.source?.id == detail.session.source?.id && !authors.isDisjoint(with: $0.authors ?? [])
    }
  }

  private func related(_ detail: SessionDetail) -> [SessionRecord] {
    detail.related.compactMap { id in
      navigation.rows.first { $0.owner == detail.session.owner && $0.id == id && $0.id != detail.session.id }
    }
  }

  /// The web drops the side column when it has nothing to show, and GitHub never has one (conversation-ui.js).
  private func hasInspector(_ detail: SessionDetail) -> Bool {
    switch detail.session.kind {
    case .person, .worktree: return true
    case .connection: return false
    default: return !people(detail).isEmpty || !related(detail).isEmpty || episodesFailed(detail)
    }
  }

  private func episodesFailed(_ detail: SessionDetail) -> Bool {
    detail.session.kind != .worktree && room.episodes.isEmpty &&
      detail.session.episodeIds?.isEmpty == false && desk.errorMessage != nil
  }

  private func inspector(_ detail: SessionDetail) -> some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 18) {
        switch detail.session.kind {
        case .person:
          NativeRoomPerson(detail: detail, navigation: navigation)
        case .worktree:
          NativeRoomTreeInspector(room: room, detail: detail)
        default:
          sessionLinks(sessionText("conv_people"), rows: people(detail))
        }
        if episodesFailed(detail) {
          Text(sessionText("mac_room_episodeFailed")).foregroundStyle(.secondary)
          Button(sessionText("tree_retry")) {
            room.perform("mac_room_episodeFailed") {
              await desk.refresh()
              try room.checkCurrent()
              if desk.errorMessage != nil { throw NativeRoomFailure.message("mac_room_episodeFailed") }
            }
          }
          .disabled(desk.loading || room.busy)
        }
        sessionLinks(sessionText("conv_related"), rows: related(detail))
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      .padding(16)
    }
    .background(.quaternary.opacity(0.32))
  }

  @ViewBuilder
  private func sessionLinks(_ title: String, rows: [SessionRecord]) -> some View {
    if !rows.isEmpty {
      VStack(alignment: .leading, spacing: 10) {
        NativeRoomHeading(title: title, symbol: "link")
        ForEach(rows, id: \.id) { row in
          Button { navigation.open(row.id) } label: {
            HStack {
              Text(verbatim: sessionCatalogLabel(row.title)).lineLimit(2).multilineTextAlignment(.leading)
              Spacer(minLength: 4)
              Image(systemName: "chevron.right").font(.caption).foregroundStyle(.secondary)
            }
            .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .accessibilityHint(sessionText("conv_open_link"))
        }
      }
    }
  }

  private func banner(_ notice: NativeRoomNotice) -> some View {
    HStack(alignment: .firstTextBaseline) {
      Image(systemName: notice.warning ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
        .foregroundStyle(notice.warning ? Color.orange : Color.green)
      Text(verbatim: notice.text).font(.callout).fixedSize(horizontal: false, vertical: true)
        .accessibilityIdentifier("room.notice")
      Spacer()
      Button { room.notice = nil } label: {
        Label(sessionText("btn_close"), systemImage: "xmark")
      }
      .buttonStyle(.borderless)
      .labelStyle(.iconOnly)
    }
    .padding(.horizontal, 15).padding(.vertical, 9)
    .background((notice.warning ? Color.orange : Color.green).opacity(0.1))
    .accessibilityElement(children: .contain)
  }
}

@MainActor
struct NativeRoomError: View {
  let message: String
  let retry: () -> Void

  var body: some View {
    VStack(spacing: 12) {
      Image(systemName: "exclamationmark.bubble").font(.title).foregroundStyle(.secondary)
      Text(verbatim: message).multilineTextAlignment(.center)
      Button(sessionText("tree_retry"), action: retry)
    }
    .padding()
    .frame(maxWidth: .infinity, maxHeight: .infinity)
  }
}

@MainActor
struct NativeRoomHeading: View {
  let title: String
  let symbol: String

  var body: some View {
    Label(title, systemImage: symbol)
      .font(.headline)
      .accessibilityAddTraits(.isHeader)
  }
}

@MainActor
struct NativeRoomPanel<Content: View>: View {
  var tint: Color = .secondary
  @ViewBuilder var content: Content

  var body: some View {
    VStack(alignment: .leading, spacing: 12) { content }
      .frame(maxWidth: .infinity, alignment: .leading)
      .padding(15)
      .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 14))
      .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(tint.opacity(0.25)))
      .shadow(color: .black.opacity(0.035), radius: 4, y: 2)
  }
}

/// Today's times show only the clock (web data/session-model.js detailView).
@MainActor
struct NativeRoomStamp: View {
  static func ago(_ at: Int) -> String {
    let minutes = max(1, Int((Date().timeIntervalSince1970 * 1000 - Double(at)) / 60_000 + 0.5))
    if minutes < 60 { return sessionText("conv_minutes_ago", ["n": String(minutes)]) }
    let hours = Int(Double(minutes) / 60 + 0.5)
    if hours < 24 { return sessionText("conv_hours_ago", ["n": String(hours)]) }
    return sessionText("conv_days_ago", ["n": String(Int(Double(hours) / 24 + 0.5))])
  }

  let at: Int

  var body: some View {
    Self.text(at).font(.caption.monospacedDigit()).foregroundStyle(.secondary)
  }

  static func text(_ at: Int) -> Text {
    let date = Date(timeIntervalSince1970: TimeInterval(at) / 1000)
    return Text(date, format: Calendar.current.isDateInToday(date) ? .dateTime.hour().minute() : .dateTime.month().day().hour().minute())
  }
}

@MainActor
struct NativeRoomPill: View {
  let text: String
  let tone: Color

  var body: some View {
    HStack(spacing: 6) {
      Circle().fill(tone).frame(width: 6, height: 6).accessibilityHidden(true)
      Text(verbatim: text).font(.caption.weight(.semibold)).lineLimit(1)
    }
    .padding(.horizontal, 10).frame(height: 24)
    .background(Color(nsColor: .controlBackgroundColor), in: Capsule())
    .overlay(Capsule().strokeBorder(Color.secondary.opacity(0.2)))
  }
}

@MainActor
struct NativeRoomResults: View {
  let detail: SessionDetail
  @ObservedObject var navigation: SessionNavigation

  private func resultTitle(_ row: SessionDetail.ResultValue) -> String {
    let key: String
    switch row.kind {
    case .briefing: key = "auto_name_briefing"
    case .suggestion: key = "auto_name_look_around"
    case .learning: key = "auto_name_dream"
    default: return row.title
    }
    return SessionAssets.shared?.messages["en"]?[key] == row.title ? sessionText(key) : row.title
  }

  var body: some View {
    let items = detail.results.filter { $0.session && $0.sessionId == detail.session.id }
    if !items.isEmpty {
      NativeRoomHeading(title: sessionText("auto_results"), symbol: "clock.arrow.circlepath")
      ForEach(items, id: \.id) { item in
        NativeRoomPanel {
          HStack {
            Text(verbatim: resultTitle(item)).font(.headline)
            Spacer()
            NativeRoomStamp(at: item.at)
          }
          if !item.text.isEmpty && item.text != item.lines.map({ $0.title + " · " + $0.text }).joined(separator: "\n") {
            Text(verbatim: item.text).textSelection(.enabled)
          }
          ForEach(item.lines.indices, id: \.self) { index in
            let line = item.lines[index]
            Button { navigation.open(line.sessionId) } label: {
              VStack(alignment: .leading, spacing: 3) {
                Text(verbatim: line.title).fontWeight(.medium)
                Text(verbatim: line.text).foregroundStyle(.secondary)
              }
              .multilineTextAlignment(.leading)
            }
            .buttonStyle(.link)
            .disabled(!navigation.rows.contains { $0.id == line.sessionId && $0.owner == detail.session.owner })
          }
        }
      }
    }
  }
}

@MainActor
struct NativeRoomActions: Layout {
  nonisolated private func positions(_ views: Subviews, width: CGFloat) -> ([CGRect], CGSize) {
    var frames: [CGRect] = []
    var x: CGFloat = 0
    var y: CGFloat = 0
    var size = CGSize.zero
    for view in views {
      let button = view.sizeThatFits(.unspecified)
      if x > 0 && x + button.width > width {
        x = 0
        y = size.height + 8
      }
      let frame = CGRect(origin: CGPoint(x: x, y: y), size: button)
      frames.append(frame)
      size.width = max(size.width, frame.maxX)
      size.height = max(size.height, frame.maxY)
      x = frame.maxX + 9
    }
    return (frames, size)
  }

  nonisolated func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
    positions(subviews, width: proposal.width ?? .infinity).1
  }

  nonisolated func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
    let (frames, _) = positions(subviews, width: bounds.width)
    for (view, frame) in zip(subviews, frames) {
      view.place(at: CGPoint(x: bounds.minX + frame.minX, y: bounds.minY + frame.minY),
                 anchor: .topLeading, proposal: ProposedViewSize(frame.size))
    }
  }
}
