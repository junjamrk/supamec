import AppKit
import SwiftUI

/// Simple macOS 13+ wrapping layout for badges and clickable draft tokens.
struct DeskFlowLayout: Layout {
  var spacing: CGFloat = 6
  var lineSpacing: CGFloat = 6

  func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
    let maxW = proposal.width ?? .infinity
    var x: CGFloat = 0, y: CGFloat = 0, rowH: CGFloat = 0, usedW: CGFloat = 0
    for view in subviews {
      let s = view.sizeThatFits(ProposedViewSize(width: maxW, height: nil))
      if x > 0 && x + s.width > maxW {
        y += rowH + lineSpacing
        x = 0
        rowH = 0
      }
      x += s.width + spacing
      usedW = max(usedW, x - spacing)
      rowH = max(rowH, s.height)
    }
    return CGSize(width: min(maxW, usedW), height: y + rowH)
  }

  func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
    var x = bounds.minX, y = bounds.minY, rowH: CGFloat = 0
    for view in subviews {
      let s = view.sizeThatFits(ProposedViewSize(width: bounds.width, height: nil))
      if x > bounds.minX && x + s.width > bounds.maxX {
        y += rowH + lineSpacing
        x = bounds.minX
        rowH = 0
      }
      view.place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(s))
      x += s.width + spacing
      rowH = max(rowH, s.height)
    }
  }
}

enum DeskDrawerContent: Equatable {
  case observation(item: LedgerItem, entry: LedgerItem.Entry, ref: String)
  case message(item: LedgerItem, ref: String)
  case knowledge(KnowledgeReference)
  case ruleEditor(itemId: String)
  case rulesManager
  case ruleDetail(id: String)
  case externalHint(title: String, note: String)
}

/// Pure SwiftUI Chief's Desk (default main stage inside SupaMec), embedding Queue & Spatial Canvas.
public struct PersonalDeskConversation: View {
  @ObservedObject private var desk: DeskStore
  @ObservedObject private var superAgent: SuperAgentStore
  private let messageSize: CGFloat
  private let english: Bool
  private let reduceMotion: Bool
  private let sourceRow: ((SourceMessage, CGFloat) -> AnyView)?
  private let onOpenWorker: ((DeskWorker) -> Void)?

  @State private var activeCiteId: String?
  @State private var drawer: DeskDrawerContent?
  @State private var inlinePrompt = ""
  @State private var customDraftBuffer = ""
  @State private var editingCustom = false
  @State private var activeDreamDiff: DreamBriefSummary? = nil
  @State private var waitingExpanded = true
  @State private var briefExpanded = false

  public init(
    inbox: CoreInbox,
    messageSize: CGFloat = 15,
    english: Bool = false,
    reduceMotion: Bool = false,
    sourceRow: ((SourceMessage, CGFloat) -> AnyView)? = nil,
    onOpenWorker: ((DeskWorker) -> Void)? = nil
  ) {
    self.desk = inbox.desk
    self.superAgent = inbox.superAgent
    self.messageSize = messageSize
    self.english = english
    self.reduceMotion = reduceMotion
    self.sourceRow = sourceRow
    self.onOpenWorker = onOpenWorker
  }

  @AppStorage("desktop.language") private var appLanguage: String = "system"

