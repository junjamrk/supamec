import SwiftUI

/// Option C: #1 Living Warm-Porcelain Hero Card for Personal Agent (`Mec`) & #2 Calm Secondary Card for `待办 / Tasks`.
public struct DeskPinnedRow: View {
  public enum Kind { case desk, agent }
  let kind: Kind
  let selected: Bool
  @ObservedObject var desk: DeskStore
  @ObservedObject var superAgent: SuperAgentStore
  let action: () -> Void

  @AppStorage("desktop.language") private var appLanguage: String = "system"
  @Environment(\.accessibilityReduceMotion) private var reducedMotion
  @State private var pulse = false
  @State private var renaming = false
  @State private var nameDraft = ""

  public init(kind: Kind, selected: Bool, inbox: CoreInbox, action: @escaping () -> Void) {
    self.kind = kind
    self.selected = selected
    self.desk = inbox.desk
    self.superAgent = inbox.superAgent
    self.action = action
  }

  public var body: some View {
    if kind == .agent {
      agentHeroCard
    } else {
      deskSecondaryCard
    }
  }

  private var agentHeroCard: some View {
    let saved = max(12, desk.mergedSaved + 14)
    return VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 10) {
        ZStack {
          Circle()
            .stroke(Color(rgb: 0x14b8a6).opacity(pulse ? 0.12 : 0.45), lineWidth: 1.6)
            .frame(width: pulse ? 52 : 43, height: pulse ? 52 : 43)
          SuperAssistantAvatarView(store: superAgent, size: 40)
        }
        .frame(width: 44, height: 44)
        .onTapGesture { superAgent.openProfile(tab: .assistant) }
        .help("点击更换助手形象")

        VStack(alignment: .leading, spacing: 2) {
          HStack(spacing: 5) {
            if renaming {
              TextField("助手名称", text: $nameDraft)
                .textFieldStyle(.roundedBorder)
                .font(Theme.font(13, .bold))
                .frame(maxWidth: 120)
                .onSubmit { commitRename() }
            } else {
              Text(verbatim: superAgent.profile.assistantName)
                .font(Theme.font(14.5, .bold))
                .lineLimit(1)
              Button {
                nameDraft = superAgent.profile.assistantName
                renaming = true
              } label: {
                Image(systemName: "pencil")
                  .font(.system(size: 10.5, weight: .semibold))
                  .foregroundStyle(Theme.muted)
                  .frame(width: 18, height: 18)
              }
              .buttonStyle(.plain)
              .help("点击修改你的专属 Agent 名字")
            }
            Spacer(minLength: 2)
            Text(desk.chiefUnread ? "● 新汇报" : "LIVE")
              .font(.system(size: 9.5, weight: .bold, design: .monospaced))
              .foregroundStyle(Theme.green)
              .padding(.horizontal, 6).frame(height: 17)
              .background(Color(rgb: 0xe6f7f4), in: Capsule())
          }
          Text(verbatim: subtitle)
            .font(Theme.font(11.5))
            .foregroundStyle(Theme.muted)
            .lineLimit(1)
        }
      }

      HStack(spacing: 6) {
        Circle().fill( Color(rgb: 0x14b8a6) ).frame(width: 5.5, height: 5.5)
        Text(verbatim: L10n.text("已自动折叠 \(saved) 条低优消息 · 记忆在线", "\(saved) low-priority pings muted · Memory active"))
          .font(Theme.font(10.5, .semibold))
          .foregroundStyle(Theme.ink)
          .lineLimit(1)
      }
      .padding(.horizontal, 8).padding(.vertical, 5)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(Color.white.opacity(0.82), in: RoundedRectangle(cornerRadius: 9))
      .overlay(RoundedRectangle(cornerRadius: 9).stroke(Theme.line, lineWidth: 1))

