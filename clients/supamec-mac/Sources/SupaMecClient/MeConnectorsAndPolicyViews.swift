import SwiftUI

// MARK: - Module 4: Connectors (Meta Muse 3-Tier Sliding Permission Switch)

struct MeConnectorsView: View {
  @ObservedObject var store: SuperAgentStore
  @ObservedObject var policy: PolicyAndVaultStore
  @ObservedObject var voice: PresenceAndVoiceStore
  @ObservedObject var harness: HarnessCockpitStore
  let liveOffline: Bool
  let reduceMotion: Bool
  @State private var marketOpen = false

  var body: some View {
    VStack(spacing: 0) {
      meStageHeader(
        title: "连接器",
        subtitle: "管理本地应用与连接器权限"
      ) {
        Button { marketOpen = true } label: {
          Label("应用市场", systemImage: "square.grid.2x2")
        }
        .modifier(DeskPillStyle())
        Button("策略沙箱模拟") {
          store.policySimulatorOpen = true
        }.modifier(DeskPillStyle())
      }

      ScrollView {
        VStack(alignment: .leading, spacing: 12) {
          HStack(spacing: 8) {
            Image(systemName: "shield.lefthalf.filled").foregroundStyle(Theme.green)
            Text("即使设为「可交互」，所有外发通道草稿仍须经过 5 秒本地撤回缓冲与 WAL 幂等门禁；审批红线永远禁止代点同意。")
              .font(Theme.font(12)).foregroundStyle(Theme.green)
          }
          .padding(12)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(Color(rgb: 0xe8f3ec), in: RoundedRectangle(cornerRadius: 12))

          OrcaPolicyDialsCard(policy: policy)

          VoiceCaptureHookCard(voice: voice)

          ScenarioPacksAndPluginsCard(policy: policy)

          McpServersHubCard(policy: policy)

          if !harness.pendingApprovals.isEmpty {
            PendingHarnessApprovalsCard(harness: harness)
          }

          if policy.connectors.isEmpty {
            Text(policy.coreStatusOfflineReason ?? "当前暂无在线通道连接器（请确认本机 Core 服务已启动并连接）。")
              .font(Theme.font(12))
              .foregroundStyle(Theme.muted)
              .padding(14)
              .frame(maxWidth: .infinity, alignment: .leading)
              .background(Color(rgb: 0xf8f8fa), in: RoundedRectangle(cornerRadius: 12))
          }

          ForEach(policy.connectors) { conn in
            ConnectorCardRow(conn: conn, liveOffline: liveOffline, reduceMotion: reduceMotion) { level in
              policy.setConnectorLevel(conn.id, level: level)
            }
          }
        }
        .frame(maxWidth: 860, alignment: .leading)
        .padding(26)
        .frame(maxWidth: .infinity, alignment: .center)
      }
      .task {
        if store.isCoreAPIConfigured {
          await policy.refreshCoreStatus()
          await policy.fetchPacksFromCore()
          await policy.fetchPluginsFromCore()
          await policy.fetchPolicyDials(scopeKey: policy.policyDialScopeKey)
          await policy.fetchMcpServersFromCore()
          await harness.fetchPendingApprovalsFromCore()
          store.ensureCoreEventsSubscribed()
        }
      }
    }
    .sheet(isPresented: $marketOpen) {
      AppMarketView(policy: policy)
    }
  }
}

private struct VoiceCaptureHookCard: View {
  @ObservedObject var voice: PresenceAndVoiceStore
  @State private var manualTranscript = ""
  @State private var speaker = "owner"
  @State private var meetingTitle = "本机系统音频采集"

