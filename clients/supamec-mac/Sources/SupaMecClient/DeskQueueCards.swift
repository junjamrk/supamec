import SupaMecAPI
import SwiftUI

/// What a queue card says about its task and the one action it offers (web app.js describeIntel, agentSuggestion).
struct DeskIntel {
  enum Action: Equatable {
    case open
    case dispatch(SessionRecord)
    case runLog(DeskJob)
    case approve
  }
  enum Tone { case warn, purple, green, neutral }

  let signal: String
  let tone: Tone
  let why: String
  let label: String
  let action: Action
  var disabled = false
}

/// web app.js buildStrategy
struct DeskStrategy {
  let headline: String
  let body: String
}

extension PersonalDeskConversation {
  private func shortTitle(_ ep: DeskEpisode) -> String {
    let last = ep.title.components(separatedBy: "·").last?.trimmingCharacters(in: .whitespaces) ?? ""
    return last.isEmpty ? ep.title : last
  }

  func assistantName(_ specId: String) -> String {
    navigation.assistants.first { $0.specId == specId }.map { sessionCatalogLabel($0.title) } ?? specId
  }

  /// The send button's state for a task (web app.js approvalControl).
  func approval(_ ep: DeskEpisode, shortcut: Bool = false) -> (disabled: Bool, label: String) {
    if let key = navigation.rows.lazy.compactMap({ $0.taskReceiptKey(for: ep) }).first { return (true, sessionText(key)) }
    if desk.episodeReply(for: ep) != nil {
      return (false, sessionText(shortcut ? "btn_confirm_send" : "btn_confirm_send_short"))
    }
    if desk.pause == .paused { return (true, sessionText("btn_stopped")) }
    if ep.staleReason != nil { return (true, sessionText("desk_action_rerun")) }
    return (true, sessionText("desk_action_unavailable"))
  }

  private func suggestion(_ ep: DeskEpisode) -> (label: String, action: DeskIntel.Action) {
    guard ep.status == .pending, let row = navigation.suggestedAssistant else {
      return (sessionText("desk_intel_open"), .open)
    }
    return (sessionText("desk_intel_check", ["name": sessionCatalogLabel(row.title)]), .dispatch(row))
  }

  func intel(_ ep: DeskEpisode) -> DeskIntel {
    let quick = desk.sortMode == .quick
    let person = ["person": ep.person]
    if ep.staleReason != nil {
      let next = suggestion(ep)
      return DeskIntel(signal: sessionText("desk_intel_stale"), tone: .warn,
                       why: sessionText("desk_intel_stale_why", person), label: next.label, action: next.action)
    }
    if let job = ep.job, job.status == .running {
      return DeskIntel(signal: sessionText("desk_intel_running", ["name": assistantName(job.agent)]), tone: .purple,
                       why: sessionText("desk_intel_running_why"), label: sessionText("desk_intel_view_log"),
                       action: .runLog(job))
    }
    if ep.job?.status == .done {
      let send = approval(ep)
      return DeskIntel(signal: sessionText("desk_intel_ready"), tone: .green,
                       why: sessionText(send.disabled ? "desk_action_review" : "desk_intel_ready_why"),
                       label: send.label, action: .approve, disabled: send.disabled)
    }
    let next = suggestion(ep)
    if ep.mergedCount > 1 {
      let n = String(ep.mergedCount)
      return DeskIntel(signal: sessionText("desk_intel_grouped", ["n": n]), tone: .green,
                       why: quick ? sessionText("desk_intel_grouped_quick", ["n": n])
                         : sessionText("desk_intel_grouped_why", ["person": ep.person, "n": n]),
                       label: next.label, action: next.action)
    }
    return DeskIntel(signal: sessionText("desk_intel_waiting", ["hours": String(ep.ageHours)]), tone: .neutral,
                     why: sessionText(quick ? "desk_intel_single_quick" : "desk_intel_single_why", person),
                     label: next.label, action: next.action)
  }

