import SwiftUI

public struct PersonalDeskConversation: View {
  private let inbox: CoreInbox
  @State private var showingLedger = false
  @ObservedObject var desk: DeskStore
  @ObservedObject var superAgent: SuperAgentStore
  @ObservedObject var harness: HarnessCockpitStore
  @ObservedObject var memory: DualBrainMemoryStore
  let messageSize: CGFloat
  let english: Bool
  let reduceMotion: Bool
  let sourceRow: ((SourceMessage, CGFloat) -> AnyView)?
  let onOpenWorker: ((DeskWorker) -> Void)?

  @State var activeCiteId: String?
  @State var drawer: DeskDrawerContent?
  @State var inlinePrompt = ""
  @State var customDraftBuffer = ""
  @State var editingCustom = false
  @State var activeDreamDiff: DreamBriefSummary? = nil
  @State var waitingExpanded = true
  @State var briefExpanded = false

  public init(
    inbox: CoreInbox,
    messageSize: CGFloat = 15,
    english: Bool = false,
    reduceMotion: Bool = false,
    sourceRow: ((SourceMessage, CGFloat) -> AnyView)? = nil,
    onOpenWorker: ((DeskWorker) -> Void)? = nil
  ) {
    self.inbox = inbox
    self.desk = inbox.desk
    let sa = inbox.superAgent
    self.superAgent = sa
    self.harness = sa.harness
    self.memory = sa.memory
    self.messageSize = messageSize
    self.english = english
    self.reduceMotion = reduceMotion
    self.sourceRow = sourceRow
    self.onOpenWorker = onOpenWorker
  }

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
          if showingLedger {
            PersonalLedgerConversation(inbox: inbox, messageSize: messageSize, english: english,
              reduceMotion: reduceMotion, sourceRow: sourceRow)
          } else if desk.subView == .queue {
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

  func syncDraftBuffer() {
    if let custom = desk.selectedEpisode?.customDraft {
      customDraftBuffer = custom
      editingCustom = true
    } else {
      customDraftBuffer = ""
      editingCustom = false
    }
  }

  private var header: some View {
    HStack(spacing: 8) {
      VStack(alignment: .leading, spacing: 3) {
        HStack(spacing: 8) {
          Text(L10n.text("待办", "Tasks")).font(Theme.font(18, .bold)).tracking(-0.3)
          HStack(spacing: 5) {
            Circle().fill(desk.verificationIncomplete ? Color(rgb: 0x9a5b13) : Theme.green).frame(width: 7, height: 7)
            ViewThatFits(in: .horizontal) {
              Text(desk.verificationIncomplete ? L10n.text("部分待同步", "Syncing") : L10n.text("状态已同步", "Synced")).fixedSize()
              Text(desk.verificationIncomplete ? L10n.text("待同步", "Syncing") : L10n.text("已同步", "Synced")).fixedSize()
            }.font(Theme.font(11.5, .semibold))
          }
          .foregroundStyle(desk.verificationIncomplete ? Color(rgb: 0x9a5b13) : Theme.green)
          .padding(.horizontal, 9).padding(.vertical, 3)
          .background(desk.verificationIncomplete ? Color(rgb: 0xfef6e7) : Color(rgb: 0xe8f3ec), in: Capsule())
        }
        let saved = desk.mergedSaved > 0 ? L10n.text(" · 自动合并省去 \(desk.mergedSaved) 条重复提醒", " · \(desk.mergedSaved) duplicate pings grouped") : ""
        let mecName = superAgent.memory.profile.assistantName
        Text(verbatim: L10n.text("共 \(desk.rawPendingCount) 条原始提醒\(saved) · 每日简报见左侧 \(mecName)", "\(desk.rawPendingCount) incoming items\(saved) · Daily Digest in \(mecName)"))
          .font(Theme.font(12)).foregroundStyle(Theme.muted).lineLimit(1)
      }
      Spacer(minLength: 8)

      Button("自进化与口径") {
        drawer = (drawer == .brainEvolution) ? nil : .brainEvolution
      }.modifier(DeskPillStyle())

      HStack(spacing: 2) {
        subSwitchButton(L10n.text("列表", "List"), active: !showingLedger && desk.subView == .queue) {
          showingLedger = false; desk.subView = .queue
        }
        subSwitchButton(L10n.text("关联看板", "Board"), active: !showingLedger && desk.subView == .canvas) {
          showingLedger = false; desk.subView = .canvas
        }
        subSwitchButton(english ? "Ledger" : "事项账本", active: showingLedger) {
          drawer = nil; showingLedger = true
        }
      }
      .padding(3)
      .background(Color(rgb: 0xf0edea), in: Capsule())
      .fixedSize(horizontal: true, vertical: false)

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
        .padding(.horizontal, 8).frame(height: 26)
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
        .overlay(RoundedRectangle(cornerRadius: 16).stroke(Theme.agent.opacity(0.20), lineWidth: 1))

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
          .background(Color(rgb: 0xfff8f2), in: RoundedRectangle(cornerRadius: 14))
          .overlay(RoundedRectangle(cornerRadius: 14).stroke(Theme.agent.opacity(0.22), lineWidth: 1))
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
                  if card.isAutoUndoCard {
                    Badge(text: autonomyLevelLabel("auto_undo"), foreground: Color(rgb: 0x9a5b13), background: Color(rgb: 0xfef6e7))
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
                if card.isAutoUndoCard, let key = card.effectiveIntentKey {
                  Task { await desk.reportOutboundVisible(idempotencyKey: key) }
                }
              }
            }
          }
        }

        if pending.isEmpty {
          VStack(spacing: 10) {
            SupaMecGifBannerView(name: "funnel-sieve", aspect: 640.0 / 230.0, reduceMotion: reduceMotion)
            Text("当前待你处理已全部清空")
              .font(Theme.font(12)).foregroundStyle(Theme.muted)
          }
          .frame(maxWidth: .infinity).padding(14)
          .background(.white, in: RoundedRectangle(cornerRadius: 16))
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
                  .background(Color(rgb: 0xfff8f2), in: RoundedRectangle(cornerRadius: 9))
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

}
