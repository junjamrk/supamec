import SwiftUI

// MARK: - White-Box Policy Sandbox Dry-Run Simulator (POST /api/policy/simulate)

public struct PolicySimulatorView: View {
  @ObservedObject var policy: PolicyAndVaultStore
  let onClose: (() -> Void)?

  public enum SimulatorMode: String, CaseIterable, Identifiable {
    case tool, outbound
    public var id: String { rawValue }
    public var label: String {
      self == .tool ? "Tool Call 工具沙箱" : "Outbound Draft 外发策略"
    }
  }

  @State private var mode: SimulatorMode = .tool

  // Tool mode fields
  @State private var toolName: String = "shell"
  @State private var agentSpecId: String = ""
  @State private var caller: String = "owner"
  @State private var sensitivity: String = "normal"
  @State private var approvalGranted: Bool = false
  @State private var argsJSONText: String = #"{"command":"git status"}"#

  // Outbound mode fields
  @State private var scopeKey: String = "owner"
  @State private var stream: String = "feishu"
  @State private var op: String = "message"
  @State private var targetKind: String = "dm"
  @State private var audience: String = ""
  @State private var trustTagsText: String = "owner_verified"
  @State private var initiativeOverride: Int? = nil
  @State private var sendModeOverride: String = ""
  @State private var draftText: String = "按约定 48 小时内给出结论。"

  // Results & status
  @State private var running: Bool = false
  @State private var errorMessage: String? = nil
  @State private var toolResult: PolicySimulateToolResult? = nil
  @State private var outboundResult: PolicySimulateOutboundResult? = nil

  public init(policy: PolicyAndVaultStore, onClose: (() -> Void)? = nil) {
    self.policy = policy
    self.onClose = onClose
  }

  public init(store: SuperAgentStore, onClose: (() -> Void)? = nil) {
    self.policy = store.policy
    self.onClose = onClose
  }

  public var body: some View {
    VStack(spacing: 0) {
      HStack {
        VStack(alignment: .leading, spacing: 2) {
          Text("白盒策略沙箱推演 (Dry-Run)")
            .font(Theme.font(16, .bold))
          Text("零副作用调用 POST /api/policy/simulate 验证工具门禁与外发红线")
            .font(Theme.font(11.5))
            .foregroundStyle(Theme.muted)
        }
        Spacer()
        if let onClose {
          Button(action: onClose) {
            Image(systemName: "xmark")
              .font(.system(size: 11.5, weight: .bold))
              .foregroundStyle(Theme.muted)
              .frame(width: 28, height: 28)
              .background(Color(rgb: 0xf2f2f5), in: Circle())
          }
          .keyboardShortcut(.cancelAction)
        }
      }
      .padding(.horizontal, 20)
      .padding(.top, 16)
      .padding(.bottom, 12)

      HStack(spacing: 2) {
        ForEach(SimulatorMode.allCases) { m in
          let active = mode == m
          Button {
            mode = m
            errorMessage = nil
          } label: {
            Text(verbatim: m.label)
              .font(Theme.font(12, active ? .bold : .medium))
              .foregroundStyle(active ? Theme.ink : Theme.muted)
              .frame(maxWidth: .infinity)
              .frame(height: 29)
              .background(active ? Color.white : .clear, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
              .shadow(color: active ? .black.opacity(0.06) : .clear, radius: 2, y: 1)
          }
        }
      }
      .padding(3)
      .background(Color(rgb: 0xf0f0f3), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
      .padding(.horizontal, 20)
      .padding(.bottom, 12)

      Divider()

      ScrollView {
        VStack(alignment: .leading, spacing: 12) {
          if mode == .tool {
            toolForm
          } else {
            outboundForm
          }

          if let err = errorMessage, !err.isEmpty {
            Text(verbatim: err)
              .font(Theme.font(11.5))
              .foregroundStyle(Color(rgb: 0xc0352b))
              .padding(10)
              .frame(maxWidth: .infinity, alignment: .leading)
              .background(Color(rgb: 0xfdeeed), in: RoundedRectangle(cornerRadius: 10))
          }

          if mode == .tool, let res = toolResult {
            toolResultCard(res)
          } else if mode == .outbound, let res = outboundResult {
            outboundResultCard(res)
          }
        }
        .padding(20)
      }

      Divider()

      HStack {
        if !policy.transport.isCoreAPIConfigured {
          Text("Core API 未连接，无法执行线上推演")
            .font(Theme.font(11.5))
            .foregroundStyle(Color(rgb: 0x9a5b13))
        }
        Spacer()
        Button(running ? "推演中…" : "执行沙箱推演") {
          Task { await runSimulation() }
        }
        .font(Theme.font(12.5, .semibold))
        .foregroundStyle(.white)
        .padding(.horizontal, 16)
        .frame(height: 31)
        .background(running ? Color(rgb: 0xd0d0d5) : Theme.ink, in: Capsule())
        .disabled(running)
      }
      .padding(.horizontal, 20)
      .padding(.vertical, 12)
    }
    .frame(width: 540)
    .frame(minHeight: 480, maxHeight: 660)
    .background(.white, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 22, style: .continuous).stroke(Theme.line, lineWidth: 1))
    .shadow(color: .black.opacity(0.22), radius: 34, y: 14)
    .foregroundStyle(Theme.ink)
    .buttonStyle(.plain)
  }

  private var toolForm: some View {
    VStack(alignment: .leading, spacing: 9) {
      fieldRow("Tool Name", text: $toolName, placeholder: "如 shell / capture_active_window / voice_ingest_transcript")
      HStack(spacing: 8) {
        fieldRow("AgentSpec ID", text: $agentSpecId, placeholder: "可选，如 spec_mr_rev")
        fieldRow("Caller", text: $caller, placeholder: "owner / agent")
      }
      HStack(spacing: 10) {
        Text("Sensitivity")
          .font(Theme.font(11.5, .semibold))
          .foregroundStyle(Theme.muted)
        Picker("", selection: $sensitivity) {
          Text("normal").tag("normal")
          Text("l4").tag("l4")
          Text("unknown").tag("unknown")
        }
        .labelsHidden()
        .frame(width: 110)

        Toggle("已授予单次审批 (approvalGranted)", isOn: $approvalGranted)
          .font(Theme.font(11.5))
      }
      Text("Args (JSON)").font(Theme.font(11.5, .semibold)).foregroundStyle(Theme.muted)
      TextEditor(text: $argsJSONText)
        .font(.system(size: 11.5, design: .monospaced))
        .frame(height: 76)
        .padding(6)
        .background(Color(rgb: 0xf7f7f9), in: RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).stroke(Theme.line, lineWidth: 1))
    }
    .padding(14)
    .background(Color(rgb: 0xf9f9fb), in: RoundedRectangle(cornerRadius: 14))
  }