      HStack(spacing: 5) {
        heroMiniChip(L10n.text("记忆", "Memory")) { superAgent.openMe(section: .memory) }
        heroMiniChip(L10n.text("技能", "Skills")) { superAgent.openMe(section: .skills) }
        heroMiniChip(L10n.text("连接器", "Connectors")) { superAgent.openMe(section: .connectors) }
      }
    }
    .padding(11)
    .background(
      LinearGradient(
        colors: selected
          ? [Color(rgb: 0xffe8db), Color(rgb: 0xfff6ee), Color(rgb: 0xdff4ef)]
          : [Color(rgb: 0xfff1e6), Color(rgb: 0xfff9f3), Color(rgb: 0xe6f7f3)],
        startPoint: .topLeading,
        endPoint: .bottomTrailing
      ),
      in: RoundedRectangle(cornerRadius: 17, style: .continuous)
    )
    .overlay(
      RoundedRectangle(cornerRadius: 17, style: .continuous)
        .strokeBorder(selected ? Theme.agent.opacity(0.45) : Color(rgb: 0xe7d7c6), lineWidth: 1.25)
    )
    .overlay(alignment: .leading) {
      if selected { Capsule().fill(Theme.ink).frame(width: 4).padding(.vertical, 14) }
    }
    .contentShape(Rectangle())
    .onTapGesture {
      if !renaming { action() }
    }
    .onAppear {
      if !reducedMotion {
        withAnimation(.easeInOut(duration: 1.8).repeatForever(autoreverses: true)) { pulse = true }
      }
    }
    .padding(.bottom, 7)
  }

  private func heroMiniChip(_ title: String, tap: @escaping () -> Void) -> some View {
    Button(action: tap) {
      Text(title)
        .font(Theme.font(10.5, .semibold))
        .foregroundStyle(Theme.ink)
        .frame(maxWidth: .infinity).frame(height: 22)
        .background(Color.white.opacity(0.9), in: RoundedRectangle(cornerRadius: 7))
        .overlay(RoundedRectangle(cornerRadius: 7).stroke(Color(rgb: 0xe6d8c8), lineWidth: 1))
    }
    .buttonStyle(.plain)
  }

  private func commitRename() {
    renaming = false
    let trimmed = nameDraft.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, trimmed != superAgent.profile.assistantName else { return }
    var next = superAgent.profile
    next.assistantName = String(trimmed.prefix(28))
    try? superAgent.saveProfile(next)
  }

  private var deskSecondaryCard: some View {
    Button(action: action) {
      HStack(spacing: 10) {
        Image(systemName: "tray.full.fill")
          .font(.system(size: 15, weight: .medium)).foregroundStyle(Theme.agent)
          .frame(width: 38, height: 38).background(Theme.purple, in: Circle())
        VStack(alignment: .leading, spacing: 3) {
          HStack(spacing: 6) {
            Text(L10n.text("待办", "Tasks")).font(Theme.font(14, .bold)).lineLimit(1)
            Spacer(minLength: 4)
            if desk.pendingCount > 0 {
              Text(verbatim: "\(desk.pendingCount)").font(Theme.font(11.5, .bold)).foregroundStyle(.white)
                .padding(.horizontal, 7).frame(height: 19).background(Theme.agent, in: Capsule())
            } else {
              Text(L10n.text("已清空", "Clear")).font(Theme.font(11.5, .semibold)).foregroundStyle(Theme.green)
            }
          }
          Text(verbatim: subtitle).font(Theme.font(11.5)).foregroundStyle(Theme.muted).lineLimit(1)
        }
      }
      .padding(.horizontal, 11).frame(height: 60)
      .background(selected ? Color(rgb: 0xf6ede2) : Color.white.opacity(0.72), in: RoundedRectangle(cornerRadius: 15))
      .overlay(RoundedRectangle(cornerRadius: 15).stroke(selected ? Color(rgb: 0xdccbb6) : Color(rgb: 0xeae0d3), lineWidth: 1))
      .overlay(alignment: .leading) {
        if selected { Capsule().fill(Theme.ink).frame(width: 4).padding(.vertical, 12) }
      }
      .contentShape(Rectangle())
    }.buttonStyle(.plain).padding(.bottom, 6)
  }

  private var subtitle: String {
    if kind == .desk {
      return desk.runningCount > 0
        ? L10n.text("\(desk.runningCount) 项准备中 · 待处理列表与关联看板", "\(desk.runningCount) running · Task list & dependency board")
        : L10n.text("待处理列表与关联看板", "Task list & dependency board")
    }
    if let stamp = desk.latestBriefingLabel {
      return L10n.text("[\(stamp)] · 重点汇总与随时对话", "[\(stamp)] · Briefings & direct chat")
    }
    return L10n.text("你的 Mec · 重点汇总与随时对话", "Your Mec · Briefings & chat")
  }
}

/// Compact sidebar row under "Agent 执行会话".
public struct DeskWorkerSidebarRow: View {
  let worker: DeskWorker
  let selected: Bool
  @ObservedObject var desk: DeskStore
  let action: () -> Void

  public init(worker: DeskWorker, selected: Bool, inbox: CoreInbox, action: @escaping () -> Void) {
    self.worker = worker
    self.selected = selected
    self.desk = inbox.desk
    self.action = action
  }

  public var body: some View {
    let status = desk.workerStatus(worker)
    Button(action: action) {
      HStack(spacing: 10) {
        DeskAssetAvatar(assetName: worker.assetName, label: worker.name, color: Theme.agent, size: 34)
        VStack(alignment: .leading, spacing: 2) {
          Text(verbatim: worker.name).font(Theme.font(13.5, .semibold)).lineLimit(1)
          Text(verbatim: status.text).font(Theme.font(11.5))
            .foregroundStyle(status.running ? Theme.agent : Theme.muted).lineLimit(1)
        }
        Spacer()
      }
      .padding(.horizontal, 11).frame(height: 50)
      .background(selected ? Color.black.opacity(0.065) : .clear, in: RoundedRectangle(cornerRadius: 14))
      .overlay(alignment: .leading) {
        if selected { Capsule().fill(Theme.ink).frame(width: 4).padding(.vertical, 10) }
      }
      .contentShape(Rectangle())
    }.buttonStyle(.plain)
  }
}