  public var body: some View {
    ZStack {
      VStack(spacing: 0) {
        if desk.frozen {
          DeskFrozenBanner(desk: desk)
        }
        if let redLinePending = desk.pendingRedLineApproval {
          DeskRedLineApprovalBanner(desk: desk, pending: redLinePending)
        }
        if let err = desk.errorMessage {
          HStack {
            Text(verbatim: err).font(Theme.font(12)).foregroundStyle(Color(rgb: 0x9a5b13))
            Spacer()
            Button("重试") { Task { await desk.refresh() } }
              .font(Theme.font(12, .semibold)).foregroundStyle(Color(rgb: 0x9a5b13))
          }
          .padding(.horizontal, 18).padding(.vertical, 7)
          .background(Color(rgb: 0xfef6e7))
          .overlay(alignment: .bottom) { Rectangle().fill(Color(rgb: 0x9a5b13).opacity(0.2)).frame(height: 1) }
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
              desk: desk,
              onOpenEpisode: { id in
                desk.selectedId = id
                desk.subView = .queue
              },
              onOpenRuleEditor: { itemId in
                drawer = .ruleEditor(itemId: itemId)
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
    .background(.white)
    .foregroundStyle(Theme.ink)
    .buttonStyle(.plain)
    .animation(reduceMotion ? nil : .easeOut(duration: 0.18), value: drawer != nil)
    .onChange(of: desk.selectedId) { _ in
      activeCiteId = nil
      inlinePrompt = ""
      syncDraftBuffer()
    }
    .onChange(of: desk.selectedEpisode?.customDraft) { _ in syncDraftBuffer() }
    .sheet(item: $activeDreamDiff) { brief in
      DreamDiffSheetView(desk: desk, brief: brief) {
        activeDreamDiff = nil
      }
    }
    .task {
      while !Task.isCancelled {
        await desk.refresh()
        do { try await Task.sleep(nanoseconds: 30_000_000_000) } catch { return }
      }
    }
  }

  private func syncDraftBuffer() {
    if let custom = desk.selectedEpisode?.customDraft {
      customDraftBuffer = custom
      editingCustom = true
    } else {
      customDraftBuffer = ""
      editingCustom = false
    }
  }

  private var header: some View {
    HStack(spacing: 12) {
      VStack(alignment: .leading, spacing: 3) {
        HStack(spacing: 8) {
          Text(L10n.text("待办", "Tasks")).font(Theme.font(18, .bold)).tracking(-0.3)
          HStack(spacing: 5) {
            Circle().fill(desk.verificationIncomplete ? Color(rgb: 0x9a5b13) : Theme.green).frame(width: 7, height: 7)
            Text(desk.verificationIncomplete ? L10n.text("部分待同步", "Syncing") : L10n.text("状态已同步", "Synced"))
              .font(Theme.font(11.5, .semibold))
          }
          .foregroundStyle(desk.verificationIncomplete ? Color(rgb: 0x9a5b13) : Theme.green)
          .padding(.horizontal, 9).padding(.vertical, 3)
          .background(desk.verificationIncomplete ? Color(rgb: 0xfef6e7) : Color(rgb: 0xe8f3ec), in: Capsule())
        }
        let saved = desk.mergedSaved > 0 ? L10n.text(" · 自动合并省去 \(desk.mergedSaved) 条重复提醒", " · \(desk.mergedSaved) duplicate pings grouped") : ""
        Text(verbatim: L10n.text("共 \(desk.rawPendingCount) 条原始提醒\(saved) · 每日简报见左侧助手", "\(desk.rawPendingCount) incoming items\(saved) · Daily Digest in left sidebar"))
          .font(Theme.font(12)).foregroundStyle(Theme.muted).lineLimit(1)
      }
      Spacer(minLength: 8)

      // Secondary switcher inside 待办: 列表 | 关联看板
      HStack(spacing: 2) {
        subSwitchButton(L10n.text("列表", "List"), active: desk.subView == .queue) { desk.subView = .queue }
        subSwitchButton(L10n.text("关联看板", "Board"), active: desk.subView == .canvas) { desk.subView = .canvas }
      }
      .padding(3)
      .background(Color(rgb: 0xf0edea), in: Capsule())

      if desk.isDemoMode {
        Button {
          desk.simulateIncomingChange()
        } label: {
          Text(L10n.text("模拟新消息打断", "Simulate Update"))
            .font(Theme.font(12, .semibold)).foregroundStyle(Theme.agent)
            .padding(.horizontal, 12).frame(height: 30)
            .background(Theme.purple, in: Capsule())
        }.help("模拟收到新消息，观察上下文自动保护")
      }

      Button {
        Task { await desk.refresh() }
      } label: {
        Image(systemName: "arrow.clockwise").font(.system(size: 13, weight: .medium))
          .frame(width: 30, height: 30).background(Color(rgb: 0xf4f4f4), in: Circle())
      }.disabled(desk.loading).help("刷新数据")

      DeskLanguageButton()
      DeskStopButton(desk: desk)
      DeskPrivacyButton(desk: desk)
    }
    .padding(.horizontal, 20).frame(height: 68)
    .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }
  }

  private func subSwitchButton(_ label: String, active: Bool, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      Text(label).font(Theme.font(12, .semibold))
        .foregroundStyle(active ? Theme.ink : Theme.muted)
        .padding(.horizontal, 13).frame(height: 26)
        .background(active ? Color.white : Color.clear, in: Capsule())
        .shadow(color: active ? .black.opacity(0.07) : .clear, radius: 2, y: 1)
    }
  }

  // MARK: - 3-Plane Left Queue Column (待你处理 | 等对方 | 简报 + 已替你挡下 N 条)
  private var queueColumn: some View {
    let pending = desk.rankedPending
    let strat = desk.currentStrategy
    let watching = desk.watchingEpisodes
    let done = desk.doneEpisodes
    let apiWaiting = desk.deskWaitingOther
    let apiBriefs = desk.deskBriefItems.filter { $0.kind != "dream" }
    let waitingCount = apiWaiting.isEmpty ? watching.count : apiWaiting.count
    let briefCount = apiBriefs.count + done.count + (desk.activeDreamBrief != nil ? 1 : 0)
    let suppressedTotal = desk.deskView != nil ? desk.suppressedCount : (desk.mergedSaved + watching.count + done.count)
    let mergedEp = pending.first(where: { $0.mergedCount > 1 && $0.systemOfRecord == "chat" })
    let showTip = !desk.ruleTipDismissed && mergedEp != nil && desk.rules.filter({ $0.status == "active" }).isEmpty

    return ScrollView {
      VStack(alignment: .leading, spacing: 11) {
        // Dynamic Chief Strategy Card
        VStack(alignment: .leading, spacing: 7) {
          HStack(spacing: 6) {
            SuperAssistantAvatarView(store: superAgent, size: 20)
            Text(L10n.text("处理建议", "Suggested Order")).font(Theme.font(12, .bold)).foregroundStyle(Theme.agent)
            Spacer()
            Text(verbatim: L10n.text("\(pending.count) 项待处理", "\(pending.count) open")).font(Theme.font(11.5)).foregroundStyle(Theme.muted)
          }
          Text(verbatim: strat.headline).font(Theme.font(14, .bold)).fixedSize(horizontal: false, vertical: true)
          Text(verbatim: strat.body).font(Theme.font(12)).foregroundStyle(Theme.muted).fixedSize(horizontal: false, vertical: true)
          if strat.batchIds.count >= 2 {
            Button {
              desk.runBatchPrep()
            } label: {
              Text(verbatim: "一键并行预跑 \(strat.batchIds.count) 项只读备料")
                .font(Theme.font(12, .semibold)).foregroundStyle(.white)
                .frame(maxWidth: .infinity).frame(height: 30)
                .background(Theme.agent, in: Capsule())
            }.padding(.top, 2)
          }
        }
        .padding(13)
        .background(Color(rgb: 0xfdece8), in: RoundedRectangle(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).stroke(Theme.agent.opacity(0.16), lineWidth: 1))

        // Morning Note (Keep / Undo)
        if let note = desk.morningNote {
          VStack(alignment: .leading, spacing: 7) {
            HStack(spacing: 6) {
              Image(systemName: "sun.max.fill").font(.system(size: 11, weight: .semibold)).foregroundStyle(Color(rgb: 0xd4892a))
              Text(verbatim: note.title).font(Theme.font(12, .bold)).foregroundStyle(Theme.ink)
              Spacer(minLength: 4)
              Badge(text: note.status, foreground: Theme.agent, background: Theme.purple)
            }
            if !note.summary.isEmpty {
              Text(verbatim: note.summary).font(Theme.font(11.5)).foregroundStyle(Theme.muted).lineLimit(3)
            }
            HStack(spacing: 6) {
              Button("Keep") {
                Task { _ = await desk.keepMorningNote() }
              }
              .font(Theme.font(11, .semibold)).foregroundStyle(.white)
              .padding(.horizontal, 10).frame(height: 23)
              .background(Theme.green, in: Capsule())

              Button("Undo") {
                Task { _ = await desk.undoMorningNote() }
              }
              .font(Theme.font(11, .semibold)).foregroundStyle(Color(rgb: 0xc0352b))
              .padding(.horizontal, 10).frame(height: 23)
              .background(Color(rgb: 0xfdeeed), in: Capsule())
            }
          }
          .padding(11)
          .background(Color(rgb: 0xfef9ef), in: RoundedRectangle(cornerRadius: 14))
          .overlay(RoundedRectangle(cornerRadius: 14).stroke(Color(rgb: 0xe8c68e), lineWidth: 1))
        }

        // Collapsed Morning Dream Brief line
        if let dream = desk.activeDreamBrief {
          VStack(alignment: .leading, spacing: 7) {
            HStack(spacing: 6) {
              Image(systemName: "sparkles").font(.system(size: 11, weight: .semibold)).foregroundStyle(Theme.agent)
              Text(verbatim: dream.status == "committed"
                ? "昨晚自动更新了 \(dream.pagesUpdated) 页"
                : dream.summaryText)
                .font(Theme.font(12, .semibold))
                .foregroundStyle(Theme.ink)
                .lineLimit(2)
              Spacer(minLength: 4)
            }
            HStack(spacing: 6) {
              Button("查看 diff") {
                activeDreamDiff = dream
              }
              .font(Theme.font(11, .semibold)).foregroundStyle(Theme.agent)
              .padding(.horizontal, 9).frame(height: 23)
              .background(.white, in: Capsule())
              .overlay(Capsule().stroke(Theme.agent.opacity(0.32), lineWidth: 1))

              if dream.status == "committed" {
                Button("一键撤销 (git revert)") {
                  Task { _ = await desk.revertDreamRun(dreamId: dream.dreamId) }
                }
                .font(Theme.font(11, .semibold)).foregroundStyle(Color(rgb: 0xc0352b))
                .padding(.horizontal, 9).frame(height: 23)
                .background(Color(rgb: 0xfdeeed), in: Capsule())
              }
            }
          }
          .padding(11)
          .background(Color(rgb: 0xfffaf4), in: RoundedRectangle(cornerRadius: 14))
          .overlay(RoundedRectangle(cornerRadius: 14).stroke(Theme.agent.opacity(0.2), lineWidth: 1))
        }

        // Plane 1: 待你处理 (pending_me)
        HStack {
          Text("待你处理").font(Theme.font(12, .bold)).foregroundStyle(Theme.ink)
          Text(verbatim: "\(pending.count)")
            .font(Theme.font(11, .bold)).foregroundStyle(Theme.agent)
            .padding(.horizontal, 6).padding(.vertical, 1)
            .background(Theme.purple, in: Capsule())
          Spacer()
          HStack(spacing: 2) {
            ForEach(DeskSortMode.allCases) { mode in
              Button {
                desk.sortMode = mode
              } label: {
                Text(mode.label).font(Theme.font(11.5, desk.sortMode == mode ? .semibold : .regular))
                  .foregroundStyle(desk.sortMode == mode ? Theme.ink : Theme.muted)
                  .padding(.horizontal, 8).frame(height: 22)
                  .background(desk.sortMode == mode ? Color.white : Color.clear, in: Capsule())
              }
            }
          }.padding(2).background(Color(rgb: 0xf0edea), in: Capsule())
        }

        if !desk.activeOpenLoopCards.isEmpty {
          VStack(alignment: .leading, spacing: 6) {
            HStack {
              Text("活跃跟进卡 (1 会话 1 卡)")
                .font(Theme.font(11, .bold)).foregroundStyle(Theme.muted)
              Spacer()
              Text(verbatim: "\(desk.activeOpenLoopCards.count) 会话")
                .font(.system(size: 10, design: .monospaced)).foregroundStyle(Theme.muted)
            }
            ForEach(desk.activeOpenLoopCards) { card in
              VStack(alignment: .leading, spacing: 5) {
                HStack(spacing: 6) {
                  Text(verbatim: card.priority)
                    .font(.system(size: 10, weight: .bold, design: .monospaced))
                    .foregroundStyle(Theme.agent)
                    .padding(.horizontal, 6).padding(.vertical, 1)
                    .background(Theme.purple, in: Capsule())
                  Text(verbatim: card.title).font(Theme.font(12, .semibold)).lineLimit(1)
                  Spacer()
                  if card.itemCount > 1 {
                    Badge(text: "已合并 \(card.itemCount) 项", foreground: Theme.ink, background: Color(rgb: 0xf2f2f5))
                  }
                  if card.isAuto60sCard {
                    Badge(text: "auto-60s", foreground: Color(rgb: 0x9a5b13), background: Color(rgb: 0xfef6e7))
                  }
                }
                if let reason = card.reason, !reason.isEmpty {
                  Text(verbatim: reason).font(Theme.font(11)).foregroundStyle(Theme.muted).lineLimit(2)
                }
                HStack(spacing: 6) {
                  Button("完成") {
                    Task { _ = await desk.performOpenLoopAction(loopId: card.id, action: "done") }
                  }
                  .font(Theme.font(10.5, .semibold)).foregroundStyle(.white)
                  .padding(.horizontal, 8).frame(height: 22)
                  .background(Theme.ink, in: Capsule())
                  Button("推迟") {
                    Task { _ = await desk.performOpenLoopAction(loopId: card.id, action: "snooze") }
                  }
                  .font(Theme.font(10.5, .medium)).foregroundStyle(Theme.muted)
                  .padding(.horizontal, 8).frame(height: 22)
                  .background(Color(rgb: 0xf2f2f5), in: Capsule())
                }
              }
              .padding(9)
              .background(.white, in: RoundedRectangle(cornerRadius: 12))
              .overlay(RoundedRectangle(cornerRadius: 12).stroke(Theme.line, lineWidth: 1))
              .onAppear {
                if card.isAuto60sCard, let key = card.effectiveIntentKey {
                  Task { await desk.reportOutboundVisible(idempotencyKey: key) }
                }
              }
            }
          }
        }

        if pending.isEmpty {
          VStack(spacing: 10) {
            SupaMecGifBannerView(name: "funnel-sieve", aspect: 640.0 / 230.0, reduceMotion: reduceMotion)
            Text(L10n.text("智能过滤已折叠低优通知 · 当前待处理事项已全部清空", "Low-priority pings muted · All open tasks cleared"))
              .font(Theme.font(12, .semibold)).foregroundStyle(Theme.muted)
          }
          .padding(12)
          .frame(maxWidth: .infinity)
          .background(Color(rgb: 0xfffaf4), in: RoundedRectangle(cornerRadius: 16))
          .overlay(RoundedRectangle(cornerRadius: 16).stroke(Theme.line, style: StrokeStyle(lineWidth: 1, dash: [4, 3])))
        } else {
          ForEach(Array(pending.enumerated()), id: \.element.id) { idx, ep in
            smartQueueCard(ep: ep, rank: idx + 1, allPending: pending)
          }
        }

        // Plane 2: 等对方 (waiting_other, surfacing answered_unverified image/screenshot replies clearly)
        VStack(alignment: .leading, spacing: 7) {
          Button {
            waitingExpanded.toggle()
          } label: {
            HStack(spacing: 6) {
              Text("等对方").font(Theme.font(12, .bold)).foregroundStyle(Theme.ink)
              Text(verbatim: "\(waitingCount)")
                .font(Theme.font(11, .bold)).foregroundStyle(Theme.muted)
                .padding(.horizontal, 6).padding(.vertical, 1)
                .background(Color(rgb: 0xf0f0f3), in: Capsule())
              let unverifiedCount = apiWaiting.filter(\.isAnsweredUnverified).count
              if unverifiedCount > 0 {
                Text(verbatim: "\(unverifiedCount) 项已回图待核验")
                  .font(Theme.font(10.5, .semibold)).foregroundStyle(Color(rgb: 0x9a5b13))
                  .padding(.horizontal, 6).padding(.vertical, 1)
                  .background(Color(rgb: 0xfef6e7), in: Capsule())
              }
              Spacer()
              Text(waitingExpanded ? "收起 ▾" : "展开 ▸").font(Theme.font(11)).foregroundStyle(Theme.muted)
            }.contentShape(Rectangle())
          }
          if waitingExpanded {
            if !apiWaiting.isEmpty {
              ForEach(apiWaiting) { card in
                deskWaitingCardRow(card)
              }
            } else if !watching.isEmpty {
              ForEach(watching) { ep in compactQueueRow(ep) }
            } else {
              Text("暂无等待对方回复的事项").font(Theme.font(11.5)).foregroundStyle(Theme.muted)
            }
          }
        }
        .padding(11)
        .background(.white, in: RoundedRectangle(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).stroke(Theme.line, lineWidth: 1))

        // Plane 3: 简报 (brief)
        VStack(alignment: .leading, spacing: 7) {
          Button {
            briefExpanded.toggle()
          } label: {
            HStack(spacing: 6) {
              Text("简报").font(Theme.font(12, .bold)).foregroundStyle(Theme.ink)
              Text(verbatim: "\(briefCount)")
                .font(Theme.font(11, .bold)).foregroundStyle(Theme.green)
                .padding(.horizontal, 6).padding(.vertical, 1)
                .background(Color(rgb: 0xe8f3ec), in: Capsule())
              Spacer()
              Text(briefExpanded ? "收起 ▾" : "展开 ▸").font(Theme.font(11)).foregroundStyle(Theme.muted)
            }.contentShape(Rectangle())
          }
          if briefExpanded {
            if let digest = desk.latestDigest, let summary = digest.text?.components(separatedBy: "\n").first, !summary.isEmpty {
              Text(verbatim: summary)
                .font(Theme.font(11.5)).foregroundStyle(Theme.agent)
                .padding(8).frame(maxWidth: .infinity, alignment: .leading)
                .background(Theme.purple, in: RoundedRectangle(cornerRadius: 9))
            }
            if !desk.proposals.isEmpty {
              VStack(alignment: .leading, spacing: 6) {
                Text(verbatim: "智能策略建议（\(desk.proposals.count)）")
                  .font(Theme.font(11, .bold)).foregroundStyle(Theme.agent)
                ForEach(desk.proposals) { p in
                  VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 5) {
                      Badge(text: p.kind.displayTitle, foreground: Theme.agent, background: Theme.purple)
                      Text(verbatim: p.title).font(Theme.font(11.5, .semibold)).lineLimit(1)
                    }
                    if !p.summary.isEmpty {
                      Text(verbatim: p.summary).font(Theme.font(11)).foregroundStyle(Theme.muted).lineLimit(2)
                    }
                    HStack(spacing: 6) {
                      Button("确认") {
                        Task { _ = await desk.actOnProposal(id: p.id, action: "confirm") }
                      }
                      .font(Theme.font(10.5, .semibold)).foregroundStyle(.white)
                      .padding(.horizontal, 8).frame(height: 21)
                      .background(Theme.ink, in: Capsule())
                      Button("忽略") {
                        Task { _ = await desk.actOnProposal(id: p.id, action: "dismiss") }
                      }
                      .font(Theme.font(10.5, .medium)).foregroundStyle(Theme.muted)
                      .padding(.horizontal, 8).frame(height: 21)
                      .background(Color(rgb: 0xf2f2f5), in: Capsule())
                    }
                  }
                  .padding(8)
                  .background(Color(rgb: 0xf9f7fe), in: RoundedRectangle(cornerRadius: 9))
                }
              }
            }
            ForEach(apiBriefs) { item in
              VStack(alignment: .leading, spacing: 4) {
                Text(verbatim: item.title).font(Theme.font(12, .semibold)).lineLimit(1)
                if !item.reason.isEmpty {
                  Text(verbatim: item.reason).font(Theme.font(11)).foregroundStyle(Theme.muted).lineLimit(2)
                }
                if item.kind == "candidate" {
                  HStack(spacing: 6) {
                    Button("升级待办") {
                      Task { _ = await desk.sendFunnelFeedback(candidateId: item.id, action: "promote") }
                    }
                    .font(Theme.font(10.5, .semibold)).foregroundStyle(Theme.agent)
                    Button("忽略") {
                      Task { _ = await desk.sendFunnelFeedback(candidateId: item.id, action: "dismiss") }
                    }
                    .font(Theme.font(10.5, .medium)).foregroundStyle(Theme.muted)
                    Button("静音来源") {
                      Task { _ = await desk.sendFunnelFeedback(candidateId: item.id, action: "mute_stream") }
                    }
                    .font(Theme.font(10.5, .medium)).foregroundStyle(Theme.muted)
                  }
                }
              }
              .padding(.horizontal, 8).padding(.vertical, 5)
            }
            ForEach(done) { ep in compactQueueRow(ep) }
            if apiBriefs.isEmpty && done.isEmpty {
              Text("暂无其他简报摘要").font(Theme.font(11.5)).foregroundStyle(Theme.muted)
            }
          }
        }
        .padding(11)
        .background(.white, in: RoundedRectangle(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).stroke(Theme.line, lineWidth: 1))

        // Bottom Single Collapsed Noise Line
        VStack(alignment: .leading, spacing: 8) {
          Button {
            desk.shieldOpen.toggle()
          } label: {
            HStack(spacing: 6) {
              Circle().fill(Theme.green).frame(width: 7, height: 7)
              Text(verbatim: "已替你挡下 \(suppressedTotal) 条").font(Theme.font(12, .semibold))
              Spacer()
              Text(desk.shieldOpen ? "收起 ▾" : "查看 ▸").font(Theme.font(11.5)).foregroundStyle(Theme.muted)
            }.contentShape(Rectangle())
          }
          if desk.shieldOpen {
            Divider()
            if !desk.quickMutes.isEmpty {
              Text("已静音规则（可一键撤销）").font(Theme.font(11, .semibold)).foregroundStyle(Theme.muted)
              DeskFlowLayout(spacing: 5, lineSpacing: 5) {
                ForEach(desk.quickMutes) { mute in
                  HStack(spacing: 5) {
                    Text(verbatim: mute.label).font(Theme.font(11)).lineLimit(1)
                    Button("撤销") { Task { await desk.undoQuickMute(id: mute.id) } }
                      .font(Theme.font(10.5, .semibold)).foregroundStyle(Theme.agent)
                  }
                  .padding(.horizontal, 8).padding(.vertical, 4)
                  .background(Color(rgb: 0xf4f4f4), in: Capsule())
                }
              }
            } else {
              Text("低优群广播、噪音提醒与规则忽略项已自动折入本统计，不再打扰你的待办队列。")
                .font(Theme.font(11.5)).foregroundStyle(Theme.muted)
            }
          }
        }
        .padding(11)
        .background(.white, in: RoundedRectangle(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).stroke(Theme.line, lineWidth: 1))

        // Subtle Rule Proposal
        if showTip, let mergedEp {
          VStack(alignment: .leading, spacing: 6) {
            HStack {
              Text("规则提案 · 真实干跑").font(Theme.font(12, .semibold)).foregroundStyle(Theme.agent)
              Spacer()
              Button("忽略") { desk.ruleTipDismissed = true }
                .font(Theme.font(11.5)).foregroundStyle(Theme.muted)
            }
            Text(verbatim: "\(mergedEp.person) 有 \(mergedEp.mergedCount) 条同类聊天核对，是否用 Core 预览 7 天忽略规则干跑？")
              .font(Theme.font(12)).foregroundStyle(Theme.muted).fixedSize(horizontal: false, vertical: true)
            Button {
              drawer = .ruleEditor(itemId: mergedEp.primary.id)
            } label: {
              Text("预览 7 天干跑").font(Theme.font(11.5, .semibold)).foregroundStyle(Theme.agent)
                .padding(.horizontal, 10).frame(height: 24)
                .background(Theme.purple, in: Capsule())
            }
          }
          .padding(11)
          .overlay(RoundedRectangle(cornerRadius: 16).stroke(Color(rgb: 0xccc8d8), style: StrokeStyle(lineWidth: 1, dash: [4, 3])))
        }

        // Rules manager & overlay reset footer
        HStack {
          Text("Core 忽略规则").font(Theme.font(12)).foregroundStyle(Theme.muted)
          Spacer()
          Button { drawer = .rulesManager } label: { Text(verbatim: "\(desk.rules.count) 条 · 管理") }
            .font(Theme.font(12, .semibold)).foregroundStyle(Theme.agent)
          Text("·").foregroundStyle(Theme.muted)
          Button("重置叠加") { desk.resetOverlays() }
            .font(Theme.font(11.5)).foregroundStyle(Theme.muted)
            .help("重置本地模拟叠加态（不影响 Core 真实数据）")
        }.padding(.horizontal, 4).padding(.top, 2)
      }.padding(12)
    }.background(Color(rgb: 0xfbfafa))
  }