  private var outboundForm: some View {
    VStack(alignment: .leading, spacing: 9) {
      HStack(spacing: 8) {
        fieldRow("Scope Key", text: $scopeKey, placeholder: "owner / chat:oc_xxx")
        fieldRow("Stream", text: $stream, placeholder: "feishu / email")
      }
      HStack(spacing: 8) {
        fieldRow("Op", text: $op, placeholder: "message / business_write / git_push_or_mr")
        VStack(alignment: .leading, spacing: 3) {
          Text("Target Kind").font(Theme.font(11, .semibold)).foregroundStyle(Theme.muted)
          Picker("", selection: $targetKind) {
            Text("dm").tag("dm")
            Text("group").tag("group")
            Text("topic").tag("topic")
            Text("agent").tag("agent")
          }
          .labelsHidden()
          .frame(height: 30)
        }
        fieldRow("Audience (可选 ref 列表)", text: $audience, placeholder: "ref:feishu/im/participant/ou_1, ...")
      }
      fieldRow("Trust Tags (逗号分隔)", text: $trustTagsText, placeholder: "owner_verified, third_party_untrusted")
      HStack(spacing: 8) {
        VStack(alignment: .leading, spacing: 3) {
          Text("Initiative Override").font(Theme.font(11, .semibold)).foregroundStyle(Theme.muted)
          Picker("", selection: $initiativeOverride) {
            Text("不覆盖").tag(Optional<Int>.none)
            Text("0 · strict 观察(禁自动)").tag(Optional<Int>.some(0))
            Text("1 · normal 仅建议").tag(Optional<Int>.some(1))
            Text("2 · proactive 主动起草").tag(Optional<Int>.some(2))
            Text("3 · proactive 自动只读预研").tag(Optional<Int>.some(3))
            Text("4 · proactive 最高主动").tag(Optional<Int>.some(4))
          }
          .labelsHidden()
          .frame(height: 30)
        }
        fieldRow("SendMode Override", text: $sendModeOverride, placeholder: "可选 strict / default / auto-silent")
      }
      Text("草稿正文 (Text)").font(Theme.font(11.5, .semibold)).foregroundStyle(Theme.muted)
      TextEditor(text: $draftText)
        .font(Theme.font(12.5))
        .frame(height: 72)
        .padding(6)
        .background(Color(rgb: 0xf7f7f9), in: RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).stroke(Theme.line, lineWidth: 1))
    }
    .padding(14)
    .background(Color(rgb: 0xf9f9fb), in: RoundedRectangle(cornerRadius: 14))
  }

  private func fieldRow(_ label: String, text: Binding<String>, placeholder: String) -> some View {
    VStack(alignment: .leading, spacing: 3) {
      Text(verbatim: label).font(Theme.font(11, .semibold)).foregroundStyle(Theme.muted)
      TextField(placeholder, text: text)
        .textFieldStyle(.plain)
        .font(.system(size: 12, design: .monospaced))
        .padding(.horizontal, 9)
        .frame(height: 30)
        .background(.white, in: RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).stroke(Theme.line, lineWidth: 1))
    }
  }

  private func toolResultCard(_ res: PolicySimulateToolResult) -> some View {
    let badgeColor: Color = res.decision == "allow" ? Theme.green : (res.decision == "deny" ? Color(rgb: 0xc0352b) : Color(rgb: 0x9a5b13))
    let badgeBg: Color = res.decision == "allow" ? Color(rgb: 0xe8f3ec) : (res.decision == "deny" ? Color(rgb: 0xfdeeed) : Color(rgb: 0xfef6e7))
    return VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 8) {
        Text("工具推演结论").font(Theme.font(13, .bold))
        Badge(text: res.decision.uppercased(), foreground: badgeColor, background: badgeBg)
        Badge(text: "sensitivity: \(res.effectiveSensitivity)", foreground: Theme.agent, background: Theme.purple)
        if res.taintRisk {
          Badge(text: "taintRisk", foreground: Color(rgb: 0xc0352b), background: Color(rgb: 0xfdeeed))
        }
        Badge(text: res.egressAllowed ? "egress: allow" : "egress: blocked", foreground: Theme.muted, background: Color(rgb: 0xf2f2f5))
      }
      Text(verbatim: res.reason).font(Theme.font(12)).foregroundStyle(Theme.ink)
      if !res.matchedRules.isEmpty {
        Text(verbatim: "命中规则：\(res.matchedRules.joined(separator: " · "))")
          .font(.system(size: 11, design: .monospaced))
          .foregroundStyle(Theme.muted)
      }
    }
    .padding(13)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(Color(rgb: 0xf8f8fa), in: RoundedRectangle(cornerRadius: 12))
    .overlay(RoundedRectangle(cornerRadius: 12).stroke(Theme.line, lineWidth: 1))
  }

  private func outboundResultCard(_ res: PolicySimulateOutboundResult) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 8) {
        Text("外发推演结论").font(Theme.font(13, .bold))
        Badge(
          text: res.allowedWithoutApproval ? "可直发" : "需人工确认",
          foreground: res.allowedWithoutApproval ? Theme.green : Color(rgb: 0x9a5b13),
          background: res.allowedWithoutApproval ? Color(rgb: 0xe8f3ec) : Color(rgb: 0xfef6e7)
        )
        Badge(text: "effective: \(res.effectiveSendMode)", foreground: Theme.agent, background: Theme.purple)
        Badge(text: "initiative: \(res.initiativeLevel)", foreground: Theme.ink, background: Color(rgb: 0xf2f2f5))
      }
      Text(verbatim: res.reason).font(Theme.font(12)).foregroundStyle(Theme.ink)
      Text(verbatim: "配置档位: \(res.configuredSendMode) · 熔断余量: \(res.circuitBreakerRemainingQuota) · 晋升进度: \(String(format: "%.0f%%", res.sendModePromotionProgress * 100))")
        .font(.system(size: 11, design: .monospaced))
        .foregroundStyle(Theme.muted)
      if res.loophole5TrustDowngrade {
        Text("触发 Loophole-5 不可信载荷降级保护")
          .font(Theme.font(11.5, .semibold))
          .foregroundStyle(Color(rgb: 0x9a5b13))
      }
      if !res.redlineHits.isEmpty {
        Text(verbatim: "红线命中：\(res.redlineHits.joined(separator: ", "))")
          .font(.system(size: 11, design: .monospaced))
          .foregroundStyle(Color(rgb: 0xc0352b))
      }
    }
    .padding(13)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(Color(rgb: 0xf8f8fa), in: RoundedRectangle(cornerRadius: 12))
    .overlay(RoundedRectangle(cornerRadius: 12).stroke(Theme.line, lineWidth: 1))
  }

  private func runSimulation() async {
    running = true
    errorMessage = nil
    defer { running = false }
    do {
      if mode == .tool {
        var parsedArgs: [String: Any]? = nil
        let cleanArgs = argsJSONText.trimmingCharacters(in: .whitespacesAndNewlines)
        if !cleanArgs.isEmpty {
          guard let data = cleanArgs.data(using: .utf8),
                let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            errorMessage = "Args 必须是合法的 JSON 对象"
            return
          }
          parsedArgs = obj
        }
        toolResult = try await policy.simulateToolPolicy(
          toolName: toolName,
          args: parsedArgs,
          caller: caller,
          agentSpecId: agentSpecId,
          sensitivity: sensitivity,
          approvalGranted: approvalGranted
        )
      } else {
        let tags = trustTagsText
          .split(separator: ",")
          .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
          .filter { !$0.isEmpty }
        outboundResult = try await policy.simulateOutboundPolicy(
          scopeKey: scopeKey,
          stream: stream,
          text: draftText,
          op: op,
          audience: audience,
          trustTags: tags.isEmpty ? nil : tags,
          targetKind: targetKind,
          initiativeOverride: initiativeOverride,
          sendModeOverride: sendModeOverride.isEmpty ? nil : sendModeOverride
        )
      }
    } catch {
      errorMessage = error.localizedDescription
    }
  }
}