  var body: some View {
    let availability = voice.checkVoiceCaptureAvailability()
    VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 8) {
        Image(systemName: voice.voiceCaptureActive ? "waveform.circle.fill" : "waveform.circle")
          .foregroundStyle(voice.voiceCaptureActive ? Theme.green : Theme.agent)
          .font(.system(size: 14))
        Text("Core Audio 系统语音采集 (/api/voice/ingest)")
          .font(Theme.font(13, .bold))
        Badge(
          text: voice.voiceCaptureActive ? "采集中" : (availability.isSupported ? "就绪" : "不可用"),
          foreground: voice.voiceCaptureActive ? Theme.green : (availability.isSupported ? Theme.agent : Color(rgb: 0x9a5b13)),
          background: voice.voiceCaptureActive ? Color(rgb: 0xe8f3ec) : (availability.isSupported ? Theme.purple : Color(rgb: 0xfef6e7))
        )
        Spacer()
        Button(voice.voiceCaptureActive ? "停止语音采集" : "开启系统语音采集") {
          let title = meetingTitle.trimmingCharacters(in: .whitespacesAndNewlines)
          let spk = speaker.trimmingCharacters(in: .whitespacesAndNewlines)
          Task {
            _ = await voice.toggleVoiceCapture(
              title: title.isEmpty ? nil : title,
              speaker: spk.isEmpty ? nil : spk
            )
          }
        }
        .font(Theme.font(11.5, .semibold))
        .foregroundStyle(.white)
        .padding(.horizontal, 12).frame(height: 26)
        .background(voice.voiceCaptureActive ? Color(rgb: 0xc0352b) : Theme.ink, in: Capsule())
      }

      if voice.voiceCaptureActive {
        Text(verbatim: "已捕获音频块：\(voice.voiceCapturedChunkCount)（\(voice.voiceCapturedBytes) bytes）· 会议 ID：\(voice.voiceCaptureMeetingId ?? "-")")
          .font(.system(size: 11, design: .monospaced))
          .foregroundStyle(Theme.green)
      } else if let err = voice.voiceCaptureError, !err.isEmpty {
        Text(verbatim: err)
          .font(Theme.font(11.5))
          .foregroundStyle(Color(rgb: 0xc0352b))
      } else if let summary = voice.lastVoiceIngestSummary, !summary.isEmpty {
        Text(verbatim: "最近入库：\(summary)")
          .font(.system(size: 11, design: .monospaced))
          .foregroundStyle(Theme.muted)
      }

      HStack(spacing: 12) {
        Toggle("麦克风采集授权", isOn: Binding(
          get: { voice.voiceCaptureConsentPolicy.micOptIn },
          set: { voice.setVoiceCaptureConsent(micOptIn: $0) }
        ))
        Toggle("系统音频采集授权", isOn: Binding(
          get: { voice.voiceCaptureConsentPolicy.systemAudioOptIn },
          set: { voice.setVoiceCaptureConsent(systemAudioOptIn: $0) }
        ))
        Toggle("按需窗口截屏授权", isOn: Binding(
          get: { voice.voiceCaptureConsentPolicy.screenCaptureOptIn },
          set: { voice.setVoiceCaptureConsent(screenCaptureOptIn: $0) }
        ))
      }
      .toggleStyle(.checkbox)
      .font(Theme.font(11))
      .foregroundStyle(Theme.muted)

      HStack(spacing: 8) {
        TextField("说话人", text: $speaker)
          .textFieldStyle(.plain).font(.system(size: 11.5, design: .monospaced))
          .padding(.horizontal, 8).frame(width: 90, height: 28)
          .background(Color(rgb: 0xf6f6f9), in: RoundedRectangle(cornerRadius: 8))
        TextField("提交转写片段到 Core（segments: [{ text, speaker, startMs }]）", text: $manualTranscript)
          .textFieldStyle(.plain).font(Theme.font(12))
          .padding(.horizontal, 9).frame(height: 28)
          .background(Color(rgb: 0xf6f6f9), in: RoundedRectangle(cornerRadius: 8))
        Button("发送至 Voice Ingest") {
          let text = manualTranscript
          let title = meetingTitle
          let spk = speaker
          manualTranscript = ""
          Task {
            _ = await voice.ingestVoiceTranscript(text, title: title, speaker: spk)
          }
        }
        .font(Theme.font(11.5, .semibold)).foregroundStyle(.white)
        .padding(.horizontal, 11).frame(height: 28)
        .background(manualTranscript.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? Color(rgb: 0xd0d0d5) : Theme.agent, in: Capsule())
        .disabled(manualTranscript.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
      }
    }
    .padding(14)
    .background(.white, in: RoundedRectangle(cornerRadius: 14))
    .overlay(RoundedRectangle(cornerRadius: 14).stroke(Theme.line, lineWidth: 1))
  }
}

private struct ScenarioPacksAndPluginsCard: View {
  @ObservedObject var policy: PolicyAndVaultStore

