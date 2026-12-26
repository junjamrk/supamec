import SwiftUI

enum DeskColors {
  static var isDark: Bool { WorkbenchThemeStore.shared.active.isDark }
  static var switchTrack: Color { isDark ? Theme.bg : Color(rgb: 0xf0edea) }
  static var inset: Color { isDark ? Theme.bg : Color(rgb: 0xf5f5f7) }
  static var danger: Color { isDark ? Color(rgb: 0xff8e86) : Color(rgb: 0xc0352b) }
  static var warning: Color { isDark ? .orange : Color(rgb: 0x9a5b13) }
  static var warningBackground: Color { isDark ? warning.opacity(0.1) : Color(rgb: 0xfef6e7) }
  static var warningBorder: Color { isDark ? warning.opacity(0.35) : Color(rgb: 0xe8c68e) }
  static var noteBackground: Color { isDark ? warning.opacity(0.08) : Color(rgb: 0xfef9ef) }
  static var suggestionBackground: Color { isDark ? Theme.purple : Color(rgb: 0xfff8f2) }

  static func control(light: Int = 0xf4f4f4) -> Color {
    isDark ? Theme.ink.opacity(0.06) : Color(rgb: light)
  }

  static func successBackground(light: Int = 0xe8f3ec) -> Color {
    isDark ? Theme.green.opacity(0.1) : Color(rgb: light)
  }
}

public struct PersonalDeskConversation: View {
  private let inbox: CoreInbox
  @State private var canvasZoom: CGFloat = 1
  @State private var canvasPins: [DeskCanvasAxis: [String: CGPoint]] = [:]
  @ObservedObject var desk: DeskStore
  @ObservedObject var superAgent: SuperAgentStore
  @ObservedObject var navigation: SessionNavigation
  @ObservedObject var harness: HarnessCockpitStore
  let messageSize: CGFloat
  let english: Bool
  let reduceMotion: Bool
  let sourceRow: ((SourceMessage, CGFloat) -> AnyView)?

  @State var drawer: DeskDrawerContent?
  @State var inlinePrompt = ""
  @State var timelineExpanded = false

  public init(
    inbox: CoreInbox,
    messageSize: CGFloat = 15,
    english: Bool = false,
    reduceMotion: Bool = false,
    sourceRow: ((SourceMessage, CGFloat) -> AnyView)? = nil
  ) {
    self.inbox = inbox
    self.desk = inbox.desk
    let sa = inbox.superAgent
    self.superAgent = sa
    self.navigation = sa.navigation
    self.harness = sa.harness
    self.messageSize = messageSize
    self.english = english
    self.reduceMotion = reduceMotion
    self.sourceRow = sourceRow
  }

  public var body: some View {
    ZStack {
      VStack(spacing: 0) {
        if let redLinePending = desk.currentRedLineApproval {
          DeskRedLineApprovalBanner(desk: desk, pending: redLinePending)
            .id(redLinePending.id)
        }
        if let err = desk.errorMessage {
          HStack {
            Text(verbatim: err).font(Theme.font(12)).foregroundStyle(DeskColors.warning)
            Spacer()
            Button(sessionText("tree_retry")) { Task { await desk.refresh() } }
              .font(Theme.font(12, .semibold)).foregroundStyle(DeskColors.warning)
          }
          .padding(.horizontal, 18).padding(.vertical, 7)
          .background(DeskColors.warningBackground)
          .overlay(alignment: .bottom) { Rectangle().fill(DeskColors.warning.opacity(0.2)).frame(height: 1) }
        }
        header
        ZStack(alignment: .topTrailing) {
          if desk.subView == .queue {
            HStack(spacing: 0) {
              queueColumn.frame(width: 306)
              Rectangle().fill(Theme.line).frame(width: 1)
              detailPane
            }
          } else {
            DeskCanvasView(
              desk: desk, store: superAgent, navigation: navigation,
              pins: Binding(
                get: { canvasPins[desk.canvasAxis] ?? [:] },
                set: { canvasPins[desk.canvasAxis] = $0 }
              ),
              zoom: $canvasZoom,
              onOpenEpisode: { id in
                desk.selectedId = id
                desk.subView = .queue
              },
              onOpenRuleEditor: { itemId in
                drawer = .ruleEditor(itemId: itemId)
              },
              onInspectEvidence: { content in
                drawer = content
              }
            )
          }
          if let drawer {
            inspectorDrawer(drawer)
              .transition(.move(edge: .trailing).combined(with: .opacity))
          }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
      }
      .blur(radius: desk.privacyMasked ? 12 : 0)
      .allowsHitTesting(!desk.privacyMasked)

      if desk.privacyMasked {
        DeskPrivacyOverlay(desk: desk)
      }

      if let undo = desk.pendingUndo {
        VStack {
          Spacer()
          HStack {
            Spacer()
            DeskUndoToast(undo: undo, progress: desk.undoProgress) {
              desk.cancelUndo(runCancel: true)
            }
            .onAppear {
              desk.reportOutboundVisibleIfNeeded(undo)
            }
          }
        }.padding(18)
      }
    }
    .background(Theme.surface)
    .foregroundStyle(Theme.ink)
    .buttonStyle(.plain)
    .animation(reduceMotion ? nil : .easeOut(duration: 0.18), value: drawer != nil)
    .onAppear {
      timelineExpanded = desk.selectedEpisode?.status != .pending
    }
    .onChange(of: desk.selectedId) { _ in
      inlinePrompt = ""
      timelineExpanded = desk.selectedEpisode?.status != .pending
    }
    .onChange(of: desk.subView == .queue) { visible in
      if !visible { desk.dismissPendingRedLineApproval() }
    }
    .onDisappear { desk.dismissPendingRedLineApproval() }
    .task {
      while !Task.isCancelled {
        await desk.refresh()
        do { try await Task.sleep(nanoseconds: 30_000_000_000) } catch { return }
      }
    }
  }

  private var header: some View {
    ViewThatFits(in: .horizontal) {
      HStack(spacing: 8) {
        VStack(alignment: .leading, spacing: 3) {
          titleAndSync
          subtitle
        }
        Spacer(minLength: 8)
        viewControls
        deskActions
      }
      VStack(alignment: .leading, spacing: 4) {
        HStack {
          titleAndSync
          Spacer()
          viewControls
        }
        HStack(spacing: 8) {
          subtitle
          Spacer(minLength: 0)
          deskActions
        }
      }
    }
    .padding(.horizontal, 20).frame(height: 68)
    .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }
  }

