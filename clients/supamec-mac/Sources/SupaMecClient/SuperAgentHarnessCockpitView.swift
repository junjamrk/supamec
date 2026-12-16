import SwiftUI

// MARK: - 2026 Dynamic Harness Cockpit UI (4-State Runs/Sessions + Board + Steer + Model Switch + Stop + Add Agent)

public struct HarnessStateBadge: View {
  private let label: String
  private let fgColor: Color
  private let bgColor: Color

  public init(state: HarnessRunState) {
    self.label = state.rawValue
    self.fgColor = Self.color(for: state)
    switch state {
    case .running: self.bgColor = Theme.purple
    case .waiting: self.bgColor = Color(rgb: 0xe8f3ec)
    case .blocked: self.bgColor = Color(rgb: 0xfef6e7)
    case .stopped: self.bgColor = Color(rgb: 0xfdeeed)
    }
  }

  public init(sessionState: HarnessSessionState) {
    self.label = sessionState.rawValue
    self.fgColor = Self.color(for: sessionState)
    switch sessionState {
    case .queued: self.bgColor = Color(rgb: 0xeef2ff)
    case .running: self.bgColor = Theme.purple
    case .waiting: self.bgColor = Color(rgb: 0xe8f3ec)
    case .blocked: self.bgColor = Color(rgb: 0xfef6e7)
    case .completed: self.bgColor = Color(rgb: 0xe8f3ec)
    case .failed, .killed, .stopped: self.bgColor = Color(rgb: 0xfdeeed)
    }
  }

  public static func color(for state: HarnessRunState) -> Color {
    switch state {
    case .running: return Theme.agent
    case .waiting: return Theme.green
    case .blocked: return Color(rgb: 0x9a5b13)
    case .stopped: return Color(rgb: 0xc0352b)
    }
  }

  public static func color(for state: HarnessSessionState) -> Color {
    switch state {
    case .queued: return Color(rgb: 0x3b5f8a)
    case .running: return Theme.agent
    case .waiting, .completed: return Theme.green
    case .blocked: return Color(rgb: 0x9a5b13)
    case .failed, .killed, .stopped: return Color(rgb: 0xc0352b)
    }
  }

  public var body: some View {
    Text(verbatim: label)
      .font(.system(size: 10, weight: .bold, design: .monospaced))
      .foregroundStyle(fgColor)
      .padding(.horizontal, 6).frame(height: 18)
      .background(bgColor, in: Capsule())
  }
}

public struct HarnessAddAgentSheet: View {
  @ObservedObject var store: SuperAgentStore
  @ObservedObject var harness: HarnessCockpitStore
  let runId: String
  let defaultRuntimeId: String?
  let onClose: () -> Void

  @State private var specId: String = ""
  @State private var runtimeId: String = ""
  @State private var model: String = ""
  @State private var prompt: String = ""
  @State private var standbyMode: Bool = false
  @State private var submitting = false

  private var canSubmit: Bool {
    let hasPrompt = !prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    return !submitting && !specId.isEmpty && !runtimeId.isEmpty && (hasPrompt || standbyMode)
  }

  public init(
    store: SuperAgentStore,
    runId: String,
    defaultRuntimeId: String? = nil,
    onClose: @escaping () -> Void
  ) {
    self.store = store
    self.harness = store.harness
    self.runId = runId
    self.defaultRuntimeId = defaultRuntimeId
    self.onClose = onClose
  }

  public var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      HStack {
        Text("+ Add Agent 到协作面板").font(Theme.font(16, .bold))
        Spacer()
        Button("关闭", action: onClose).modifier(DeskPillStyle())
          .keyboardShortcut(.cancelAction)
      }

      Text(verbatim: "目标 Run: \(runId)")
        .font(.system(size: 11, design: .monospaced))
        .foregroundStyle(Theme.muted)