  private func smartQueueCard(ep: DeskEpisode, rank: Int, allPending: [DeskEpisode]) -> some View {
    let active = ep.id == desk.selectedId
    let intel = DeskProjection.intel(for: ep, allPending: allPending, mode: desk.sortMode, frozen: desk.frozen)
    let toneColors: (Color, Color) = {
      switch intel.tone {
      case .purple: return (Theme.agent, Theme.purple)
      case .green: return (Theme.green, Color(rgb: 0xe8f3ec))
      case .warn: return (Color(rgb: 0x9a5b13), Color(rgb: 0xfef6e7))
      case .neutral: return (Theme.muted, Color(rgb: 0xf4f4f4))
      }
    }()

    return VStack(alignment: .leading, spacing: 7) {
      HStack(spacing: 6) {
        Text(verbatim: String(format: "%02d", rank))
          .font(.system(size: 11.5, weight: .bold, design: .monospaced)).foregroundStyle(Theme.muted)
        Text(verbatim: intel.signal)
          .font(Theme.font(11.5, .semibold)).foregroundStyle(toneColors.0)
          .padding(.horizontal, 8).padding(.vertical, 2)
          .background(toneColors.1, in: Capsule()).lineLimit(1)
        Spacer(minLength: 4)
        Text(verbatim: ep.person).font(Theme.font(11.5)).foregroundStyle(Theme.muted).lineLimit(1)
      }
      Text(verbatim: ep.title).font(Theme.font(14, .bold)).lineLimit(2)
      Text(verbatim: intel.why).font(Theme.font(12)).foregroundStyle(Theme.muted).fixedSize(horizontal: false, vertical: true)
      if ep.job?.status == .running {
        ProgressView().controlSize(.small).frame(maxWidth: .infinity, alignment: .leading)
      }
      HStack {
        Button {
          handleQuickAction(intel.quickAction, episode: ep)
        } label: {
          HStack(spacing: 5) {
            if case .dispatch(let w) = intel.quickAction {
              DeskAssetAvatar(assetName: w.assetName, label: w.name, color: Theme.agent, size: 15)
            }
            Text(verbatim: intel.quickLabel).font(Theme.font(11.5, .semibold))
          }
          .padding(.horizontal, 10).frame(height: 25)
          .foregroundStyle(intel.quickAction == .approve ? (desk.frozen ? Theme.muted : .white) : (isDispatch(intel.quickAction) ? Theme.agent : Theme.ink))
          .background(intel.quickAction == .approve ? (desk.frozen ? Color(rgb: 0xf0f0f2) : Theme.ink) : .white, in: Capsule())
          .overlay(Capsule().stroke(intel.quickAction == .approve ? .clear : (isDispatch(intel.quickAction) ? Theme.agent.opacity(0.32) : Theme.line), lineWidth: 1))
        }.disabled(intel.quickAction == .approve && desk.frozen)
        Spacer()
        Text(verbatim: "\(ep.ageHours)h").font(.system(size: 11.5, design: .monospaced)).foregroundStyle(Theme.muted)
      }
    }
    .padding(12)
    .background(active ? Color(rgb: 0xfdece8) : .white, in: RoundedRectangle(cornerRadius: 16))
    .overlay(RoundedRectangle(cornerRadius: 16).stroke(active ? Theme.agent : Theme.line, lineWidth: active ? 1.3 : 1))
    .shadow(color: active ? Theme.agent.opacity(0.08) : .clear, radius: 8, y: 2)
    .contentShape(RoundedRectangle(cornerRadius: 16))
    .onTapGesture { desk.selectedId = ep.id }
    .onDrag {
      NSItemProvider(object: "\(SuperAgentStore.dragEpisodePrefix)\(ep.id)" as NSString)
    }
  }