  private var titleAndSync: some View {
    HStack(spacing: 8) {
      Text(sessionText("clues_tasks")).font(Theme.font(18, .bold)).tracking(-0.3)
      HStack(spacing: 5) {
        Circle().fill(partial ? DeskColors.warning : Theme.green).frame(width: 7, height: 7)
        Text(sessionText(partial ? "tasks_sync_partial" : "tasks_synced_ok"))
          .font(Theme.font(11.5, .semibold)).lineLimit(1)
      }
      .foregroundStyle(partial ? DeskColors.warning : Theme.green)
      .padding(.horizontal, 9).padding(.vertical, 3)
      .background(partial ? DeskColors.warningBackground : DeskColors.successBackground(), in: Capsule())
    }
    .fixedSize(horizontal: true, vertical: false)
  }

  private var partial: Bool { desk.verificationIncomplete }

  private var subtitle: some View {
    let merged = desk.mergedSaved > 0 ? sessionText("tasks_merged_part", ["n": String(desk.mergedSaved)]) : ""
    let name = navigation.chief.map { sessionCatalogLabel($0.title) } ?? ""
    return Text(verbatim: sessionText("tasks_header_sub", ["raw": String(desk.rawPendingCount), "merged": merged, "name": name]))
      .font(Theme.font(12)).foregroundStyle(Theme.muted).lineLimit(1)
  }

  private var viewControls: some View {
    HStack(spacing: 2) {
      subSwitchButton(sessionText("sub_list"), active: desk.subView == .queue, id: "desk.sub.queue") {
        desk.subView = .queue
      }
      subSwitchButton(sessionText("clues_canvas"), active: desk.subView == .canvas, id: "desk.sub.canvas") {
        desk.subView = .canvas
      }
    }
    .padding(3)
    .background(DeskColors.switchTrack, in: Capsule())
    .fixedSize(horizontal: true, vertical: false)
  }

  private var deskActions: some View {
    HStack(spacing: 8) {
      Button {
        Task { await desk.refresh() }
      } label: {
        Image(systemName: "arrow.clockwise").font(.system(size: 13, weight: .medium))
          .frame(width: 30, height: 30).background(DeskColors.control(), in: Circle())
      }.disabled(desk.loading).help(sessionText("computer_refresh")).accessibilityLabel(sessionText("computer_refresh"))
      NativeOutboundModePill(client: superAgent.transport.client)
      DeskStopButton(desk: desk)
      DeskPrivacyButton(desk: desk)
    }
    .fixedSize(horizontal: true, vertical: false)
  }