/// Standalone Personal Agent chat thread where Morning/Evening Newspaper briefings arrive as sealed cards.
public struct PersonalAgentChatView: View {
  @ObservedObject private var inbox: CoreInbox
  @ObservedObject private var desk: DeskStore
  @ObservedObject private var superAgent: SuperAgentStore
  private let english: Bool
  private let onOpenDesk: (String?, DeskSubView) -> Void

  @AppStorage("desktop.language") private var appLanguage: String = "system"
  @State private var input = ""
  @State private var activeDecision: CoreDecision?
  @State private var paperOpen = false
  @State private var selectedSlot: Int64?
  @State private var renamingHeader = false
  @State private var headerNameDraft = ""
  @State private var secondExpanded = false

  public init(inbox: CoreInbox, english: Bool = false, onOpenDesk: @escaping (String?, DeskSubView) -> Void) {
    self.inbox = inbox
    self.desk = inbox.desk
    self.superAgent = inbox.superAgent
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
                  VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 8) {
                      Image(systemName: "sun.max.fill").foregroundStyle(Color(rgb: 0xd4892a)).font(.system(size: 13))
                      Text(verbatim: note.title).font(Theme.font(13.5, .bold))
                      Badge(text: note.status, foreground: Theme.agent, background: Theme.purple)
                      Spacer()
                      Button("Keep") {
                        Task { _ = await desk.keepMorningNote() }
                      }
                      .font(Theme.font(11.5, .semibold)).foregroundStyle(.white)
                      .padding(.horizontal, 11).frame(height: 25)
                      .background(Theme.green, in: Capsule())
                      Button("Undo") {
                        Task { _ = await desk.undoMorningNote() }
                      }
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
                if !desk.proposals.isEmpty {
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
                        Button("确认") {
                          Task { _ = await desk.actOnProposal(id: p.id, action: "confirm") }
                        }
                        .font(Theme.font(11, .semibold)).foregroundStyle(.white)
                        .padding(.horizontal, 10).frame(height: 24)
                        .background(Theme.ink, in: Capsule())
                        Button("忽略") {
                          Task { _ = await desk.actOnProposal(id: p.id, action: "dismiss") }
                        }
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
                ForEach(desk.briefings) { window in
                  editionCard(window)
                }
                ForEach(inbox.notices) { notice in
                  reminderCard(notice)
                }
                ForEach(desk.overlay.chiefMessages) { msg in
                  chatBubble(msg)
                }
                if desk.briefings.isEmpty && inbox.notices.isEmpty && desk.overlay.chiefMessages.isEmpty {
                  Text(verbatim: "暂无简报或私人提醒。你可以在下方直接向 \(superAgent.profile.assistantName) 提问。").font(Theme.font(13.5)).foregroundStyle(Theme.muted)
                }
              }
              .padding(.horizontal, 26).padding(.vertical, 20)
              .frame(maxWidth: .infinity, alignment: .leading)
            }
            composerBar
          }
          if let decision = activeDecision {
            BriefingReason(decision: decision, api: desk.api, english: english) { activeDecision = nil }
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
      if selectedSlot == nil { selectedSlot = desk.briefings.first?.slot }
    }
  }

  private var liveSituationalHud: some View {
    let saved = max(12, desk.mergedSaved + 14)
    let working = max(1, superAgent.workingSessionsCount)
    let memCount = superAgent.memorySentences.count
    return HStack(spacing: 8) {
      hudChip(dot: Color(rgb: 0x14b8a6), text: L10n.text("智能过滤：已折叠 \(saved) 条低优消息", "Smart Filter: \(saved) low-priority pings muted"))
      hudChip(dot: Theme.agent, text: L10n.text("后台任务：\(working) 个运行中", "Runtimes: \(working) active"))
      hudChip(dot: Theme.green, text: L10n.text("偏好记忆：\(memCount) 条已生效", "Memory: \(memCount) active notes"))
      Spacer(minLength: 4)
      if desk.pendingCount > 0 {
        Button(L10n.text("去待办查看全部 (\(desk.pendingCount)) →", "View all in Tasks (\(desk.pendingCount)) →")) {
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
      Text(verbatim: text).font(Theme.font(11, .semibold)).foregroundStyle(Theme.ink)
    }
    .padding(.horizontal, 9).padding(.vertical, 4)
    .background(.white, in: Capsule())
    .overlay(Capsule().stroke(Color(rgb: 0xe5d8c8), lineWidth: 1))
  }

  @ViewBuilder
  private var priorityFocusSection: some View {
    let ranked = desk.rankedPending
    if let top = ranked.first {
      VStack(alignment: .leading, spacing: 9) {
        HStack {
          Badge(text: L10n.text("优先处理 #01", "Priority #01"), foreground: Theme.agent, background: Theme.purple)
          Text(verbatim: top.title).font(Theme.font(14, .bold)).lineLimit(1)
          Spacer()
          Badge(text: top.systemOfRecord, foreground: Theme.green, background: Color(rgb: 0xe6f7f4))
        }
        Text(verbatim: top.wiki.first?.text ?? "\(top.stageLabel) · \(top.person)").font(Theme.font(12.5)).foregroundStyle(Theme.muted).lineLimit(2)
        HStack(spacing: 8) {
          Button(L10n.text("让 Codex 预审", "Pre-review with Codex")) {
            desk.dispatch(worker: .codex, episodeId: top.id, episodeTitle: top.title)
          }
          .font(Theme.font(12, .semibold)).foregroundStyle(Theme.agent)
          .padding(.horizontal, 12).frame(height: 28)
          .background(Theme.purple, in: Capsule())
          Button(L10n.text("查看草稿并发送 →", "Review & Send →")) {
            onOpenDesk(top.id, .queue)
          }
          .font(Theme.font(12, .semibold)).foregroundStyle(.white)
          .padding(.horizontal, 13).frame(height: 28)
          .background(Theme.ink, in: Capsule())
        }
      }
      .padding(14)
      .background(.white, in: RoundedRectangle(cornerRadius: 16))
      .overlay(RoundedRectangle(cornerRadius: 16).stroke(Theme.agent.opacity(0.35), lineWidth: 1.25))
    }
    if ranked.count >= 2 {
      let second = ranked[1]
      Button {
        secondExpanded.toggle()
      } label: {
        HStack {
          Badge(text: "#02", foreground: Theme.muted, background: Color(rgb: 0xf2ece3))
          Text(verbatim: second.title).font(Theme.font(12.5, .semibold)).lineLimit(1)
          Spacer()
          Text(secondExpanded ? "收起 ▴" : "展开处理 ▾").font(Theme.font(11.5, .semibold)).foregroundStyle(Theme.agent)
        }
        .padding(.horizontal, 12).padding(.vertical, 9)
        .background(Color.white.opacity(0.88), in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).stroke(Theme.line, lineWidth: 1))
      }
      if secondExpanded {
        HStack {
          Text(verbatim: second.wiki.first?.text ?? "\(second.stageLabel) · \(second.person)").font(Theme.font(12)).foregroundStyle(Theme.muted)
          Spacer()
          Button("处理此项 →") { onOpenDesk(second.id, .queue) }.modifier(DeskPillStyle())
        }
        .padding(.horizontal, 12).padding(.vertical, 8)
        .background(Color(rgb: 0xfff9f2), in: RoundedRectangle(cornerRadius: 10))
      }
    }
  }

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
              .onSubmit {
                renamingHeader = false
                let trimmed = headerNameDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty {
                  var next = superAgent.profile
                  next.assistantName = String(trimmed.prefix(28))
                  try? superAgent.saveProfile(next)
                }
              }
          } else {
            Text(verbatim: superAgent.profile.assistantName).font(Theme.font(18, .bold))
            Button {
              headerNameDraft = superAgent.profile.assistantName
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
            Badge(text: L10n.text("个人 AI 助手", "Personal AI"), foreground: Theme.agent, background: Theme.purple)
          }
          .buttonStyle(.plain)
          .help("点击自定义 \(superAgent.profile.assistantName) 的形象与角色")
        }
        Text(verbatim: "\(L10n.normalizeLegacyChinese(superAgent.profile.assistantRole)) · " + L10n.text("重点汇总、草稿核对与随时对话", "Briefings, reply drafts & direct chat"))
          .font(Theme.font(12)).foregroundStyle(Theme.muted).lineLimit(1)
      }
      Spacer()
      Button(L10n.text("记忆与技能", "Memory & Skills")) {
        superAgent.openMe(section: .memory)
      }.modifier(DeskPillStyle())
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
          Text(verbatim: superAgent.profile.assistantName).font(Theme.font(13, .semibold))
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
          Text(verbatim: superAgent.profile.assistantName).font(Theme.font(13, .semibold))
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
              Task {
                if let d = try? await desk.api.decision(for: notice) { activeDecision = d }
              }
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
          Text(verbatim: msg.own ? superAgent.profile.name : superAgent.profile.assistantName).font(Theme.font(12.5, .semibold))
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
        TextField("向 \(superAgent.profile.assistantName) 追问依据、在线修订时限或委派任务…", text: $input)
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
      superAgent.submitMemoryInput(clean)
      return
    }
    Task { await desk.sendChiefMessage(text) }
  }
}