  func strategy(_ pending: [DeskEpisode]) -> DeskStrategy {
    guard let top = pending.first else {
      return DeskStrategy(headline: sessionText("desk_strategy_clear"), body: sessionText("desk_strategy_clear_body"))
    }
    if let stale = pending.first(where: { $0.staleReason != nil }) {
      return DeskStrategy(headline: sessionText("desk_strategy_stale", ["title": shortTitle(stale)]),
                          body: sessionText("desk_strategy_stale_body"))
    }
    let running = pending.filter { $0.job?.status == .running }
    if !running.isEmpty {
      var names: [String] = []
      for ep in running { let name = assistantName(ep.job!.agent); if !names.contains(name) { names.append(name) } }
      let other = pending.first { $0.job?.status != .running }
      return DeskStrategy(
        headline: sessionText("desk_strategy_running", ["names": names.joined(separator: L10n.isEnglish ? ", " : "、")]),
        body: other.map { sessionText("desk_strategy_running_other", ["title": shortTitle($0)]) }
          ?? sessionText("desk_strategy_running_body"))
    }
    let ready = pending.filter { $0.job?.status == .done && !approval($0).disabled }
    if !ready.isEmpty && ready.count == pending.count {
      return DeskStrategy(headline: sessionText("desk_strategy_all_ready", ["n": String(ready.count)]),
                          body: sessionText("desk_strategy_all_ready_body"))
    }
    if let first = ready.first {
      return DeskStrategy(headline: sessionText("desk_strategy_ready", ["n": String(ready.count)]),
                          body: sessionText("desk_strategy_ready_body", ["title": shortTitle(first)]))
    }
    switch desk.sortMode {
    case .quick:
      return DeskStrategy(headline: sessionText("desk_strategy_quick", ["title": shortTitle(top)]),
                          body: sessionText("desk_strategy_quick_body"))
    case .deadline:
      return DeskStrategy(headline: sessionText("desk_strategy_deadline", ["hours": String(top.ageHours)]),
                          body: sessionText("desk_strategy_deadline_body"))
    case .leverage:
      return DeskStrategy(
        headline: sessionText("desk_strategy_next", ["title": shortTitle(top)]),
        body: desk.mergedSaved > 0 ? sessionText("desk_strategy_merged_body", ["n": String(desk.mergedSaved)])
          : sessionText("desk_strategy_ordered_body"))
    }
  }

