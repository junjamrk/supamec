import SupaMecAPI
import SwiftUI

/// The superagent's home (web app.js renderChiefStage): header, status strip, then one stream — briefing, the top
/// to-dos, the rest-of-tasks row, automations, the two attention lanes, the conversation and automation results.
@MainActor
struct PersonalAgentChatView: View {
  let context: SessionContext
  let session: SessionRecord
  @ObservedObject private var inbox: CoreInbox
  @ObservedObject private var desk: DeskStore
  @ObservedObject private var superAgent: SuperAgentStore
  @ObservedObject private var memory: DualBrainMemoryStore
  @ObservedObject private var harness: HarnessCockpitStore
  @ObservedObject private var chief: ChiefSessionStore
  @ObservedObject private var navigation: SessionNavigation
  @ObservedObject private var input: ChiefDraft
  @ObservedObject private var agents: NativeAgentConnection
  @AppStorage(L10n.languageKey) private var appLanguage: String = "system"
  @State private var intake: NativeIntakeSummary?
  @State private var reviewing: EpisodeReply?
  @State private var expanded: String?
  @State private var showingCockpit = false
  @State private var bentoOpen = false
  @FocusState private var composing: Bool

  private struct HistoryKey: Equatable {
    let input: ObjectIdentifier
    let invalidation: UUID
    let updatedAt: Int
  }

  init(context: SessionContext, session: SessionRecord) {
    self.context = context
    self.session = session
    inbox = context.reader
    navigation = context.navigation
    agents = context.navigation.agents
    input = context.navigation.chiefDraft(context, session: session)
    desk = context.desk
    superAgent = context.store
    memory = context.store.memory
    harness = context.store.harness
    chief = context.store.chief
  }

  var body: some View {
    ZStack(alignment: .trailing) {
      VStack(spacing: 0) {
        header
        if !starting { hud }
        Divider()
        if let pending = desk.currentRedLineApproval, pending.source == reviewing {
          DeskRedLineApprovalBanner(desk: desk, pending: pending)
            .id(pending.id)
        }
        if let undo = desk.pendingUndo, reviewing != nil, undo.isWal && undo.idempotencyKey == nil {
          DeskUndoToast(undo: undo, progress: desk.undoProgress) {
            desk.cancelUndo(runCancel: true)
            reviewing = nil
          }.padding(10)
        }
        if starting {
          ScrollView {
            NativeFirstRunCard(context: context, session: session, agents: agents).padding(.horizontal, 22).padding(.vertical, 40)
          }
        } else {
          conversation
          composer
        }
      }
      if let decision = inbox.decision {
        BriefingReason(decision: decision, api: desk.api, english: L10n.isEnglish) { inbox.closeDetail() }
          .id(decision.id).transition(.move(edge: .trailing).combined(with: .opacity))
      }
    }
    .onAppear { desk.chiefUnread = false }
    .onChange(of: session.owner) { _ in desk.cancelActiveChiefTurn(for: input) }
    .onChange(of: navigation.invalidation) { _ in
      if !input.isCurrent(context) { desk.cancelActiveChiefTurn(for: input) }
    }
    .sheet(isPresented: $showingCockpit) {
      VStack(spacing: 0) {
        HStack {
          Text(sessionText("cockpit_title")).font(Theme.font(15, .bold))
          Spacer()
          Button(sessionText("settings_close")) { showingCockpit = false }
            .keyboardShortcut(.cancelAction)
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 12)
        Divider()
        ScrollView {
          SuperAgentHarnessCockpitView(store: superAgent, desk: desk)
            .padding(16)
        }
      }
      .frame(minWidth: 720, minHeight: 520)
    }
    .task(id: HistoryKey(input: ObjectIdentifier(input), invalidation: navigation.invalidation, updatedAt: session.updatedAt)) {
      await desk.reloadChiefMessages(input, in: context)
    }
    .task(id: HistoryKey(input: ObjectIdentifier(input), invalidation: navigation.invalidation, updatedAt: session.updatedAt)) {
      if let summary = await NativeIntakeSummary.load(context, session: session) {
        intake = summary
      }
    }
    .task {
      await inbox.refresh()
      await harness.fetchPendingApprovalsFromCore()
      await memory.fetchMemoryFromCore()
    }
  }

  /// Nothing is connected and nothing has been said, so the card stands in for the whole conversation.
  private var starting: Bool { NativeFirstRunCard.shows(agents) && input.messages.isEmpty }

  // MARK: Header

