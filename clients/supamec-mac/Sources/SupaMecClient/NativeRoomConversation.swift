import SwiftUI
import SupaMecAPI

/// A person's card and relationship (web conversation-ui.js workInspector).
@MainActor
struct NativeRoomPerson: View {
  let detail: SessionDetail
  @ObservedObject var navigation: SessionNavigation

  var body: some View {
    let card = detail.person
    let name = card?.displayName ?? detail.session.title
    VStack(alignment: .leading, spacing: 12) {
      NativeRoomHeading(title: sessionText("conv_card"), symbol: "person.text.rectangle")
      field("conv_source", detail.session.source.map(sessionSourceLabel))
      if let card {
        field("conv_role", card.title)
        field("person_organization", card.organization)
        let aliases = card.aliases.filter { $0 != name && $0 != detail.session.title }
        field("person_aliases", aliases.joined(separator: " · "))
      }
      if navigation.rows.contains(where: { $0.kind == .brain && $0.owner == detail.session.owner }) {
        Button(sessionText("conv_brain")) { navigation.showBrain(.knowledge) }
          .buttonStyle(.link)
      }
      if let card {
        Divider()
        NativeRoomHeading(title: sessionText("conv_relationship"), symbol: "arrow.left.arrow.right")
        Text(sessionText("person_activity", ["received": String(card.received), "sent": String(card.sent)]))
          .font(.callout.monospacedDigit())
        if !card.evidence.isEmpty {
          DisclosureGroup(sessionText("person_evidence", ["n": String(card.evidence.count)])) {
            VStack(alignment: .leading, spacing: 8) {
              ForEach(card.evidence, id: \.id) { event in
                HStack {
                  switch event.direction {
                  case .inbound: Label(sessionText("person_received"), systemImage: "arrow.down.left")
                  case .outbound: Label(sessionText("person_sent"), systemImage: "arrow.up.right")
                  case .undocumented: Text(sessionText("mac_room_interaction"))
                  }
                  Spacer(minLength: 3)
                  NativeRoomStamp(at: event.at)
                }
                .font(.caption)
                .accessibilityElement(children: .combine)
              }
            }
            .padding(.top, 8)
          }
          .font(.callout)
        }
      }
    }
  }

  @ViewBuilder
  private func field(_ key: String, _ value: String?) -> some View {
    if let value, !value.isEmpty {
      VStack(alignment: .leading, spacing: 2) {
        Text(sessionText(key)).font(.caption).foregroundStyle(.secondary)
        Text(verbatim: value).textSelection(.enabled)
      }
      .accessibilityElement(children: .combine)
    }
  }
}

/// A pull request waiting on the owner: one pending task of this connection. GitHub conversation refs end in
/// `owner%2Frepo%23number`, so the repository and number come from the task's stream (web conversation-ui.js).
struct NativeRoomPullRequest {
  let id: String
  let number: String?
  let title: String
  let meta: [String]

  init(_ ep: DeskEpisode) {
    let stream = (ep.primary.streams ?? []).first { $0.contains("/conversation/") } ?? ""
    let key = stream.components(separatedBy: "/conversation/").dropFirst().first?.removingPercentEncoding ?? ""
    let match = key.firstMatch(of: #/([^/]+)#(\d+)$/#)
    let number = match.map { String($0.2) }
    let item = ep.members.first ?? ep.primary
    let conclusion = L10n.isEnglish ? item.conclusionEn ?? item.conclusion : item.conclusion
    let prefix = number.map { "PR #" + $0 } ?? ""
    let title = !prefix.isEmpty && conclusion.hasPrefix(prefix)
      ? String(conclusion.dropFirst(prefix.count)).trimmingCharacters(in: .whitespaces) : conclusion
    let wait = sessionText("desk_intel_waiting", ["waited": ep.waited])
    id = ep.id
    self.number = number.map { "#" + $0 }
    self.title = title
    meta = [match.map { String($0.1) } ?? "", ep.person, wait].filter { !$0.isEmpty }
  }
}

@MainActor
struct NativeRoomConversation: View {
  @ObservedObject var room: NativeRoomModel
  let detail: SessionDetail
  @ObservedObject var desk: DeskStore
  @ObservedObject private var outboundMode = NativeOutboundModeController.shared
  @FocusState private var composing: Bool
  @State private var autoInfo = false
  @State private var nudgeID: String?