      VStack(alignment: .leading, spacing: 8) {
        Text("选择 Agent 蓝图 (SuperAgentSpec)").font(Theme.font(12, .semibold))
        Picker("Agent 蓝图", selection: $specId) {
          ForEach(harness.specs) { sp in
            Text(verbatim: "\(sp.name) (\(sp.role))").tag(sp.id)
          }
        }
        .labelsHidden()

        Text("选择运行时 (Runtime)").font(Theme.font(12, .semibold))
        Picker("运行时", selection: $runtimeId) {
          ForEach(harness.runtimes.filter { !$0.hidden }) { rt in
            Text(verbatim: "\(rt.id) · \(rt.name)").tag(rt.id)
          }
        }
        .labelsHidden()

        Text("指定模型（可选）").font(Theme.font(12, .semibold))
        TextField("例如 claude-sonnet / gpt-5 / aiden/reviewer", text: $model)
          .textFieldStyle(.plain)
          .font(.system(size: 12, design: .monospaced))
          .padding(.horizontal, 10).frame(height: 32)
          .background(Color(rgb: 0xf4f4f6), in: RoundedRectangle(cornerRadius: 8))

        Toggle("待命模式（不立即启动，显式保持 waiting）", isOn: $standbyMode)
          .font(Theme.font(11.5, .medium))

        if !standbyMode {
          Text("初始任务 Prompt（非待命模式必填）").font(Theme.font(12, .semibold))
          TextField("例如：只读审查 pkg/retry 的并发与重试边界", text: $prompt)
            .textFieldStyle(.plain)
            .font(Theme.font(12))
            .padding(.horizontal, 10).frame(height: 34)
            .background(Color(rgb: 0xf4f4f6), in: RoundedRectangle(cornerRadius: 8))
        }
      }

      HStack {
        Spacer()
        Button("取消", action: onClose).modifier(DeskPillStyle())
        Button(submitting ? "加入中…" : "确认加入面板") {
          guard canSubmit else { return }
          submitting = true
          Task {
            let trimmedModel = model.trimmingCharacters(in: .whitespacesAndNewlines)
            let trimmedPrompt = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
            let ok = await harness.addAgentToBoard(
              runId: runId,
              specId: specId,
              runtimeId: runtimeId,
              model: trimmedModel.isEmpty ? nil : trimmedModel,
              prompt: trimmedPrompt.isEmpty ? nil : trimmedPrompt,
              standby: standbyMode
            )
            submitting = false
            if ok { onClose() }
          }
        }
        .font(Theme.font(12.5, .semibold)).foregroundStyle(.white)
        .padding(.horizontal, 15).frame(height: 30)
        .background(canSubmit ? Theme.agent : Color(rgb: 0xd0d0d5), in: Capsule())
        .disabled(!canSubmit)
      }
    }
    .padding(20)
    .frame(width: 440)
    .background(.white, in: RoundedRectangle(cornerRadius: 18))
    .overlay(RoundedRectangle(cornerRadius: 18).stroke(Theme.line, lineWidth: 1))
    .buttonStyle(.plain)
    .onAppear {
      if specId.isEmpty { specId = harness.specs.first?.id ?? "" }
      if runtimeId.isEmpty {
        runtimeId = defaultRuntimeId
          ?? harness.specs.first(where: { $0.id == specId })?.defaultRuntimeId
          ?? harness.runtimes.first(where: { !$0.hidden })?.id
          ?? "local:claude"
      }
      if model.isEmpty, let sp = harness.specs.first(where: { $0.id == specId }), !sp.model.isEmpty {
        model = sp.model
      }
    }
  }
}

public struct SuperAgentHarnessCockpitView: View {
  enum CockpitTab: String, CaseIterable, Identifiable {
    case board, diff, stream
    var id: String { rawValue }
    var label: String {
      switch self {
      case .board: return "协作面板 & Steer"
      case .diff: return "Diff 审阅"
      case .stream: return "终端流日志"
      }
    }
  }

  @ObservedObject var store: SuperAgentStore
  @ObservedObject var harness: HarnessCockpitStore
  @ObservedObject var desk: DeskStore
  let filterRuntimeId: String?
  let initialRunId: String?
  let initialSessionId: String?