  func strategyCard(_ pending: [DeskEpisode], context: SessionContext) -> some View {
    let plan = strategy(pending)
    return VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 6) {
        if let chief = navigation.chief { NativeSessionIcon(row: chief, size: 20) }
        Text(sessionText("desk_strategy_title")).font(Theme.font(11.5, .bold)).foregroundStyle(Theme.agent)
        Spacer()
        Text(verbatim: sessionText("desk_strategy_count", ["n": String(pending.count)]))
          .font(.system(size: 11, design: .monospaced)).foregroundStyle(Theme.muted)
      }
      Text(verbatim: plan.headline).font(Theme.font(14, .bold)).fixedSize(horizontal: false, vertical: true)
      Text(verbatim: plan.body).font(Theme.font(11.5)).foregroundStyle(Theme.muted)
        .fixedSize(horizontal: false, vertical: true)
      NativeDeskPrecheck(context: context, pending: pending)
    }
    .padding(12)
    .background(DeskColors.suggestionBackground, in: RoundedRectangle(cornerRadius: 16))
    .overlay(RoundedRectangle(cornerRadius: 16).stroke(Theme.agent.opacity(0.22), lineWidth: 1))
  }

  private func colors(_ tone: DeskIntel.Tone) -> (Color, Color) {
    switch tone {
    case .warn: return (DeskColors.warning, DeskColors.warningBackground)
    case .purple: return (Theme.agent, Theme.purple)
    case .green: return (Theme.green, DeskColors.successBackground())
    case .neutral: return (Theme.muted, DeskColors.control())
    }
  }

  private func perform(_ action: DeskIntel.Action, on ep: DeskEpisode) {
    switch action {
    case .open: desk.selectedId = ep.id
    case .dispatch(let row): if let specId = row.specId { superAgent.requestDispatch(specId: specId, episodeId: ep.id) }
    case .runLog(let job):
      if let session = job.sessionId { superAgent.openSession(session) } else { desk.selectedId = ep.id }
    case .approve:
      desk.selectedId = ep.id
      desk.startApproveBuffer(for: ep)
    }
  }

  func smartQueueCard(ep: DeskEpisode, rank: Int) -> some View {
    let active = ep.id == desk.selectedId
    let fading = desk.fadingOutIds.contains(ep.id)
    let info = intel(ep)
    let (tint, fill) = colors(info.tone)

    return Button { desk.selectedId = ep.id } label: {
      VStack(alignment: .leading, spacing: 7) {
        HStack(spacing: 6) {
          Text(verbatim: String(format: "%02d", rank))
            .font(.system(size: 11.5, weight: .bold, design: .monospaced)).foregroundStyle(Theme.muted)
          Badge(text: info.signal, foreground: tint, background: fill)
          Spacer(minLength: 4)
          Text(verbatim: ep.person).font(Theme.font(11.5)).foregroundStyle(Theme.muted).lineLimit(1)
        }
        Text(verbatim: ep.title).font(Theme.font(14, .bold)).lineLimit(2).multilineTextAlignment(.leading)
        Text(verbatim: info.why).font(Theme.font(12)).foregroundStyle(Theme.muted).lineLimit(2)
          .multilineTextAlignment(.leading)
        if ep.job?.status == .running {
          DeskProgressBar(value: nil, tint: Theme.agent)
        }
        HStack {
          Spacer()
          Text(verbatim: "\(ep.ageHours)h").font(.system(size: 11.5, design: .monospaced)).foregroundStyle(Theme.muted)
        }
        .frame(height: 26)
      }
      .padding(12)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(active ? Theme.purple : Theme.surface, in: RoundedRectangle(cornerRadius: 16))
      .overlay(RoundedRectangle(cornerRadius: 16).stroke(active ? Theme.agent : Theme.line, lineWidth: active ? 1.3 : 1))
      .contentShape(RoundedRectangle(cornerRadius: 16))
    }
    .accessibilityIdentifier("queue.card." + ep.id)
    .accessibilityAddTraits(active ? .isSelected : [])
    .overlay(alignment: .bottomLeading) {
      HStack(spacing: 6) {
        cardAction(info, ep: ep)
        Button { Task { await desk.markDone(ep) } } label: {
          Text(sessionText("desk_mark_done")).font(Theme.font(11.5, .semibold)).foregroundStyle(Theme.muted)
            .padding(.horizontal, 10).frame(height: 26).background(DeskColors.control(), in: Capsule())
        }
        .fixedSize()
        .accessibilityIdentifier("queue.done." + ep.id)
      }
      .padding(.leading, 12).padding(.bottom, 12)
    }
    .shadow(color: active ? Theme.agent.opacity(0.08) : .clear, radius: 8, y: 2)
    .opacity(fading ? 0 : 1)
    .scaleEffect(fading ? 0.96 : 1)
    .animation(reduceMotion ? nil : .easeOut(duration: 0.4), value: fading)
    .deskEpisodeDrag(ep)
  }

  private func cardAction(_ info: DeskIntel, ep: DeskEpisode) -> some View {
    Button { perform(info.action, on: ep) } label: {
      HStack(spacing: 5) {
        if case .dispatch(let row) = info.action { NativeSessionIcon(row: row, size: 15) }
        Text(verbatim: info.label)
      }
      .font(Theme.font(11.5, .semibold))
      .foregroundStyle(info.action == .approve ? Theme.surface : info.disabled ? Theme.muted : Theme.agent)
      .padding(.horizontal, 10).frame(height: 26)
      .background(info.action == .approve ? (info.disabled ? Theme.muted.opacity(0.35) : Theme.ink)
                  : Theme.purple, in: Capsule())
    }
    .disabled(info.disabled)
    .fixedSize()
  }

  func compactQueueRow(_ ep: DeskEpisode) -> some View {
    let active = ep.id == desk.selectedId
    return Button { desk.selectedId = ep.id } label: {
      HStack(spacing: 6) {
        VStack(alignment: .leading, spacing: 3) {
          Text(verbatim: ep.title).font(Theme.font(12, .semibold)).lineLimit(1)
          Text(verbatim: ep.tag).font(Theme.font(11)).foregroundStyle(Theme.muted).lineLimit(1)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        Badge(text: ep.stageLabel, foreground: ep.status == .done ? Theme.green : Theme.muted,
              background: ep.status == .done ? DeskColors.successBackground() : DeskColors.control())
      }
      .padding(.horizontal, 8).padding(.vertical, 6)
      .background(active ? Theme.purple : Color.clear, in: RoundedRectangle(cornerRadius: 10))
      .overlay(RoundedRectangle(cornerRadius: 10).stroke(active ? Theme.agent : .clear, lineWidth: 1))
      .contentShape(Rectangle())
    }
    .accessibilityIdentifier("queue.card." + ep.id)
    .opacity(desk.fadingOutIds.contains(ep.id) ? 0 : 1)
    .deskEpisodeDrag(ep)
  }

  func neutralPill(_ text: String) -> some View {
    Text(verbatim: text).font(Theme.font(11.5)).foregroundStyle(Theme.muted)
      .padding(.horizontal, 8).padding(.vertical, 2)
      .background(DeskColors.control(), in: Capsule())
  }
}