  var body: some View {
    let packs = policy.availablePacks.isEmpty ? policy.activePacks : policy.availablePacks
    VStack(alignment: .leading, spacing: 10) {
      HStack {
        Image(systemName: "puzzlepiece.extension.fill")
          .foregroundStyle(Theme.agent)
          .font(.system(size: 13))
        Text("跨场景扩展包与动态插件 (/api/packs · /api/plugins)")
          .font(Theme.font(13, .bold))
        Badge(
          text: "\(policy.activePacks.count) 已启用",
          foreground: Theme.green,
          background: Color(rgb: 0xe8f3ec)
        )
        if !policy.dynamicPlugins.isEmpty {
          Badge(
            text: "\(policy.dynamicPlugins.count) 动态插件",
            foreground: Theme.agent,
            background: Theme.purple
          )
        }
        Spacer()
        Button("热重载 ~/.mec/plugins") {
          Task { await policy.reloadDynamicPlugins() }
        }.modifier(DeskPillStyle())
      }

      if packs.isEmpty {
        Text("连接本机 Core 后可在此管理扩展包与插件。即时通信默认关闭，需自行配置账号，启用或停用后请重启 Core。")
          .font(Theme.font(11.5))
          .foregroundStyle(Theme.muted)
      } else {
        ForEach(packs) { pack in
          HStack(spacing: 8) {
            Circle()
              .fill(pack.enabled ? Theme.green : Color(rgb: 0xc8c8d0))
              .frame(width: 7, height: 7)
            VStack(alignment: .leading, spacing: 2) {
              HStack(spacing: 6) {
                Text(verbatim: pack.name).font(Theme.font(12, .semibold))
                Text(verbatim: "(\(pack.id) v\(pack.version))")
                  .font(.system(size: 10.5, design: .monospaced))
                  .foregroundStyle(Theme.muted)
                if pack.toolCount > 0 {
                  Badge(text: "\(pack.toolCount) tools", foreground: Theme.ink, background: Color(rgb: 0xf4f1ec))
                }
              }
              if !pack.descriptionText.isEmpty {
                Text(verbatim: pack.descriptionText)
                  .font(Theme.font(11))
                  .foregroundStyle(Theme.muted)
                  .lineLimit(1)
              }
            }
            Spacer()
            Button(pack.enabled ? "停用" : "启用") {
              Task { await policy.toggleScenarioPack(pack.id, enabled: !pack.enabled) }
            }
            .font(Theme.font(11, .semibold))
            .foregroundStyle(pack.enabled ? Theme.ink : .white)
            .padding(.horizontal, 10).frame(height: 24)
            .background(pack.enabled ? Color(rgb: 0xf2eee8) : Theme.ink, in: Capsule())
          }
          .padding(.vertical, 4)
        }
      }

      if !policy.dynamicPlugins.isEmpty {
        Divider()
        Text("~/.mec/plugins 第三方动态插件")
          .font(Theme.font(11, .bold))
          .foregroundStyle(Theme.muted)
        ForEach(policy.dynamicPlugins) { plug in
          HStack(spacing: 8) {
            Text(verbatim: plug.name).font(Theme.font(12, .semibold))
            Badge(
              text: plug.trust == "trusted" ? "Ed25519 已签名" : "Seatbelt MCP 隔离",
              foreground: plug.trust == "trusted" ? Theme.green : Color(rgb: 0x9a5b13),
              background: plug.trust == "trusted" ? Color(rgb: 0xe8f3ec) : Color(rgb: 0xfef6e7)
            )
            Spacer()
            Button(plug.enabled ? "禁用" : "启用") {
              Task { await policy.toggleDynamicPlugin(plug.id, enabled: !plug.enabled) }
            }
            .modifier(DeskPillStyle())
          }
        }
      }
    }
    .padding(14)
    .background(.white, in: RoundedRectangle(cornerRadius: 14))
    .overlay(RoundedRectangle(cornerRadius: 14).stroke(Theme.line, lineWidth: 1))
  }
}