  @State private var selectedRunId: String = ""
  @State private var selectedSessionId: String = ""
  @State private var tab: CockpitTab = .board
  @State private var steerText: String = ""
  @State private var steerAction: String = "steer"
  @State private var modelDraft: String = ""
  @State private var addAgentOpen = false
  @State private var createRunOpen = false
  @State private var newRunTitle = ""
  @State private var newRunGoal = ""

  private let quickModels = ["claude-sonnet", "claude-opus", "gpt-5", "codex-mini", "aiden/model-v2"]

  public init(
    store: SuperAgentStore,
    desk: DeskStore,
    filterRuntimeId: String? = nil,
    initialRunId: String? = nil,
    initialSessionId: String? = nil
  ) {
    self.store = store
    self.harness = store.harness
    self.desk = desk
    self.filterRuntimeId = filterRuntimeId
    self.initialRunId = initialRunId
    self.initialSessionId = initialSessionId
  }

  private var activeRun: HarnessRun? {
    harness.harnessRuns.first(where: { $0.runId == selectedRunId }) ?? harness.harnessRuns.first
  }

  private var visibleSessions: [HarnessSession] {
    let runSessions: [HarnessSession]
    if let run = activeRun {
      runSessions = harness.harnessSessions.filter { $0.runId == run.runId }
    } else {
      runSessions = harness.harnessSessions
    }
    if let filterRuntimeId {
      let filtered = runSessions.filter { $0.runtimeId == filterRuntimeId }
      return filtered.isEmpty ? runSessions : filtered
    }
    return runSessions
  }

  private var activeSession: HarnessSession? {
    visibleSessions.first(where: { $0.sessionId == selectedSessionId }) ?? visibleSessions.first
  }

  public var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack(spacing: 8) {
        Text("Dynamic Harness 驾驶舱").font(Theme.font(14, .bold))
        if let run = activeRun {
          HarnessStateBadge(state: run.state)
          if run.outboxFrozen {
            Badge(text: "Outbox 已冻结", foreground: Color(rgb: 0xc0352b), background: Color(rgb: 0xfdeeed))
          }
          Text(verbatim: "\(run.usedTokens)/\(run.budgetTokens) tok")
            .font(.system(size: 10.5, design: .monospaced))
            .foregroundStyle(Theme.muted)
        }
        Spacer()
        Button {
          Task {
            desk.syncCoreToSuperAgent()
            await harness.refreshHarnessState()
          }
        } label: {
          Image(systemName: "arrow.clockwise").font(.system(size: 11, weight: .semibold))
            .frame(width: 26, height: 26).background(Color(rgb: 0xf2f2f5), in: Circle())
        }.help("刷新 Harness 运行态")

        Button {
          createRunOpen = true
        } label: {
          Text("+ New Run")
            .font(Theme.font(11.5, .semibold))
            .foregroundStyle(Theme.ink)
            .padding(.horizontal, 10).frame(height: 26)
            .background(Color(rgb: 0xf2f2f5), in: Capsule())
        }

        if let run = activeRun {
          Button("+ Add Agent") {
            addAgentOpen = true
          }
          .font(Theme.font(11.5, .semibold)).foregroundStyle(.white)
          .padding(.horizontal, 11).frame(height: 26)
          .background(Theme.agent, in: Capsule())

          Button(run.state == .stopped ? "已停止" : "Stop") {
            Task { _ = await harness.stopHarnessRun(runId: run.runId) }
          }
          .font(Theme.font(11.5, .bold)).foregroundStyle(.white)
          .padding(.horizontal, 12).frame(height: 26)
          .background(run.state == .stopped ? Color(rgb: 0xd0d0d5) : Color(rgb: 0xc0352b), in: Capsule())
          .disabled(run.state == .stopped)
        }
      }

      if !harness.harnessLiveEvents.isEmpty {
        ScrollView(.horizontal, showsIndicators: false) {
          HStack(spacing: 6) {
            ForEach(harness.harnessLiveEvents.prefix(5)) { ev in
              HStack(spacing: 5) {
                Circle().fill(Theme.agent).frame(width: 6, height: 6)
                Text(verbatim: "\(ev.event): \(ev.summary)")
                  .font(Theme.font(10.5))
                  .foregroundStyle(Theme.ink)
                  .lineLimit(1)
              }
              .padding(.horizontal, 8).padding(.vertical, 4)
              .background(Theme.purple.opacity(0.65), in: Capsule())
            }
          }
        }
      }

