import SwiftUI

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
              Text(verbatim: "\(w.stamp(w.slot, english: L10n.isEnglish))\(read ? L10n.text(" · 已读", " · Read") : "")")
                .font(Theme.font(12, .semibold))
                .foregroundStyle(sel ? .white : Theme.muted)
                .padding(.horizontal, 12).frame(height: 28)
                .background(sel ? Theme.ink : Color(rgb: 0xf4f4f4), in: Capsule())
            }
          }
          Spacer()
          Text("来自 \(desk.inbox?.loadedSuperAgent?.memory.profile.assistantName ?? "Mec") 会话 · Core 真实简报").font(Theme.font(11.5)).foregroundStyle(Theme.muted)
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
                  Text("刊物内不塞重编辑表单，读完合卷即可回 Mec 会话追问。").font(Theme.font(12)).foregroundStyle(Theme.muted)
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
  @ObservedObject private var memory: DualBrainMemoryStore
  let onNavigateDesk: (DeskSubView) -> Void
  let onNavigateChief: () -> Void
  @State private var query = ""

  public init(inbox: CoreInbox, onNavigateDesk: @escaping (DeskSubView) -> Void, onNavigateChief: @escaping () -> Void) {
    self.desk = inbox.desk
    self.superAgent = inbox.superAgent
    self.memory = inbox.superAgent.memory
    self.onNavigateDesk = onNavigateDesk
    self.onNavigateChief = onNavigateChief
  }

  public var body: some View {
    VStack(spacing: 0) {
      HStack(spacing: 10) {
        SuperAssistantAvatarView(store: superAgent, size: 24)
        TextField("问 \(memory.profile.assistantName)（回车发送，如「把聊天时限改为 72 小时」）", text: $query)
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
          paletteRow(L10n.text("打开 \(memory.profile.assistantName) 对话与简报 (⌘3)", "Open \(memory.profile.assistantName) & Digest (⌘3)")) { desk.paletteOpen = false; superAgent.route = .normal; onNavigateChief() }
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

struct PendingHarnessApprovalsCard: View {
  @ObservedObject var harness: HarnessCockpitStore

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 8) {
        Image(systemName: "hand.raised.fill").foregroundStyle(Color(rgb: 0xd4892a)).font(.system(size: 12))
        Text(verbatim: "待审批 Harness 工具调用（\(harness.pendingApprovals.count)）")
          .font(Theme.font(12.5, .bold)).foregroundStyle(Color(rgb: 0x9a5b13))
        Spacer()
        Button("刷新") {
          Task { await harness.fetchPendingApprovalsFromCore() }
        }.modifier(DeskPillStyle())
      }

      ForEach(harness.pendingApprovals) { appr in
        VStack(alignment: .leading, spacing: 6) {
          HStack(spacing: 6) {
            Badge(text: appr.toolName, foreground: Color(rgb: 0x9a5b13), background: Color(rgb: 0xfef6e7))
            if let sid = appr.sessionId, !sid.isEmpty {
              Text(verbatim: sid).font(.system(size: 10.5, design: .monospaced)).foregroundStyle(Theme.muted)
            }
            Spacer()
            Text(verbatim: SuperImageHelper.relativeTime(appr.receivedAt))
              .font(Theme.font(10.5)).foregroundStyle(Theme.muted)
          }
          Text(verbatim: appr.reason)
            .font(Theme.font(12, .medium)).foregroundStyle(Theme.ink)
            .fixedSize(horizontal: false, vertical: true)
          if let args = appr.argsSummary, !args.isEmpty {
            Text(verbatim: args)
              .font(.system(size: 10.5, design: .monospaced))
              .foregroundStyle(Theme.muted)
              .lineLimit(2)
          }
          HStack(spacing: 7) {
            Button("单次允许") {
              Task {
                _ = await harness.resolveHarnessApproval(
                  approvalId: appr.approvalId,
                  decision: .approveOnce
                )
              }
            }
            .font(Theme.font(11, .semibold)).foregroundStyle(.white)
            .padding(.horizontal, 10).frame(height: 24)
            .background(Theme.ink, in: Capsule())

            Button("始终允许规则") {
              Task {
                _ = await harness.resolveHarnessApproval(
                  approvalId: appr.approvalId,
                  decision: .alwaysAllowRule
                )
              }
            }
            .font(Theme.font(11, .semibold)).foregroundStyle(Theme.agent)
            .padding(.horizontal, 10).frame(height: 24)
            .background(Theme.purple, in: Capsule())

            Button("拒绝") {
              Task {
                _ = await harness.resolveHarnessApproval(
                  approvalId: appr.approvalId,
                  decision: .deny
                )
              }
            }
            .font(Theme.font(11, .medium)).foregroundStyle(Color(rgb: 0xc0352b))
            .padding(.horizontal, 10).frame(height: 24)
            .background(Color(rgb: 0xfdeeed), in: Capsule())
          }
        }
        .padding(10)
        .background(.white, in: RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).stroke(Color(rgb: 0xe8c68e), lineWidth: 1))
      }
    }
    .padding(12)
    .background(Color(rgb: 0xfef9ef), in: RoundedRectangle(cornerRadius: 13))
    .overlay(RoundedRectangle(cornerRadius: 13).stroke(Color(rgb: 0xe8c68e), lineWidth: 1))
  }
}