private struct McpServersHubCard: View {
  @ObservedObject var policy: PolicyAndVaultStore
  @State private var adding = false
  @State private var serverId = ""
  @State private var transport = "stdio"
  @State private var command = ""
  @State private var argsText = ""
  @State private var url = ""
  @State private var bearerToken = ""
  @State private var sensitivityCeiling = "normal"
  @State private var requiresApproval = true

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack {
        Text("MCP 服务中心 (/api/mcp/servers)")
          .font(Theme.font(13, .bold))
        Badge(text: "\(policy.mcpServers.count) 个服务", foreground: Theme.agent, background: Theme.purple)
        Spacer()
        Button("刷新") {
          Task { await policy.fetchMcpServersFromCore() }
        }.modifier(DeskPillStyle())
        Button(adding ? "收起" : "+ 添加 MCP 服务") {
          adding.toggle()
        }
        .font(Theme.font(11.5, .semibold)).foregroundStyle(.white)
        .padding(.horizontal, 11).frame(height: 26)
        .background(Theme.ink, in: Capsule())
      }

      if adding {
        VStack(alignment: .leading, spacing: 8) {
          HStack(spacing: 8) {
            TextField("服务 ID（如 github / lark-docs）", text: $serverId)
              .textFieldStyle(.plain).font(.system(size: 12, design: .monospaced))
              .padding(.horizontal, 9).frame(height: 28)
              .background(.white, in: RoundedRectangle(cornerRadius: 8))
            Picker("传输", selection: $transport) {
              Text("stdio").tag("stdio")
              Text("streamable-http").tag("streamable-http")
            }
            .frame(maxWidth: 170)
            Picker("敏感度上限", selection: $sensitivityCeiling) {
              Text("normal").tag("normal")
              Text("unknown").tag("unknown")
              Text("l4").tag("l4")
            }
            .frame(maxWidth: 145)
          }
          if transport == "streamable-http" {
            HStack(spacing: 8) {
              TextField("Endpoint URL（如 https://mcp.example.com/mcp）", text: $url)
                .textFieldStyle(.plain).font(.system(size: 12, design: .monospaced))
                .padding(.horizontal, 9).frame(height: 28)
                .background(.white, in: RoundedRectangle(cornerRadius: 8))
              SecureField("Bearer Token（可选，存入 Vault）", text: $bearerToken)
                .textFieldStyle(.plain).font(.system(size: 12, design: .monospaced))
                .padding(.horizontal, 9).frame(height: 28)
                .background(.white, in: RoundedRectangle(cornerRadius: 8))
            }
          } else {
            HStack(spacing: 8) {
              TextField("命令 (command，如 npx)", text: $command)
                .textFieldStyle(.plain).font(.system(size: 12, design: .monospaced))
                .padding(.horizontal, 9).frame(height: 28)
                .background(.white, in: RoundedRectangle(cornerRadius: 8))
              TextField("参数 (args，空格分隔，如 -y @modelcontextprotocol/server-github)", text: $argsText)
                .textFieldStyle(.plain).font(.system(size: 12, design: .monospaced))
                .padding(.horizontal, 9).frame(height: 28)
                .background(.white, in: RoundedRectangle(cornerRadius: 8))
            }
          }
          HStack {
            Toggle("高危工具默认需审批 (requiresApproval)", isOn: $requiresApproval)
              .font(Theme.font(11.5, .medium))
            Spacer()
            Button("保存并注册") {
              let args = argsText.split(whereSeparator: { $0.isWhitespace }).map(String.init)
              let sid = serverId
              let tr = transport
              let cmd = command
              let endpoint = url
              let tok = bearerToken
              let sens = sensitivityCeiling
              let reqApp = requiresApproval
              Task {
                if await policy.upsertMcpServer(
                  id: sid,
                  transport: tr,
                  sensitivityCeiling: sens,
                  requiresApproval: reqApp,
                  command: cmd,
                  args: args,
                  url: endpoint,
                  bearerToken: tok
                ) {
                  serverId = ""
                  command = ""
                  argsText = ""
                  url = ""
                  bearerToken = ""
                  adding = false
                }
              }
            }
            .font(Theme.font(11.5, .semibold)).foregroundStyle(.white)
            .padding(.horizontal, 12).frame(height: 26)
            .background(serverId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? Color(rgb: 0xd0d0d5) : Theme.agent, in: Capsule())
            .disabled(serverId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
          }
        }
        .padding(11)
        .background(Color(rgb: 0xfdece8), in: RoundedRectangle(cornerRadius: 11))
      }

      if policy.mcpServers.isEmpty {
        Text("暂无已注册外部 MCP 服务。点击右上角「+ 添加 MCP 服务」可挂载 stdio 或 streamable-http 工具。")
          .font(Theme.font(11.5)).foregroundStyle(Theme.muted)
      } else {
        ForEach(policy.mcpServers) { srv in
          HStack(spacing: 10) {
            Circle()
              .fill(srv.connected ? Theme.green : (srv.enabled ? Color(rgb: 0xd4892a) : Theme.muted))
              .frame(width: 7, height: 7)
            VStack(alignment: .leading, spacing: 2) {
              HStack(spacing: 6) {
                Text(verbatim: srv.id).font(.system(size: 12.5, weight: .bold, design: .monospaced))
                Badge(text: srv.transport, foreground: Theme.agent, background: Theme.purple)
                Badge(text: srv.sensitivityCeiling, foreground: Theme.ink, background: Color(rgb: 0xf2f2f5))
                if srv.toolCount > 0 {
                  Badge(text: "\(srv.toolCount) tools", foreground: Theme.green, background: Color(rgb: 0xe8f3ec))
                }
              }
              Text(verbatim: srv.transport == "streamable-http"
                ? (srv.url ?? "streamable-http")
                : "\(srv.command ?? "") \(srv.args.joined(separator: " "))")
                .font(.system(size: 10.5, design: .monospaced))
                .foregroundStyle(Theme.muted)
                .lineLimit(1)
            }
            Spacer()
            Button("删除") {
              Task { _ = await policy.deleteMcpServer(id: srv.id) }
            }
            .font(Theme.font(11, .medium)).foregroundStyle(Color(rgb: 0xc0352b))
            .padding(.horizontal, 9).frame(height: 24)
            .background(Color(rgb: 0xfdeeed), in: Capsule())
          }
          .padding(10)
          .background(Color(rgb: 0xfafafb), in: RoundedRectangle(cornerRadius: 10))
        }
      }
    }
    .padding(14)
    .background(.white, in: RoundedRectangle(cornerRadius: 14))
    .overlay(RoundedRectangle(cornerRadius: 14).stroke(Theme.line, lineWidth: 1))
  }
}

