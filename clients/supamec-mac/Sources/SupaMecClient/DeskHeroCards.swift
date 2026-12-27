import SupaMecAPI
import SwiftUI

/// The three pinned cards above the session list (web app.js renderSidebar, session-view.js): Mec, clues and tasks,
/// and the Brain.
@MainActor
struct DeskPinnedRows: View {
  let context: SessionContext
  let reduced: Bool
  @State private var pulse = false
  @State private var tidied = 0
  @ObservedObject private var desk: DeskStore
  @ObservedObject private var navigation: SessionNavigation
  @ObservedObject private var memory: DualBrainMemoryStore
  @ObservedObject private var harness: HarnessCockpitStore
  @ObservedObject private var agents: NativeAgentConnection

  init(context: SessionContext, reduced: Bool) {
    self.context = context
    self.reduced = reduced
    desk = context.desk
    navigation = context.navigation
    memory = context.store.memory
    harness = context.store.harness
    agents = context.navigation.agents
  }

  var body: some View {
    VStack(spacing: 6) {
      if let chief = navigation.chief { mecCard(chief) }
      tasksCard
      if let brain = navigation.rows.first(where: { $0.kind == .brain }) { brainCard(brain) }
    }
  }

  private func mecCard(_ chief: SessionRecord) -> some View {
    let active = navigation.current?.id == chief.id || navigation.selection == .briefings
    return Button { navigation.open(chief.id) } label: {
      VStack(alignment: .leading, spacing: 10) {
        HStack(spacing: 10) {
          Button { context.store.openProfile(tab: .assistant) } label: {
            ZStack {
              Circle().stroke(Theme.green.opacity(pulse ? 0.12 : 0.48), lineWidth: 1.6)
                .frame(width: pulse ? 50 : 42, height: pulse ? 50 : 42)
              NativeLivingMecAvatar(memory: memory, size: 40)
            }.frame(width: 44, height: 44)
          }
          .buttonStyle(.plain).help(sessionText("avatar_tip"))
          VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 4) {
              NativeMecName(memory: memory, size: 15)
              Spacer(minLength: 4)
              if let badge {
                Text(sessionText(badge.key))
                  .font(Theme.font(10, .bold)).foregroundStyle(badge.color)
                  .padding(.horizontal, 6).frame(height: 17)
                  .background(badge.color.opacity(0.12), in: Capsule())
              }
            }
            Text(navigation.briefingAt == nil ? sessionText("mec_sub_default")
                 : sessionText("mec_sub_ready", ["tab": sessionText("brief_name")]))
              .font(Theme.font(11.5)).foregroundStyle(.secondary).lineLimit(1)
          }
        }
        HStack(spacing: 8) {
          ChiefPulseLine(reduced: reduced).frame(width: 36, height: 14)
          TimelineView(.periodic(from: .now, by: 2.8)) { tick in
            let lines = pulseLines
            Text(verbatim: lines[Int(tick.date.timeIntervalSinceReferenceDate / 2.8) % lines.count])
              .font(Theme.font(11, .semibold)).foregroundStyle(Theme.ink).lineLimit(1)
          }
          Spacer(minLength: 0)
        }
        .padding(.horizontal, 9).frame(height: 26)
        .background(Theme.surface.opacity(0.7), in: RoundedRectangle(cornerRadius: 8))
        HStack(spacing: 6) {
          chip(Text(verbatim: String(needs)).bold().foregroundColor(Theme.agent) + Text(verbatim: " " + sessionText("need_you")))
          chip(Text(verbatim: String(suggestions)).bold().foregroundColor(Theme.agent) + Text(verbatim: " " + sessionText("suggestions")))
          chip(Text(verbatim: sessionText("brief_name") + " " + briefingTime))
            .help(navigation.nextBriefingAt.map { sessionText("next_briefing", ["stamp": nativeAutomationStamp($0)]) } ?? "")
        }
      }.padding(13).frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .background(
      LinearGradient(colors: [Theme.green.opacity(0.11), Theme.agent.opacity(0.065)],
                     startPoint: .topLeading, endPoint: .bottomTrailing),
      in: RoundedRectangle(cornerRadius: 16)
    )
    .overlay(border(active, 16))
    .accessibilityIdentifier("pinned.chief")
    .accessibilityAddTraits(active ? .isSelected : [])
    .onAppear {
      if !reduced {
        withAnimation(.easeInOut(duration: 1.6).repeatForever(autoreverses: true)) { pulse = true }
      }
    }
  }

  private func chip(_ text: Text) -> some View {
    text.font(Theme.font(10.5)).foregroundStyle(Theme.ink).lineLimit(1).minimumScaleFactor(0.85)
      .padding(.horizontal, 5).frame(maxWidth: .infinity).frame(height: 24)
      .background(Theme.surface, in: Capsule())
      .overlay(Capsule().stroke(Theme.line, lineWidth: 1))
  }

  private var badge: (key: String, color: Color)? {
    if desk.chiefUnread { return ("live_new_report", Theme.green) }
    switch agents.status {
    case .unknown: return nil
    case .missing: return ("agent_badge_missing", DeskColors.warning)
    case .broken: return ("agent_badge_broken", DeskColors.warning)
    case .connected: return ("live_badge", Theme.green)
    }
  }

  /// The rotating status line under Mec's name (web app.js buildMecPulseLines). While nothing can answer, it says only that.
  private var pulseLines: [String] {
    let thinking: String
    switch agents.status {
    case .missing: return [sessionText("agent_line_missing")]
    case let .broken(name, state): return [sessionText(state == .signedOut ? "agent_line_signed_out" : "agent_line_broken", ["name": name])]
    case let .connected(name): thinking = sessionText("agent_line_connected", ["name": name])
    case .unknown: thinking = sessionText("agent_line_checking")
    }
    let working = harness.activeExecutions.first
    let title = working.map { run in harness.harnessRuns.first { $0.runId == run.session.runId }?.title ?? run.session.role }
    return [
      sessionText("pulse_filter", ["n": String(desk.mergedSaved)]),
      title.map { sessionText("pulse_subagent", ["title": $0]) } ?? thinking,
      sessionText("pulse_memory", ["n": String(memory.memorySentences.count)]),
    ]
  }

  /// The briefing's time of day (web workspace.js briefingTime): the latest briefing, else the next one.
  private var briefingTime: String {
    guard let at = navigation.briefingAt ?? navigation.nextBriefingAt else { return "" }
    let formatter = DateFormatter()
    formatter.dateFormat = "HH:mm"
    return formatter.string(from: Date(timeIntervalSince1970: Double(at) / 1000))
  }

  private var needs: Int {
    guard let chief = navigation.chief else { return desk.pendingCount }
    return chief.attention == .needs ? chief.attentionCount : 0
  }

  private var suggestions: Int {
    if let chief = navigation.chief, chief.attention == .suggest { return chief.attentionCount }
    return navigation.rows.filter { $0.attention == .suggest && !$0.muted }.reduce(0) { $0 + $1.attentionCount }
  }

  private var tasksCard: some View {
    let active = navigation.selection == .desk
    let executions = harness.activeExecutions
    let blocked = executions.filter(\.blocked).count
    let running = executions.count - blocked
    let subtitle = blocked > 0 ? sessionText("tasks_sub_blocked", ["n": String(blocked)])
      : running > 0 ? sessionText("tasks_sub_running", ["n": String(running)]) : sessionText("tasks_sub_default")
    return pinned(sessionText("clues_tasks"), symbol: "point.3.connected.trianglepath.dotted", helpText: subtitle,
                  active: active) {
      if desk.pendingCount > 0 {
        NativeAttentionCount(count: desk.pendingCount)
      } else {
        Text(sessionText("tasks_all_clear")).font(Theme.font(11, .bold)).foregroundStyle(Theme.green)
      }
    } open: {
      navigation.showDesk()
    }
    .accessibilityIdentifier("pinned.desk")
  }

  private func brainCard(_ brain: SessionRecord) -> some View {
    pinned(sessionText("brain_home"), symbol: "brain", helpText: sessionText("brain_home_about"),
           active: navigation.current?.id == brain.id) {
      if !brain.muted && brain.attention != .quiet {
        NativeAttention(row: brain)
      } else if tidied > 0 {
        Text(sessionText("brain_tidied", ["n": String(tidied)])).font(Theme.font(11, .bold)).foregroundStyle(Theme.green)
      }
    } open: {
      navigation.open(brain.id)
    }
    .accessibilityIdentifier("pinned.brain")
    .task(id: navigation.invalidation) { await loadTidied() }
  }

  /// Pages the Brain's overnight upkeep updated in the last day (web workspace.js brain.summary.tidied).
  private func loadTidied() async {
    guard let feed = try? await context.client.send(CoreAPI.getLearningFeed()), !Task.isCancelled else { return }
    let since = Int(Date().timeIntervalSince1970 * 1000) - 86_400_000
    tidied = feed.items.filter { $0.kind == .dream && $0.state == .applied && $0.at > since }
      .reduce(0) { $0 + ($1.pagesUpdated ?? 0) }
  }

  private func pinned<Mark: View>(_ title: String, symbol: String, helpText: String, active: Bool,
                                  @ViewBuilder mark: () -> Mark, open: @escaping () -> Void) -> some View {
    Button(action: open) {
      HStack(spacing: 9) {
        Image(systemName: symbol).font(.system(size: 16, weight: .semibold))
          .foregroundStyle(active ? Theme.agent : Theme.ink.opacity(0.78))
          .frame(width: 26, height: 26)
          .background(active ? Theme.purple : Theme.ink.opacity(0.055),
                      in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        Text(verbatim: title).font(Theme.font(13, .bold)).lineLimit(1)
        Spacer(minLength: 4)
        mark()
      }
      .padding(.horizontal, 10)
      .frame(maxWidth: .infinity, minHeight: 38, maxHeight: 38)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .help(helpText)
    .background(active ? Theme.agent.opacity(0.10) : Theme.surface.opacity(0.75),
                in: RoundedRectangle(cornerRadius: 11, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 11, style: .continuous)
      .stroke(active ? Theme.agent.opacity(0.32) : Theme.line.opacity(0.8), lineWidth: 1))
    .overlay(alignment: .leading) {
      if active { Capsule().fill(Theme.agent).frame(width: 3, height: 20) }
    }
    .accessibilityAddTraits(active ? .isSelected : [])
  }

  private func border(_ active: Bool, _ radius: CGFloat) -> some View {
    RoundedRectangle(cornerRadius: radius).stroke(active ? Theme.agent : Theme.line, lineWidth: active ? 1.3 : 1)
  }
}

/// The assistant's name with ✎ to rename it in place (web app.js commitInlineAssistantRename); double-click works too.
@MainActor
struct NativeMecName: View {
  @ObservedObject var memory: DualBrainMemoryStore
  let size: CGFloat
  @State private var draft: String?
  @FocusState private var focused: Bool

  var body: some View {
    HStack(spacing: 3) {
      if let text = Binding($draft) {
        TextField("", text: text)
          .textFieldStyle(.roundedBorder).font(Theme.font(size * 0.85, .semibold)).frame(width: 140)
          .focused($focused)
          .onSubmit(commit)
          .onExitCommand { draft = nil }
          .onChange(of: focused) { if !$0 { commit() } }
      } else {
        Text(verbatim: memory.profile.assistantName).font(Theme.font(size, .bold)).lineLimit(1)
          .onTapGesture(count: 2, perform: start)
          .help(sessionText("rename_tip"))
        Button(action: start) {
          Text(verbatim: "✎").font(Theme.font(size * 0.72)).foregroundStyle(Theme.ink)
        }
        .buttonStyle(.plain).help(sessionText("rename_tip")).accessibilityLabel(sessionText("rename_tip"))
      }
    }
  }

  private func start() {
    draft = memory.profile.assistantName
    DispatchQueue.main.async { focused = true }
  }

  private func commit() {
    guard let value = draft else { return }
    draft = nil
    let next = String(value.trimmingCharacters(in: .whitespacesAndNewlines).prefix(28))
    guard !next.isEmpty, next != memory.profile.assistantName else { return }
    var profile = memory.profile
    profile.assistantName = next
    memory.saveProfile(profile)
  }
}

extension HarnessCockpitStore {
  /// Executions working or waiting on the owner (web runtime-model.js): a pending approval or a blocked state counts
  /// as blocked, a running one as working.
  var activeExecutions: [(session: HarnessSession, blocked: Bool)] {
    let waiting = Set(pendingApprovals.compactMap(\.sessionId))
    return harnessSessions.compactMap { session in
      if waiting.contains(session.sessionId) || session.state == .blocked { return (session, true) }
      return session.state == .running ? (session, false) : nil
    }
  }
}

struct ChiefPulseLine: View {
  let reduced: Bool

  var body: some View {
    TimelineView(.animation(minimumInterval: 1.0 / 24.0, paused: reduced)) { tick in
      Canvas { graphics, size in
        let phase = reduced ? 0 : tick.date.timeIntervalSinceReferenceDate * 3
        let center = size.height / 2
        var path = Path()
        for x in stride(from: CGFloat.zero, through: size.width, by: 1) {
          let t = Double(x / max(1, size.width))
          let height = sin(t * 32 - phase) * sin(t * .pi) * (0.7 + 0.22 * sin(phase * 1.6))
          let point = CGPoint(x: x, y: center + center * height)
          if x == 0 { path.move(to: point) } else { path.addLine(to: point) }
        }
        graphics.stroke(path, with: .color(Theme.green), style: StrokeStyle(lineWidth: 1.8, lineCap: .round))
      }
    }
    .accessibilityHidden(true)
  }
}