  private func isDispatch(_ a: DeskCardIntel.QuickAction) -> Bool {
    if case .dispatch = a { return true }
    return false
  }

  private func handleQuickAction(_ action: DeskCardIntel.QuickAction, episode: DeskEpisode) {
    switch action {
    case .dispatch(let w):
      desk.selectedId = episode.id
      desk.dispatch(worker: w, episodeId: episode.id, episodeTitle: episode.title)
    case .openWorker(let w):
      onOpenWorker?(w)
    case .approve:
      desk.selectedId = episode.id
      desk.startApproveBuffer(for: episode)
    case .watchPrerequisite(let fromId):
      desk.addWatch(from: fromId, to: episode.id, kind: .watch)
    }
  }

  private func deskWaitingCardRow(_ card: DeskApiCard) -> some View {
    let matchedEp = desk.episodes.first {
      $0.primary.id == card.id
        || $0.members.contains(where: { $0.id == card.id })
        || (card.entityKey != nil && $0.primary.entityKey == card.entityKey)
    }
    let active = matchedEp != nil && matchedEp?.id == desk.selectedId
    let isUnverified = card.isAnsweredUnverified

    return Button {
      if let matchedEp { desk.selectedId = matchedEp.id }
    } label: {
      VStack(alignment: .leading, spacing: 4) {
        HStack(spacing: 6) {
          Text(verbatim: card.title).font(Theme.font(12, .semibold)).lineLimit(1)
          Spacer(minLength: 4)
          Text(verbatim: isUnverified ? "图片/截图回复·待核验" : "等对方")
            .font(Theme.font(10.5, .semibold))
            .foregroundStyle(isUnverified ? Color(rgb: 0x9a5b13) : Theme.muted)
            .padding(.horizontal, 7).padding(.vertical, 2)
            .background(isUnverified ? Color(rgb: 0xfef6e7) : Color(rgb: 0xf4f4f4), in: Capsule())
        }
        if let reason = card.reason, !reason.isEmpty {
          Text(verbatim: reason).font(Theme.font(11)).foregroundStyle(Theme.muted).lineLimit(1)
        } else if let ref = card.unverifiedReplyRef, !ref.isEmpty {
          Text(verbatim: "回图引用：\(ref)").font(.system(size: 10.5, design: .monospaced)).foregroundStyle(Color(rgb: 0x9a5b13)).lineLimit(1)
        }
      }
      .padding(.horizontal, 8).padding(.vertical, 6)
      .background(active ? Color(rgb: 0xfdece8) : (isUnverified ? Color(rgb: 0xfffcf5) : Color.clear), in: RoundedRectangle(cornerRadius: 10))
      .overlay(RoundedRectangle(cornerRadius: 10).stroke(active ? Theme.agent : (isUnverified ? Color(rgb: 0xe8c68e) : .clear), lineWidth: 1))
      .contentShape(Rectangle())
    }
  }

  private func compactQueueRow(_ ep: DeskEpisode) -> some View {
    let active = ep.id == desk.selectedId
    return Button {
      desk.selectedId = ep.id
    } label: {
      HStack(spacing: 8) {
        VStack(alignment: .leading, spacing: 2) {
          Text(verbatim: ep.title).font(Theme.font(12, .semibold)).lineLimit(1)
          Text(verbatim: ep.tag).font(Theme.font(11)).foregroundStyle(Theme.muted).lineLimit(1)
        }
        Spacer(minLength: 4)
        Text(verbatim: ep.isAnsweredUnverified ? "图片回复·待核验" : ep.stageLabel)
          .font(Theme.font(10.5, .semibold))
          .foregroundStyle(ep.isAnsweredUnverified ? Color(rgb: 0x9a5b13) : (ep.status == .done ? Theme.green : Theme.muted))
          .padding(.horizontal, 7).padding(.vertical, 2)
          .background(ep.isAnsweredUnverified ? Color(rgb: 0xfef6e7) : (ep.status == .done ? Color(rgb: 0xe8f3ec) : Color(rgb: 0xf4f4f4)), in: Capsule())
      }
      .padding(.horizontal, 8).padding(.vertical, 6)
      .background(active ? Color(rgb: 0xfdece8) : Color.clear, in: RoundedRectangle(cornerRadius: 10))
      .overlay(RoundedRectangle(cornerRadius: 10).stroke(active ? Theme.agent : .clear, lineWidth: 1))
      .contentShape(Rectangle())
    }
  }

  private func neutralPill(_ text: String) -> some View {
    Text(verbatim: text).font(Theme.font(11.5)).foregroundStyle(Theme.muted)
      .padding(.horizontal, 8).padding(.vertical, 2)
      .background(Color(rgb: 0xf4f4f4), in: Capsule())
  }