  private var kind: SessionRecord.Kind { detail.session.kind }
  private var group: Bool { kind == .group }
  private var canCompose: Bool {
    room.canReply && detail.delivery?.undo == nil
  }

  var body: some View {
    VStack(spacing: 0) {
      ScrollViewReader { proxy in
        ScrollView {
          VStack(alignment: .leading, spacing: 16) {
            switch kind {
            case .connection: reviews
            default: conversation
            }
            if let answer = room.answer {
              NativeRoomPanel(tint: .accentColor) {
                HStack {
                  NativeRoomHeading(title: sessionText("chief_whisper_reply"), symbol: "lock")
                  Spacer()
                  Button { room.answer = nil } label: {
                    Label(sessionText("btn_close"), systemImage: "xmark")
                  }.buttonStyle(.borderless).labelStyle(.iconOnly)
                }
                Text(verbatim: answer.question).font(.caption).foregroundStyle(.secondary)
                  .accessibilityIdentifier("room.private.question")
                Text(verbatim: answer.text).textSelection(.enabled)
                  .accessibilityIdentifier("room.private.answer")
              }
              .id("nativeRoom.answer")
            }
            Color.clear.frame(height: 1).id("nativeRoom.bottom")
          }
          .frame(maxWidth: 790)
          .padding(.horizontal, 18).padding(.top, 18)
          .frame(maxWidth: .infinity)
        }
        .onAppear {
          if kind != .app && kind != .connection { proxy.scrollTo("nativeRoom.bottom", anchor: .bottom) }
        }
        .onChange(of: room.answer) { answer in
          if answer != nil { proxy.scrollTo("nativeRoom.answer", anchor: .top) }
        }
        .onChange(of: detail.messages.last?.id) { _ in
          if kind != .app && kind != .connection { proxy.scrollTo("nativeRoom.bottom", anchor: .bottom) }
        }
        .onChange(of: detail.delivery?.id) { id in
          if id != nil { proxy.scrollTo("nativeRoom.bottom", anchor: .bottom) }
        }
      }
      Divider()
      composer
        .disabled(room.busy)
    }
  }

  // MARK: Streams

  @ViewBuilder private var conversation: some View {
    NativeGatedHoldBannerView(
      targetObligationIds: detail.session.episodeIds ?? [],
      client: room.context.client,
      changes: desk.coreChanges
    ) {
      await desk.refresh()
      room.load()
    }
    NativeShadowCalibrationBannerView(
      session: detail.session,
      sessionResults: detail.results,
      client: room.context.client
    ) {
      await room.context.refresh()
      room.load()
    }
    ForEach(detail.messages, id: \.id) { bubble($0) }
    ForEach(detail.results.compactMap(\.unconfirmedSend), id: \.id) { NativeUnconfirmedSendCard(room: room, send: $0) }
    ForEach(readingNotices, id: \.self) { note($0) }
    let card = detail.delivery
    if let card, card.state == .draft, let undo = card.undo {
      NativeRoomUndoCard(room: room, card: card, undo: undo)
    } else if let draft = room.draft {
      draftCard(draft)
    } else if let ep = room.episode, let key = detail.session.taskReceiptKey(for: ep) {
      note(sessionText(key))
    } else if detail.messages.isEmpty && waitingItems.isEmpty && card == nil {
      note(sessionText("conv_empty"))
    }
    ForEach(waitingItems) { waitingRow($0) }
    if let card, card.state == .draft, card.channel == .suggest, card.undo == nil, room.draft == nil {
      suggestion(card)
    }
  }

  /// Why the newest messages have no draft, or a matter stayed open. Core's own sentence names the message.
  private var readingNotices: [String] {
    (detail.reading ?? []).compactMap { notice in
      if let text = notice.text { return text }
      guard notice.code.undocumentedValue == nil else { return nil }
      return sessionText("conv_reading_" + notice.code.rawValue, [
        "n": String(notice.count), "time": notice.until.map { NativeReadingText.time(Double($0)) } ?? "",
      ])
    }
  }