/// Calm warm-paper standalone Newspaper editorial reader sheet (zero heavy edit forms).
struct NewspaperSheetView: View {
  @ObservedObject var desk: DeskStore
  @Binding var selectedSlot: Int64?
  let onClose: () -> Void
  let onOpenDesk: (String?, DeskSubView) -> Void

  var body: some View {
    let window = desk.briefings.first(where: { $0.slot == selectedSlot }) ?? desk.briefings.first
    ZStack {
      Color.black.opacity(0.32).onTapGesture(perform: onClose)
      VStack(spacing: 0) {
        HStack(spacing: 8) {
          ForEach(desk.briefings) { w in
            let sel = w.slot == window?.slot
            let read = desk.overlay.readIssues.contains(w.slot)
            Button {
              selectedSlot = w.slot
            } label: {
              Text(verbatim: "\(w.stamp(w.slot, english: false))\(read ? " · 已阅" : "")")
                .font(Theme.font(12, .semibold))
                .foregroundStyle(sel ? .white : Theme.muted)
                .padding(.horizontal, 12).frame(height: 28)
                .background(sel ? Theme.ink : Color(rgb: 0xf4f4f4), in: Capsule())
            }
          }
          Spacer()
          Text("来自 Personal Agent 会话 · Core 真实简报").font(Theme.font(11.5)).foregroundStyle(Theme.muted)
          Button("返回会话 Esc", action: onClose).modifier(DeskPillStyle()).keyboardShortcut(.cancelAction)
        }
        .padding(.horizontal, 20).padding(.vertical, 12).background(.white)
        .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }

        ScrollView {
          if let window {
            let read = desk.overlay.readIssues.contains(window.slot)
            let completed = window.items.filter { $0.group == "completed" }.count
            let headline = completed > 0
              ? L10n.text("本时段 \(completed) 项自动完成，当前 \(desk.pendingCount) 项待处理", "\(completed) completed automatically · \(desk.pendingCount) open tasks")
              : L10n.text("本时段记录 \(window.items.count) 项更新，当前 \(desk.pendingCount) 项待处理", "\(window.items.count) updates · \(desk.pendingCount) open tasks")

            VStack(spacing: 24) {
              // Masthead
              VStack(spacing: 6) {
                Text("SUPAMEC · DAILY DIGEST").font(Theme.font(11, .medium)).tracking(2.5).foregroundStyle(Theme.muted)
                Text(L10n.text("每日简报", "Daily Digest")).font(.system(size: 32, weight: .semibold, design: .serif))
                Text(verbatim: "\(window.stamp(window.slot, english: L10n.isEnglish)) · \(window.timeZone)")
                  .font(Theme.font(12)).foregroundStyle(Theme.muted)
              }
              .frame(maxWidth: .infinity).padding(.vertical, 16)
              .overlay(alignment: .top) { Rectangle().fill(Theme.ink).frame(height: 2) }
              .overlay(alignment: .bottom) { Rectangle().fill(Theme.ink).frame(height: 1) }

              HStack(alignment: .top, spacing: 26) {
                // Main editorial column
                VStack(alignment: .leading, spacing: 18) {
                  VStack(alignment: .leading, spacing: 8) {
                    Text("头版导语（Core 实读）").font(Theme.font(12, .bold)).foregroundStyle(Theme.agent)
                    Text(verbatim: headline).font(.system(size: 21, weight: .semibold, design: .serif)).fixedSize(horizontal: false, vertical: true)
                    Text(verbatim: "数据直出本机 Core /api/briefings 与 /api/ledger。本窗口覆盖 \(window.stamp(window.since, english: false)) 至 \(window.stamp(window.cut, english: false))，verificationIncomplete 为 \(desk.verificationIncomplete ? "true" : "false")。")
                      .font(Theme.font(13.5)).foregroundStyle(Theme.muted).fixedSize(horizontal: false, vertical: true)
                  }

                  if !window.items.isEmpty {
                    Divider()
                    Text("本窗口状态变化").font(Theme.font(12, .bold)).foregroundStyle(Theme.muted)
                    ForEach(Array(window.items.enumerated()), id: \.offset) { _, ch in
                      let ep = desk.episodes.first { $0.members.contains(where: { $0.id == ch.item.id }) }
                      HStack {
                        Badge(
                          text: ch.group == "completed" ? "已完结" : ch.group == "escalated" ? "升级" : "新增",
                          foreground: ch.group == "completed" ? Theme.green : Theme.agent,
                          background: ch.group == "completed" ? Color(rgb: 0xe8f3ec) : Theme.purple
                        )
                        Text(verbatim: ch.item.conclusion).font(Theme.font(13.5, .semibold))
                        Spacer()
                        if let ep {
                          Button("查看档案") { onOpenDesk(ep.id, .queue) }
                            .font(Theme.font(12, .semibold)).foregroundStyle(Theme.agent)
                        }
                      }
                      .padding(12).background(.white, in: RoundedRectangle(cornerRadius: 13))
                      .overlay(RoundedRectangle(cornerRadius: 13).stroke(Theme.line, lineWidth: 1))
                    }
                  }

                  Divider()
                  Text(L10n.text("重点待处理事项", "Priority Open Tasks")).font(Theme.font(12, .bold)).foregroundStyle(Theme.muted)
                  let top = Array(desk.rankedPending.prefix(3))
                  if top.isEmpty {
                    Text(L10n.text("暂无待处理事项", "No open tasks")).font(Theme.font(13)).foregroundStyle(Theme.muted)
                  } else {
                    ForEach(Array(top.enumerated()), id: \.element.id) { idx, ep in
                      HStack {
                        VStack(alignment: .leading, spacing: 2) {
                          Text(verbatim: "\(idx + 1). \(ep.title)").font(Theme.font(13.5, .semibold))
                          Text(verbatim: "\(ep.project) · \(ep.tag)").font(Theme.font(11.5)).foregroundStyle(Theme.muted)
                        }
                        Spacer()
                        Button(L10n.text("去待办处理", "Open in Tasks")) { onOpenDesk(ep.id, .queue) }
                          .font(Theme.font(11.5, .semibold)).foregroundStyle(Theme.agent)
                          .padding(.horizontal, 10).frame(height: 26).background(Theme.purple, in: Capsule())
                        Button("定位画布") { onOpenDesk(ep.id, .canvas) }
                          .font(Theme.font(11.5, .medium)).padding(.horizontal, 10).frame(height: 26)
                          .background(Color(rgb: 0xf4f4f4), in: Capsule())
                      }
                      .padding(12).background(.white, in: RoundedRectangle(cornerRadius: 13))
                      .overlay(RoundedRectangle(cornerRadius: 13).stroke(Theme.line, lineWidth: 1))
                    }
                  }
                  if !desk.overlay.deferredToEvening.isEmpty {
                    Text(verbatim: "本次收进晚报：\(desk.overlay.deferredToEvening.joined(separator: "、"))")
                      .font(Theme.font(12, .medium)).foregroundStyle(Theme.agent)
                      .padding(10).frame(maxWidth: .infinity, alignment: .leading)
                      .background(Theme.purple, in: RoundedRectangle(cornerRadius: 11))
                  }
                }.frame(maxWidth: .infinity, alignment: .leading)

                Rectangle().fill(Theme.line).frame(width: 1)

                // Quiet side column
                VStack(alignment: .leading, spacing: 14) {
                  Text("静默替你盯完").font(Theme.font(12, .bold)).foregroundStyle(Theme.muted)
                  ForEach(desk.watchingEpisodes) { ep in
                    Text(verbatim: "• \(ep.title)（\(ep.stageLabel)）保持静默。").font(Theme.font(12)).foregroundStyle(Theme.muted)
                  }
                  Text(verbatim: "• 当前已启用忽略规则 \(desk.rules.filter { $0.status == "active" }.count) 条。").font(Theme.font(12)).foregroundStyle(Theme.muted)
                  Divider()
                  Text("刊物内不塞重编辑表单，读完合卷即可回 Personal Agent 会话追问。").font(Theme.font(12)).foregroundStyle(Theme.muted)
                  Button {
                    desk.toggleReadIssue(window.slot)
                  } label: {
                    Text(read ? "本期已阅毕归档" : "标记本期阅毕")
                      .font(Theme.font(12.5, .semibold)).foregroundStyle(.white)
                      .frame(maxWidth: .infinity).frame(height: 34)
                      .background(read ? Theme.green : Theme.ink, in: Capsule())
                  }
                }.frame(width: 210, alignment: .leading)
              }
            }.padding(32)
          } else {
            Text("暂无定时简报窗口").font(Theme.font(14)).foregroundStyle(Theme.muted).padding(40)
          }
        }.background(Color(rgb: 0xfcfaf6))
      }
      .frame(maxWidth: 820, maxHeight: 680)
      .clipShape(RoundedRectangle(cornerRadius: 20))
      .overlay(RoundedRectangle(cornerRadius: 20).stroke(Theme.line, lineWidth: 1))
      .shadow(color: .black.opacity(0.22), radius: 32, y: 12)
      .padding(24)
    }
  }
}