  private var header: some View {
    ViewThatFits(in: .horizontal) {
      HStack(spacing: 12) {
        identity
        Spacer(minLength: 8)
        actions
      }
      VStack(alignment: .leading, spacing: 10) {
        identity
        DeskFlowLayout(spacing: 7, lineSpacing: 7) { actions }
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .padding(.horizontal, 20).padding(.top, 14).padding(.bottom, 10)
  }

  private var identity: some View {
    HStack(spacing: 12) {
      Button { superAgent.openProfile(tab: .assistant) } label: {
        NativeLivingMecAvatar(memory: memory, size: 38)
      }
      .buttonStyle(.plain).help(sessionText("avatar_tip")).accessibilityLabel(sessionText("avatar_tip"))
      VStack(alignment: .leading, spacing: 3) {
        HStack(spacing: 6) {
          NativeMecName(memory: memory, size: 18)
          Button { superAgent.openProfile(tab: .assistant) } label: {
            Badge(text: sessionText("role_pill"), foreground: Theme.agent, background: Theme.purple)
          }
          .buttonStyle(.plain)
          .help(sessionText("role_pill_tip", ["name": memory.profile.assistantName]))
        }
        Text(verbatim: role + " · " + sessionText("session_chief_details"))
          .font(Theme.font(12)).foregroundStyle(.secondary).lineLimit(1)
      }
    }
    .fixedSize()
  }

  private var role: String {
    memory.profile.assistantRole.isEmpty ? sessionText("mec_default_role") : memory.profile.assistantRole
  }

  @ViewBuilder private var actions: some View {
    Menu {
      Button {
        appLanguage = L10n.isEnglish(language: appLanguage) ? "zh" : "en"
      } label: {
        Label(sessionText("mobile_switch_language"), systemImage: "globe")
      }
      Button {
        superAgent.themePickerOpen = true
      } label: {
        Label(sessionText("profile_themes"), systemImage: "paintpalette")
      }
      Button {
        superAgent.openSettings(tab: .remote)
      } label: {
        Label(sessionText("btn_mobile_ui"), systemImage: "iphone")
      }
    } label: {
      Text(L10n.text("外观 ▾", "Appearance ▾")).modifier(DeskPillStyle())
    }
    .menuStyle(.borderlessButton)
    .menuIndicator(.hidden)
    .fixedSize()
    .popover(isPresented: $superAgent.themePickerOpen, arrowEdge: .bottom) {
      WorkbenchThemePicker(store: WorkbenchThemeStore.shared).padding(16).frame(width: 360)
    }
    .accessibilityIdentifier("header.appearance")
    if let spec = session.specId {
      Button { navigation.sheet = .setup(spec) } label: {
        Label(sessionText("setup_title"), systemImage: "gearshape").modifier(DeskPillStyle())
      }
      .buttonStyle(.plain).accessibilityIdentifier("setup.open")
    }
    Button { navigation.showBriefings() } label: {
      Text(sessionText("past_briefings")).font(Theme.font(12, .semibold)).foregroundStyle(Theme.agent)
        .padding(.horizontal, 11).frame(height: 30).background(Theme.purple, in: Capsule())
    }
    .buttonStyle(.plain).accessibilityIdentifier("briefing.past")
    Button { showingCockpit = true } label: {
      Label(sessionText("cockpit_open_btn"), systemImage: "gauge.with.needle").modifier(DeskPillStyle())
    }
    .buttonStyle(.plain).accessibilityIdentifier("cockpit.open")
    NativeOutboundModePill(client: context.client)
    DeskStopButton(desk: desk)
    DeskPrivacyButton(desk: desk)
  }

  // MARK: Status strip

  private var hud: some View {
    let pending = desk.rankedPending.count
    let sourceCount = Set(navigation.rows.compactMap { $0.source?.id }).count
    return VStack(alignment: .leading, spacing: 8) {
      HStack(alignment: .center, spacing: 8) {
        DeskFlowLayout(spacing: 7, lineSpacing: 6) {
          hudPill("hud_filter", n: desk.mergedSaved, dot: Theme.green)
          Button { showingCockpit = true } label: {
            hudPill("hud_sandbox", n: harness.activeExecutions.count, dot: Theme.agent)
          }
          .buttonStyle(.plain)
          .accessibilityIdentifier("hud.cockpit.open")
          hudPill("hud_memory", n: memory.memorySentences.count, dot: nil)
          VStack(spacing: 0) {
            NativeSessionControls(context: context, title: sessionText("level_title"), compact: true)
          }
          .fixedSize()
          .accessibilityElement(children: .contain)
          .accessibilityIdentifier("eager.global")
        }
        Spacer(minLength: 4)
        Button {
          withAnimation(.easeOut(duration: 0.16)) { bentoOpen.toggle() }
        } label: {
          Text(L10n.text(bentoOpen ? "收起遥测 ▴" : "展开实时遥测 ▾",
                         bentoOpen ? "Hide Telemetry ▴" : "Live Telemetry ▾"))
            .font(Theme.font(11.5, .semibold))
            .foregroundStyle(bentoOpen ? Theme.agent : Theme.muted)
            .padding(.horizontal, 10).frame(height: 26)
            .background(bentoOpen ? Theme.purple : DeskColors.control(), in: Capsule())
        }
        .buttonStyle(.plain)
        .fixedSize()
        .accessibilityIdentifier("hud.bento.toggle")
        if pending > 0 {
          Button(sessionText("hud_go_tasks", ["n": String(pending)])) { openTasks() }
            .buttonStyle(.link).font(Theme.font(12, .semibold)).fixedSize()
        }
      }
      if bentoOpen {
        LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 8), count: 4), spacing: 8) {
          bentoTile(
            title: L10n.text("数据源", "Sources"),
            metric: Text(verbatim: L10n.text("\(sourceCount) 个活跃源", "\(sourceCount) connected")),
            actionLabel: L10n.text("管理 →", "Manage →")
          ) { navigation.showSettings(.sources) }
          bentoTile(
            title: L10n.text("四段感知", "4-Stage Perception"),
            metric: strong(sessionText("hud_filter", ["n": String(desk.mergedSaved)])),
            actionLabel: L10n.text("模型 →", "Models →")
          ) { navigation.showSettings(.models) }
          bentoTile(
            title: L10n.text("线索与沙箱", "Clues & Sandbox"),
            metric: Text(verbatim: L10n.text("\(pending) 待办 · \(harness.activeExecutions.count) 运行",
                                             "\(pending) pending · \(harness.activeExecutions.count) active")),
            actionLabel: L10n.text("看板 →", "Board →"),
            action: openTasks
          )
          bentoTile(
            title: L10n.text("大脑与主动度", "Brain & Autonomy"),
            metric: Text(verbatim: L10n.text("\(memory.memorySentences.count) 条记忆",
                                             "\(memory.memorySentences.count) memories")),
            actionLabel: L10n.text("大脑 →", "Brain →")
          ) { navigation.showBrain(.you) }
        }
      }
    }
    .padding(.horizontal, 20).padding(.bottom, 8)
  }

  private func bentoTile(title: String, metric: Text, actionLabel: String, action: @escaping () -> Void) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 4) {
        Text(verbatim: title).font(Theme.font(11, .semibold)).foregroundStyle(Theme.muted).lineLimit(1)
        Spacer(minLength: 2)
        Button(actionLabel, action: action)
          .buttonStyle(.plain)
          .font(Theme.font(11, .semibold)).foregroundStyle(Theme.agent)
      }
      metric
        .font(Theme.font(12.5, .bold)).monospacedDigit()
        .foregroundStyle(Theme.ink).lineLimit(1)
    }
    .padding(10)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(DeskColors.inset, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(Theme.line, lineWidth: 0.8))
  }

  private func hudPill(_ key: String, n: Int, dot: Color?) -> some View {
    HStack(spacing: 6) {
      if let dot { Circle().fill(dot).frame(width: 6, height: 6) }
      strong(sessionText(key, ["n": String(n)]))
    }
    .font(Theme.font(11.5, .medium)).foregroundStyle(Theme.ink)
    .padding(.horizontal, 10).frame(height: 26)
    .overlay(Capsule().stroke(Theme.line, lineWidth: 1))
  }

  /// The shared strings mark the number with `<strong>`; render it bold instead of showing the tag.
  private func strong(_ text: String) -> Text {
    text.components(separatedBy: "<strong>").enumerated().reduce(Text(verbatim: "")) { result, part in
      guard part.offset > 0, let end = part.element.range(of: "</strong>") else { return result + Text(verbatim: part.element) }
      return result + Text(verbatim: String(part.element[..<end.lowerBound])).bold() +
        Text(verbatim: String(part.element[end.upperBound...]))
    }
  }

  private func openTasks() {
    desk.subView = .queue
    navigation.showDesk()
  }

  // MARK: Stream

  private var conversation: some View {
    ScrollViewReader { reader in
      ScrollView {
        VStack(alignment: .leading, spacing: 14) {
          if NativeFirstRunCard.shows(agents) {
            NativeFirstRunCard(context: context, session: session, agents: agents)
          } else if let intake, intake.connection == SessionConnection(context, owner: session.owner) {
            NativeFirstConnection(summary: intake, navigation: navigation)
          }
          NativeChiefBrief(context: context)
          priorityTasks
          NativeAutomationList(context: context, specID: nil)
          lane(.needs, title: "need_you")
          lane(.suggest, title: "suggestions")
          ForEach(inbox.notices) { notice in reminder(notice) }
          if input.isCurrent(context) {
            if input.loadFailure != nil {
              HStack(spacing: 6) {
                Text(sessionText("chief_history_failed")).foregroundStyle(.secondary)
                Button(sessionText("tree_retry")) {
                  Task { await desk.reloadChiefMessages(input, in: context) }
                }.buttonStyle(.link)
              }.font(Theme.font(12))
            }
            ForEach(input.messages) { msg in
              chatBubble(msg).id(msg.id)
              if let preview = msg.appPreview, input.messages.last(where: { $0.appPreview?.appId == preview.appId })?.id == msg.id {
                ChiefBuiltAppCard(preview: preview, session: session, context: context)
              }
              if let progress = input.progress, progress.id == msg.id {
                Text(verbatim: progress.text).font(.caption).foregroundStyle(.secondary)
              }
            }
            if input.thinking {
              ChiefLiveToolStreamView(
                toolCards: input.activeToolCalls,
                heartbeatSeconds: input.heartbeatSeconds,
                selfCheckAttempt: input.selfCheckAttempt
              )
            }
            ForEach(input.liveAppPreviews) { preview in
              ChiefInlineAppPreviewCardView(preview: preview, sessions: navigation.rows) { targetID in
                navigation.open(targetID)
              }
            }
            if !input.accessDenied {
              ForEach(chief.proactiveTurns) { turn in
                chatBubble(DeskChiefMessage(
                  id: turn.id, own: false, at: turn.receivedAt, text: turn.text,
                  ref: turn.reason ?? turn.episodeId ?? turn.stream
                ))
              }
            }
          }
          NativeSessionResults(context: context, sessionID: session.id)
          Color.clear.frame(height: 1).id("composer")
        }
        .frame(maxWidth: 780, alignment: .leading)
        .padding(.horizontal, 22).padding(.vertical, 18)
        .frame(maxWidth: .infinity)
      }
      .onChange(of: input.messages.last?.id) { _ in reader.scrollTo("composer", anchor: .bottom) }
      .onChange(of: input.thinking ? (input.local.last?.text.count ?? 0) / 80 : 0) { _ in reader.scrollTo("composer", anchor: .bottom) }
      .onChange(of: input.thinking) { thinking in
        if !thinking { reader.scrollTo("composer", anchor: .bottom) }
      }
    }
  }

  private var pending: [DeskEpisode] { desk.rankedPending.filter { !desk.fadingOutIds.contains($0.id) } }

  @ViewBuilder private var priorityTasks: some View {
    let pending = pending
    if let first = pending.first {
      let next = pending.count > 1 ? pending[1] : nil
      let shortcut = next.map { expanded == $0.id } == true ? next?.id : first.id
      priorityCard(first, slot: 0, shortcut: shortcut == first.id).id(first.id)
      if let next {
        if expanded == next.id {
          priorityCard(next, slot: 1, shortcut: shortcut == next.id).id(next.id)
        } else {
          foldRow(next)
        }
      }
      if pending.count > 2 {
        HStack(spacing: 10) {
          Text(sessionText("rest_items_note", ["n": String(pending.count - 2)])).foregroundStyle(.secondary)
          Spacer(minLength: 6)
          Button(sessionText("rest_items_cta"), action: openTasks).buttonStyle(.link).font(Theme.font(12, .bold))
        }
        .font(Theme.font(12)).padding(.horizontal, 14).padding(.vertical, 8)
        .background(Theme.ink.opacity(0.035), in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).stroke(Theme.line, lineWidth: 1))
      }
    }
  }

  private func foldRow(_ item: DeskEpisode) -> some View {
    Button { expanded = item.id } label: {
      HStack(spacing: 8) {
        Badge(text: "#02", foreground: Theme.muted, background: Theme.ink.opacity(0.06))
        Text(verbatim: item.title).font(Theme.font(13.5, .bold)).lineLimit(1)
        Text(verbatim: "· " + (item.person.isEmpty ? item.systemOfRecord : item.person))
          .font(Theme.font(12)).foregroundStyle(.secondary).lineLimit(1)
        Spacer(minLength: 6)
        Text(sessionText("btn_expand_inline")).font(Theme.font(12, .bold)).foregroundStyle(Theme.agent)
      }
      .padding(.horizontal, 14).padding(.vertical, 11)
      .background(Theme.surface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
      .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(Theme.line, lineWidth: 1))
      .shadow(color: .black.opacity(0.025), radius: 5, y: 1.5)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .deskEpisodeDrag(item)
    .accessibilityIdentifier("priority.expand." + item.id)
  }

  private func priorityCard(_ item: DeskEpisode, slot: Int, shortcut: Bool) -> some View {
    let reply = desk.episodeReply(for: item, priority: slot)
    let receipt = navigation.rows.lazy.compactMap { $0.taskReceiptKey(for: item) }.first
      ?? (item.walReceipt == nil ? nil : "desk_reply_delivered")
    let draft = reply.map(\.text) ?? ""
    let helper = navigation.suggestedAssistant
    return VStack(alignment: .leading, spacing: 11) {
      HStack(spacing: 8) {
        Badge(text: sessionText(slot == 0 ? "prio_01" : "prio_02"), foreground: Theme.agent, background: Theme.purple)
        Text(verbatim: item.title).font(Theme.font(14.5, .bold)).lineLimit(2)
        Spacer(minLength: 6)
        Badge(text: sessionText("synced_from", ["sor": item.systemOfRecord]), foreground: Theme.green,
              background: Theme.green.opacity(0.1))
        if slot == 1 {
          Button(sessionText("btn_collapse")) {
            stopPriorityReview(for: item.id)
            expanded = nil
          }
          .buttonStyle(.link)
          .accessibilityIdentifier("priority.collapse." + item.id)
        }
      }
      Text(sessionText("card_default_desc")).font(Theme.font(12)).foregroundStyle(.secondary)
        .fixedSize(horizontal: false, vertical: true)
      if let reply, !draft.isEmpty {
        VStack(alignment: .leading, spacing: 6) {
          HStack {
            Text(verbatim: reply.targetLabel).font(Theme.font(12, .bold)).foregroundStyle(Theme.agent)
            Spacer(minLength: 6)
            Text(sessionText("edit_by_voice_hint")).font(Theme.font(11.5)).foregroundStyle(.secondary)
          }
          Text(verbatim: draft).font(Theme.font(13))
            .textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
        }
        .padding(12).frame(maxWidth: .infinity, alignment: .leading)
        .background(DeskColors.inset, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(Theme.line, lineWidth: 0.8))
      }
      HStack(spacing: 6) {
        if let helper, let spec = helper.specId {
          Menu {
            ForEach(navigation.assistants.filter(navigation.isReady), id: \.id) { row in
              if let id = row.specId {
                Button(sessionCatalogLabel(row.title)) { superAgent.requestDispatch(specId: id, episodeId: item.id) }
              }
            }
          } label: {
            Text(sessionText("session_assign", ["agent": sessionCatalogLabel(helper.title)]))
          } primaryAction: {
            superAgent.requestDispatch(specId: spec, episodeId: item.id)
          }
          .menuStyle(.borderlessButton).fixedSize()
          .font(Theme.font(12, .semibold)).foregroundStyle(Theme.agent)
          .padding(.horizontal, 11).frame(height: 29).background(Theme.purple, in: Capsule())
          .accessibilityIdentifier("priority.assign." + item.id)
        }
        if item.canReply {
          Button(sessionText("btn_softer_tone")) {
            desk.rewriteDraftViaChief(episode: item, instruction: sessionText("session_request"))
          }
          .buttonStyle(.plain).modifier(DeskPillStyle())
          .disabled(draft.isEmpty)
          .accessibilityIdentifier("priority.softer." + item.id)
        }
        Button(sessionText("btn_view_context")) { context.openEpisode(item.id) }
          .buttonStyle(.plain).modifier(DeskPillStyle())
          .accessibilityIdentifier("priority.context." + item.id)
        Spacer(minLength: 6)
        sendButton(item, slot: slot, reply: reply, receipt: receipt, shortcut: shortcut)
      }
    }
    .padding(16)
    .background(Theme.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(Theme.line, lineWidth: 1))
    .shadow(color: .black.opacity(0.045), radius: 8, y: 2)
    .deskEpisodeDrag(item)
    .onDisappear { stopPriorityReview(for: item.id) }
    .onChange(of: reply) { value in
      if value != reviewing { stopPriorityReview(for: item.id) }
    }
  }

  /// The send control's label follows its state (web app.js approvalControl): a delivered reply names its receipt,
  /// a ready draft confirms, otherwise it says why it cannot send.
  @ViewBuilder
  private func sendButton(_ item: DeskEpisode, slot: Int, reply: EpisodeReply?, receipt: String?, shortcut: Bool) -> some View {
    let ready = receipt == nil && reply.map { !$0.text.isEmpty } == true
    let label = receipt.map { sessionText($0) }
      ?? (ready ? sessionText(shortcut ? "btn_confirm_send" : "btn_confirm_send_short")
        : sessionText(desk.pause == .paused ? "btn_stopped" : "desk_action_unavailable"))
    let button = Button {
      guard let reply, desk.episodeReply(for: item, priority: slot) == reply else { return }
      reviewing = reply
      desk.startApproveBuffer(for: item, priority: slot)
    } label: {
      Text(verbatim: label).font(Theme.font(12, .semibold)).foregroundStyle(Theme.surface)
        .padding(.horizontal, 15).frame(height: 30)
        .background(Theme.ink.opacity(ready ? 1 : 0.35), in: Capsule())
    }
    .buttonStyle(.plain)
    .disabled(!ready || desk.pendingUndo != nil || desk.currentRedLineApproval != nil || desk.episodeReplyBusy)
    .accessibilityIdentifier("priority.send." + item.id)
    if shortcut { button.keyboardShortcut(.return, modifiers: .command) } else { button }
  }

  private func stopPriorityReview(for id: String) {
    guard reviewing?.episodeId == id else { return }
    reviewing = nil
    desk.dismissPendingRedLineApproval()
  }

  /// Sessions that want the owner, in two lanes (07 §4): needs you, and suggestions.
  @ViewBuilder private func lane(_ attention: SessionRecord.Attention, title: String) -> some View {
    let lane = attention == .needs ? "needs" : "suggest"
    let rows = navigation.rows.filter { row in
      row.owner == session.owner && row.kind != .superagent && row.attention == attention && !row.muted &&
        (row.kind != .assistant || navigation.assistants.contains { $0.id == row.id })
    }
    if !rows.isEmpty {
      VStack(alignment: .leading, spacing: 6) {
        Text(sessionText(title)).font(Theme.font(12.5, .bold)).foregroundStyle(.secondary)
          .accessibilityAddTraits(.isHeader)
        ForEach(rows, id: \.id) { row in
          Button { navigation.open(row.id) } label: {
            HStack(spacing: 10) {
              Text(sessionCatalogLabel(row.title)).font(Theme.font(13.5, .bold)).lineLimit(1)
              if let sub = row.subtitle ?? row.source.map(sessionSourceLabel) {
                Text(sessionCatalogLabel(sub)).font(Theme.font(12)).foregroundStyle(.secondary).lineLimit(1)
              }
              Spacer(minLength: 6)
              if attention == .needs {
                NativeAttentionCount(count: max(row.attentionCount, 1))
              } else {
                Circle().fill(Theme.agent).frame(width: 7, height: 7)
              }
              Text(verbatim: "→").foregroundStyle(.secondary).accessibilityHidden(true)
            }
            .padding(.horizontal, 14).padding(.vertical, 11)
            .background(Theme.surface, in: RoundedRectangle(cornerRadius: 12))
            .overlay(RoundedRectangle(cornerRadius: 12).stroke(Theme.line, lineWidth: 1))
            .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .accessibilityIdentifier("lane.\(lane).\(row.id)")
        }
      }
    }
  }

  private func reminder(_ notice: CoreNotice) -> some View {
    HStack(alignment: .top, spacing: 10) {
      SuperAssistantAvatarView(store: superAgent, size: 34)
      VStack(alignment: .leading, spacing: 5) {
        HStack(spacing: 6) {
          Text(verbatim: memory.profile.assistantName).font(Theme.font(12.5, .semibold))
          Badge(text: sessionText("core_reminder", ["id": String(notice.decisionId)]), foreground: Theme.muted,
                background: Theme.ink.opacity(0.06))
          Text(verbatim: DeskProjection.shortTime(Date(timeIntervalSince1970: Double(notice.deliveredAt) / 1000)))
            .font(Theme.font(11)).foregroundStyle(Theme.muted)
        }
        VStack(alignment: .leading, spacing: 6) {
          Text(verbatim: notice.reason).font(Theme.font(13, .semibold)).textSelection(.enabled)
          Text(sessionText("ref_label", ["refs": notice.knowledgeRefs.isEmpty ? sessionText("none")
                                                  : notice.knowledgeRefs.joined(separator: ", ")]))
            .font(.system(size: 11, design: .monospaced)).foregroundStyle(.secondary)
          Button(sessionText("btn_view_reason")) { Task { await inbox.select(notice) } }
            .buttonStyle(.plain).modifier(DeskPillStyle())
        }
        .padding(12)
        .background(Theme.green.opacity(0.08), in: RoundedRectangle(cornerRadius: 14))
      }
    }
  }

  // MARK: Composer

  private var composer: some View {
    let expanded = composing || !input.text.isEmpty || navigation.chiefFocus != nil
    let radius: CGFloat = expanded ? 20 : 24
    return VStack(alignment: .leading, spacing: expanded ? 8 : 0) {
      if let focus = navigation.chiefFocus {
        ChiefFocusBannerView(focus: focus) {
          navigation.chiefFocus = nil
        }
      }
      if expanded {
        DeskFlowLayout(spacing: 6, lineSpacing: 6) {
          ForEach(Array(chips.enumerated()), id: \.offset) { index, chip in
            Button(chip.label, action: chip.run)
              .buttonStyle(.plain)
              .font(Theme.font(11.5, .semibold)).foregroundStyle(Theme.ink)
              .padding(.horizontal, 10).frame(height: 26)
              .background(DeskColors.control(), in: Capsule())
              .disabled(!ready)
              .accessibilityIdentifier("chief.chip.\(index)")
          }
        }
        .padding(.horizontal, 2).padding(.top, 2)
      }
      HStack(spacing: 10) {
        NativeLivingMecAvatar(memory: memory, size: 24)
        ZStack(alignment: .leading) {
          Text(verbatim: placeholder)
            .foregroundStyle(Theme.muted)
            .lineLimit(1)
            .opacity(input.text.isEmpty ? 1 : 0)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
          TextField("", text: $input.text)
            .id(ObjectIdentifier(input))
            .focused($composing)
            .textFieldStyle(.plain).onSubmit { submit(input.text) }
            .accessibilityLabel(placeholder)
            .accessibilityIdentifier("chief.input")
        }
        .font(Theme.font(14))
        if question.utf16.count > 4000 {
          Text(sessionText("mac_assistant_tooLong", ["n": "4,000"])).font(.caption).foregroundStyle(.red)
        }
        let stoppable = input.thinking && desk.chiefAnswering
        Button { if stoppable { desk.stopChiefAnswer(input) } else { submit(input.text) } } label: {
          Image(systemName: stoppable ? "stop.fill" : input.thinking ? "ellipsis" : "arrow.up")
            .font(.system(size: stoppable ? 11 : 13, weight: .bold))
            .foregroundStyle(sendEnabled || stoppable ? Theme.surface : .white).frame(width: 30, height: 30)
            .background(sendEnabled || stoppable ? Theme.ink : Theme.muted.opacity(0.35), in: Circle())
        }
        .buttonStyle(.plain)
        .disabled(!sendEnabled && !stoppable)
        .help(stoppable ? sessionText("chief_stop") : "")
        .accessibilityLabel(sessionText(stoppable ? "chief_stop" : "session_send"))
        .accessibilityIdentifier(stoppable ? "chief.stop" : "chief.send")
      }
    }
    .padding(.leading, 13).padding(.trailing, 9).padding(.vertical, 9)
    .background(Theme.surface, in: RoundedRectangle(cornerRadius: radius, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: radius, style: .continuous)
      .stroke(composing ? Theme.agent : Theme.line, lineWidth: composing ? 1.4 : 1))
    .shadow(color: .black.opacity(0.045), radius: 8, y: 2)
    .animation(.easeOut(duration: 0.16), value: expanded)
    .frame(maxWidth: 780)
    .padding(.horizontal, 22).padding(.vertical, 12)
    .frame(maxWidth: .infinity)
  }

  private struct Chip {
    let label: String
    let run: () -> Void
  }

  /// The omnibar's quick actions (web app.js renderChiefStage): hand the top to-do to the suggested assistant,
  /// change the chat reminder window, remember a preference, ask why a task was raised.
  private var chips: [Chip] {
    var chips: [Chip] = []
    let pending = pending
    if let top = pending.first, let helper = navigation.suggestedAssistant, let spec = helper.specId {
      chips.append(Chip(label: sessionText("session_assist", ["agent": sessionCatalogLabel(helper.title)])) {
        superAgent.requestDispatch(specId: spec, episodeId: top.id)
      })
    }
    let rules = desk.knowledge.values.sorted { $0.id < $1.id }
    if let chat = rules.first(where: { $0.id.contains("聊天") }) ?? rules.first {
      let hours = String(chat.hours == 48 ? 72 : 48)
      chips.append(Chip(label: sessionText("qpa_change_sla", ["h": hours])) {
        submit(sessionText("qpa_cmd_sla", ["h": hours]))
      })
    }
    chips.append(Chip(label: sessionText("qpa_remember")) {
      input.text = sessionText("session_remember") + input.text
      composing = true
    })
    let reference = pending.lazy.compactMap { Self.taskReference($0.title) }.first ?? pending.first?.title
    if let reference {
      chips.append(Chip(label: sessionText("session_remind", ["task": reference])) {
        submit(sessionText("session_question", ["task": reference]))
      })
    }
    return chips
  }

  /// A ticket-style reference in a task title, such as APR_801 or MR-17.
  private static func taskReference(_ title: String) -> String? {
    guard let range = title.range(of: #"\b[A-Z]+[_-]\d+\b"#, options: .regularExpression) else { return nil }
    return String(title[range])
  }

  private var placeholder: String {
    let name = memory.profile.assistantName
    guard let helper = navigation.suggestedAssistant else { return sessionText("session_no_agent", ["name": name]) }
    return sessionText("session_default_prompt", ["name": name, "agent": sessionCatalogLabel(helper.title)])
  }

  private var question: String { input.text.trimmingCharacters(in: .whitespacesAndNewlines) }

  private var ready: Bool {
    input.isCurrent(context) && !input.accessDenied && !input.thinking && !navigation.failed && !desk.privacyMasked
  }

  private var sendEnabled: Bool { ready && !question.isEmpty && question.utf16.count <= 4000 }

  /// Sends what the owner typed (web app.js send): `@assistant …` starts that assistant on a new task, `/记住 …`
  /// writes a preference to the Brain, anything else goes to the superagent.
  private func submit(_ raw: String) {
    let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard ready, !text.isEmpty, text.utf16.count <= 4000, let current = navigation.current,
          input.matches(context, session: current) else { return }
    let clear = { if input.text.trimmingCharacters(in: .whitespacesAndNewlines) == text { input.text = "" } }
    let mention = navigation.assistants.filter(navigation.isReady).first {
      text.hasPrefix("@" + sessionCatalogLabel($0.title) + " ")
    }
    if let mention, let spec = mention.specId {
      let prompt = String(text.dropFirst(sessionCatalogLabel(mention.title).count + 2))
      run {
        let id = try await desk.startAssistantTask(specId: spec, prompt: prompt, in: context)
        clear()
        await context.refresh()
        superAgent.openSession(id)
      }
    } else if let range = text.range(of: #"^/?(?:记住|remember\b)[：:\s]*"#, options: [.regularExpression, .caseInsensitive]) {
      let fact = String(text[range.upperBound...])
      guard !fact.isEmpty else { composing = true; return }
      run {
        let kept = try await remember(fact)
        clear()
        let id = UUID().uuidString
        input.local.append(DeskChiefMessage(id: id + ":fact", own: true, at: Date(), text: text, ref: nil))
        var reply = DeskChiefMessage(id: id + ":kept", own: false, at: Date(),
                                     text: sessionText(kept.map { $0.brain == .private ? "remembered_private" : "remembered" } ?? "remember_queued", ["fact": fact]), ref: nil)
        reply.remembered = kept.map { ($0.id, fact) }
        input.local.append(reply)
        await memory.fetchMemoryFromCore()
      }
    } else if desk.sendChiefMessage(text, input: input, in: context) {
      clear()
    }
  }

  /// A preference the owner states in the composer, written to the Brain as the web writes it (data/actions.js memoryAction).
  /// Every assistant may read it. Returns the memory, or nil when it waits for the owner's confirmation in the Brain.
  private func remember(_ fact: String) async throws -> MemoryRecord? {
    let slug = fact.unicodeScalars.map { CharacterSet.alphanumerics.contains($0) ? String($0) : "-" }.joined()
      .split(separator: "-").joined(separator: "-").prefix(48)
    let key = "mac." + (slug.isEmpty ? "note" : String(slug)) + "." + String(Int(Date().timeIntervalSince1970 * 1000), radix: 36)
    switch try await context.client.send(CoreAPI.writeMemory(WriteMemoryBody(
      section: .memory, project: "global", key: key, value: String(fact.prefix(2000)), reason: "owner_mac", brain: .work))) {
    case .memoryWriteApplied(let response): return response.record
    case .memoryWriteQueued: return nil
    }
  }

  private func forget(_ kept: (id: String, fact: String), from messageID: String) {
    run {
      _ = try await context.client.send(CoreAPI.undoMemory(memoryId: kept.id), serverMessages: true)
      if let index = input.local.firstIndex(where: { $0.id == messageID }) {
        input.local[index].remembered = nil
        input.local[index].text = sessionText("remember_undone", ["fact": kept.fact])
      }
      await memory.fetchMemoryFromCore()
    }
  }

  private func run(_ action: @escaping @MainActor () async throws -> Void) {
    input.thinking = true
    Task {
      defer { input.thinking = false }
      do { try await action() } catch {
        superAgent.showToast(sessionText("mac_assistant_failed", ["message": error.localizedDescription]))
      }
    }
  }

  private func chatBubble(_ msg: DeskChiefMessage) -> some View {
    HStack(alignment: .top, spacing: 10) {
      if msg.own { Spacer(minLength: 60) }
      if !msg.own { SuperAssistantAvatarView(store: superAgent, size: 34) }
      VStack(alignment: msg.own ? .trailing : .leading, spacing: 4) {
        HStack(spacing: 6) {
          Text(verbatim: msg.own ? (memory.profile.name.isEmpty ? sessionText("me_short") : memory.profile.name) : memory.profile.assistantName).font(Theme.font(12.5, .semibold))
          if let badgeLabel = DeskSurfaceBadgeFormatter.verificationLabel(msg.verificationBadge) {
            Badge(text: badgeLabel, foreground: msg.verificationBadge == "unverified" ? Color(rgb: 0x9a5b13) : Theme.green, background: msg.verificationBadge == "unverified" ? Color(rgb: 0xfef5e1) : Color(rgb: 0xe6f7f4))
          }
          if msg.isOfflineError {
            Badge(text: sessionText("macOffline"), foreground: Color(rgb: 0xc0352b), background: Color(rgb: 0xfdeeed))
          }
          Text(verbatim: DeskProjection.shortTime(msg.at)).font(Theme.font(11)).foregroundStyle(Theme.muted)
        }
        VStack(alignment: .leading, spacing: 4) {
          Text(msg.own ? AttributedString(msg.text)
            : chiefMarkdown(msg.text.isEmpty && input.thinking ? sessionText("macThinking") : msg.text))
            .font(Theme.font(14))
            .foregroundStyle(msg.isOfflineError ? Color(rgb: 0x7f1d1d) : Theme.ink)
            .textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
          if let kept = msg.remembered {
            Button(sessionText("remember_undo")) { forget(kept, from: msg.id) }
              .buttonStyle(.link).font(Theme.font(12, .semibold))
              .disabled(input.thinking)
              .accessibilityIdentifier("chief.remember.undo")
          }
          if let ref = msg.ref, !msg.isOfflineError {
            Text(sessionText("ref_short", ["ref": ref])).font(.system(size: 11, design: .monospaced)).foregroundStyle(Theme.agent)
          }
        }
        .padding(.horizontal, 14).padding(.vertical, 10)
        .background(
          msg.isOfflineError ? Color.red.opacity(0.1) : (msg.own ? Theme.green.opacity(0.1) : Theme.muted.opacity(0.1)),
          in: Bubble(own: msg.own)
        )
        .overlay(
          Bubble(own: msg.own)
            .stroke(msg.isOfflineError ? Color(rgb: 0xc0352b).opacity(0.35) : .clear, lineWidth: 1)
        )
      }
      if msg.own { SuperOwnerAvatarView(store: superAgent, size: 34) }
    }
  }
}