      if harness.harnessRuns.count > 1 {
        Picker("选择运行", selection: $selectedRunId) {
          ForEach(harness.harnessRuns) { r in
            Text(verbatim: "\(r.title.isEmpty ? r.runId : r.title) [\(r.state.rawValue)]").tag(r.runId)
          }
        }
        .labelsHidden()
        .frame(maxWidth: 320)
      }

      if visibleSessions.isEmpty {
        VStack(alignment: .leading, spacing: 10) {
          SupaMecGifBannerView(name: "subagent-dispatch", aspect: 640.0 / 230.0)
            .frame(maxHeight: 176)
          Text(store.isCoreAPIConfigured
            ? "当前暂无活跃 Harness Session，可点击右上角「+ Add Agent」或由 Chief 派发 Petits Mecs 并行任务。"
            : "尚未配置 Core Loopback Token，正在等待 Core 就绪同步。")
            .font(Theme.font(12)).foregroundStyle(Theme.muted)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color(rgb: 0xfffaf4), in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).stroke(Theme.line, lineWidth: 1))
      } else {
        // 4-State Sessions Strip
        ScrollView(.horizontal, showsIndicators: false) {
          HStack(spacing: 8) {
            ForEach(visibleSessions) { hs in
              let isSel = hs.sessionId == activeSession?.sessionId
              Button {
                selectedSessionId = hs.sessionId
                modelDraft = hs.model
              } label: {
                VStack(alignment: .leading, spacing: 3) {
                  HStack(spacing: 6) {
                    Text(verbatim: hs.role).font(Theme.font(12, .bold))
                    HarnessStateBadge(sessionState: hs.state)
                  }
                  Text(verbatim: "\(hs.runtimeId) · \(hs.model.isEmpty ? "default" : hs.model)")
                    .font(.system(size: 10.5, design: .monospaced))
                    .foregroundStyle(Theme.muted)
                    .lineLimit(1)
                }
                .padding(.horizontal, 10).padding(.vertical, 7)
                .background(isSel ? Color(rgb: 0xfdece8) : .white, in: RoundedRectangle(cornerRadius: 10))
                .overlay(RoundedRectangle(cornerRadius: 10).stroke(isSel ? Theme.agent : Theme.line, lineWidth: isSel ? 1.3 : 1))
              }
            }
          }
        }

        if let hs = activeSession {
          // Hot-Switch Model + Metadata Strip
          HStack(spacing: 8) {
            Text(verbatim: "沙箱: \(hs.sandboxTier) · 敏感度上限: \(hs.maxSensitivity)")
              .font(.system(size: 10.5, design: .monospaced))
              .foregroundStyle(Theme.muted)
            if !hs.taintTags.isEmpty {
              Badge(text: "taint: \(hs.taintTags.joined(separator: ","))", foreground: Color(rgb: 0x9a5b13), background: Color(rgb: 0xfef6e7))
            }
            Spacer()
            Menu {
              ForEach(quickModels, id: \.self) { m in
                Button(m) {
                  modelDraft = m
                  Task { _ = await harness.switchSessionModel(sessionId: hs.sessionId, model: m) }
                }
              }
            } label: {
              Text("常用模型 ▾").font(Theme.font(11, .medium)).foregroundStyle(Theme.agent)
                .padding(.horizontal, 8).frame(height: 24)
                .background(Theme.purple, in: Capsule())
            }.menuStyle(.borderlessButton).fixedSize()

            TextField("模型名", text: $modelDraft)
              .textFieldStyle(.plain)
              .font(.system(size: 11, design: .monospaced))
              .padding(.horizontal, 8).frame(width: 140, height: 24)
              .background(.white, in: RoundedRectangle(cornerRadius: 6))
              .overlay(RoundedRectangle(cornerRadius: 6).stroke(Theme.line, lineWidth: 1))

            Button("热切换模型") {
              let target = modelDraft.trimmingCharacters(in: .whitespacesAndNewlines)
              guard !target.isEmpty else { return }
              Task { _ = await harness.switchSessionModel(sessionId: hs.sessionId, model: target) }
            }
            .font(Theme.font(11, .semibold)).foregroundStyle(.white)
            .padding(.horizontal, 10).frame(height: 24)
            .background(Theme.ink, in: Capsule())

            if hs.state.isTerminal || hs.state == .waiting || hs.state == .blocked {
              Button("Resume") {
                Task { _ = await harness.resumeHarnessSession(sessionId: hs.sessionId) }
              }
              .font(Theme.font(11, .semibold)).foregroundStyle(.white)
              .padding(.horizontal, 10).frame(height: 24)
              .background(Theme.green, in: Capsule())
            }
            if !hs.state.isTerminal {
              Button("Kill") {
                Task { _ = await harness.killHarnessSession(sessionId: hs.sessionId) }
              }
              .font(Theme.font(11, .semibold)).foregroundStyle(.white)
              .padding(.horizontal, 10).frame(height: 24)
              .background(Color(rgb: 0xc0352b), in: Capsule())
            }
          }

          // Cockpit sub-tabs
          HStack(spacing: 2) {
            ForEach(CockpitTab.allCases) { t in
              let active = tab == t
              Button {
                tab = t
              } label: {
                Text(verbatim: t.label)
                  .font(Theme.font(11.5, .semibold))
                  .foregroundStyle(active ? Theme.ink : Theme.muted)
                  .padding(.horizontal, 10).frame(height: 25)
                  .background(active ? Color.white : .clear, in: RoundedRectangle(cornerRadius: 7))
              }
            }
          }
          .padding(2.5)
          .background(Color(rgb: 0xf0f0f3), in: RoundedRectangle(cornerRadius: 9))

          switch tab {
          case .board:
            boardAndSteerTab(runId: activeRun?.runId ?? hs.runId, session: hs)
          case .diff:
            cockpitDiffTab(session: hs)
          case .stream:
            cockpitStreamTab(session: hs)
          }
        }
      }
    }
    .padding(16)
    .background(Color(rgb: 0xfffdf9), in: RoundedRectangle(cornerRadius: 16))
    .overlay(RoundedRectangle(cornerRadius: 16).stroke(Theme.line, lineWidth: 1))
    .sheet(isPresented: $addAgentOpen) {
      if let run = activeRun {
        HarnessAddAgentSheet(store: store, runId: run.runId, defaultRuntimeId: filterRuntimeId) {
          addAgentOpen = false
        }
      }
    }
    .sheet(isPresented: $createRunOpen) {
      VStack(alignment: .leading, spacing: 12) {
        Text("新建协作 Run (Dynamic Harness)").font(Theme.font(15, .bold))
        TextField("Run 标题（例如：MR!17 并发审查）", text: $newRunTitle)
          .textFieldStyle(.roundedBorder)
        TextField("目标描述（可选）", text: $newRunGoal)
          .textFieldStyle(.roundedBorder)
        HStack {
          Spacer()
          Button("取消") { createRunOpen = false }.modifier(DeskPillStyle())
          Button("创建") {
            let t = newRunTitle.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !t.isEmpty else { return }
            let g = newRunGoal.trimmingCharacters(in: .whitespacesAndNewlines)
            Task {
              if let created = await harness.createHarnessRun(title: t, goal: g) {
                selectedRunId = created.runId
                newRunTitle = ""
                newRunGoal = ""
                createRunOpen = false
              }
            }
          }
          .font(Theme.font(12, .semibold)).foregroundStyle(.white)
          .padding(.horizontal, 14).frame(height: 28)
          .background(Theme.agent, in: Capsule())
          .disabled(newRunTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
      }
      .padding(20)
      .frame(width: 400)
      .buttonStyle(.plain)
    }
    .task(id: activeRun?.runId) {
      if let runId = activeRun?.runId, store.isCoreAPIConfigured {
        harness.subscribeHarnessEvents(runId: runId)
      }
    }
    .onDisappear {
      harness.stopHarnessEventStream()
    }
    .onAppear {
      if selectedRunId.isEmpty { selectedRunId = initialRunId ?? harness.harnessRuns.first?.runId ?? "" }
      if selectedSessionId.isEmpty { selectedSessionId = initialSessionId ?? visibleSessions.first?.sessionId ?? "" }
      if modelDraft.isEmpty { modelDraft = activeSession?.model ?? "" }
    }
  }

  private func boardAndSteerTab(runId: String, session: HarnessSession) -> some View {
    let msgs = harness.harnessBoardMessages.filter { $0.runId == runId }
    let tasks = harness.harnessTasks.filter { $0.runId == runId }
    return VStack(alignment: .leading, spacing: 10) {
      if !tasks.isEmpty {
        Text(verbatim: "共享任务 DAG（\(tasks.count)）").font(Theme.font(11.5, .bold)).foregroundStyle(Theme.muted)
        ForEach(tasks) { t in
          HStack(spacing: 8) {
            Badge(text: t.status, foreground: Theme.agent, background: Theme.purple)
            Text(verbatim: t.title).font(Theme.font(12, .semibold)).lineLimit(1)
            Spacer()
            if let claimed = t.claimedBySessionId {
              Text(verbatim: claimed).font(.system(size: 10.5, design: .monospaced)).foregroundStyle(Theme.muted)
            }
          }
          .padding(.horizontal, 10).padding(.vertical, 6)
          .background(.white, in: RoundedRectangle(cornerRadius: 8))
        }
      }

      Text(verbatim: "协作面板消息 · board_messages（\(msgs.count)）").font(Theme.font(11.5, .bold)).foregroundStyle(Theme.muted)
      if msgs.isEmpty {
        Text("暂无面板消息。").font(Theme.font(11.5)).foregroundStyle(Theme.muted)
      } else {
        ForEach(msgs) { m in
          VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 6) {
              Text(verbatim: "\(m.fromSessionId) → \(m.toSessionId ?? "all")")
                .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                .foregroundStyle(Theme.agent)
              Badge(text: m.topic, foreground: Theme.muted, background: Color(rgb: 0xf2f2f5))
              Badge(text: m.trustTag, foreground: Theme.green, background: Color(rgb: 0xe8f3ec))
              Spacer()
            }
            Text(verbatim: m.body).font(Theme.font(12)).fixedSize(horizontal: false, vertical: true)
          }
          .padding(9)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(.white, in: RoundedRectangle(cornerRadius: 9))
          .overlay(RoundedRectangle(cornerRadius: 9).stroke(Theme.line, lineWidth: 1))
        }
      }

      // Steer / Interject input
      HStack(spacing: 8) {
        Picker("动作", selection: $steerAction) {
          Text("Steer").tag("steer")
          Text("Interrupt").tag("interrupt")
        }
        .labelsHidden()
        .frame(width: 96)

        TextField("向 \(session.role) (\(session.sessionId)) 发送干预指令…", text: $steerText)
          .textFieldStyle(.plain).font(Theme.font(12.5))
          .padding(.horizontal, 10).frame(height: 30)
          .background(.white, in: RoundedRectangle(cornerRadius: 8))
          .overlay(RoundedRectangle(cornerRadius: 8).stroke(Theme.line, lineWidth: 1))
          .onSubmit { sendSteer(session.sessionId) }

        Button("发送干预") { sendSteer(session.sessionId) }
          .font(Theme.font(11.5, .semibold)).foregroundStyle(.white)
          .padding(.horizontal, 12).frame(height: 30)
          .background(steerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? Color(rgb: 0xd0d0d5) : Theme.ink, in: Capsule())
          .disabled(steerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
      }
    }
  }

  private func sendSteer(_ sessionId: String) {
    let clean = steerText.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !clean.isEmpty else { return }
    steerText = ""
    Task { _ = await harness.steerSession(sessionId: sessionId, message: clean, action: steerAction) }
  }

  private func cockpitDiffTab(session: HarnessSession) -> some View {
    DiffReviewView(store: store, sessionId: session.sessionId)
  }

  private func cockpitStreamTab(session: HarnessSession) -> some View {
    let liveText = harness.sessionStreamingBuffers[session.sessionId] ?? ""
    let liveReasoning = harness.sessionReasoningBuffers[session.sessionId] ?? ""
    let items = harness.sessionTranscriptItems[session.sessionId] ?? []
    return VStack(alignment: .leading, spacing: 6) {
      HStack {
        Text(verbatim: "[harness] session=\(session.sessionId) state=\(session.state.rawValue) epoch=\(session.bootEpoch) pid=\(session.pid.map(String.init) ?? "-")")
          .font(.system(size: 11, design: .monospaced))
          .foregroundStyle(Color(rgb: 0x94a3b8))
        Spacer()
        Button("拉取结构化日志") {
          Task { _ = await harness.fetchSessionTranscript(sessionId: session.sessionId) }
        }
        .font(Theme.font(10.5, .semibold))
        .foregroundStyle(.white)
        .padding(.horizontal, 8).frame(height: 22)
        .background(Color.white.opacity(0.14), in: Capsule())
      }
      if let reason = session.blockedReason, !reason.isEmpty {
        Text(verbatim: "[blocked] \(reason)")
          .font(.system(size: 11, design: .monospaced))
          .foregroundStyle(Color(rgb: 0xf5c46b))
      }
      if !liveReasoning.isEmpty {
        ScrollView {
          Text(verbatim: "[reasoning] \(liveReasoning)")
            .font(.system(size: 10.5, design: .monospaced))
            .foregroundStyle(Color(rgb: 0x94a3b8))
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .frame(maxHeight: 90)
      }
      if !liveText.isEmpty {
        ScrollView {
          Text(verbatim: liveText)
            .font(.system(size: 11.5, design: .monospaced))
            .foregroundStyle(Color(rgb: 0x93c5fd))
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .frame(maxHeight: 160)
      }
      if !items.isEmpty {
        ScrollView {
          VStack(alignment: .leading, spacing: 6) {
            ForEach(items) { item in
              VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                  Text(verbatim: item.role == "tool" ? "TOOL \(item.toolName ?? "") \(item.isError ? "✗" : "✓")" : item.role.uppercased())
                    .font(.system(size: 9.5, weight: .bold, design: .monospaced))
                    .foregroundStyle(item.isError ? Color(rgb: 0xf87171) : Color(rgb: 0x6ee7b7))
                  Text(verbatim: "#\(item.seq)")
                    .font(.system(size: 9.5, design: .monospaced))
                    .foregroundStyle(Color(rgb: 0x64748b))
                }
                if !item.content.isEmpty {
                  Text(verbatim: item.content)
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(Color(rgb: 0xe2e8f0))
                    .textSelection(.enabled)
                }
                ForEach(item.toolCalls) { tc in
                  Text(verbatim: "↳ \(tc.name)(\(tc.argumentsSummary ?? ""))")
                    .font(.system(size: 10.5, design: .monospaced))
                    .foregroundStyle(Color(rgb: 0xfbbf24))
                    .textSelection(.enabled)
                }
              }
              .frame(maxWidth: .infinity, alignment: .leading)
            }
          }
        }
        .frame(maxHeight: 220)
      } else if let transcript = harness.sessionTranscripts[session.sessionId], !transcript.isEmpty {
        ScrollView {
          Text(verbatim: transcript)
            .font(.system(size: 11, design: .monospaced))
            .foregroundStyle(Color(rgb: 0xe2e8f0))
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .frame(maxHeight: 200)

      } else if let summary = session.summary, !summary.isEmpty {
        Text(verbatim: summary)
          .font(.system(size: 11, design: .monospaced))
          .foregroundStyle(Color(rgb: 0x6ee7b7))
      }
    }
    .padding(12)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(Color(rgb: 0x14151a), in: RoundedRectangle(cornerRadius: 10))
  }
}