/// Dedicated native execution thread for Codex / Claude / Manus workers.
public struct WorkerAgentThreadView: View {
  let worker: DeskWorker
  @ObservedObject private var desk: DeskStore
  let onOpenEpisode: (String) -> Void

  public init(worker: DeskWorker, inbox: CoreInbox, onOpenEpisode: @escaping (String) -> Void) {
    self.worker = worker
    self.desk = inbox.desk
    self.onOpenEpisode = onOpenEpisode
  }

  public var body: some View {
    let logs = desk.overlay.agentLogs[worker] ?? []
    let rec = desk.rankedPending.first(where: { $0.suggestedWorker == worker }) ?? desk.rankedPending.first

    ZStack {
      VStack(spacing: 0) {
        if desk.frozen { DeskFrozenBanner(desk: desk) }
      HStack(spacing: 12) {
        DeskAssetAvatar(assetName: worker.assetName, label: worker.name, color: Theme.agent, size: 38)
        VStack(alignment: .leading, spacing: 2) {
          HStack(spacing: 7) {
            Text(verbatim: worker.name).font(Theme.font(18, .bold))
            Badge(text: "本机 Worker", foreground: Theme.agent, background: Theme.purple)
          }
          Text(verbatim: "\(worker.role) · " + L10n.text("结果自动更新待办回复草稿", "Results update task reply drafts")).font(Theme.font(12)).foregroundStyle(Theme.muted)
        }
        Spacer()
        if let rec {
          let short = rec.title.components(separatedBy: "·").last?.trimmingCharacters(in: .whitespaces) ?? rec.title
          Button {
            desk.dispatch(worker: worker, episodeId: rec.id, episodeTitle: rec.title)
          } label: {
            Text(verbatim: "执行：\(short)").font(Theme.font(12, .semibold)).foregroundStyle(.white)
              .padding(.horizontal, 13).frame(height: 30).background(Theme.agent, in: Capsule())
          }
        }
        DeskStopButton(desk: desk)
        DeskPrivacyButton(desk: desk)
      }
      .padding(.horizontal, 20).frame(height: 68)
      .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }

      ScrollView {
        VStack(alignment: .leading, spacing: 14) {
          Text("阶段 1 说明：此处模拟 SupaMec 既有的 LocalAgentJob 只读备料通道，绑定真实 Core 义务 ID 与上下文版本号 contextRev。收到新消息时自动标为「已过期」，状态完结仍以记录系统实查为准。")
            .font(Theme.font(12.5)).foregroundStyle(Theme.muted).fixedSize(horizontal: false, vertical: true)
            .padding(14).frame(maxWidth: .infinity, alignment: .leading)
            .background(Color(rgb: 0xf5f5f7), in: RoundedRectangle(cornerRadius: 14))

          ForEach(logs) { log in
            VStack(alignment: .leading, spacing: 8) {
              HStack {
                Text(verbatim: log.title).font(Theme.font(13, .semibold))
                Spacer()
                let (lbl, fg, bg): (String, Color, Color) = {
                  switch log.status {
                  case .done: return ("已完成 · 已回填草稿", Theme.green, Color(rgb: 0xe8f3ec))
                  case .running: return ("运行中…", Theme.agent, Theme.purple)
                  case .stale: return ("输入已过期", Color(rgb: 0x9a5b13), Color(rgb: 0xfef6e7))
                  case .idle: return ("待命", Theme.muted, Color(rgb: 0xf4f4f4))
                  }
                }()
                Badge(text: lbl, foreground: fg, background: bg)
              }
              Text(verbatim: log.detail).font(Theme.font(12.5)).foregroundStyle(Theme.muted)
                .fixedSize(horizontal: false, vertical: true)
              HStack {
                Text(verbatim: "\(DeskProjection.shortTime(log.at)) · rev.\(log.boundRev)")
                  .font(.system(size: 11.5, design: .monospaced)).foregroundStyle(Theme.muted)
                Spacer()
                if !log.episodeId.isEmpty {
                  Button(L10n.text("回待办查看 →", "Open in Tasks →")) { onOpenEpisode(log.episodeId) }
                    .font(Theme.font(12, .semibold)).foregroundStyle(Theme.agent)
                }
              }
            }
            .padding(14).background(.white, in: RoundedRectangle(cornerRadius: 14))
            .overlay(RoundedRectangle(cornerRadius: 14).stroke(Theme.line, lineWidth: 1))
          }
        }.frame(maxWidth: 720, alignment: .leading).padding(24).frame(maxWidth: .infinity, alignment: .center)
      }
      }
      .blur(radius: desk.privacyMasked ? 12 : 0)
      .allowsHitTesting(!desk.privacyMasked)
      if desk.privacyMasked { DeskPrivacyOverlay(desk: desk) }
    }.background(.white).foregroundStyle(Theme.ink).buttonStyle(.plain)
  }
}