  // A person's card counts individual obligations even if the desk grouped several into one row.
  private var waitingItems: [LedgerItem] {
    guard kind == .person, let authors = detail.session.authors else { return [] }
    let peers = Set(authors)
    return desk.episodes.filter { $0.coreBucket == .waitingOther }.flatMap(\.members).filter { item in
      item.owner == detail.session.owner && item.counterparty.map { peers.contains($0.ref) } == true
    }
  }

  private func waitingRow(_ item: LedgerItem) -> some View {
    let title = DeskProjection.conclusion(item)
    let entry = item.history.first
    let time = DeskProjection.parseISO(item.pendingSince ?? entry?.occurredAt)
    let when = time.map { NativeRoomStamp.ago(Int($0.timeIntervalSince1970 * 1000)) } ?? ""
    let said = entry?.reason ?? ""
    let meta = said.isEmpty ? when : sessionText("conv_waiting_said", ["when": when, "what": said])
    return VStack(alignment: .trailing, spacing: 8) {
      HStack(alignment: .firstTextBaseline, spacing: 8) {
        Text(sessionText("conv_waiting_badge")).font(.caption.weight(.medium)).foregroundStyle(.secondary)
        VStack(alignment: .leading, spacing: 3) {
          Text(verbatim: title).font(.callout.weight(.semibold))
          if !meta.isEmpty { Text(verbatim: meta).font(.caption).foregroundStyle(.secondary) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        Button(sessionText("conv_nudge")) { nudgeID = nudgeID == item.id ? nil : item.id }
          .buttonStyle(.link).accessibilityIdentifier("room.nudge." + item.id)
      }
      if nudgeID == item.id {
        Button(sessionText("conv_nudge_draft")) {
          nudgeID = nil
          room.askChief(asking: sessionText("conv_nudge_ask", ["title": title]))
        }
        .buttonStyle(.link).accessibilityIdentifier("room.remind." + item.id)
      }
    }
    .disabled(room.busy)
    .padding(12)
    .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 12))
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("room.waiting." + item.id)
  }

  @ViewBuilder private var reviews: some View {
    let items = room.episodes.map(NativeRoomPullRequest.init)
    if let first = items.first {
      NativeRoomPanel(tint: .accentColor) {
        HStack(spacing: 8) {
          twin
          if let number = first.number {
            Badge(text: sessionText("conv_first") + " " + number, foreground: Theme.agent, background: Theme.purple)
          }
          Text(verbatim: first.title).font(.headline).lineLimit(2)
        }
        Text(verbatim: (first.meta + [sessionText("conv_pr_hint")]).joined(separator: " · "))
          .font(.caption).foregroundStyle(.secondary)
        NativeRoomActions {
          if let assistant = room.assistant {
            Button(sessionText("conv_pre_review", ["name": assistant.title]), action: room.openHandoff)
              .buttonStyle(.borderedProminent)
              .accessibilityIdentifier("conv.dispatch")
          }
          Button(sessionText("conv_context")) { room.context.openEpisode(first.id) }
            .buttonStyle(.bordered)
        }
        .controlSize(.small)
      }
      ForEach(items.dropFirst(), id: \.id) { review in
        Button { room.context.openEpisode(review.id) } label: {
          HStack(spacing: 8) {
            if let number = review.number {
              Badge(text: number, foreground: Theme.muted, background: Theme.ink.opacity(0.07))
            }
            Text(verbatim: review.title).fontWeight(.semibold).lineLimit(1)
            Text(verbatim: "· " + review.meta.joined(separator: " · ")).font(.caption).foregroundStyle(.secondary)
              .lineLimit(1)
            Spacer(minLength: 0)
          }
          .padding(12)
          .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 12))
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
      }
    } else {
      note(sessionText("conv_no_reviews"))
    }
  }

  private func note(_ text: String) -> some View {
    Text(verbatim: text).font(.callout).foregroundStyle(.secondary)
      .frame(maxWidth: .infinity, alignment: .leading).padding(13)
      .background(.quaternary.opacity(0.35), in: RoundedRectangle(cornerRadius: 12))
  }

  private var twin: some View {
    SuperAssistantAvatarView(store: room.context.store, size: 26)
  }

  private func sender(_ message: SessionMessage) -> String {
    if message.isSelf { return sessionText("conv_you") }
    return message.name.isEmpty ? message.author : message.name
  }

