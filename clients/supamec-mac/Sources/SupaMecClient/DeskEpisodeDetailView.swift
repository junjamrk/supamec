import SwiftUI

extension PersonalDeskConversation {
  @ViewBuilder var detailPane: some View {
    if let ep = desk.selectedEpisode {
      ScrollView {
        VStack(alignment: .leading, spacing: 18) {
          VStack(alignment: .leading, spacing: 6) {
            DeskFlowLayout(spacing: 8, lineSpacing: 6) {
              Text(verbatim: ep.stageLabel)
                .font(Theme.font(12, .semibold))
                .foregroundStyle(ep.status == .pending ? Theme.agent : ep.status == .done ? Theme.green : Theme.muted)
                .padding(.horizontal, 10).padding(.vertical, 3)
                .background(ep.status == .pending ? Theme.purple : ep.status == .done ? DeskColors.successBackground() : DeskColors.control(), in: Capsule())
              Text(verbatim: ep.ownerLabel).font(Theme.font(12)).foregroundStyle(Theme.muted)
              ForEach(Array(ep.subBadges.enumerated()), id: \.offset) { _, b in neutralPill(b) }
              Button(sessionText("desk_detail_locate")) { desk.jumpToCanvas(episodeId: ep.id) }
                .font(Theme.font(12, .semibold)).foregroundStyle(Theme.agent)
            }
            Text(verbatim: ep.title).font(Theme.font(22, .bold)).tracking(-0.3)
          }

          if let stale = ep.staleReason {
            Label(stale, systemImage: "exclamationmark.triangle")
              .font(Theme.font(12, .medium)).foregroundStyle(DeskColors.warning)
              .fixedSize(horizontal: false, vertical: true)
              .padding(14).frame(maxWidth: .infinity, alignment: .leading)
              .background(DeskColors.warningBackground, in: RoundedRectangle(cornerRadius: 16))
          }

          contextCard(ep)

          if ep.status == .pending {
            delegationCard(ep)
            if let key = navigation.rows.lazy.compactMap({ $0.taskReceiptKey(for: ep) }).first {
              Text(sessionText(key)).font(Theme.font(13, .semibold))
                .padding(16).frame(maxWidth: .infinity, alignment: .leading)
                .background(Theme.surface, in: RoundedRectangle(cornerRadius: 16))
                .overlay(RoundedRectangle(cornerRadius: 16).stroke(Theme.line, lineWidth: 1))
            } else if let segments = ep.draftSegments {
              replyDraftCard(ep, segments: segments)
            }
          } else {
            settledStatusCard(ep)
          }

          timelineSection(ep)
        }
        .frame(maxWidth: 740, alignment: .leading)
        .padding(.horizontal, 26).padding(.vertical, 22)
        .frame(maxWidth: .infinity, alignment: .center)
      }
      .id(ep.id)
    } else if desk.loading {
      ProgressView(sessionText("desk_detail_loading")).controlSize(.small)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    } else {
      Text(sessionText("desk_detail_no_selection")).font(Theme.font(14)).foregroundStyle(Theme.muted)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
  }

  private func contextCard(_ ep: DeskEpisode) -> some View {
    VStack(alignment: .leading, spacing: 9) {
      HStack {
        Text(sessionText("desk_detail_context")).font(Theme.font(12, .bold))
        Spacer()
        Text(sessionText("desk_detail_linked")).font(Theme.font(11.5)).foregroundStyle(Theme.muted)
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
    .background(DeskColors.inset, in: RoundedRectangle(cornerRadius: 16))
    .overlay(RoundedRectangle(cornerRadius: 16).stroke(Theme.line, lineWidth: 1))
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("detail.context")
  }

  private func delegationCard(_ ep: DeskEpisode) -> some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack {
        Text(sessionText("desk_detail_delegate")).font(Theme.font(12, .bold))
        Spacer()
        Text(sessionText("desk_detail_precheck")).font(Theme.font(11.5)).foregroundStyle(Theme.muted)
      }
      NativeDeskDispatch(store: superAgent, episodeId: ep.id, inline: true)
      if let job = ep.job {
        VStack(alignment: .leading, spacing: 8) {
          HStack(spacing: 8) {
            if let row = navigation.assistants.first(where: { $0.specId == job.agent }) {
              NativeSessionIcon(row: row, size: 20)
            }
            Text(verbatim: job.summary).font(Theme.font(12.5, .semibold)).lineLimit(2)
            Spacer(minLength: 4)
            if let session = job.sessionId {
              Button(sessionText("desk_detail_open_run")) { superAgent.openSession(session) }
                .font(Theme.font(12, .semibold)).foregroundStyle(Theme.agent)
            }
          }
          if job.status == .running {
            DeskProgressBar(value: nil, tint: Theme.agent)
          }
        }
        .padding(11)
        .background(DeskColors.control(light: 0xfafafb), in: RoundedRectangle(cornerRadius: 12))
      } else {
        Text(sessionText("desk_dispatch_hint")).font(Theme.font(11.5)).foregroundStyle(Theme.muted)
          .fixedSize(horizontal: false, vertical: true)
      }
      linkedSessionsStrip(ep)
    }
    .padding(16)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(Theme.surface, in: RoundedRectangle(cornerRadius: 16))
    .overlay(RoundedRectangle(cornerRadius: 16).stroke(Theme.line, lineWidth: 1))
  }

  private func sessionStateLabel(_ state: HarnessSessionState) -> String {
    switch state {
    case .queued: return sessionText("macDeskQueued")
    case .running: return sessionText("rtui_running")
    case .waiting: return sessionText("mobile_waiting")
    case .blocked: return sessionText("rtui_blocked")
    case .completed: return sessionText("rtui_done")
    case .failed: return sessionText("rtui_failed")
    case .killed, .stopped: return sessionText("rtui_stopped")
    }
  }

  private func linkedSessionsStrip(_ ep: DeskEpisode) -> some View {
    let runIds = Set(harness.harnessRuns.filter { $0.originRef == ep.primary.id }.map(\.runId))
    let linked = harness.harnessSessions.filter { runIds.contains($0.runId) }
    return VStack(alignment: .leading, spacing: 7) {
      Divider()
      HStack {
        Text(sessionText("rtui_linked_count", ["n": String(linked.count)]))
          .font(Theme.font(11.5, .bold))
        Spacer()
        Text(sessionText("rtui_drag_hint")).font(Theme.font(11)).foregroundStyle(Theme.muted).lineLimit(1)
      }
      ForEach(linked) { session in
        let blocked = session.state == .blocked
        let color: Color = blocked ? Color(rgb: 0xd4892a) : session.state == .failed ? Color(rgb: 0xc0352b)
          : session.state == .completed ? Theme.green : session.state.isActive ? Theme.agent : Theme.muted
        Button { superAgent.openSession(session.sessionId) } label: {
          HStack(spacing: 8) {
            Circle().fill(color).frame(width: 7, height: 7)
            VStack(alignment: .leading, spacing: 3) {
              Text(verbatim: session.summary ?? session.agentSpecId ?? session.role)
                .font(Theme.font(12, .semibold)).lineLimit(2)
              Text(verbatim: "\(session.runtimeId) · \(sessionStateLabel(session.state))")
                .font(.system(size: 10.5, design: .monospaced)).foregroundStyle(Theme.muted)
            }
            Spacer(minLength: 4)
            Text(sessionText(blocked ? "rtui_approval" : "rtui_view"))
              .font(Theme.font(11.5, .semibold)).foregroundStyle(blocked ? color : Theme.agent)
            Image(systemName: "chevron.right").font(.system(size: 10)).foregroundStyle(Theme.muted)
          }
          .padding(10)
          .background(blocked ? DeskColors.noteBackground : DeskColors.control(light: 0xfafafb), in: RoundedRectangle(cornerRadius: 11))
          .contentShape(Rectangle())
        }
      }
    }
  }

  private func replyDraftCard(_ ep: DeskEpisode, segments: [DeskDraftSegment]) -> some View {
    let citations = segments.compactMap(\.citation)
    let activeCite = citations.first(where: { $0.id == activeCiteId })
    let send = approval(ep, shortcut: true)
    let canSend = !send.disabled && !desk.episodeReplyBusy && desk.currentRedLineApproval == nil && desk.pendingUndo == nil

    return VStack(alignment: .leading, spacing: 11) {
      HStack(spacing: 8) {
        Text(verbatim: "② " + sessionText("conv_draft")).font(Theme.font(12, .bold)).fixedSize()
        Text(verbatim: ep.targetLabel).font(Theme.font(12)).foregroundStyle(Theme.muted).lineLimit(1)
        Spacer(minLength: 6)
        Text(sessionText("desk_detail_cite_hint")).font(Theme.font(11.5)).foregroundStyle(Theme.muted).lineLimit(1)
      }

      if let drift = ep.driftWarning {
        let driftInk = DeskColors.isDark ? DeskColors.warning : Color(rgb: 0x92400e)
        VStack(alignment: .leading, spacing: 7) {
          HStack(spacing: 6) {
            Image(systemName: "exclamationmark.triangle.fill")
              .font(.system(size: 11.5))
              .foregroundStyle(DeskColors.isDark ? DeskColors.warning : Color(rgb: 0xb45309))
            Text(verbatim: sessionText("macDeskChangedValue", ["old": drift.oldValue, "new": drift.newValue]))
              .font(Theme.font(12, .bold))
              .foregroundStyle(driftInk)
              .lineLimit(2)
            Spacer()
          }
          HStack(spacing: 8) {
            Button(sessionText("macDeskReplace")) {
              desk.applyDriftReplacement(for: ep.id)
            }
            .font(Theme.font(11.5, .semibold)).foregroundStyle(.white)
            .padding(.horizontal, 11).frame(height: 24)
            .background(Color(rgb: 0xb45309), in: Capsule())

            Button(sessionText("macDeskQuote")) {
              drawer = .driftQuote(drift, episodeId: ep.id)
            }
            .font(Theme.font(11.5, .semibold)).foregroundStyle(driftInk)
            .padding(.horizontal, 10).frame(height: 24)
            .background(Theme.surface, in: Capsule())
            .overlay(Capsule().stroke(Color(rgb: 0xd97706).opacity(0.45), lineWidth: 1))
          }
        }
        .padding(11)
        .background(DeskColors.isDark ? DeskColors.warningBackground : Color(rgb: 0xfef5e1), in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).stroke(Color(rgb: 0xf59e0b).opacity(0.45), lineWidth: 1))
      }

      if let draft = ep.customDraft {
        TextEditor(text: Binding(
          get: { desk.overlay.customDrafts[ep.id] ?? draft },
          set: { desk.setCustomDraft($0, for: ep.id, feedback: ep.feedback) }
        ))
        .font(Theme.font(14))
        .scrollContentBackground(.hidden)
        .frame(minHeight: 72, maxHeight: 110)
        .padding(10)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).stroke(Theme.ink, lineWidth: 1.15))
      } else {
        VStack(alignment: .leading, spacing: 9) {
          styledDraftText(segments)
            .font(Theme.font(14)).lineSpacing(4)
            .fixedSize(horizontal: false, vertical: true)
            .opacity(ep.staleReason == nil ? 1 : 0.5)
          // SwiftUI text cannot host tappable spans, so each cited span is also a chip below the draft.
          DeskFlowLayout(spacing: 6, lineSpacing: 5) {
            ForEach(citations) { cite in
              let isSel = activeCiteId == cite.id
              Button {
                activeCiteId = isSel ? nil : cite.id
              } label: {
                Text(verbatim: "\(cite.kind) · \(cite.label)").font(Theme.font(11.5, .medium))
                  .foregroundStyle(Theme.agent)
                  .padding(.horizontal, 8).padding(.vertical, 3)
                  .background(Theme.agent.opacity(isSel ? 0.2 : 0.09), in: RoundedRectangle(cornerRadius: 6))
                  .overlay(RoundedRectangle(cornerRadius: 6).stroke(Theme.agent, style: StrokeStyle(lineWidth: 1, dash: [3, 2])))
              }
            }
            Button(sessionText("setup_edit")) {
              activeCiteId = nil
              desk.setCustomDraft(ep.plainDraftText, for: ep.id)
            }.font(Theme.font(11.5)).foregroundStyle(Theme.muted).padding(.horizontal, 6)
          }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: 18))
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
            let next = kw.hours == 48 ? 72 : 48
            Button(sessionText("desk_detail_revise_hours", ["hours": String(next)])) {
              activeCiteId = nil
              Task { await desk.reviseKnowledge(kw, hours: next, episodeId: ep.id) }
            }.modifier(DeskPillStyle())
          }
          if let item = cite.obligationItem, let entry = cite.historyEntry, let obs = cite.observationRef {
            Button(sessionText("desk_detail_view_observation")) { drawer = .observation(item: item, entry: entry, ref: obs) }
              .modifier(DeskPillStyle())
          }
          if let item = cite.obligationItem, let msg = cite.messageRef {
            Button(sessionText("desk_detail_find_message")) { drawer = .message(item: item, ref: msg) }
              .modifier(DeskPillStyle())
          }
        }
        .padding(11)
        .background(Theme.purple, in: RoundedRectangle(cornerRadius: 12))
      }

      if let fb = ep.feedback {
        Text(verbatim: fb).font(Theme.font(12, .semibold)).foregroundStyle(Theme.green)
      }

      VStack(alignment: .leading, spacing: 7) {
        if desk.rewriteGeneration != nil {
          Text(sessionText("mac_assistant_wait")).font(.caption).foregroundStyle(.secondary)
        } else if let error = desk.rewriteError {
          Text(verbatim: error).font(.caption).foregroundStyle(DeskColors.warning)
        }
        DeskFlowLayout(spacing: 7, lineSpacing: 6) {
          TextField(sessionText("desk_detail_revise_hint"), text: $inlinePrompt)
            .textFieldStyle(.plain).font(Theme.font(12))
            .padding(.horizontal, 12).frame(width: 260, height: 30)
            .overlay(Capsule().stroke(Theme.line, lineWidth: 1))
            .onSubmit {
              let cmd = inlinePrompt.trimmingCharacters(in: .whitespacesAndNewlines)
              guard !cmd.isEmpty else { return }
              if desk.rewriteDraftViaChief(episode: ep, instruction: cmd) { inlinePrompt = "" }
            }
          ForEach(["desk_tone_soft", "desk_tone_short"], id: \.self) { key in
            Button(sessionText(key)) {
              desk.rewriteDraftViaChief(episode: ep, instruction: sessionText(key))
            }.modifier(DeskPillStyle())
          }
          if ep.customDraft != nil {
            Button(sessionText("macDeskRestoreDraft")) {
              desk.setCustomDraft(nil, for: ep.id)
            }.modifier(DeskPillStyle())
          }
        }
      }
      .disabled(desk.rewriteGeneration != nil || desk.episodeReplyBusy || desk.pendingRedLineApproval != nil || desk.pendingUndo != nil)

      Divider()

      DeskFlowLayout(spacing: 8, lineSpacing: 8) {
        Button {
          desk.startApproveBuffer(for: ep)
        } label: {
          Text(verbatim: send.label)
            .font(Theme.font(12, .semibold))
            .foregroundStyle(canSend ? Theme.surface : Theme.muted)
            .padding(.horizontal, 15).frame(height: 32)
            .background(canSend ? Theme.ink : DeskColors.control(light: 0xf0f0f2), in: Capsule())
        }
        .disabled(!canSend)
        .keyboardShortcut(.return, modifiers: .command)
        .accessibilityIdentifier("detail.send")

        Menu {
          Button(sessionText("desk_snooze_hour")) {
            Task { await desk.applyCoreSnooze(ep, choice: .hour, label: sessionText("desk_snooze_hour")) }
          }
          Button(sessionText("desk_snooze_tomorrow")) {
            Task { await desk.applyCoreSnooze(ep, choice: .tomorrow, label: sessionText("desk_snooze_tomorrow")) }
          }
          Button(sessionText("desk_snooze_complete")) {
            Task { await desk.applyCoreSnooze(ep, choice: .completion, label: sessionText("desk_snooze_complete")) }
          }
          ForEach(ep.primary.offeredReplies) { target in
            let label = sessionText("desk_snooze_reply", ["label": target.label])
            Button(label) { Task { await desk.applyCoreSnooze(ep, choice: .reply(target.token), label: label) } }
          }
          Button(sessionText("desk_snooze_evening")) {
            Task { await desk.applyCoreSnooze(ep, choice: .evening, label: sessionText("desk_snooze_evening")) }
          }
        } label: {
          Text(sessionText("desk_snooze_menu"))
            .font(Theme.font(12, .medium)).foregroundStyle(Theme.ink)
            .padding(.horizontal, 12).frame(height: 32)
            .background(DeskColors.control(), in: Capsule())
        }.menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
          .disabled(ep.primary.actionVersion == nil)
          .accessibilityIdentifier("detail.snooze")

        Button(sessionText("desk_detail_mute_similar")) {
          drawer = .ruleEditor(itemId: ep.primary.id)
        }
        .font(Theme.font(12, .medium)).foregroundStyle(Theme.muted)
        .padding(.horizontal, 12).frame(height: 32)
        .background(DeskColors.control(), in: Capsule())

        if !send.disabled {
          Text(sessionText("desk_undo_hint")).font(Theme.font(11.5)).foregroundStyle(Theme.muted)
        }
      }
    }
    .padding(16)
    .background(Theme.surface, in: RoundedRectangle(cornerRadius: 16))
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
    if let wal = ep.walReceipt {
      summary = sessionText("macDeskSentAt", ["time": DeskProjection.shortTime(wal.recordedAt)])
    } else if ep.coreBucket == .snoozed {
      summary = sessionText("desk_detail_snoozed", ["tag": ep.tag])
    } else if ep.status == .done {
      summary = sessionText("desk_detail_completed")
    } else {
      summary = sessionText("desk_detail_monitoring")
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
        Button(sessionText("desk_detail_undo_snooze")) { Task { await desk.applyCoreAction(ep, choice: .undo) } }
          .font(Theme.font(12, .semibold)).foregroundStyle(Theme.agent)
          .padding(.horizontal, 11).frame(height: 28).background(Theme.purple, in: Capsule())
      }
      if ep.coreBucket == .snoozed {
        Button(sessionText("desk_detail_resume")) { Task { await desk.applyCoreAction(ep, choice: .resume) } }
          .font(Theme.font(12, .semibold)).foregroundStyle(Theme.surface)
          .padding(.horizontal, 11).frame(height: 28).background(Theme.ink, in: Capsule())
      }
    }
    .padding(14)
    .overlay(RoundedRectangle(cornerRadius: 16).stroke(Theme.line, style: StrokeStyle(lineWidth: 1, dash: [4, 3])))
  }

  private func timelineSection(_ ep: DeskEpisode) -> some View {
    DisclosureGroup(isExpanded: $timelineExpanded) {
      VStack(alignment: .leading, spacing: 14) {
        ForEach(ep.timeline) { row in
          HStack(alignment: .top, spacing: 12) {
            Circle().stroke(Theme.agent, lineWidth: 2).background(Circle().fill(Theme.surface))
              .frame(width: 9, height: 9).padding(.top, 4)
            VStack(alignment: .leading, spacing: 3) {
              DeskFlowLayout(spacing: 7, lineSpacing: 4) {
                Text(verbatim: DeskProjection.shortTime(row.at))
                  .font(.system(size: 11.5, design: .monospaced)).foregroundStyle(Theme.muted)
                Text(verbatim: row.actor).font(Theme.font(12, .semibold))
                neutralPill(row.kind)
                if let item = row.item, let entry = row.entry, let obs = row.observationRef {
                  Button(sessionText("desk_detail_view_observation")) { drawer = .observation(item: item, entry: entry, ref: obs) }
                    .font(Theme.font(12, .semibold)).foregroundStyle(Theme.agent)
                }
                if let item = row.item, let msg = row.messageRef {
                  Button(sessionText("desk_detail_view_thread")) { drawer = .message(item: item, ref: msg) }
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
      .padding(.top, 12)
      .overlay(alignment: .leading) {
        Rectangle().fill(Theme.line).frame(width: 2).padding(.leading, 7.5).padding(.top, 18).padding(.bottom, 6)
      }
    } label: {
      HStack {
        Text(sessionText("desk_detail_history", ["n": String(ep.timeline.count)])).font(Theme.font(12, .bold))
        Spacer()
        Text(sessionText("desk_detail_synced")).font(Theme.font(11.5)).foregroundStyle(Theme.muted)
      }
      .contentShape(Rectangle())
    }
    .padding(14)
    .background(Theme.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(Theme.line, lineWidth: 1))
  }
}
