import SwiftUI

// MARK: - Module 2: Routines (with Shimmer Run + 7-Day Dry-Run Preview)

struct MeRoutinesView: View {
  @ObservedObject var store: SuperAgentStore
  @ObservedObject var harness: HarnessCockpitStore
  @ObservedObject var desk: DeskStore
  let reduceMotion: Bool

  @State private var creating = false
  @State private var name = ""
  @State private var triggerKind: RoutineTriggerKind = .schedule
  @State private var triggerLabel = "工作日 09:00"
  @State private var runtimeId = "local:claude"
  @State private var routineAgentSpecId = ""
  @State private var instruction = ""
  @State private var runningId: String? = nil
  @State private var dryRunIds: Set<String> = []
  @State private var logsIds: Set<String> = []

  var body: some View {
    VStack(spacing: 0) {
      meStageHeader(
        title: "自动化",
        subtitle: "定时与事件触发的后台只读任务，支持 7 天预演（Dry-run）后再启用"
      ) {
        Button {
          creating.toggle()
        } label: {
          HStack(spacing: 5) {
            Image(systemName: "plus").font(.system(size: 11, weight: .bold))
            Text("新建自动化").font(Theme.font(12, .semibold))
          }
          .foregroundStyle(.white)
          .padding(.horizontal, 13).frame(height: 30)
          .background(Theme.ink, in: Capsule())
        }
      }

      ScrollView {
        VStack(alignment: .leading, spacing: 14) {
          if creating {
            VStack(alignment: .leading, spacing: 10) {
              Text("新建后台自动化").font(Theme.font(13, .bold))
              HStack(spacing: 8) {
                TextField("名称（如「每天汇总未评审 MR」）", text: $name)
                  .textFieldStyle(.plain).font(Theme.font(13))
                  .padding(.horizontal, 10).frame(height: 32)
                  .background(.white, in: RoundedRectangle(cornerRadius: 9))
                Picker("", selection: $triggerKind) {
                  Text("定时触发").tag(RoutineTriggerKind.schedule)
                  Text("事件触发").tag(RoutineTriggerKind.event)
                }
                .labelsHidden().frame(width: 110)
              }
              HStack(spacing: 8) {
                TextField("触发条件", text: $triggerLabel)
                  .textFieldStyle(.plain).font(Theme.font(12.5))
                  .padding(.horizontal, 10).frame(height: 32)
                  .background(.white, in: RoundedRectangle(cornerRadius: 9))
                Picker("运行时", selection: $runtimeId) {
                  ForEach(harness.runtimes.filter { !$0.hidden }) { rt in
                    Text(verbatim: rt.id).tag(rt.id)
                  }
                }
                .frame(width: 190)
                if !harness.specs.isEmpty {
                  Picker("AgentSpec", selection: $routineAgentSpecId) {
                    Text("自动匹配").tag("")
                    ForEach(harness.specs) { sp in
                      Text(verbatim: sp.name).tag(sp.id)
                    }
                  }
                  .frame(width: 150)
                }
              }
              TextField("执行指令（默认独立子线程只读运行，绝不自动外发）", text: $instruction)
                .textFieldStyle(.plain).font(Theme.font(12.5))
                .padding(.horizontal, 10).frame(height: 34)
                .background(.white, in: RoundedRectangle(cornerRadius: 9))
              HStack {
                Spacer()
                Button("取消") { creating = false }.modifier(DeskPillStyle())
                Button("创建") {
                  harness.createRoutine(
                    name: name,
                    triggerKind: triggerKind,
                    triggerLabel: triggerLabel,
                    runtimeId: runtimeId,
                    instruction: instruction,
                    agentSpecId: routineAgentSpecId.isEmpty ? nil : routineAgentSpecId
                  )
                  name = ""
                  instruction = ""
                  routineAgentSpecId = ""
                  creating = false
                }
                .font(Theme.font(12, .semibold)).foregroundStyle(.white)
                .padding(.horizontal, 14).frame(height: 29)
                .background((name.isEmpty || instruction.isEmpty) ? Color(rgb: 0xd0d0d5) : Theme.ink, in: Capsule())
                .disabled(name.trimmingCharacters(in: .whitespaces).isEmpty || instruction.trimmingCharacters(in: .whitespaces).isEmpty)
              }
            }
            .padding(16)
            .background(Color(rgb: 0xfdece8), in: RoundedRectangle(cornerRadius: 16))
          }

          ForEach(harness.routines) { r in
            routineCard(r)
          }

          if !desk.rules.isEmpty || !desk.quickMutes.isEmpty {
            Divider().padding(.vertical, 6)
            Text("本机 Core 忽略规则与快捷静音").font(Theme.font(13, .bold)).foregroundStyle(Theme.muted)
            ForEach(desk.rules) { rule in
              HStack {
                Badge(
                  text: rule.status == "active" ? "生效" : rule.status,
                  foreground: rule.status == "active" ? Theme.green : Theme.muted,
                  background: rule.status == "active" ? Color(rgb: 0xe8f3ec) : Color(rgb: 0xf2f2f5)
                )
                VStack(alignment: .leading, spacing: 1) {
                  Text(verbatim: rule.description).font(Theme.font(12.5, .semibold))
                  Text(verbatim: "\(rule.project) · v\(rule.version) · 命中 \(rule.effects) 次").font(Theme.font(11)).foregroundStyle(Theme.muted)
                }
                Spacer()
              }
              .padding(12)
              .background(Color(rgb: 0xf8f8fa), in: RoundedRectangle(cornerRadius: 12))
            }
            ForEach(desk.quickMutes) { m in
              HStack {
                Badge(text: "快捷静音", foreground: Color(rgb: 0x9a5b13), background: Color(rgb: 0xfef6e7))
                Text(verbatim: m.label).font(Theme.font(12.5, .medium))
                Spacer()
                Button("撤销") {
                  Task { await desk.undoQuickMute(id: m.id) }
                }.font(Theme.font(11.5, .semibold)).foregroundStyle(Theme.agent)
              }
              .padding(12)
              .background(Color(rgb: 0xf8f8fa), in: RoundedRectangle(cornerRadius: 12))
            }
          }
        }
        .frame(maxWidth: 860, alignment: .leading)
        .padding(26)
        .frame(maxWidth: .infinity, alignment: .center)
      }
    }
  }