  private func meta(_ message: SessionMessage) -> some View {
    (Text(verbatim: sender(message) + " · ") + NativeRoomStamp.text(message.at))
      .font(.caption).foregroundStyle(.secondary)
  }

  private func content(_ message: SessionMessage) -> some View {
    let labels = (message.parts ?? []).compactMap { part -> String? in
      switch part {
      case .image: return sessionText("conv_part_image")
      case .file: return sessionText("conv_part_file")
      case .card: return sessionText("conv_part_card")
      case .quote: return sessionText("conv_part_quote")
      case .undocumented: return nil
      }
    }
    return VStack(alignment: .leading, spacing: 4) {
      if !message.text.isEmpty { Text(verbatim: message.text).lineSpacing(2).textSelection(.enabled) }
      if !labels.isEmpty {
        Text(verbatim: labels.joined(separator: " · ")).font(.caption).foregroundStyle(.secondary)
      }
    }
    .fixedSize(horizontal: false, vertical: true)
  }

  private func bubble(_ message: SessionMessage) -> some View {
    let mine = message.isSelf
    return VStack(alignment: mine ? .trailing : .leading, spacing: 5) {
      meta(message)
      content(message)
        .padding(.horizontal, 13).padding(.vertical, 9)
        .background(mine ? Color.accentColor.opacity(0.15) : Color(nsColor: .controlBackgroundColor),
                    in: RoundedRectangle(cornerRadius: 13))
        .overlay(RoundedRectangle(cornerRadius: 13).strokeBorder(.secondary.opacity(0.12)))
    }
    .padding(mine ? .leading : .trailing, 40)
    .frame(maxWidth: .infinity, alignment: mine ? .trailing : .leading)
    .accessibilityElement(children: .combine)
    .accessibilityIdentifier("room.message." + message.id)
  }

  // MARK: Cards