  private func subSwitchButton(_ label: String, active: Bool, id: String, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      Text(label).font(Theme.font(12, .semibold))
        .foregroundStyle(active ? Theme.ink : Theme.muted)
        .padding(.horizontal, 10).frame(height: 26)
        .background(active ? Theme.surface : Color.clear, in: Capsule())
        .shadow(color: active ? .black.opacity(0.07) : .clear, radius: 2, y: 1)
    }
    .accessibilityIdentifier(id)
    .accessibilityAddTraits(active ? .isSelected : [])
  }

  private var queueColumn: some View {
    let pending = desk.rankedPending
    let watching = desk.watchingEpisodes
    let done = desk.doneEpisodes
    let mergedEp = pending.first { $0.mergedCount > 1 && $0.systemOfRecord == "chat" }
    let showTip = !desk.ruleTipDismissed && !desk.rules.contains { $0.status == "active" }
    let shielded = desk.mergedSaved + watching.count + done.count

    return ScrollView {
      VStack(alignment: .leading, spacing: 11) {
        strategyCard(pending, context: SessionContext(reader: inbox, navigation: navigation))

        HStack {
          Text(sessionText("desk_sort_by")).font(Theme.font(11.5)).foregroundStyle(Theme.muted)
          Spacer()
          // A macOS pull-down menu is the platform control for a sort order (the web uses a 3-way switch).
          Menu {
            ForEach(DeskSortMode.allCases) { mode in
              Button(mode.label) { desk.sortMode = mode }
            }
          } label: {
            Label(desk.sortMode.label, systemImage: "arrow.up.arrow.down")
              .font(Theme.font(11.5, .semibold))
          }
          .menuStyle(.borderlessButton).fixedSize()
        }
        .padding(.horizontal, 2)

        if pending.isEmpty && desk.loading {
          ProgressView().frame(maxWidth: .infinity)
        } else if pending.isEmpty {
          Text(sessionText("digest_empty_todo"))
            .font(Theme.font(12)).foregroundStyle(Theme.muted)
            .frame(maxWidth: .infinity).padding(14)
            .overlay(RoundedRectangle(cornerRadius: 16).stroke(Theme.line, style: StrokeStyle(lineWidth: 1, dash: [4, 3])))
        } else {
          ForEach(Array(pending.enumerated()), id: \.element.id) { idx, ep in
            smartQueueCard(ep: ep, rank: idx + 1)
          }
        }

        VStack(alignment: .leading, spacing: 8) {
          Button {
            desk.shieldOpen.toggle()
          } label: {
            HStack(spacing: 6) {
              Circle().fill(Theme.green).frame(width: 7, height: 7)
              Text(verbatim: sessionText("desk_detail_quiet", ["n": String(shielded)])).font(Theme.font(12, .semibold))
                .lineLimit(1)
              Spacer()
              Text(verbatim: desk.shieldOpen ? sessionText("docs_hide") + " ▾" : sessionText("rtui_view") + " ▸")
                .font(Theme.font(11.5)).foregroundStyle(Theme.muted)
            }.contentShape(Rectangle())
          }
          .accessibilityAddTraits(desk.shieldOpen ? .isSelected : [])
          DeskFlowLayout(spacing: 5, lineSpacing: 5) {
            if desk.mergedSaved > 0 { neutralPill(sessionText("desk_detail_grouped", ["n": String(desk.mergedSaved)])) }
            neutralPill(sessionText("desk_detail_done", ["n": String(done.count)]))
            neutralPill(sessionText("desk_detail_waiting", ["n": String(watching.count)]))
          }
          if desk.shieldOpen && !(watching.isEmpty && done.isEmpty) {
            Divider()
            if !watching.isEmpty {
              Text(sessionText("desk_detail_waiting_group")).font(Theme.font(11, .bold)).foregroundStyle(Theme.muted)
              ForEach(watching) { ep in compactQueueRow(ep) }
            }
            if !done.isEmpty {
              Text(sessionText("desk_detail_completed_today")).font(Theme.font(11, .bold)).foregroundStyle(Theme.muted)
              ForEach(done) { ep in compactQueueRow(ep) }
            }
          }
        }
        .padding(11)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).stroke(Theme.line, lineWidth: 1))

        if showTip, let mergedEp {
          VStack(alignment: .leading, spacing: 6) {
            HStack {
              Text(sessionText("desk_detail_rule_tip")).font(Theme.font(12, .semibold)).foregroundStyle(Theme.agent)
              Spacer()
              Button(sessionText("learning_dismiss")) { desk.ruleTipDismissed = true }
                .font(Theme.font(11.5)).foregroundStyle(Theme.muted)
            }
            Text(verbatim: mergedEp.person + " " + sessionText("desk_detail_rule_prompt", ["n": String(mergedEp.mergedCount)]))
              .font(Theme.font(12)).foregroundStyle(Theme.muted).fixedSize(horizontal: false, vertical: true)
            Button {
              drawer = .ruleEditor(itemId: mergedEp.primary.id)
            } label: {
              Text(sessionText("desk_detail_rule_preview")).font(Theme.font(11.5, .semibold)).foregroundStyle(Theme.agent)
                .padding(.horizontal, 10).frame(height: 24)
                .background(Theme.purple, in: Capsule())
            }
          }
          .padding(11)
          .overlay(RoundedRectangle(cornerRadius: 16).stroke(
            DeskColors.isDark ? Theme.muted.opacity(0.45) : Color(rgb: 0xccc8d8),
            style: StrokeStyle(lineWidth: 1, dash: [4, 3])
          ))
        }

        HStack {
          Text(sessionText("desk_detail_rules"))
          Spacer()
          Button(sessionText("desk_detail_manage_rules", ["n": String(desk.rules.count)])) {
            drawer = drawer == .rulesManager ? nil : .rulesManager
          }
          .foregroundStyle(Theme.agent)
          .accessibilityIdentifier("desk.rules")
        }
        .font(Theme.font(11.5)).foregroundStyle(Theme.muted)
        .padding(.horizontal, 4).padding(.vertical, 2)
      }.padding(12)
    }.background(DeskColors.isDark ? Theme.bg : Color(rgb: 0xfbfafa))
  }
}