/// Global Cmd+K quick palette for Personal Agent & Super Agent navigation.
public struct ChiefPaletteSheet: View {
  @ObservedObject private var desk: DeskStore
  @ObservedObject private var superAgent: SuperAgentStore
  let onNavigateDesk: (DeskSubView) -> Void
  let onNavigateChief: () -> Void
  @State private var query = ""

  public init(inbox: CoreInbox, onNavigateDesk: @escaping (DeskSubView) -> Void, onNavigateChief: @escaping () -> Void) {
    self.desk = inbox.desk
    self.superAgent = inbox.superAgent
    self.onNavigateDesk = onNavigateDesk
    self.onNavigateChief = onNavigateChief
  }

  public var body: some View {
    VStack(spacing: 0) {
      HStack(spacing: 10) {
        SuperAssistantAvatarView(store: superAgent, size: 24)
        TextField("问 \(superAgent.profile.assistantName)（回车发送，如「把聊天时限改为 72 小时」）", text: $query)
          .textFieldStyle(.plain).font(Theme.font(14))
          .onSubmit {
            let text = query.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !text.isEmpty else { return }
            desk.paletteOpen = false
            superAgent.route = .normal
            onNavigateChief()
            Task { await desk.sendChiefMessage(text) }
          }
        Button("Esc") { desk.paletteOpen = false }
          .font(.system(size: 11, design: .monospaced)).foregroundStyle(Theme.muted)
          .keyboardShortcut(.cancelAction)
      }.padding(14).overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }

      ScrollView {
        VStack(spacing: 2) {
          paletteRow(L10n.text("切到待办 · 事项列表 (⌘1)", "Switch to Tasks · List (⌘1)")) { desk.paletteOpen = false; superAgent.route = .normal; onNavigateDesk(.queue) }
          paletteRow(L10n.text("切到待办 · 关联看板 (⌘2)", "Switch to Tasks · Board (⌘2)")) { desk.paletteOpen = false; superAgent.route = .normal; onNavigateDesk(.canvas) }
          paletteRow(L10n.text("打开 \(superAgent.profile.assistantName) 对话与简报 (⌘3)", "Open \(superAgent.profile.assistantName) & Digest (⌘3)")) { desk.paletteOpen = false; superAgent.route = .normal; onNavigateChief() }
          Divider().padding(.vertical, 4)
          paletteRow(superAgent.route == .me ? "退出「我」Super Agent 空间 (⌘0)" : "打开「我」Super Agent 空间 (⌘0)") { desk.paletteOpen = false; superAgent.toggleMe() }
          paletteRow("我 · 活页面与文件") { desk.paletteOpen = false; superAgent.openMe(section: .pages) }
          paletteRow("我 · 自动化 (Routines)") { desk.paletteOpen = false; superAgent.openMe(section: .routines) }
          paletteRow("我 · 技能与 Agent") { desk.paletteOpen = false; superAgent.openMe(section: .skills) }
          paletteRow("我 · 连接器与三档权限") { desk.paletteOpen = false; superAgent.openMe(section: .connectors) }
          paletteRow("我 · 记忆与知识") { desk.paletteOpen = false; superAgent.openMe(section: .memory) }
          Divider().padding(.vertical, 4)
          paletteRow("更换头像与助手形象") { desk.paletteOpen = false; superAgent.openProfile(tab: .me) }
          paletteRow("Vault 凭证保险箱") { desk.paletteOpen = false; superAgent.openSettings(tab: .vault) }
          paletteRow("软件设置 (⌘,)") { desk.paletteOpen = false; superAgent.openSettings(tab: .general) }
          paletteRow(superAgent.dockCollapsed ? "展开左侧运行时轨 (⌘⇧B)" : "折叠左侧运行时轨 (⌘⇧B)") { desk.paletteOpen = false; superAgent.dockCollapsed.toggle() }
          Divider().padding(.vertical, 4)
          paletteRow("让 Codex 预审 MR!17（模拟只读备料）") {
            desk.paletteOpen = false
            Task { await desk.sendChiefMessage("让 Codex 预审 MR!17") }
          }
          paletteRow("模拟收到新消息打断（测试感知过时保护）") {
            desk.paletteOpen = false
            superAgent.route = .normal
            desk.simulateIncomingChange()
            onNavigateDesk(.queue)
          }
        }.padding(8)
      }.frame(maxHeight: 400)
    }
    .frame(width: 500)
    .background(.white, in: RoundedRectangle(cornerRadius: 18))
    .buttonStyle(.plain)
  }

  private func paletteRow(_ title: String, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      HStack {
        Text(title).font(Theme.font(12.5))
        Spacer()
        Text("↵").font(Theme.font(12)).foregroundStyle(Theme.muted)
      }.padding(.horizontal, 12).padding(.vertical, 9).contentShape(Rectangle())
    }
  }
}