private struct OrcaPolicyDialsCard: View {
  @ObservedObject var policy: PolicyAndVaultStore
  @State private var scopeInput: String = "owner"

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack {
        Text("Orca 策略继承滑块 (/api/policy/dials)")
          .font(Theme.font(13, .bold))
        Spacer()
        TextField("scopeKey (例如 owner 或 channel:room)", text: $scopeInput)
          .textFieldStyle(.roundedBorder)
          .font(.system(size: 11, design: .monospaced))
          .frame(width: 210)
        Button("读取继承链") {
          let sk = scopeInput.trimmingCharacters(in: .whitespacesAndNewlines)
          Task { await policy.fetchPolicyDials(scopeKey: sk.isEmpty ? "owner" : sk) }
        }
        .font(Theme.font(11, .semibold))
        .buttonStyle(.bordered)
        .controlSize(.small)
      }

      if let dials = policy.policyDials {
        dialStringRow(
          title: "外发模式 (sendMode)",
          field: "sendMode",
          chosen: dials.sendMode,
          options: ["strict", "default", "auto-silent"]
        )
        dialInitiativeRow(
          title: "主动性 (initiative)",
          field: "initiative",
          chosen: dials.initiative
        )
      } else {
        Text("连接 Core 后可查看并覆盖 owner → channel → room 策略继承值。")
          .font(Theme.font(11.5))
          .foregroundStyle(Theme.muted)
      }
    }
    .padding(14)
    .background(.white, in: RoundedRectangle(cornerRadius: 14))
    .overlay(RoundedRectangle(cornerRadius: 14).stroke(Theme.line, lineWidth: 1))
    .onAppear {
      scopeInput = policy.policyDialScopeKey
    }
  }

  private func dialStringRow(title: String, field: String, chosen: PolicyDialChosenString, options: [String]) -> some View {
    let targetScope = scopeInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "owner" : scopeInput.trimmingCharacters(in: .whitespacesAndNewlines)
    return HStack(spacing: 8) {
      VStack(alignment: .leading, spacing: 2) {
        Text(verbatim: title).font(Theme.font(12, .semibold))
        Text(verbatim: "有效值: \(chosen.value) (来自 \(chosen.source) · rev \(chosen.revision))")
          .font(.system(size: 10.5, design: .monospaced))
          .foregroundStyle(Theme.muted)
      }
      Spacer()
      Menu {
        ForEach(options, id: \.self) { opt in
          Button(opt) {
            Task { _ = await policy.setPolicyDial(scopeKey: targetScope, field: field, value: opt) }
          }
        }
      } label: {
        Text("覆盖 ▾")
          .font(Theme.font(11, .semibold))
          .padding(.horizontal, 9).frame(height: 24)
          .background(Theme.purple, in: Capsule())
          .foregroundStyle(Theme.agent)
      }
      .menuStyle(.borderlessButton)
      .fixedSize()

      Button("恢复继承") {
        Task { _ = await policy.resetPolicyDial(scopeKey: targetScope, field: field) }
      }
      .font(Theme.font(11, .medium))
      .padding(.horizontal, 9).frame(height: 24)
      .background(Color(rgb: 0xf2f2f5), in: Capsule())
    }
  }

  private func dialInitiativeRow(title: String, field: String, chosen: PolicyDialChosenInt) -> some View {
    let targetScope = scopeInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "owner" : scopeInput.trimmingCharacters(in: .whitespacesAndNewlines)
    let options: [(Int, String)] = [
      (0, "0 · 静默"),
      (1, "1 · 直达确认"),
      (2, "2 · 主动拟稿"),
      (3, "3 · 有证据可答"),
      (4, "4 · 主动预调研"),
    ]
    return HStack(spacing: 8) {
      VStack(alignment: .leading, spacing: 2) {
        Text(verbatim: title).font(Theme.font(12, .semibold))
        Text(verbatim: "有效值: \(chosen.value) · \(chosen.displayLabel) · \(chosen.source) (rev \(chosen.revision))")
          .font(.system(size: 10.5, design: .monospaced))
          .foregroundStyle(Theme.muted)
      }
      Spacer()
      Menu {
        ForEach(options, id: \.0) { val, label in
          Button(label) {
            Task { _ = await policy.setPolicyDial(scopeKey: targetScope, field: field, value: val) }
          }
        }
      } label: {
        Text("覆盖 ▾")
          .font(Theme.font(11, .semibold))
          .padding(.horizontal, 9).frame(height: 24)
          .background(Theme.purple, in: Capsule())
          .foregroundStyle(Theme.agent)
      }
      .menuStyle(.borderlessButton)
      .fixedSize()

      Button("Reset") {
        Task { _ = await policy.resetPolicyDial(scopeKey: targetScope, field: field) }
      }
      .font(Theme.font(11, .medium))
      .padding(.horizontal, 9).frame(height: 24)
      .background(Color(rgb: 0xf2f2f5), in: Capsule())
    }
  }

  private func dialBoolRow(title: String, field: String, chosen: PolicyDialChosenBool) -> some View {
    let targetScope = scopeInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "owner" : scopeInput.trimmingCharacters(in: .whitespacesAndNewlines)
    return HStack(spacing: 8) {
      VStack(alignment: .leading, spacing: 2) {
        Text(verbatim: title).font(Theme.font(12, .semibold))
        Text(verbatim: "有效值: \(chosen.value ? "true" : "false") (来自 \(chosen.source) · rev \(chosen.revision))")
          .font(.system(size: 10.5, design: .monospaced))
          .foregroundStyle(Theme.muted)
      }
      Spacer()
      Button("覆盖 (\(chosen.value ? "false" : "true"))") {
        Task { _ = await policy.setPolicyDial(scopeKey: targetScope, field: field, value: !chosen.value) }
      }
      .font(Theme.font(11, .semibold))
      .padding(.horizontal, 9).frame(height: 24)
      .background(Theme.purple, in: Capsule())
      .foregroundStyle(Theme.agent)

      Button("恢复继承") {
        Task { _ = await policy.resetPolicyDial(scopeKey: targetScope, field: field) }
      }
      .font(Theme.font(11, .medium))
      .padding(.horizontal, 9).frame(height: 24)
      .background(Color(rgb: 0xf2f2f5), in: Capsule())
    }
  }
}