  private func routineCard(_ r: SuperRoutine) -> some View {
    let isRunning = runningId == r.id
    let showDry = dryRunIds.contains(r.id)
    let showLogs = logsIds.contains(r.id)
    return VStack(alignment: .leading, spacing: 10) {
      HStack(alignment: .top, spacing: 10) {
        VStack(alignment: .leading, spacing: 4) {
          HStack(spacing: 7) {
            Badge(
              text: r.triggerKind == .schedule ? "定时" : "事件",
              foreground: r.triggerKind == .schedule ? Theme.green : Theme.agent,
              background: r.triggerKind == .schedule ? Color(rgb: 0xe8f3ec) : Theme.purple
            )
            Text(verbatim: r.name).font(Theme.font(14.5, .bold))
            Text(verbatim: r.runtimeId)
              .font(.system(size: 10.5, design: .monospaced))
              .foregroundStyle(Theme.muted)
              .padding(.horizontal, 6).frame(height: 18)
              .background(Color(rgb: 0xf2f2f5), in: RoundedRectangle(cornerRadius: 5))
          }
          Text(verbatim: r.triggerLabel).font(Theme.font(11.5, .medium)).foregroundStyle(Theme.muted)
        }
        Spacer()
        SupaMecCapsuleToggle(isOn: Binding(
          get: { r.enabled },
          set: { _ in harness.toggleRoutine(r.id) }
        ), reduceMotion: reduceMotion)
      }

      Text(verbatim: r.description).font(Theme.font(13)).foregroundStyle(Color(rgb: 0x3a3a42))
        .fixedSize(horizontal: false, vertical: true)

      if isRunning {
        ShimmerProgressBar(reduceMotion: reduceMotion)
      }

      HStack(spacing: 8) {
        Button {
          guard runningId == nil else { return }
          runningId = r.id
          Task { @MainActor in
            try? await Task.sleep(nanoseconds: 520_000_000)
            harness.runRoutineNow(r.id)
            runningId = nil
            logsIds.insert(r.id)
          }
        } label: {
          Text(isRunning ? "试跑中…" : "立即试跑")
            .font(Theme.font(11.5, .semibold))
            .foregroundStyle(isRunning ? Theme.agent : Theme.ink)
            .padding(.horizontal, 11).frame(height: 26)
            .background(isRunning ? Theme.purple : Color(rgb: 0xf2f2f5), in: Capsule())
        }
        .disabled(isRunning)

        Button {
          if showDry { dryRunIds.remove(r.id) } else { dryRunIds.insert(r.id) }
        } label: {
          Text(verbatim: "7 天预演 · 命中 \(r.dryRunSample.matched)/\(r.dryRunSample.scanned)")
            .font(Theme.font(11.5, .medium))
            .foregroundStyle(showDry ? Theme.agent : Theme.muted)
            .padding(.horizontal, 10).frame(height: 26)
            .background(showDry ? Theme.purple : .clear, in: Capsule())
            .overlay(Capsule().stroke(showDry ? Theme.agent.opacity(0.3) : Theme.line, lineWidth: 1))
        }

        Button {
          if showLogs { logsIds.remove(r.id) } else { logsIds.insert(r.id) }
        } label: {
          Text(verbatim: "执行记录 (\(r.runs.count))")
            .font(Theme.font(11.5, .medium))
            .foregroundStyle(Theme.muted)
            .padding(.horizontal, 10).frame(height: 26)
        }
        Spacer()
        if r.id.hasPrefix("rt_") && !["rt_briefing", "rt_mr_prereview", "rt_release_page", "rt_friday_hygiene"].contains(r.id) {
          Button("删除") { harness.deleteRoutine(r.id) }
            .font(Theme.font(11)).foregroundStyle(Color(rgb: 0xc0352b))
        }
      }

      if showDry {
        VStack(alignment: .leading, spacing: 5) {
          Text(verbatim: "Dry-run 预演 · 过去 7 天扫描 \(r.dryRunSample.scanned) 条记录，预计命中 \(r.dryRunSample.matched) 条：")
            .font(Theme.font(11.5, .semibold)).foregroundStyle(Theme.agent)
          ForEach(r.dryRunSample.examples, id: \.self) { ex in
            Text(verbatim: "• \(ex)").font(Theme.font(11.5)).foregroundStyle(Color(rgb: 0x45454d))
          }
        }
        .padding(11)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color(rgb: 0xfdece8), in: RoundedRectangle(cornerRadius: 10))
      }

      if showLogs {
        VStack(alignment: .leading, spacing: 5) {
          if r.runs.isEmpty {
            Text("暂无运行记录，可点「立即试跑」测试。").font(Theme.font(11.5)).foregroundStyle(Theme.muted)
          } else {
            ForEach(r.runs.prefix(5)) { log in
              HStack(spacing: 8) {
                Circle().fill(Theme.green).frame(width: 5.5, height: 5.5)
                Text(verbatim: log.summary).font(Theme.font(11.5)).foregroundStyle(Color(rgb: 0x3a3a42))
                Spacer()
                Text(verbatim: SuperImageHelper.relativeTime(log.at)).font(Theme.font(10.5)).foregroundStyle(Theme.muted)
              }
            }
          }
        }
        .padding(11)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color(rgb: 0xf7f7f9), in: RoundedRectangle(cornerRadius: 10))
      }
    }
    .padding(16)
    .background(.white, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(Theme.line, lineWidth: 1))
  }
}

private struct ShimmerProgressBar: View {
  let reduceMotion: Bool
  @State private var phase: CGFloat = -0.5

  var body: some View {
    GeometryReader { geo in
      ZStack(alignment: .leading) {
        Capsule().fill(Color(rgb: 0xfdece8))
        Capsule()
          .fill(LinearGradient(colors: [Theme.agent.opacity(0.25), Theme.agent, Theme.agent.opacity(0.25)], startPoint: .leading, endPoint: .trailing))
          .frame(width: geo.size.width * 0.42)
          .offset(x: reduceMotion ? geo.size.width * 0.25 : phase * geo.size.width)
      }
      .clipShape(Capsule())
    }
    .frame(height: 4)
    .onAppear {
      guard !reduceMotion else { return }
      withAnimation(.easeInOut(duration: 0.7).repeatForever(autoreverses: false)) {
        phase = 1.0
      }
    }
  }
}