  private func draftCard(_ draft: NativeRoomDraft) -> some View {
    let editor = Binding(get: { room.draftText(draft) }, set: { room.edit($0, source: draft) })
    let task: Bool = { if case .episode = draft.origin { return true } else { return false } }()
    let unavailable = room.sendUnavailable(draft)
    return NativeRoomPanel(tint: .accentColor) {
      HStack(spacing: 8) {
        twin
        Badge(text: sessionText("conv_needs"), foreground: Theme.agent, background: Theme.purple)
        Text(verbatim: draft.title).font(.headline).lineLimit(2)
        Spacer(minLength: 4)
        if draft.sources > 0, !draft.text.isEmpty {
          Badge(text: sessionText("conv_sources", ["n": String(draft.sources)]),
                foreground: Theme.green, background: Theme.green.opacity(0.12))
        }
      }
      // Without a sender Core reports the conversation as read-only, which is what watch-only mode does.
      if !outboundMode.live {
        Text(sessionText("conv_observing")).font(.callout).foregroundStyle(DeskColors.warning)
          .fixedSize(horizontal: false, vertical: true)
          .accessibilityIdentifier("delivery.observing")
      }
      if case .card = draft.origin, let why = detail.delivery.flatMap(askExplanation) {
        Text(verbatim: why).font(.callout).foregroundStyle(DeskColors.warning)
          .fixedSize(horizontal: false, vertical: true)
          .accessibilityIdentifier("delivery.why." + draft.id)
      }
      VStack(alignment: .leading, spacing: 6) {
        HStack(alignment: .firstTextBaseline) {
          Text(verbatim: sessionText("conv_to") + " · " + detail.session.title).font(.caption.weight(.semibold))
          Spacer(minLength: 8)
          Text(sessionText("conv_edit_hint")).font(.caption).foregroundStyle(.secondary)
        }
        TextEditor(text: editor)
          .scrollContentBackground(.hidden)
          .font(.body)
          .frame(minHeight: 60, idealHeight: 76, maxHeight: 150)
          .overlay(alignment: .topLeading) {
            if room.draftText(draft).isEmpty {
              Text(sessionText("desk_no_draft")).foregroundStyle(.secondary)
                .padding(.leading, 5).allowsHitTesting(false)
            }
          }
          .accessibilityLabel(sessionText("conv_draft"))
          .accessibilityIdentifier("delivery.edit." + draft.id)
      }
      .padding(10)
      .background(.quaternary.opacity(0.45), in: RoundedRectangle(cornerRadius: 9))
      HStack(alignment: .top) {
        NativeRoomActions {
          if let assistant = room.assistant {
            Button(sessionText("conv_dispatch", ["name": assistant.title]), action: room.openHandoff)
              .accessibilityIdentifier("conv.dispatch")
          }
          if task {
            Button(sessionText("conv_softer")) { room.askChief(revise: draft, softer: true) }
              .disabled(room.draftText(draft).isEmpty)
              .accessibilityIdentifier("delivery.softer." + draft.id)
          }
          if let ep = room.answering {
            Button(sessionText("desk_mark_done")) { Task { await desk.markDone(ep); room.load() } }
              .accessibilityIdentifier("delivery.done." + draft.id)
          }
          switch draft.origin {
          case .episode(let id, _, _, _):
            Button(sessionText("conv_context")) { room.context.openEpisode(id) }
            Button(sessionText("conv_save")) { room.save(draft) }
          case .card:
            if let card = detail.delivery {
              Button(sessionText("conv_ignore")) { room.dismiss(card) }
            }
          }
        }
        .buttonStyle(.bordered)
        .controlSize(.small)
        Spacer(minLength: 8)
        Button(sessionText(unavailable ? "desk_action_unavailable" : "delivery_submit")) {
          room.prepare(room.draftText(draft), source: draft)
        }
        .keyboardShortcut(.return, modifiers: .command)
        .buttonStyle(.borderedProminent)
        .disabled(unavailable || !room.canSend || (task && desk.episodeReplyBusy) ||
                  room.draftText(draft).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        .help(room.canSend ? "" : sessionText("conv_blocked"))
        .accessibilityIdentifier("delivery.send." + draft.id)
      }
    }
    .disabled(room.busy)
  }

  private func suggestion(_ card: SessionDelivery) -> some View {
    NativeRoomPanel(tint: .green) {
      HStack(spacing: 8) {
        twin
        Badge(text: sessionText("conv_suggest"), foreground: Theme.green, background: Theme.green.opacity(0.12))
        Text(sessionText("conv_draft")).font(.headline)
      }
      if let why = askExplanation(card) { Text(verbatim: why).font(.callout).foregroundStyle(DeskColors.warning) }
      Text(verbatim: card.text).font(.callout).foregroundStyle(.secondary).textSelection(.enabled)
      NativeRoomActions {
        Button(sessionText("delivery_submit")) { room.prepare(card.text, suggestion: card) }
          .buttonStyle(.borderedProminent)
          .disabled(!room.canSend)
          .help(room.canSend ? "" : sessionText("conv_blocked"))
          .accessibilityIdentifier("delivery.send." + card.id)
        Group {
          Button(sessionText("conv_ignore")) { room.dismiss(card) }
          Button(sessionText("conv_mute_30")) { room.dismiss(card, pause: true) }
        }
        .buttonStyle(.bordered)
      }
      .controlSize(.small)
    }
    .disabled(room.busy)
  }

  // MARK: Composer

  private enum Chip: String {
    case help, whisper, auto, summary
  }

  /// The web's chips for this page (conversation-ui.js conversationPage); GitHub has none.
  private var chips: [Chip] {
    switch kind {
    case .connection: return []
    default:
      var chips: [Chip] = canCompose ? [.whisper] : []
      if !group && room.assistant != nil { chips.insert(.help, at: 0) }
      chips.append(group ? .summary : .auto)
      return chips
    }
  }

  @ViewBuilder private func chip(_ chip: Chip, whisper: Bool) -> some View {
    switch chip {
    case .help:
      Button(sessionText("conv_help", ["name": room.assistant?.title ?? ""]), action: room.openHandoff)
        .accessibilityIdentifier("conv.chip.help")
    case .whisper:
      Button(sessionText(whisper ? "conv_exit_whisper" : "conv_whisper")) {
        room.privateMode.toggle()
        composing = true
      }
      .accessibilityAddTraits(whisper ? .isSelected : [])
      .accessibilityIdentifier("conv.chip.whisper")
    case .auto:
      Button(sessionText("conv_auto")) { autoInfo = true }
        .accessibilityIdentifier("conv.chip.auto")
        .popover(isPresented: $autoInfo, arrowEdge: .top) {
          VStack(alignment: .leading, spacing: 8) {
            Text(sessionText("conv_auto")).font(.headline)
            Text(sessionText("conv_auto_hint"))
            Text(sessionText("conv_always_ask")).foregroundStyle(.secondary)
          }
          .fixedSize(horizontal: false, vertical: true)
          .frame(width: 300, alignment: .leading)
          .padding(14)
        }
    case .summary:
      Button(sessionText("conv_summary")) { room.askChief(asking: sessionText("conv_summary")) }
        .accessibilityIdentifier("conv.chip.summary")
    }
  }

  private var placeholder: String {
    switch kind {
    case .connection: return sessionText("conv_handoff")
    default:
      if !canCompose { return sessionText("tree_ask") }
      if room.privateMode { return sessionText("conv_whisper") }
      if detail.delivery != nil && room.draft != nil { return sessionText("conv_edit_hint") }
      return group ? sessionText("conv_post") : sessionText("conv_reply", ["name": detail.session.title])
    }
  }

  private var composer: some View {
    let whisper = !canCompose || room.privateMode
    let revise = whisper ? nil : room.draft
    let field = whisper ? $room.question : revise != nil ? $room.instruction : $room.reply
    let mode = whisper ? "ask" : revise == nil ? "reply" : "revise"
    let blocked = !whisper && revise == nil && !room.canSend
    let chips = chips
    let expanded = composing || room.privateMode || !field.wrappedValue.isEmpty
    let radius: CGFloat = expanded ? 18 : 24
    let sendEnabled = !field.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !blocked
    return VStack(alignment: .leading, spacing: expanded && !chips.isEmpty ? 8 : 0) {
      if expanded && !chips.isEmpty {
        NativeRoomActions {
          ForEach(chips, id: \.self) { chip($0, whisper: room.privateMode) }
        }
        .buttonStyle(.bordered)
        .controlSize(.small)
        .padding(.top, 2)
      }
      HStack(alignment: .bottom, spacing: 10) {
        if room.privateMode {
          Image(systemName: "lock.fill")
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(DeskColors.warning)
            .padding(.bottom, 6)
            .accessibilityHidden(true)
        }
        TextField(placeholder, text: field, axis: .vertical)
          .id(mode)
          .lineLimit(1...5)
          .textFieldStyle(.plain)
          .font(Theme.font(13.5))
          .focused($composing)
          .accessibilityLabel(placeholder)
          .accessibilityIdentifier("conv.input")
          .padding(.bottom, 4)
        Button {
          if whisper || revise != nil { room.askChief(revise: revise) }
          else { room.prepare(room.reply, suggestion: detail.delivery) }
        } label: {
          Image(systemName: "arrow.up")
            .font(.system(size: 12.5, weight: .bold))
            .foregroundStyle(sendEnabled ? Theme.surface : .white)
            .frame(width: 28, height: 28)
            .background(sendEnabled ? (room.privateMode ? DeskColors.warning : Theme.ink) : Theme.muted.opacity(0.35),
                        in: Circle())
        }
        .buttonStyle(.plain)
        .disabled(!sendEnabled)
        .help(blocked ? sessionText("conv_blocked") : sessionText("conv_submit"))
        .accessibilityLabel(sessionText("conv_submit"))
        .accessibilityIdentifier("conv.send")
      }
    }
    .padding(.leading, 14).padding(.trailing, 9).padding(.vertical, 8)
    .background(room.privateMode ? DeskColors.warningBackground : Theme.surface,
                in: RoundedRectangle(cornerRadius: radius, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: radius, style: .continuous)
        .strokeBorder(room.privateMode ? DeskColors.warningBorder : (composing ? Theme.agent : Theme.line),
                      lineWidth: composing || room.privateMode ? 1.4 : 1)
    )
    .shadow(color: .black.opacity(0.04), radius: 7, y: 2)
    .animation(.easeOut(duration: 0.16), value: expanded)
    .frame(maxWidth: 790)
    .padding(.horizontal, 18).padding(.vertical, 10)
    .frame(maxWidth: .infinity)
  }
}