private struct ConnectorCardRow: View {
  let conn: SuperConnector
  let liveOffline: Bool
  let reduceMotion: Bool
  let onSelect: (ConnectorLevel) -> Bool

  @State private var shakeOffset: CGFloat = 0

  var body: some View {
    HStack(spacing: 14) {
      Text(verbatim: conn.glyph)
        .font(Theme.font(15, .bold))
        .foregroundStyle(Theme.ink)
        .frame(width: 42, height: 42)
        .background(SuperImageHelper.color(hex: conn.tintHex, fallback: Color(rgb: 0xf2f2f5)), in: RoundedRectangle(cornerRadius: 12, style: .continuous))

      VStack(alignment: .leading, spacing: 3) {
        HStack(spacing: 7) {
          Text(verbatim: conn.name).font(Theme.font(14, .bold))
          if (conn.id == "conn_lark" || conn.category == "Channel Pack" || conn.id.contains("feishu") || conn.id.contains("lark")) && conn.level != .off {
            HStack(spacing: 4) {
              Circle().fill(liveOffline ? Color(rgb: 0xd4892a) : Theme.green).frame(width: 6, height: 6)
              Text(liveOffline ? "SSE 重连中" : "实时 SSE").font(Theme.font(10.5, .semibold))
                .foregroundStyle(liveOffline ? Color(rgb: 0x9a5b13) : Theme.green)
            }
            .padding(.horizontal, 7).frame(height: 18)
            .background(liveOffline ? Color(rgb: 0xfef6e7) : Color(rgb: 0xe8f3ec), in: Capsule())
          } else if conn.maxLevel == .read {
            Badge(text: "只读硬锁", foreground: Color(rgb: 0x9a5b13), background: Color(rgb: 0xfef6e7))
          } else {
            Text(verbatim: conn.statusText).font(Theme.font(11)).foregroundStyle(Theme.muted)
          }
        }
        Text(verbatim: conn.desc)
          .font(Theme.font(12)).foregroundStyle(Theme.muted)
          .fixedSize(horizontal: false, vertical: true)
      }

      Spacer(minLength: 10)

      ThreeTierPermissionSwitch(
        selected: conn.level,
        maxLevel: conn.maxLevel,
        reduceMotion: reduceMotion
      ) { next in
        let ok = onSelect(next)
        if !ok && !reduceMotion { triggerShake() }
      }
      .offset(x: shakeOffset)
    }
    .padding(16)
    .background(.white, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(Theme.line, lineWidth: 1))
  }

