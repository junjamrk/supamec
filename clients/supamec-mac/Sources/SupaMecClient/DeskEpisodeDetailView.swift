import SwiftUI

extension PersonalDeskConversation {
  // MARK: - Unified Right Detail Workspace
  @ViewBuilder var detailPane: some View {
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
    let linked = harness.sessions(forEpisodeId: ep.id)
    let preferredRuntimeId: String = {
      let online = harness.runtimes.filter { !$0.hidden && $0.auth == .ok }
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
        Text(verbatim: "关联 Harness 会话（1:N · 共 \(linked.count) 个）")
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
          let rt = harness.runtimes.first(where: { $0.id == s.runtimeId })
          let isBlocked = s.state == .blocked
          let dotColor: Color = isBlocked ? Color(rgb: 0xd4892a)
            : s.state == .running ? Theme.agent
            : s.state == .failed ? Color(rgb: 0xc0352b)
            : Theme.green

          HStack(spacing: 8) {
            Circle().fill(dotColor).frame(width: 6.5, height: 6.5)
            if let rt {
              CliSpriteIconView(preset: rt.preset, size: 15, reduceMotion: true, muted: s.state.isTerminal)
            }
            Text(verbatim: s.summary ?? s.agentSpecId ?? s.role).font(Theme.font(12, .semibold)).lineLimit(1)
            Text(verbatim: "\(s.runtimeId) · \(s.state.rawValue)")
              .font(.system(size: 10.5, design: .monospaced))
              .foregroundStyle(Theme.muted)
              .lineLimit(1)
            Spacer(minLength: 4)
            Button(isBlocked ? "去审批 →" : "查看 →") {
              superAgent.openSession(s.sessionId)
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

      // Surface 4: Outbound Drift Guard (mec-draft-box) — never silently mutates user draft text
      if let drift = ep.driftWarning {
        VStack(alignment: .leading, spacing: 7) {
          HStack(spacing: 6) {
            Image(systemName: "exclamationmark.triangle.fill")
              .font(.system(size: 11.5))
              .foregroundStyle(Color(rgb: 0xb45309))
            Text(verbatim: "检测到关联口径已更新：\(drift.oldValue) → \(drift.newValue)")
              .font(Theme.font(12, .bold))
              .foregroundStyle(Color(rgb: 0x92400e))
              .lineLimit(2)
            Spacer()
          }
          HStack(spacing: 8) {
            Button("一键换新口径") {
              desk.applyDriftReplacement(for: ep.id)
              if editingCustom, let updated = desk.episodes.first(where: { $0.id == ep.id })?.plainDraftText {
                customDraftBuffer = updated
              }
            }
            .font(Theme.font(11.5, .semibold)).foregroundStyle(.white)
            .padding(.horizontal, 11).frame(height: 24)
            .background(Color(rgb: 0xb45309), in: Capsule())

            Button("看新拍板原话") {
              drawer = .driftQuote(drift, episodeId: ep.id)
            }
            .font(Theme.font(11.5, .semibold)).foregroundStyle(Color(rgb: 0x92400e))
            .padding(.horizontal, 10).frame(height: 24)
            .background(.white, in: Capsule())
            .overlay(Capsule().stroke(Color(rgb: 0xd97706).opacity(0.45), lineWidth: 1))
          }
        }
        .padding(11)
        .background(Color(rgb: 0xfef5e1), in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).stroke(Color(rgb: 0xf59e0b).opacity(0.45), lineWidth: 1))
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
}