  // MARK: - Unified Right Detail Workspace
  @ViewBuilder private var detailPane: some View {
    if let ep = desk.selectedEpisode {
      ScrollView {
        VStack(alignment: .leading, spacing: 18) {
          // Title & ownership
          VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
              Text(verbatim: ep.stageLabel)
                .font(Theme.font(12, .semibold))
                .foregroundStyle(ep.status == .pending ? Theme.agent : ep.status == .done ? Theme.green : Theme.muted)
                .padding(.horizontal, 10).padding(.vertical, 3)
                .background(ep.status == .pending ? Theme.purple : ep.status == .done ? Color(rgb: 0xe8f3ec) : Color(rgb: 0xf4f4f4), in: Capsule())
              Text(verbatim: ep.ownerLabel).font(Theme.font(12)).foregroundStyle(Theme.muted)
              ForEach(ep.subBadges, id: \.self) { b in neutralPill(b) }
              if ep.isManualMerge {
                Button("拆分合并") { desk.unmerge(ep.id) }
                  .font(Theme.font(12)).foregroundStyle(Theme.muted)
              }
              Spacer()
              Button("在空间画布中定位 →") { desk.jumpToCanvas(episodeId: ep.id) }
                .font(Theme.font(12, .semibold)).foregroundStyle(Theme.agent)
            }
            Text(verbatim: ep.title).font(Theme.font(22, .bold)).tracking(-0.3)
          }

          // Perception invalidation banner
          if let stale = ep.staleReason {
            HStack(spacing: 12) {
              Text(verbatim: "感知联动保护 · \(stale)")
                .font(Theme.font(12, .medium)).foregroundStyle(Color(rgb: 0x9a5b13))
                .fixedSize(horizontal: false, vertical: true)
              Spacer()
              let w = ep.suggestedWorker ?? .claude
              Button("用新消息重跑 \(w.name)") {
                desk.dispatch(worker: w, episodeId: ep.id, episodeTitle: ep.title)
              }
              .font(Theme.font(12, .semibold)).foregroundStyle(.white)
              .padding(.horizontal, 12).frame(height: 28)
              .background(Color(rgb: 0x9a5b13), in: Capsule())
            }
            .padding(14)
            .background(Color(rgb: 0xfef6e7), in: RoundedRectangle(cornerRadius: 16))
            .overlay(RoundedRectangle(cornerRadius: 16).stroke(Color(rgb: 0x9a5b13).opacity(0.28), lineWidth: 1))
          }

          // Living Wiki Summary
          VStack(alignment: .leading, spacing: 9) {
            HStack {
              Text(L10n.text("背景与要点", "Context & Summary")).font(Theme.font(12, .bold))
              Spacer()
              Text(L10n.text("已关联原始消息与系统记录", "Linked to original messages & repo state")).font(Theme.font(11.5)).foregroundStyle(Theme.muted)
            }
            ForEach(Array(ep.wiki.enumerated()), id: \.element.id) { idx, line in
              DeskFlowLayout(spacing: 6, lineSpacing: 4) {
                Text(verbatim: line.text).font(Theme.font(13.5)).fixedSize(horizontal: false, vertical: true)
                if let item = line.item, let entry = line.entry, let obs = line.observationRef {
                  Button("[\(idx + 1)] \(line.refLabel)") {
                    drawer = .observation(item: item, entry: entry, ref: obs)
                  }.modifier(DeskRefButtonStyle())
                } else if let item = line.item, let msg = line.messageRef {
                  Button("[\(idx + 1)] \(line.refLabel)") {
                    drawer = .message(item: item, ref: msg)
                  }.modifier(DeskRefButtonStyle())
                } else {
                  Text(verbatim: "[\(idx + 1)] \(line.refLabel)").modifier(DeskRefButtonStyle())
                }
              }
            }
          }
          .padding(16)
          .background(Color(rgb: 0xf5f5f7), in: RoundedRectangle(cornerRadius: 16))
          .overlay(RoundedRectangle(cornerRadius: 16).stroke(Theme.line, lineWidth: 1))

          if ep.status == .pending {
            delegationCard(ep)
            if let segments = ep.draftSegments {
              ghostDraftCard(ep, segments: segments)
            }
          } else {
            settledStatusCard(ep)
          }

          // Progress & Handoff Timeline
          VStack(alignment: .leading, spacing: 11) {
            HStack {
              Text(verbatim: "进展与交接（\(ep.timeline.count)）").font(Theme.font(12, .bold))
              Spacer()
              Text("来源真实 Core obligation_history").font(Theme.font(11.5)).foregroundStyle(Theme.muted)
            }
            VStack(alignment: .leading, spacing: 14) {
              ForEach(ep.timeline) { row in
                HStack(alignment: .top, spacing: 12) {
                  Circle().stroke(Theme.agent, lineWidth: 2).background(Circle().fill(.white))
                    .frame(width: 9, height: 9).padding(.top, 4)
                  VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 7) {
                      Text(verbatim: DeskProjection.shortTime(row.at))
                        .font(.system(size: 11.5, design: .monospaced)).foregroundStyle(Theme.muted)
                      Text(verbatim: row.actor).font(Theme.font(12, .semibold))
                      neutralPill(row.kind)
                      if let item = row.item, let entry = row.entry, let obs = row.observationRef {
                        Button("查看业务查证") { drawer = .observation(item: item, entry: entry, ref: obs) }
                          .font(Theme.font(12, .semibold)).foregroundStyle(Theme.agent)
                      }
                      if let item = row.item, let msg = row.messageRef {
                        Button("查看原对话") { drawer = .message(item: item, ref: msg) }
                          .font(Theme.font(12, .semibold)).foregroundStyle(Theme.agent)
                      }
                    }
                    Text(verbatim: row.text).font(Theme.font(13.5)).textSelection(.enabled)
                      .fixedSize(horizontal: false, vertical: true)
                  }
                }
              }
            }
            .padding(.leading, 4)
            .overlay(alignment: .leading) {
              Rectangle().fill(Theme.line).frame(width: 2).padding(.leading, 7.5).padding(.vertical, 6)
            }
          }
        }
        .frame(maxWidth: 740, alignment: .leading)
        .padding(.horizontal, 26).padding(.vertical, 22)
        .frame(maxWidth: .infinity, alignment: .center)
      }
    } else if desk.loading {
      ProgressView("正在读取本机 Core…").controlSize(.small)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    } else {
      Text(L10n.text("暂无选中事项", "No task selected")).font(Theme.font(14)).foregroundStyle(Theme.muted)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
  }

  private func delegationCard(_ ep: DeskEpisode) -> some View {
    VStack(alignment: .leading, spacing: 11) {
      HStack {
        Text(L10n.text("① 交给助手准备", "① Delegate & Pre-check")).font(Theme.font(12, .bold))
        Spacer()
        Text(L10n.text("只读核查 · 结果自动更新回复草稿", "Read-only check · Results update reply draft")).font(Theme.font(11.5)).foregroundStyle(Theme.muted)
      }
      DeskFlowLayout(spacing: 8, lineSpacing: 8) {
        ForEach(DeskWorker.allCases) { worker in
          let rec = ep.suggestedWorker == worker
          Button {
            desk.dispatch(worker: worker, episodeId: ep.id, episodeTitle: ep.title)
          } label: {
            HStack(spacing: 6) {
              DeskAssetAvatar(assetName: worker.assetName, label: worker.name, color: Theme.agent, size: 18)
              Text(verbatim: "交给 \(worker.name)\(rec ? "（推荐）" : "")")
                .font(Theme.font(12, rec ? .semibold : .medium))
            }
            .foregroundStyle(rec ? Theme.agent : Theme.ink)
            .padding(.horizontal, 11).frame(height: 30)
            .background(rec ? Theme.purple : .white, in: Capsule())
            .overlay(Capsule().stroke(rec ? Theme.agent.opacity(0.32) : Theme.line, lineWidth: 1))
          }
        }
        if let ext = ep.externalLink {
          Button {
            drawer = .externalHint(title: ext.label, note: ext.note)
          } label: {
            Text(verbatim: ext.label).font(Theme.font(12, .semibold)).foregroundStyle(.white)
              .padding(.horizontal, 12).frame(height: 30)
              .background(Theme.ink, in: Capsule())
          }
        }
      }
      if let job = ep.job {
        VStack(alignment: .leading, spacing: 7) {
          HStack(spacing: 8) {
            DeskAssetAvatar(assetName: job.worker.assetName, label: job.worker.name, color: Theme.agent, size: 20)
            Text(verbatim: job.summary).font(Theme.font(12, .semibold)).fixedSize(horizontal: false, vertical: true)
            Spacer()
            if let onOpenWorker {
              Button("打开执行会话 →") { onOpenWorker(job.worker) }
                .font(Theme.font(12, .semibold)).foregroundStyle(Theme.agent)
            }
          }
          if job.status == .running {
            ProgressView().controlSize(.small)
          }
          ForEach(job.bullets, id: \.self) { b in
            Text(verbatim: "• \(b)").font(Theme.font(12)).foregroundStyle(Theme.muted)
              .fixedSize(horizontal: false, vertical: true)
          }
        }
        .padding(12)
        .background(job.status == .stale ? Color(rgb: 0xfef6e7) : Color(rgb: 0xfdece8), in: RoundedRectangle(cornerRadius: 13))
        .overlay(RoundedRectangle(cornerRadius: 13).stroke((job.status == .stale ? Color(rgb: 0x9a5b13) : Theme.agent).opacity(0.24), lineWidth: 1))
      } else {
        Text(L10n.text("点击上方按钮快速预检，或把左侧事项卡片拖到最左侧 CLI 运行槽中处理。", "Click an assistant above to pre-check, or drag a task card onto a left-rail CLI slot."))
          .font(Theme.font(12)).foregroundStyle(Theme.muted)
      }
      linkedSessionsStrip(ep)
    }
    .padding(16)
    .background(.white, in: RoundedRectangle(cornerRadius: 16))
    .overlay(RoundedRectangle(cornerRadius: 16).stroke(Theme.line, lineWidth: 1))
  }

  private func linkedSessionsStrip(_ ep: DeskEpisode) -> some View {
    let linked = superAgent.sessions(forEpisodeId: ep.id, episodeTitle: ep.title)
    let preferredRuntimeId: String = {
      let online = superAgent.runtimes.filter { !$0.hidden && $0.auth == .ok }
      if ep.systemOfRecord == "codebase-mr" {
        return online.first(where: { $0.id == "bj02:codex" || $0.preset == .codex })?.id ?? online.first?.id ?? "local:codex"
      }
      return online.first(where: { $0.preset == .claude })?.id ?? online.first?.id ?? "local:claude"
    }()

    return VStack(alignment: .leading, spacing: 7) {
      Rectangle()
        .fill(.clear)
        .frame(height: 1)
        .overlay(
          Rectangle()
            .stroke(Theme.line, style: StrokeStyle(lineWidth: 1, dash: [4, 3]))
        )
        .padding(.top, 2)

      HStack {
        Text(verbatim: "关联 Session（1:N · 共 \(linked.count) 个）")
          .font(Theme.font(11.5, .bold))
          .foregroundStyle(Theme.muted)
        Spacer()
        Button("+ 派到 CLI…") {
          superAgent.requestDispatch(runtimeId: preferredRuntimeId, episodeId: ep.id)
        }
        .font(Theme.font(11, .semibold))
        .foregroundStyle(Theme.agent)
      }

      if linked.isEmpty {
        Text(L10n.text("暂无关联的 CLI 会话。可点右上「+ 派到 CLI…」或将左侧事项卡拖入左轨运行槽。", "No linked CLI sessions yet. Click '+ Send to CLI…' or drag a task card onto the left rail."))
          .font(Theme.font(11.5))
          .foregroundStyle(Theme.muted)
      } else {
        ForEach(linked) { s in
          let rt = superAgent.runtimes.first(where: { $0.id == s.runtimeId })
          let isBlocked = s.status == .blocked || s.ptyNeedsOtp
          let isStale = s.turns.contains(where: \.stale)
          let dotColor: Color = isBlocked ? Color(rgb: 0xd4892a)
            : s.status == .working ? Theme.agent
            : s.status == .lost ? Color(rgb: 0x9b9ba2)
            : Theme.green

          HStack(spacing: 8) {
            Circle().fill(dotColor).frame(width: 6.5, height: 6.5)
            if let rt {
              CliSpriteIconView(preset: rt.preset, size: 15, reduceMotion: true, muted: s.status == .lost)
            }
            Text(verbatim: s.title).font(Theme.font(12, .semibold)).lineLimit(1)
            Text(verbatim: "\(s.runtimeId) · \(s.turns.count) Turn")
              .font(.system(size: 10.5, design: .monospaced))
              .foregroundStyle(Theme.muted)
              .lineLimit(1)
            if isStale {
              Text("Turn stale")
                .font(.system(size: 9.5, weight: .bold, design: .monospaced))
                .foregroundStyle(Color(rgb: 0xc0352b))
                .padding(.horizontal, 5).frame(height: 16)
                .background(Color(rgb: 0xfdeeed), in: RoundedRectangle(cornerRadius: 4))
            }
            Spacer(minLength: 4)
            Button(isBlocked ? "去审批 →" : "查看 →") {
              superAgent.openSession(s.id)
            }
            .font(Theme.font(11, .semibold))
            .foregroundStyle(isBlocked ? Color(rgb: 0x9a5b13) : Theme.agent)
            .padding(.horizontal, 9).frame(height: 23)
            .background(isBlocked ? Color(rgb: 0xfef6e7) : Theme.purple, in: Capsule())
          }
          .padding(.horizontal, 10).padding(.vertical, 8)
          .background(isBlocked ? Color(rgb: 0xfef9ef) : Color(rgb: 0xfafafb), in: RoundedRectangle(cornerRadius: 11))
          .overlay(RoundedRectangle(cornerRadius: 11).stroke(isBlocked ? Color(rgb: 0xe8c68e) : Theme.line, lineWidth: 1))
        }
      }
    }
  }

  private func ghostDraftCard(_ ep: DeskEpisode, segments: [DeskDraftSegment]) -> some View {
    let citations = segments.compactMap(\.citation)
    let activeCite = citations.first(where: { $0.id == activeCiteId })
    let canSend = !desk.frozen && ep.staleReason == nil

    return VStack(alignment: .leading, spacing: 11) {
      // Single-line crisp header
      HStack(spacing: 8) {
        Text(L10n.text("② 回复草稿", "② Reply Draft")).font(Theme.font(12, .bold)).fixedSize()
        Text(verbatim: ep.targetLabel).font(Theme.font(12)).foregroundStyle(Theme.muted).lineLimit(1)
        Spacer(minLength: 6)
        Text(L10n.text("点击虚线查看原文来源或调整约定", "Click underlined text to view source")).font(Theme.font(11.5)).foregroundStyle(Theme.muted).fixedSize()
      }

      if editingCustom {
        TextEditor(text: $customDraftBuffer)
          .font(Theme.font(14))
          .frame(minHeight: 72, maxHeight: 110)
          .padding(10)
          .background(.white, in: RoundedRectangle(cornerRadius: 16))
          .overlay(RoundedRectangle(cornerRadius: 16).stroke(Theme.ink, lineWidth: 1.15))
          .onChange(of: customDraftBuffer) { val in
            desk.setCustomDraft(val, for: ep.id, feedback: ep.feedback)
          }
      } else {
        VStack(alignment: .leading, spacing: 9) {
          styledDraftText(segments)
            .font(Theme.font(14)).lineSpacing(4)
            .fixedSize(horizontal: false, vertical: true)
            .opacity(ep.staleReason == nil ? 1 : 0.5)
          if !citations.isEmpty {
            DeskFlowLayout(spacing: 6, lineSpacing: 5) {
              ForEach(citations) { cite in
                let isSel = activeCiteId == cite.id
                Button {
                  activeCiteId = isSel ? nil : cite.id
                } label: {
                  HStack(spacing: 4) {
                    Image(systemName: cite.knowledge != nil ? "doc.text" : "checkmark.seal")
                      .font(.system(size: 10))
                    Text(verbatim: "\(cite.kind) · \(cite.label)").font(Theme.font(11.5, .medium))
                  }
                  .foregroundStyle(Theme.agent)
                  .padding(.horizontal, 8).padding(.vertical, 3)
                  .background(Theme.agent.opacity(isSel ? 0.2 : 0.09), in: RoundedRectangle(cornerRadius: 6))
                  .overlay(RoundedRectangle(cornerRadius: 6).stroke(Theme.agent, style: StrokeStyle(lineWidth: 1, dash: [3, 2])))
                }
              }
              Button("手工编辑") {
                customDraftBuffer = ep.plainDraftText
                editingCustom = true
                desk.setCustomDraft(customDraftBuffer, for: ep.id)
              }.font(Theme.font(11.5)).foregroundStyle(Theme.muted).padding(.horizontal, 6)
            }
          }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(.white, in: RoundedRectangle(cornerRadius: 18))
        .overlay(RoundedRectangle(cornerRadius: 18).stroke(Theme.ink, lineWidth: 1.15))
      }

      if let cite = activeCite {
        HStack(spacing: 10) {
          VStack(alignment: .leading, spacing: 2) {
            Text(verbatim: "\(cite.kind) · \(cite.label)").font(Theme.font(12, .semibold))
            Text(verbatim: cite.detail).font(Theme.font(12)).foregroundStyle(Theme.muted)
              .fixedSize(horizontal: false, vertical: true)
          }
          Spacer()
          if let kw = cite.knowledge, kw.canEdit {
            let nextH = Int(kw.hours) == 48 ? 72 : 48
            Button("真实修订为 \(nextH) 小时") {
              activeCiteId = nil
              Task { await desk.reviseKnowledge(kw, hours: nextH, episodeId: ep.id) }
            }
            .font(Theme.font(12, .semibold)).foregroundStyle(.white)
            .padding(.horizontal, 12).frame(height: 28)
            .background(Theme.agent, in: Capsule())
          }
          if let item = cite.obligationItem, let entry = cite.historyEntry, let obs = cite.observationRef {
            Button("查看业务查证") { drawer = .observation(item: item, entry: entry, ref: obs) }
              .font(Theme.font(12, .medium)).padding(.horizontal, 10).frame(height: 28)
              .background(.white, in: Capsule()).overlay(Capsule().stroke(Theme.line, lineWidth: 1))
          }
          if let item = cite.obligationItem, let msg = cite.messageRef {
            Button("定位原消息") { drawer = .message(item: item, ref: msg) }
              .font(Theme.font(12, .medium)).padding(.horizontal, 10).frame(height: 28)
              .background(.white, in: Capsule()).overlay(Capsule().stroke(Theme.line, lineWidth: 1))
          }
        }
        .padding(11)
        .background(Color(rgb: 0xfdece8), in: RoundedRectangle(cornerRadius: 12))
      }

      if let fb = ep.feedback {
        Text(verbatim: fb).font(Theme.font(12, .semibold)).foregroundStyle(Theme.green)
      }

      // Inline rewrite strip (backed by Core POST /api/chief/ask + /api/learnings)
      HStack(spacing: 7) {
        TextField(L10n.text("输入修改意见，如「语气更温和」", "Ask AI to refine draft, e.g. 'Friendlier tone'…"), text: $inlinePrompt)
          .textFieldStyle(.plain).font(Theme.font(12))
          .padding(.horizontal, 12).frame(height: 30)
          .overlay(Capsule().stroke(Theme.line, lineWidth: 1))
          .onSubmit {
            let cmd = inlinePrompt.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !cmd.isEmpty else { return }
            inlinePrompt = ""
            Task { await desk.rewriteDraftViaChief(episode: ep, instruction: cmd) }
          }
        Button(L10n.text("语气更温和", "Friendlier")) {
          Task { await desk.rewriteDraftViaChief(episode: ep, instruction: "语气更温和，保持事实准确") }
        }.modifier(DeskPillStyle())
        Button(L10n.text("精简成一句", "One-liner")) {
          Task { await desk.rewriteDraftViaChief(episode: ep, instruction: "压缩成一句话结论") }
        }.modifier(DeskPillStyle())
        if editingCustom {
          Button(L10n.text("恢复原草稿", "Restore draft")) {
            desk.setCustomDraft(nil, for: ep.id)
          }.modifier(DeskPillStyle())
        }
      }

      Divider()

      // Primary decision actions
      HStack(spacing: 8) {
        Button {
          desk.startApproveBuffer(for: ep)
        } label: {
          Text(ep.staleReason != nil ? L10n.text("有新消息 · 请先重新生成", "Context updated · Re-run first") : L10n.text("确认发送 ⌘↵", "Confirm & Send ⌘↵"))
            .font(Theme.font(12, .semibold))
            .foregroundStyle(canSend ? .white : Theme.muted)
            .padding(.horizontal, 15).frame(height: 32)
            .background(canSend ? Theme.ink : Color(rgb: 0xf0f0f2), in: Capsule())
        }
        .disabled(!canSend)
        .keyboardShortcut(.return, modifiers: .command)

        Menu {
          Button("1 小时后提醒（Core）") { Task { await desk.applyCoreSnooze(ep, choice: .hour, label: "推迟 1 小时") } }
          Button("明早 09:30（Core）") { Task { await desk.applyCoreSnooze(ep, choice: .tomorrow, label: "推迟至明早 09:30") } }
          Button("等这件事办结（Core）") { Task { await desk.applyCoreSnooze(ep, choice: .completion, label: "等办结再唤醒") } }
          ForEach(ep.primary.offeredReplies) { target in
            Button("等回复：\(target.label)") {
              Task { await desk.applyCoreSnooze(ep, choice: .reply(target.token), label: "等\(target.label)回复") }
            }
          }
          Divider()
          Button("收进今晚晚报") { Task { await desk.deferToEvening(ep) } }
        } label: {
          HStack(spacing: 4) {
            Text("推迟（写 Core）")
            Image(systemName: "chevron.down").font(.system(size: 9))
          }
          .font(Theme.font(12, .medium)).foregroundStyle(Theme.ink)
          .padding(.horizontal, 12).frame(height: 32)
          .background(Color(rgb: 0xf4f4f4), in: Capsule())
        }.menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()

        Button(L10n.text("以后这类少提醒…", "Mute similar…")) {
          drawer = .ruleEditor(itemId: ep.primary.id)
        }
        .font(Theme.font(12, .medium)).foregroundStyle(Theme.muted)
        .padding(.horizontal, 12).frame(height: 32)
        .background(Color(rgb: 0xf4f4f4), in: Capsule())

        Spacer()
        Text(L10n.text("5 秒内可撤回", "5s undo")).font(Theme.font(11.5)).foregroundStyle(Theme.muted)
      }
    }
    .padding(16)
    .background(.white, in: RoundedRectangle(cornerRadius: 16))
    .overlay(RoundedRectangle(cornerRadius: 16).stroke(Theme.line, lineWidth: 1))
    .shadow(color: .black.opacity(0.035), radius: 10, y: 2)
  }

  private func styledDraftText(_ segments: [DeskDraftSegment]) -> Text {
    segments.reduce(Text("")) { acc, seg in
      if seg.citation != nil {
        return acc + Text(verbatim: seg.text).foregroundColor(Theme.agent).underline(true, pattern: .dash, color: Theme.agent)
      }
      return acc + Text(verbatim: seg.text)
    }
  }

  private func settledStatusCard(_ ep: DeskEpisode) -> some View {
    let summary: String
    if ep.isAnsweredUnverified {
      summary = "对方已发图片/截图回复（answered_unverified），尚未核验完成，不会自动标为已完结\(ep.unverifiedReplyRef.map { " · \($0)" } ?? "")。"
    } else if let blocker = ep.blockedBy {
      summary = "条件 Watch 生效中：等待「\(blocker.title)」完结后自动唤醒。"
    } else if let wal = ep.walReceipt {
      let modeTag = wal.provenanceBadge ?? "〔manual〕"
      summary = "\(modeTag) 已于 \(DeskProjection.shortTime(wal.recordedAt)) 登记 OutboundGate WAL（幂等键 \(wal.idempotencyKey.prefix(8))）。"
    } else if ep.coreBucket == .snoozed {
      summary = "已在 Core 真实推迟（\(ep.tag)）。"
    } else if ep.status == .done {
      summary = "已由记录系统实查确认完结并归入简报。"
    } else {
      summary = "Core 正在静默盯盘，到期前不打扰。"
    }
    let canUndo = DeskProjection.parseISO(ep.primary.undoUntil).map { $0 > Date() } ?? false

    return HStack(spacing: 10) {
      if let badge = ep.walReceipt?.provenanceBadge {
        Text(verbatim: badge)
          .font(.system(size: 10.5, weight: .bold, design: .monospaced))
          .foregroundStyle(Theme.agent)
          .padding(.horizontal, 7).padding(.vertical, 3)
          .background(Theme.purple, in: Capsule())
      }
      Text(verbatim: summary).font(Theme.font(12)).foregroundStyle(Theme.muted)
        .fixedSize(horizontal: false, vertical: true)
      Spacer()
      if canUndo {
        Button("撤销推迟（Core）") { Task { await desk.applyCoreAction(ep, choice: .undo) } }
          .font(Theme.font(12, .semibold)).foregroundStyle(Theme.agent)
          .padding(.horizontal, 11).frame(height: 28).background(Theme.purple, in: Capsule())
      }
      if ep.coreBucket == .snoozed {
        Button("立即恢复（Core）") { Task { await desk.applyCoreAction(ep, choice: .resume) } }
          .font(Theme.font(12, .semibold)).foregroundStyle(.white)
          .padding(.horizontal, 11).frame(height: 28).background(Theme.ink, in: Capsule())
      }
      if ep.blockedBy != nil {
        Button("解除前置 Watch") { desk.removeWatch(to: ep.id) }.modifier(DeskPillStyle())
      }
      if ep.walReceipt != nil {
        Button("撤回本地草稿记录") { desk.reopenWal(for: ep.id) }.modifier(DeskPillStyle())
      }
    }
    .padding(14)
    .overlay(RoundedRectangle(cornerRadius: 16).stroke(Theme.line, style: StrokeStyle(lineWidth: 1, dash: [4, 3])))
  }

  // MARK: - Slide-over Inspector Drawer (reusing tested SupaMecClient views!)
  private func inspectorDrawer(_ content: DeskDrawerContent) -> some View {
    let title: String = {
      switch content {
      case .observation: return "业务查证"
      case .message: return "消息原文"
      case .knowledge: return "知识详情"
      case .ruleEditor: return "新建忽略规则"
      case .rulesManager: return "本机 Core 忽略规则"
      case .ruleDetail: return "规则详情"
      case .externalHint: return "外部系统亲办"
      }
    }()

    return ScrollView {
      VStack(alignment: .leading, spacing: 14) {
        HStack {
          Text(title).font(Theme.font(15, .bold))
          Spacer()
          Button {
            if case .ruleDetail = content { drawer = .rulesManager }
            else { drawer = nil }
          } label: {
            Image(systemName: { if case .ruleDetail = content { return "chevron.backward" } else { return "xmark" } }())
              .font(.system(size: 13, weight: .semibold)).frame(width: 30, height: 30)
          }.keyboardShortcut(.cancelAction)
        }
        switch content {
        case .observation(let item, let entry, let ref):
          ObservationInspector(ref: ref, subject: .obligation(item, entry), api: desk.api, english: english) {
            drawer = nil
            await desk.refresh()
          }.id(ref)
        case .message(let item, let ref):
          LedgerMessageInspector(api: desk.api, item: item, ref: ref, english: english, row: sourceRow)
            .id(item.id + "/" + ref)
        case .knowledge(let ref):
          KnowledgeInspector(ref, api: desk.api, english: english).id(ref)
        case .ruleEditor(let itemId):
          IgnoreRuleEditor(api: desk.api, item: itemId, english: english, messageSize: 13.5) { _ in
            drawer = nil
            Task { await desk.refresh() }
          }.id(itemId)
        case .rulesManager:
          if desk.rules.isEmpty {
            Text(L10n.text("暂无已启用过滤规则。可在任意待办事项中点「以后这类少提醒…」创建。", "No active mute rules yet. Click 'Mute similar…' on any task to create one."))
              .font(Theme.font(12.5)).foregroundStyle(Theme.muted)
          } else {
            ForEach(desk.rules) { rule in
              Button {
                drawer = .ruleDetail(id: rule.id)
              } label: {
                HStack {
                  VStack(alignment: .leading, spacing: 3) {
                    Text(verbatim: rule.description).font(Theme.font(13, .semibold)).multilineTextAlignment(.leading)
                    Text(verbatim: (rule.status == "active" ? "生效中" : "已停用") + " · 已忽略 \(rule.effects) 项")
                      .font(Theme.font(11.5)).foregroundStyle(Theme.muted)
                  }
                  Spacer()
                  Image(systemName: "chevron.right").font(.system(size: 10)).foregroundStyle(Theme.muted)
                }
                .padding(11).background(.white, in: RoundedRectangle(cornerRadius: 12))
                .overlay(RoundedRectangle(cornerRadius: 12).stroke(Theme.line, lineWidth: 1))
              }
            }
          }
        case .ruleDetail(let id):
          RuleDetailView(api: desk.api, id: id, english: english, messageSize: 13.5) {
            Task {
              await desk.refresh()
              if !desk.rules.contains(where: { $0.id == id }) { drawer = .rulesManager }
            }
          }.id(id)
        case .externalHint(let heading, let note):
          Text(verbatim: heading).font(Theme.font(14, .semibold))
          Text(verbatim: note).font(Theme.font(13)).foregroundStyle(Theme.muted)
            .fixedSize(horizontal: false, vertical: true)
        }
      }.padding(18).frame(maxWidth: .infinity, alignment: .leading)
    }.frame(width: 340)
      .background { Color(rgb: 0xfbfbfc).shadow(color: Color(rgb: 0x1e1446).opacity(0.1), radius: 16, x: -5) }
      .overlay(alignment: .leading) { Rectangle().fill(Theme.line).frame(width: 1) }
  }
}

