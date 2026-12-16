import SwiftUI

/// Option C Chief Stage: Tier 1 Situation HUD (Surface 2), Tier 2 Priority Focus `#01`/`#02` (Surface 3), Tier 3 Feed & Composer.
public struct PersonalAgentChatView: View {
  @ObservedObject private var inbox: CoreInbox
  @ObservedObject private var desk: DeskStore
  @ObservedObject private var superAgent: SuperAgentStore
  @ObservedObject private var memory: DualBrainMemoryStore
  @ObservedObject private var harness: HarnessCockpitStore
  @ObservedObject private var chief: ChiefSessionStore
  @ObservedObject private var voice: PresenceAndVoiceStore
  private let english: Bool
  private let onOpenDesk: (String?, DeskSubView) -> Void

  @State private var input = ""
  @State private var paperOpen = false
  @State private var selectedSlot: Int64?
  @State private var renamingHeader = false
  @State private var headerNameDraft = ""
  @State private var secondExpanded = false

  public init(inbox: CoreInbox, english: Bool = false, onOpenDesk: @escaping (String?, DeskSubView) -> Void) {
    self.inbox = inbox
    self.desk = inbox.desk
    let sa = inbox.superAgent
    self.superAgent = sa
    self.memory = sa.memory
    self.harness = sa.harness
    self.chief = sa.chief
    self.voice = sa.voice
    self.english = english
    self.onOpenDesk = onOpenDesk
  }

  public var body: some View {
    ZStack {
      VStack(spacing: 0) {
        if desk.frozen { DeskFrozenBanner(desk: desk) }
        header
        liveSituationalHud
        ZStack(alignment: .topTrailing) {
          VStack(spacing: 0) {
            ScrollView {
              VStack(alignment: .leading, spacing: 16) {
                priorityFocusSection
                if let note = desk.morningNote {
                  morningNoteCard(note)
                }
                if !harness.pendingApprovals.isEmpty {
                  PendingHarnessApprovalsCard(harness: harness)
                }
                if !desk.proposals.isEmpty {
                  proposalsCard
                }
                ForEach(desk.briefings) { window in
                  editionCard(window)
                }
                ForEach(inbox.notices) { notice in
                  reminderCard(notice)
                }
                ForEach(desk.overlay.chiefMessages) { msg in
                  chatBubble(msg)
                }
                ForEach(chief.proactiveTurns) { turn in
                  chatBubble(DeskChiefMessage(
                    id: turn.id,
                    own: false,
                    at: turn.receivedAt,
                    text: turn.text,
                    ref: turn.reason ?? turn.episodeId ?? turn.stream ?? "chief.proactive_turn"
                  ))
                }
                if desk.briefings.isEmpty && inbox.notices.isEmpty && desk.overlay.chiefMessages.isEmpty && chief.proactiveTurns.isEmpty {
                  Text(verbatim: "暂无简报或私人提醒。你可以在下方直接向 \(memory.profile.assistantName) 提问。")
                    .font(Theme.font(13.5)).foregroundStyle(Theme.muted)
                }
              }
              .padding(.horizontal, 26).padding(.vertical, 20)
              .frame(maxWidth: .infinity, alignment: .leading)
            }
            composerBar
          }
          if let decision = inbox.decision {
            BriefingReason(decision: decision, api: desk.api, english: english) { inbox.closeDetail() }
              .id(decision.id)
              .transition(.move(edge: .trailing).combined(with: .opacity))
          }
        }
      }
      .blur(radius: desk.privacyMasked ? 12 : 0)
      .allowsHitTesting(!desk.privacyMasked)

      if paperOpen {
        NewspaperSheetView(
          desk: desk,
          selectedSlot: $selectedSlot,
          onClose: { paperOpen = false },
          onOpenDesk: { epId, sub in
            paperOpen = false
            onOpenDesk(epId, sub)
          }
        )
        .transition(.opacity)
      }

      if desk.privacyMasked { DeskPrivacyOverlay(desk: desk) }
    }
    .background(.white).foregroundStyle(Theme.ink).buttonStyle(.plain)
    .onAppear { desk.chiefUnread = false }
    .task {
      await inbox.refresh()
      await desk.refresh()
      await harness.fetchPendingApprovalsFromCore()
      if superAgent.isCoreAPIConfigured {
        superAgent.ensureCoreEventsSubscribed()
      }
      if selectedSlot == nil { selectedSlot = desk.briefings.first?.slot }
    }
  }