  private func triggerShake() {
    Task { @MainActor in
      for dx in [CGFloat(-6), 6, -4, 4, 0] {
        withAnimation(.easeInOut(duration: 0.055)) { shakeOffset = dx }
        try? await Task.sleep(nanoseconds: 55_000_000)
      }
    }
  }
}

private struct ThreeTierPermissionSwitch: View {
  let selected: ConnectorLevel
  let maxLevel: ConnectorLevel
  let reduceMotion: Bool
  let onTap: (ConnectorLevel) -> Void

  @Namespace private var ns

  var body: some View {
    HStack(spacing: 2) {
      ForEach(ConnectorLevel.allCases, id: \.self) { level in
        let active = selected == level
        let locked = level.rank > maxLevel.rank
        Button {
          onTap(level)
        } label: {
          HStack(spacing: 2.5) {
            if locked {
              Image(systemName: "lock.fill").font(.system(size: 8))
            }
            Text(verbatim: level.label)
              .font(Theme.font(11, active ? .bold : .medium))
          }
          .foregroundStyle(
            active ? (level == .interact ? Theme.agent : level == .read ? Theme.green : Theme.ink)
              : locked ? Color(rgb: 0xb0b0b8) : Theme.muted
          )
          .frame(width: 58, height: 26)
          .background {
            if active {
              Capsule()
                .fill(.white)
                .shadow(color: .black.opacity(0.08), radius: 2, y: 1)
                .matchedGeometryEffect(id: "tier", in: ns)
            }
          }
          .contentShape(Capsule())
        }
        .buttonStyle(.plain)
      }
    }
    .padding(2.5)
    .background(Color(rgb: 0xededf1), in: Capsule())
    .animation(reduceMotion ? nil : .spring(response: 0.24, dampingFraction: 0.82), value: selected)
    .fixedSize()
  }
}