private struct DeskRefButtonStyle: ViewModifier {
  func body(content: Content) -> some View {
    content.font(.system(size: 11.5, design: .monospaced))
      .foregroundStyle(Theme.agent)
      .padding(.horizontal, 6).padding(.vertical, 2)
      .background(Theme.purple, in: RoundedRectangle(cornerRadius: 6))
  }
}

struct DeskPillStyle: ViewModifier {
  func body(content: Content) -> some View {
    content.font(Theme.font(12, .medium)).foregroundStyle(Theme.ink)
      .padding(.horizontal, 11).frame(height: 30)
      .background(Color(rgb: 0xf4f4f4), in: Capsule())
  }
}

struct DeskLanguageButton: View {
  @AppStorage("desktop.language") private var appLanguage: String = "system"
  var body: some View {
    Button {
      appLanguage = L10n.isEnglish ? "zh" : "en"
    } label: {
      Text(L10n.isEnglish ? "中文" : "EN")
        .font(.system(size: 11.5, weight: .bold, design: .monospaced))
        .foregroundStyle(Theme.ink)
        .padding(.horizontal, 10).frame(height: 30)
        .background(Color(rgb: 0xf4f4f4), in: Capsule())
    }
    .help(L10n.text("切换为英文 (Switch to English)", "切换为简体中文"))
  }
}