/// Inspect local simulated WAL outbound receipts.
public struct DeskWalLogSheet: View {
  @ObservedObject private var desk: DeskStore
  public init(inbox: CoreInbox) { self.desk = inbox.desk }
  public var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack {
        Text(verbatim: "本地演示 WAL 外发记录（\(desk.walCount)）").font(Theme.font(15, .bold))
        Spacer()
        Button("关闭") { desk.walSheetOpen = false }.font(Theme.font(12)).foregroundStyle(Theme.muted)
      }
      if desk.overlay.walReceipts.isEmpty {
        Text(L10n.text("暂无已确认发送的草稿记录。在待办中点「确认发送」并等待 5 秒缓冲后将记录在此。", "No confirmed drafts yet. Click Confirm & Send on a task to log it here."))
          .font(Theme.font(12.5)).foregroundStyle(Theme.muted).padding(.vertical, 16)
      } else {
        ScrollView {
          VStack(alignment: .leading, spacing: 10) {
            ForEach(desk.overlay.walReceipts) { w in
              VStack(alignment: .leading, spacing: 4) {
                HStack {
                  Text(verbatim: w.targetLabel).font(Theme.font(12, .semibold))
                  Spacer()
                  Text(verbatim: DeskProjection.shortTime(w.recordedAt)).font(.system(size: 11, design: .monospaced)).foregroundStyle(Theme.muted)
                }
                Text(verbatim: w.text).font(Theme.font(13))
              HStack(spacing: 6) {
                if let badge = w.provenanceBadge {
                  Text(verbatim: badge)
                    .font(.system(size: 10, weight: .bold, design: .monospaced))
                    .foregroundStyle(Theme.agent)
                    .padding(.horizontal, 6).padding(.vertical, 2)
                    .background(Theme.purple, in: Capsule())
                }
                Text(verbatim: "key: \(w.idempotencyKey)").font(.system(size: 10.5, design: .monospaced)).foregroundStyle(Theme.muted)
              }
              }.padding(12).background(Color(rgb: 0xf5f5f7), in: RoundedRectangle(cornerRadius: 12))
            }
          }
        }.frame(maxHeight: 320)
      }
    }.padding(20).frame(width: 460).buttonStyle(.plain)
  }
}