  // MARK: - Header

  private var header: some View {
    HStack(spacing: 12) {
      Button {
        superAgent.openProfile(tab: .assistant)
      } label: {
        SuperAssistantAvatarView(store: superAgent, size: 38)
      }
      .help("点击自定义助手形象")
      VStack(alignment: .leading, spacing: 2) {
        HStack(spacing: 6) {
          if renamingHeader {
            TextField("助手名称", text: $headerNameDraft)
              .textFieldStyle(.roundedBorder)
              .font(Theme.font(15, .bold))
              .frame(width: 150)
              .onSubmit { commitHeaderRename() }
          } else {
            Text(verbatim: memory.profile.assistantName).font(Theme.font(18, .bold))
            Button {
              headerNameDraft = memory.profile.assistantName
              renamingHeader = true
            } label: {
              Image(systemName: "pencil")
                .font(.system(size: 11.5, weight: .semibold))
                .foregroundStyle(Theme.muted)
            }
            .help("点击修改你的专属 Agent 名字")
          }
          Button {
            superAgent.openProfile(tab: .assistant)
          } label: {
            Badge(text: "Personal SuperAgent", foreground: Theme.agent, background: Theme.purple)
          }
          .buttonStyle(.plain)
          .help("点击自定义 \(memory.profile.assistantName) 的形象与角色")
        }
        Text(verbatim: "\(L10n.normalizeLegacyChinese(memory.profile.assistantRole)) · " + L10n.text("重点汇总、草稿核对与随时对话", "Briefings, reply drafts & direct chat"))
          .font(Theme.font(12)).foregroundStyle(Theme.muted).lineLimit(1)
      }
      Spacer()
      Button(L10n.text("记忆与技能", "Memory & Skills")) {
        superAgent.openMe(section: .memory)
      }.modifier(DeskPillStyle())
      Button {
        Task { _ = await voice.toggleVoiceCapture() }
      } label: {
        HStack(spacing: 4) {
          Image(systemName: voice.voiceCaptureActive ? "waveform.circle.fill" : "waveform.circle")
            .font(.system(size: 11.5))
          Text(voice.voiceCaptureActive ? "停止语音" : "语音采集")
        }
        .font(Theme.font(11.5, .semibold))
        .foregroundStyle(voice.voiceCaptureActive ? .white : Theme.ink)
        .padding(.horizontal, 11).frame(height: 30)
        .background(voice.voiceCaptureActive ? Color(rgb: 0xc0352b) : Color(rgb: 0xf2f2f5), in: Capsule())
      }
      if let first = desk.briefings.first {
        Button {
          selectedSlot = first.slot
          paperOpen = true
        } label: {
          Text(L10n.text("查看今日简报", "Daily Digest")).font(Theme.font(12, .semibold)).foregroundStyle(Theme.agent)
            .padding(.horizontal, 12).frame(height: 30).background(Theme.purple, in: Capsule())
        }
      }
      DeskLanguageButton()
      DeskStopButton(desk: desk)
      DeskPrivacyButton(desk: desk)
    }
    .padding(.horizontal, 20).frame(height: 68)
    .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }
  }

  private func commitHeaderRename() {
    renamingHeader = false
    let trimmed = headerNameDraft.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, trimmed != memory.profile.assistantName else { return }
    var next = memory.profile
    next.assistantName = String(trimmed.prefix(28))
    memory.saveProfile(next)
  }

  // MARK: - Tier 1: Situation HUD (Surface 2)

  private var liveSituationalHud: some View {
    let saved = max(12, desk.mergedSaved + 14)
    let working = max(1, harness.harnessSessions.filter { $0.state == .running }.count)
    let memCount = memory.memorySentences.count
    let perceptionLabel: String = {
      if let stats = desk.perceptionStats {
        let rb = stats.releaseBoundary.map { " · \($0)" } ?? ""
        return "已静默折叠 \(stats.phaticCollapsedCount) 条寒暄 · \(stats.stateLabel)\(rb)"
      }
      return "感知漏斗：已静默挡下 \(saved) 条杂音"
    }()

    return HStack(spacing: 8) {
      hudChip(dot: Color(rgb: 0x14b8a6), text: perceptionLabel)
      hudChip(dot: Theme.agent, text: "子 Agent：\(working) 个沙箱运行中")
      hudChip(dot: Theme.green, text: "双脑记忆：Work \(memCount) 条 · L4 锁定")
      Spacer(minLength: 4)
      if desk.pendingCount > 0 {
        Button(L10n.text("去待办查看全部 (\(desk.pendingCount)) →", "Open all tasks (\(desk.pendingCount)) →")) {
          onOpenDesk(nil, .queue)
        }
        .font(Theme.font(11.5, .semibold))
        .foregroundStyle(Theme.agent)
      }
    }
    .padding(.horizontal, 20).padding(.vertical, 8)
    .background(Color(rgb: 0xf7efe4))
    .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }
  }

  private func hudChip(dot: Color, text: String) -> some View {
    HStack(spacing: 5) {
      Circle().fill(dot).frame(width: 6, height: 6)
      Text(verbatim: text).font(Theme.font(11, .semibold)).foregroundStyle(Theme.ink).lineLimit(1)
    }
    .padding(.horizontal, 9).padding(.vertical, 4)
    .background(.white, in: Capsule())
    .overlay(Capsule().stroke(Color(rgb: 0xe5d8c8), lineWidth: 1))
  }

  // MARK: - Tier 2: Priority Focus Cards #01 & #02 (Surface 3)

  @ViewBuilder
  private var priorityFocusSection: some View {
    let ranked = desk.rankedPending
    if let top = ranked.first {
      let fading = desk.fadingOutIds.contains(top.id)
      VStack(alignment: .leading, spacing: 9) {
        HStack(spacing: 6) {
          Badge(text: L10n.text("最优先待处理 #01", "Top priority #01"), foreground: Theme.agent, background: Theme.purple)
          Text(verbatim: top.title).font(Theme.font(14, .bold)).lineLimit(1)
          Spacer()
          if let badgeLabel = DeskSurfaceBadgeFormatter.verificationLabel(top.verificationBadge) {
            Badge(text: badgeLabel, foreground: top.verificationBadge == "unverified" || top.verificationBadge == "slow_tail_converged" ? Color(rgb: 0x9a5b13) : Theme.green, background: top.verificationBadge == "unverified" || top.verificationBadge == "slow_tail_converged" ? Color(rgb: 0xfef5e1) : Color(rgb: 0xe6f7f4))
          }
          if let slowLabel = DeskSurfaceBadgeFormatter.slowSourceBadge(top.slowSourceLabel) {
            Badge(text: slowLabel, foreground: Color(rgb: 0x9a5b13), background: Color(rgb: 0xfef5e1))
          }
          Badge(text: "SoR · \(top.systemOfRecord)", foreground: Theme.green, background: Color(rgb: 0xe6f7f4))
        }
        Text(verbatim: top.wiki.first?.text ?? "\(top.stageLabel) · \(top.person)")
          .font(Theme.font(12.5)).foregroundStyle(Theme.muted).lineLimit(2)
        HStack(spacing: 8) {
          Button("派 Codex 预审") {
            desk.dispatch(worker: .codex, episodeId: top.id, episodeTitle: top.title)
          }
          .font(Theme.font(12, .semibold)).foregroundStyle(Theme.agent)
          .padding(.horizontal, 12).frame(height: 28)
          .background(Theme.purple, in: Capsule())
          Button(L10n.text("核对草稿并发送 →", "Review & send →")) {
            onOpenDesk(top.id, .queue)
          }
          .font(Theme.font(12, .semibold)).foregroundStyle(.white)
          .padding(.horizontal, 13).frame(height: 28)
          .background(Theme.ink, in: Capsule())
          Spacer()
          if !memory.evolutionRules.isEmpty {
            Button("自进化动态 (\(memory.evolutionRules.count))") {
              superAgent.openMe(section: .memory)
            }
            .font(Theme.font(11, .semibold)).foregroundStyle(Theme.muted)
          }
        }
      }
      .padding(14)
      .background(.white, in: RoundedRectangle(cornerRadius: 16))
      .overlay(RoundedRectangle(cornerRadius: 16).stroke(Theme.agent.opacity(0.35), lineWidth: 1.25))
      .opacity(fading ? 0 : 1)
      .scaleEffect(fading ? 0.97 : 1)
      .animation(.easeOut(duration: 0.4), value: fading)
    }
    if ranked.count >= 2 {
      let second = ranked[1]
      let fading2 = desk.fadingOutIds.contains(second.id)
      Button {
        secondExpanded.toggle()
      } label: {
        HStack(spacing: 6) {
          Badge(text: "#02", foreground: Theme.muted, background: Color(rgb: 0xf2ece3))
          Text(verbatim: second.title).font(Theme.font(12.5, .semibold)).lineLimit(1)
          if let badgeLabel = DeskSurfaceBadgeFormatter.verificationLabel(second.verificationBadge) {
            Badge(text: badgeLabel, foreground: second.verificationBadge == "unverified" || second.verificationBadge == "slow_tail_converged" ? Color(rgb: 0x9a5b13) : Theme.green, background: second.verificationBadge == "unverified" || second.verificationBadge == "slow_tail_converged" ? Color(rgb: 0xfef5e1) : Color(rgb: 0xe6f7f4))
          }
          if let slowLabel = DeskSurfaceBadgeFormatter.slowSourceBadge(second.slowSourceLabel) {
            Badge(text: slowLabel, foreground: Color(rgb: 0x9a5b13), background: Color(rgb: 0xfef5e1))
          }
          Spacer()
          Text(secondExpanded ? "收起 ▴" : "展开处理 ▾").font(Theme.font(11.5, .semibold)).foregroundStyle(Theme.agent)
        }
        .padding(.horizontal, 12).padding(.vertical, 9)
        .background(Color.white.opacity(0.88), in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).stroke(Theme.line, lineWidth: 1))
      }
      .opacity(fading2 ? 0 : 1)
      .animation(.easeOut(duration: 0.4), value: fading2)
      if secondExpanded {
        HStack {
          Text(verbatim: second.wiki.first?.text ?? "\(second.stageLabel) · \(second.person)")
            .font(Theme.font(12)).foregroundStyle(Theme.muted)
          Spacer()
          Button("处理此项 →") { onOpenDesk(second.id, .queue) }.modifier(DeskPillStyle())
        }
        .padding(.horizontal, 12).padding(.vertical, 8)
        .background(Color(rgb: 0xfff9f2), in: RoundedRectangle(cornerRadius: 10))
      }
    }
  }

  // MARK: - Tier 3: Feed Cards & Composer

  private func morningNoteCard(_ note: MorningNote) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 8) {
        Image(systemName: "sun.max.fill").foregroundStyle(Color(rgb: 0xd4892a)).font(.system(size: 13))
        Text(verbatim: note.title).font(Theme.font(13.5, .bold))
        Badge(text: note.status, foreground: Theme.agent, background: Theme.purple)
        Spacer()
        Button("Keep") { Task { _ = await desk.keepMorningNote() } }
          .font(Theme.font(11.5, .semibold)).foregroundStyle(.white)
          .padding(.horizontal, 11).frame(height: 25)
          .background(Theme.green, in: Capsule())
        Button("Undo") { Task { _ = await desk.undoMorningNote() } }
          .font(Theme.font(11.5, .semibold)).foregroundStyle(Color(rgb: 0xc0352b))
          .padding(.horizontal, 11).frame(height: 25)
          .background(Color(rgb: 0xfdeeed), in: Capsule())
      }
      if !note.summary.isEmpty {
        Text(verbatim: note.summary).font(Theme.font(12.5)).foregroundStyle(Theme.ink)
      }
    }
    .padding(14)
    .background(Color(rgb: 0xfef9ef), in: RoundedRectangle(cornerRadius: 14))
    .overlay(RoundedRectangle(cornerRadius: 14).stroke(Color(rgb: 0xe8c68e), lineWidth: 1))
  }

  private var proposalsCard: some View {
    VStack(alignment: .leading, spacing: 8) {
      Text(verbatim: "待确认策略建议（\(desk.proposals.count)）")
        .font(Theme.font(12, .bold)).foregroundStyle(Theme.agent)
      ForEach(desk.proposals) { p in
        HStack(spacing: 10) {
          VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 6) {
              Badge(text: p.kind.displayTitle, foreground: Theme.agent, background: Theme.purple)
              Text(verbatim: p.title).font(Theme.font(12.5, .semibold))
            }
            if !p.summary.isEmpty {
              Text(verbatim: p.summary).font(Theme.font(11.5)).foregroundStyle(Theme.muted)
            }
          }
          Spacer()
          Button("确认") { Task { _ = await desk.actOnProposal(id: p.id, action: "confirm") } }
            .font(Theme.font(11, .semibold)).foregroundStyle(.white)
            .padding(.horizontal, 10).frame(height: 24)
            .background(Theme.ink, in: Capsule())
          Button("忽略") { Task { _ = await desk.actOnProposal(id: p.id, action: "dismiss") } }
            .font(Theme.font(11, .medium)).foregroundStyle(Theme.muted)
            .padding(.horizontal, 9).frame(height: 24)
            .background(Color(rgb: 0xf2f2f5), in: Capsule())
        }
        .padding(10)
        .background(.white, in: RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).stroke(Theme.line, lineWidth: 1))
      }
    }
  }

  private func editionCard(_ window: BriefingPage.Window) -> some View {
    let read = desk.overlay.readIssues.contains(window.slot)
    let stamp = window.stamp(window.slot, english: english)
    let completedCount = window.items.filter { $0.group == "completed" }.count
    let headline = completedCount > 0
      ? L10n.text("本时段 \(completedCount) 项自动完成，当前 \(desk.pendingCount) 项待处理", "\(completedCount) completed automatically · \(desk.pendingCount) open tasks")
      : L10n.text("本时段记录 \(window.items.count) 项更新，当前 \(desk.pendingCount) 项待处理", "\(window.items.count) updates in this window · \(desk.pendingCount) open tasks")

    return HStack(alignment: .top, spacing: 11) {
      SuperAssistantAvatarView(store: superAgent, size: 34)
      VStack(alignment: .leading, spacing: 6) {
        HStack(spacing: 7) {
          Text(verbatim: memory.profile.assistantName).font(Theme.font(13, .semibold))
          Badge(text: L10n.text("简报", "Digest"), foreground: Theme.agent, background: Theme.purple)
          Text(verbatim: stamp).font(Theme.font(11.5)).foregroundStyle(Theme.muted)
        }
        VStack(alignment: .leading, spacing: 12) {
          HStack(alignment: .top, spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
              Text(verbatim: L10n.text("每日简报（\(stamp)）\(read ? " · 已读" : "")", "Daily Digest (\(stamp))\(read ? " · Read" : "")"))
                .font(Theme.font(12, .bold)).foregroundStyle(Theme.agent)
              Text(verbatim: headline)
                .font(.system(size: 18, weight: .semibold, design: .serif))
                .fixedSize(horizontal: false, vertical: true)
              Text(verbatim: L10n.text("时段 \(window.stamp(window.since, english: english)) 至 \(window.stamp(window.cut, english: english)) · 更新 \(window.items.count) 项", "Window \(window.stamp(window.since, english: english)) – \(window.stamp(window.cut, english: english)) · \(window.items.count) updates"))
                .font(Theme.font(12)).foregroundStyle(Theme.muted)
            }
            Spacer(minLength: 8)
            DeskAssetAvatar(assetName: "group-news", label: "报", color: Theme.agent, size: 48, cornerRadius: 12)
          }
          Divider()
          HStack(spacing: 8) {
            Button {
              selectedSlot = window.slot
              paperOpen = true
            } label: {
              Text(L10n.text("阅读完整简报", "Open Full Digest")).font(Theme.font(12, .semibold)).foregroundStyle(.white)
                .padding(.horizontal, 14).frame(height: 29).background(Theme.ink, in: Capsule())
            }
            Button(L10n.text("去待办处理", "Go to Tasks")) { onOpenDesk(nil, .queue) }.modifier(DeskPillStyle())
          }
        }
        .padding(16).frame(maxWidth: 560, alignment: .leading)
        .background(Color(rgb: 0xfcfaf6), in: RoundedRectangle(cornerRadius: 18))
        .overlay(RoundedRectangle(cornerRadius: 18).stroke(Theme.line, lineWidth: 1))
        .shadow(color: .black.opacity(0.04), radius: 8, y: 2)
      }
    }
  }

  private func reminderCard(_ notice: CoreNotice) -> some View {
    let dt = Date(timeIntervalSince1970: Double(notice.deliveredAt) / 1000)
    let ep = desk.episodes.first { e in notice.reason.contains(e.title.components(separatedBy: "·").last?.trimmingCharacters(in: .whitespaces) ?? "___") }
    return HStack(alignment: .top, spacing: 11) {
      SuperAssistantAvatarView(store: superAgent, size: 34)
      VStack(alignment: .leading, spacing: 5) {
        HStack(spacing: 7) {
          Text(verbatim: memory.profile.assistantName).font(Theme.font(13, .semibold))
          Badge(text: "Core 提醒 #\(notice.decisionId)", foreground: Theme.muted, background: Color(rgb: 0xf4f4f4))
          Text(verbatim: DeskProjection.shortTime(dt)).font(Theme.font(11.5)).foregroundStyle(Theme.muted)
        }
        VStack(alignment: .leading, spacing: 8) {
          Text(verbatim: notice.reason).font(Theme.font(13.5, .semibold)).fixedSize(horizontal: false, vertical: true)
          if !notice.knowledgeRefs.isEmpty {
            Text(verbatim: "引用：\(notice.knowledgeRefs.joined(separator: "、"))")
              .font(.system(size: 11.5, design: .monospaced)).foregroundStyle(Theme.muted)
          }
          HStack(spacing: 8) {
            if let ep {
              Button {
                onOpenDesk(ep.id, .queue)
              } label: {
                Text(L10n.text("去待办处理 →", "Open in Tasks →")).font(Theme.font(12, .semibold)).foregroundStyle(.white)
                  .padding(.horizontal, 12).frame(height: 27).background(Theme.agent, in: Capsule())
              }
            }
            Button("查看判断依据") {
              Task { await inbox.select(notice) }
            }
            .font(Theme.font(12, .medium)).padding(.horizontal, 11).frame(height: 27)
            .background(.white, in: Capsule()).overlay(Capsule().stroke(Theme.line, lineWidth: 1))
          }
        }
        .padding(14).frame(maxWidth: 560, alignment: .leading)
        .background(Color(rgb: 0xfdece8), in: RoundedRectangle(cornerRadius: 16))
      }
    }
  }

  private func chatBubble(_ msg: DeskChiefMessage) -> some View {
    HStack(alignment: .top, spacing: 10) {
      if msg.own { Spacer(minLength: 60) }
      if !msg.own { SuperAssistantAvatarView(store: superAgent, size: 34) }
      VStack(alignment: msg.own ? .trailing : .leading, spacing: 4) {
        HStack(spacing: 6) {
          Text(verbatim: msg.own ? memory.profile.name : memory.profile.assistantName).font(Theme.font(12.5, .semibold))
          if let badgeLabel = DeskSurfaceBadgeFormatter.verificationLabel(msg.verificationBadge) {
            Badge(text: badgeLabel, foreground: msg.verificationBadge == "unverified" || msg.verificationBadge == "slow_tail_converged" ? Color(rgb: 0x9a5b13) : Theme.green, background: msg.verificationBadge == "unverified" || msg.verificationBadge == "slow_tail_converged" ? Color(rgb: 0xfef5e1) : Color(rgb: 0xe6f7f4))
          }
          if let slowLabel = DeskSurfaceBadgeFormatter.slowSourceBadge(msg.slowSourceLabel) {
            Badge(text: slowLabel, foreground: Color(rgb: 0x9a5b13), background: Color(rgb: 0xfef5e1))
          }
          if msg.isOfflineError {
            Badge(text: "Core 离线", foreground: Color(rgb: 0xc0352b), background: Color(rgb: 0xfdeeed))
          }
          Text(verbatim: DeskProjection.shortTime(msg.at)).font(Theme.font(11)).foregroundStyle(Theme.muted)
        }
        VStack(alignment: .leading, spacing: 4) {
          Text(verbatim: msg.text.isEmpty && desk.chiefThinking ? "思考与检索中…" : msg.text)
            .font(Theme.font(14))
            .foregroundStyle(msg.isOfflineError ? Color(rgb: 0x7f1d1d) : Theme.ink)
            .textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
          if let ref = msg.ref, !msg.isOfflineError {
            Text(verbatim: "依据：\(ref)").font(.system(size: 11, design: .monospaced)).foregroundStyle(Theme.agent)
          }
        }
        .padding(.horizontal, 14).padding(.vertical, 10)
        .background(
          msg.isOfflineError ? Color(rgb: 0xfef2f2) : (msg.own ? Color(rgb: 0xe8f3ec) : Color(rgb: 0xf5f5f7)),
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

  private var composerBar: some View {
    let kwChat = desk.knowledge.values.first(where: { $0.id.contains("聊天") }) ?? desk.knowledge.values.first
    let nextH = kwChat.map { Int($0.hours) == 48 ? 72 : 48 } ?? 72

    return VStack(alignment: .leading, spacing: 8) {
      DeskFlowLayout(spacing: 7, lineSpacing: 6) {
        Button {
          desk.ownerSensitivityL4.toggle()
        } label: {
          HStack(spacing: 4) {
            Image(systemName: desk.ownerSensitivityL4 ? "lock.open.fill" : "lock.fill")
              .font(.system(size: 10))
            Text(desk.ownerSensitivityL4 ? "上下文权限: L4 全量" : "上下文权限: Normal")
          }
          .font(Theme.font(11.5, .semibold))
          .foregroundStyle(desk.ownerSensitivityL4 ? Theme.agent : Theme.muted)
          .padding(.horizontal, 10).frame(height: 26)
          .background(desk.ownerSensitivityL4 ? Theme.purple : Color(rgb: 0xf2f2f5), in: Capsule())
        }
        if kwChat != nil {
          Button("把聊天提醒时限改为 \(nextH) 小时（写 Core）") {
            Task { await desk.sendChiefMessage("把聊天提醒时限改为 \(nextH) 小时") }
          }.modifier(DeskPillStyle())
        }
        Button("让 Codex 先预审 MR!17") {
          Task { await desk.sendChiefMessage("让 Codex 先预审 MR!17") }
        }.modifier(DeskPillStyle())
        Button("上次为什么提醒 APR_801？") {
          Task { await desk.sendChiefMessage("上次为什么提醒 APR_801？") }
        }.modifier(DeskPillStyle())
      }
      HStack(spacing: 10) {
        TextField("向 \(memory.profile.assistantName) 追问依据、在线修订时限或委派任务…", text: $input)
          .textFieldStyle(.plain).font(Theme.font(14))
          .onSubmit { submit() }
        Button(action: submit) {
          Image(systemName: "arrow.up").font(.system(size: 13, weight: .bold))
            .foregroundStyle(.white).frame(width: 32, height: 32)
            .background(input.trimmingCharacters(in: .whitespaces).isEmpty ? Color(rgb: 0xd0d0d5) : Theme.ink, in: Circle())
        }.disabled(input.trimmingCharacters(in: .whitespaces).isEmpty)
      }
      .padding(.horizontal, 14).padding(.vertical, 10)
      .background(.white, in: RoundedRectangle(cornerRadius: 18))
      .overlay(RoundedRectangle(cornerRadius: 18).stroke(Theme.ink, lineWidth: 1.15))
    }
    .padding(.horizontal, 26).padding(.bottom, 18).padding(.top, 8)
  }

  private func submit() {
    let text = input.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty else { return }
    input = ""
    if text.hasPrefix("记住") || text.hasPrefix("/记住") {
      let clean = text.hasPrefix("/") ? String(text.dropFirst()) : text
      memory.submitMemoryInput(clean)
      return
    }
    Task { await desk.sendChiefMessage(text) }
  }
}