struct DeskStopButton: View {
  @ObservedObject var desk: DeskStore
  @AppStorage("desktop.language") private var appLanguage: String = "system"
  var body: some View {
    Button {
      desk.setFrozen(!desk.frozen)
    } label: {
      HStack(spacing: 5) {
        Circle().fill(desk.frozen ? .white : Color(rgb: 0xc0352b)).frame(width: 7, height: 7)
        Text(desk.frozen ? L10n.text("已暂停", "Paused") : L10n.text("暂停自动", "Pause")).font(Theme.font(12, .semibold))
      }
      .foregroundStyle(desk.frozen ? .white : Theme.ink)
      .padding(.horizontal, 12).frame(height: 30)
      .background(desk.frozen ? Color(rgb: 0xc0352b) : Color(rgb: 0xf4f4f4), in: Capsule())
    }.help(L10n.text("暂停全部待发送回复", "Pause all outbound replies"))
  }
}

struct DeskPrivacyButton: View {
  @ObservedObject var desk: DeskStore
  var body: some View {
    Button {
      desk.privacyMasked.toggle()
    } label: {
      Image(systemName: desk.privacyMasked ? "eye.slash" : "eye")
        .font(.system(size: 13, weight: .medium)).foregroundStyle(Theme.muted)
        .frame(width: 30, height: 30).background(Color(rgb: 0xf4f4f4), in: Circle())
    }.help("手动隐私遮罩（默认窗口失焦保留画面）")
  }
}

struct DeskFrozenBanner: View {
  @ObservedObject var desk: DeskStore
  var body: some View {
    HStack {
      Text(L10n.text("已暂停自动发送。5 秒倒计时队列已取消，仅保留只读核查、本地执行与改稿。", "Outbound sending paused. Countdown queues cancelled; read-only checks and draft editing remain active."))
        .font(Theme.font(12, .medium)).foregroundStyle(Color(rgb: 0xc0352b))
      Spacer()
      Button(L10n.text("恢复发送", "Resume")) { desk.setFrozen(false) }
        .font(Theme.font(12, .semibold)).foregroundStyle(Color(rgb: 0xc0352b))
        .padding(.horizontal, 11).frame(height: 24)
        .overlay(Capsule().stroke(Color(rgb: 0xc0352b), lineWidth: 1))
    }
    .padding(.horizontal, 18).padding(.vertical, 8)
    .background(Color(rgb: 0xfdeeed))
    .overlay(alignment: .bottom) { Rectangle().fill(Color(rgb: 0xc0352b).opacity(0.22)).frame(height: 1) }
  }
}

struct DeskRedLineApprovalBanner: View {
  @ObservedObject var desk: DeskStore
  let pending: DeskPendingRedLineApproval

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 8) {
        Image(systemName: "exclamationmark.shield.fill").foregroundStyle(Color(rgb: 0xc0352b))
        Text(verbatim: "触发外发红线（\(pending.redLines.map(\.code).joined(separator: "、"))）· 需本人二次确认")
          .font(Theme.font(12.5, .bold))
          .foregroundStyle(Color(rgb: 0xc0352b))
        Spacer()
        Button("取消") { desk.dismissPendingRedLineApproval() }
          .font(Theme.font(11.5, .medium)).foregroundStyle(Theme.muted)
          .padding(.horizontal, 10).frame(height: 24)
          .background(.white, in: Capsule())
        Button(L10n.text("确认并发送", "Confirm & Send")) {
          Task { await desk.confirmPendingRedLineApproval() }
        }
        .font(Theme.font(11.5, .semibold)).foregroundStyle(.white)
        .padding(.horizontal, 12).frame(height: 24)
        .background(Color(rgb: 0xc0352b), in: Capsule())
      }
      ForEach(pending.redLines, id: \.code) { hit in
        Text(verbatim: "• [\(hit.code)] \(hit.reason)")
          .font(Theme.font(11.5))
          .foregroundStyle(Color(rgb: 0x7f1d1d))
      }
    }
    .padding(.horizontal, 18).padding(.vertical, 10)
    .background(Color(rgb: 0xfef2f2))
    .overlay(alignment: .bottom) { Rectangle().fill(Color(rgb: 0xc0352b).opacity(0.22)).frame(height: 1) }
  }
}

struct DeskPrivacyOverlay: View {
  @ObservedObject var desk: DeskStore
  var body: some View {
    ZStack {
      Color.white.opacity(0.65)
      VStack(spacing: 12) {
        Text("隐私遮罩已开启").font(Theme.font(15, .bold))
        Text("窗口失焦时默认保留画面便于多屏对照。仅在锁屏、休眠或手动点击隐私按钮时遮罩。")
          .font(Theme.font(12.5)).foregroundStyle(Theme.muted).multilineTextAlignment(.center)
        Button("恢复显示") { desk.privacyMasked = false }
          .font(Theme.font(12.5, .semibold)).foregroundStyle(.white)
          .padding(.horizontal, 18).frame(height: 32)
          .background(Theme.ink, in: Capsule())
      }
      .padding(24).frame(maxWidth: 340)
      .background(.white, in: RoundedRectangle(cornerRadius: 18))
      .overlay(RoundedRectangle(cornerRadius: 18).stroke(Theme.line, lineWidth: 1))
      .shadow(color: .black.opacity(0.12), radius: 22, y: 8)
    }
  }
}

struct DeskUndoToast: View {
  let undo: DeskPendingUndo
  let progress: Double
  let onUndo: () -> Void
  var body: some View {
    let leftSec = max(1, Int(ceil(progress * undo.duration)))
    VStack(spacing: 8) {
      HStack(spacing: 12) {
        Text(verbatim: "\(undo.text)（\(leftSec)s）").font(Theme.font(12, .semibold))
        Spacer(minLength: 8)
        Button("撤回", action: onUndo)
          .font(Theme.font(12, .semibold)).foregroundStyle(.white)
          .padding(.horizontal, 12).frame(height: 26)
          .background(Theme.ink, in: Capsule())
      }
      GeometryReader { geo in
        ZStack(alignment: .leading) {
          Capsule().fill(Color.black.opacity(0.08))
          Capsule().fill(Theme.agent).frame(width: max(0, geo.size.width * progress))
        }
      }.frame(height: 4)
    }
    .padding(.horizontal, 15).padding(.vertical, 12)
    .frame(width: 340)
    .background(.white, in: RoundedRectangle(cornerRadius: 16))
    .overlay(RoundedRectangle(cornerRadius: 16).stroke(Theme.line, lineWidth: 1))
    .shadow(color: .black.opacity(0.14), radius: 20, y: 8)
  }
}
