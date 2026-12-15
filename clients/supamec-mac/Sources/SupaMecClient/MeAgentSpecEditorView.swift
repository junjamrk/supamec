import SwiftUI

extension MeSkillsView {
  func specEditorCard(isNew: Bool, spec: SuperAgentSpec?) -> some View {
    let valid = !specName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      && !specRole.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    let isExternalCli = SuperAgentSpec.isExternalCliRuntime(specRuntimeId)
    let effectiveSensitivity = SuperAgentSpec.clampedMaxSensitivity(specMaxSensitivity, forRuntime: specRuntimeId)
    return VStack(alignment: .leading, spacing: 10) {
      Text(isNew ? "新建 AgentSpec (Core v4)" : "编辑 AgentSpec（\(spec?.id ?? "")）")
        .font(Theme.font(12.5, .bold))

      // Section 1: Identity
      Text("基础身份").font(Theme.font(11, .bold)).foregroundStyle(Theme.muted)
      HStack(spacing: 8) {
        TextField("名称（如 release-auditor）", text: $specName)
          .textFieldStyle(.plain).font(Theme.font(12.5))
          .padding(.horizontal, 10).frame(height: 30)
          .background(.white, in: RoundedRectangle(cornerRadius: 8))
        TextField("角色（如 reviewer / planner）", text: $specRole)
          .textFieldStyle(.plain).font(.system(size: 12, design: .monospaced))
          .padding(.horizontal, 10).frame(height: 30)
          .background(.white, in: RoundedRectangle(cornerRadius: 8))
        TextField("头像（可选）", text: $specAvatar)
          .textFieldStyle(.plain).font(Theme.font(12))
          .padding(.horizontal, 10).frame(height: 30).frame(maxWidth: 120)
          .background(.white, in: RoundedRectangle(cornerRadius: 8))
      }
      TextField("一句话描述（description）", text: $specDescription)
        .textFieldStyle(.plain).font(Theme.font(12))
        .padding(.horizontal, 10).frame(height: 30)
        .background(.white, in: RoundedRectangle(cornerRadius: 8))

      // Section 2: Runtime & Model
      Text("运行时与模型").font(Theme.font(11, .bold)).foregroundStyle(Theme.muted)
      HStack(spacing: 8) {
        Picker("运行时", selection: $specRuntimeId) {
          ForEach(harness.runtimes.filter { !$0.hidden }) { rt in
            Text(verbatim: rt.id).tag(rt.id)
          }
        }
        .frame(maxWidth: 190)
        .onChange(of: specRuntimeId) { nextRt in
          if SuperAgentSpec.isExternalCliRuntime(nextRt) {
            specMaxSensitivity = "normal"
          }
        }
        TextField("模型（如 claude-sonnet / gpt-5）", text: $specModel)
          .textFieldStyle(.plain).font(.system(size: 12, design: .monospaced))
          .padding(.horizontal, 10).frame(height: 30)
          .background(.white, in: RoundedRectangle(cornerRadius: 8))
        Picker("推理强度", selection: $specEffort) {
          Text("默认").tag("")
          ForEach(AgentEffort.allCases, id: \.rawValue) { eff in
            Text(verbatim: eff.rawValue).tag(eff.rawValue)
          }
        }
        .frame(maxWidth: 125)
      }
      HStack(spacing: 8) {
        TextField("自定义命令 (command，可选)", text: $specCommand)
          .textFieldStyle(.plain).font(.system(size: 11.5, design: .monospaced))
          .padding(.horizontal, 10).frame(height: 28)
          .background(.white, in: RoundedRectangle(cornerRadius: 8))
        TextField("参数 (args，空格分隔)", text: $specArgsText)
          .textFieldStyle(.plain).font(.system(size: 11.5, design: .monospaced))
          .padding(.horizontal, 10).frame(height: 28)
          .background(.white, in: RoundedRectangle(cornerRadius: 8))
      }

      // Section 3: Sandbox, Sensitivity & Egress
      Text("安全沙箱与敏感度上限").font(Theme.font(11, .bold)).foregroundStyle(Theme.muted)
      HStack(spacing: 8) {
        Picker("沙箱", selection: $specSandbox) {
          ForEach(SandboxMode.allCases, id: \.self) { m in
            Text(verbatim: m.label).tag(m)
          }
        }
        .frame(maxWidth: 140)
        Badge(
          text: SuperAgentSpec.sandboxTier(for: specRuntimeId, sandbox: specSandbox),
          foreground: Theme.agent,
          background: Theme.purple
        )
        Picker("敏感度上限", selection: $specMaxSensitivity) {
          Text("normal").tag("normal")
          if !isExternalCli {
            Text("l4").tag("l4")
            Text("unknown").tag("unknown")
          }
        }
        .disabled(isExternalCli)
        .frame(maxWidth: 170)
        if isExternalCli {
          Badge(text: "外部 CLI 锁定 normal", foreground: Color(rgb: 0x9a5b13), background: Color(rgb: 0xfef6e7))
        } else {
          Badge(text: effectiveSensitivity, foreground: Theme.green, background: Color(rgb: 0xe8f3ec))
        }
      }
      HStack(spacing: 8) {
        TextField("出网白名单域名 allowedDomains（逗号分隔）", text: $specEgressDomains)
          .textFieldStyle(.plain).font(.system(size: 11.5, design: .monospaced))
          .padding(.horizontal, 10).frame(height: 28)
          .background(.white, in: RoundedRectangle(cornerRadius: 8))
        TextField("注入凭证名 secrets（逗号分隔）", text: $specEgressSecrets)
          .textFieldStyle(.plain).font(.system(size: 11.5, design: .monospaced))
          .padding(.horizontal, 10).frame(height: 28)
          .background(.white, in: RoundedRectangle(cornerRadius: 8))
      }

      // Section 4: Workspace, Memory & SendMode
      Text("工作区、记忆作用域与外发模式").font(Theme.font(11, .bold)).foregroundStyle(Theme.muted)
      HStack(spacing: 8) {
        Picker("工作区", selection: $specWorkspaceMode) {
          ForEach(AgentWorkspaceMode.allCases, id: \.rawValue) { wm in
            Text(verbatim: wm.rawValue).tag(wm.rawValue)
          }
        }
        .frame(maxWidth: 140)
        Picker("权限", selection: $specWorkspacePermission) {
          Text("read_only").tag("read_only")
          Text("accept_edits").tag("accept_edits")
          Text("auto_review").tag("auto_review")
          Text("ask").tag("ask")
        }
        .frame(maxWidth: 135)
        Picker("记忆域", selection: $specMemoryScope) {
          Text("work").tag("work")
          Text("owner").tag("owner")
          Text("run").tag("run")
          Text("none").tag("none")
        }
        .frame(maxWidth: 115)
        Picker("外发模式", selection: $specSendMode) {
          Text("strict").tag("strict")
          Text("default").tag("default")
          Text("auto-silent").tag("auto-silent")
        }
        .frame(maxWidth: 145)
      }
      HStack(spacing: 8) {
        TextField("默认工作目录 (default_cwd，可选)", text: $specDefaultCwd)
          .textFieldStyle(.plain).font(.system(size: 11.5, design: .monospaced))
          .padding(.horizontal, 10).frame(height: 28)
          .background(.white, in: RoundedRectangle(cornerRadius: 8))
        Toggle("每日晨检 (daily_checkins)", isOn: $specDailyCheckins)
          .font(Theme.font(11.5, .medium))
        Toggle("启用 (enabled)", isOn: $specEnabled)
          .font(Theme.font(11.5, .medium))
      }

      // Section 5: Budget & Tools/Skills
      Text("预算与工具/技能白黑名单").font(Theme.font(11, .bold)).foregroundStyle(Theme.muted)
      HStack(spacing: 8) {
        TextField("maxTokens", text: $specBudgetTokens)
          .textFieldStyle(.plain).font(.system(size: 11.5, design: .monospaced))
          .padding(.horizontal, 8).frame(height: 28)
          .background(.white, in: RoundedRectangle(cornerRadius: 8))
        TextField("maxTurns", text: $specBudgetTurns)
          .textFieldStyle(.plain).font(.system(size: 11.5, design: .monospaced))
          .padding(.horizontal, 8).frame(height: 28)
          .background(.white, in: RoundedRectangle(cornerRadius: 8))
        TextField("timeoutMs", text: $specBudgetTimeoutMs)
          .textFieldStyle(.plain).font(.system(size: 11.5, design: .monospaced))
          .padding(.horizontal, 8).frame(height: 28)
          .background(.white, in: RoundedRectangle(cornerRadius: 8))
        TextField("maxCostUsd", text: $specBudgetMaxCostUsd)
          .textFieldStyle(.plain).font(.system(size: 11.5, design: .monospaced))
          .padding(.horizontal, 8).frame(height: 28)
          .background(.white, in: RoundedRectangle(cornerRadius: 8))
      }
      HStack(spacing: 8) {
        TextField("允许工具 (tools，逗号分隔)", text: $specToolsText)
          .textFieldStyle(.plain).font(.system(size: 11.5, design: .monospaced))
          .padding(.horizontal, 8).frame(height: 28)
          .background(.white, in: RoundedRectangle(cornerRadius: 8))
        TextField("禁用工具 (tools_deny)", text: $specToolsDenyText)
          .textFieldStyle(.plain).font(.system(size: 11.5, design: .monospaced))
          .padding(.horizontal, 8).frame(height: 28)
          .background(.white, in: RoundedRectangle(cornerRadius: 8))
        TextField("技能 (skills)", text: $specSkillsText)
          .textFieldStyle(.plain).font(.system(size: 11.5, design: .monospaced))
          .padding(.horizontal, 8).frame(height: 28)
          .background(.white, in: RoundedRectangle(cornerRadius: 8))
      }

      // Section 5b: MCP Servers & Triggers
      Text("MCP 服务与触发器 (mcp_servers / triggers)").font(Theme.font(11, .bold)).foregroundStyle(Theme.muted)
      HStack(spacing: 8) {
        TextField("MCP 服务（逗号分隔 ID 或 JSON 数组，如 github, lark）", text: $specMcpServersText)
          .textFieldStyle(.plain).font(.system(size: 11.5, design: .monospaced))
          .padding(.horizontal, 8).frame(height: 28)
          .background(.white, in: RoundedRectangle(cornerRadius: 8))
        TextField("触发器 triggers（逗号分隔或 JSON 数组，如 cron:0 9 * * 1-5）", text: $specTriggersText)
          .textFieldStyle(.plain).font(.system(size: 11.5, design: .monospaced))
          .padding(.horizontal, 8).frame(height: 28)
          .background(.white, in: RoundedRectangle(cornerRadius: 8))
      }
      if !policy.mcpServers.isEmpty {
        HStack(spacing: 6) {
          Text("已注册 MCP：").font(Theme.font(10.5)).foregroundStyle(Theme.muted)
          ForEach(policy.mcpServers) { srv in
            let current = HarnessCockpitStore.parseMcpServersInput(specMcpServersText)
            let isIncluded = current.contains { entry in
              switch entry {
              case .string(let s): return s == srv.id
              case .object(let obj):
                return [obj["server"], obj["name"], obj["id"]].contains {
                  if case .string(let val)? = $0 { return val == srv.id }
                  return false
                }
              default: return false
              }
            }
            Button {
              var next = current
              if isIncluded {
                next.removeAll { entry in
                  switch entry {
                  case .string(let s): return s == srv.id
                  case .object(let obj):
                    return [obj["server"], obj["name"], obj["id"]].contains {
                      if case .string(let val)? = $0 { return val == srv.id }
                      return false
                    }
                  default: return false
                  }
                }
              } else {
                next.append(.string(srv.id))
              }
              specMcpServersText = HarnessCockpitStore.formatMcpServersInput(next)
            } label: {
              Text(verbatim: isIncluded ? "✓ \(srv.id)" : "+ \(srv.id)")
                .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                .foregroundStyle(isIncluded ? .white : Theme.agent)
                .padding(.horizontal, 8).frame(height: 22)
                .background(isIncluded ? Theme.agent : .white, in: Capsule())
            }
          }
        }
      }

      // Section 6: System Prompt
      Text("系统提示词 (system_prompt)").font(Theme.font(11, .bold)).foregroundStyle(Theme.muted)
      TextEditor(text: $specSystemPrompt)
        .font(.system(size: 12, design: .monospaced))
        .frame(height: 82)
        .padding(6)
        .background(.white, in: RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).stroke(Theme.line, lineWidth: 1))
      HStack {
        if !isNew, let spec {
          Button("删除蓝图") {
            harness.deleteSpec(spec.id)
            editingSpecId = nil
          }
          .font(Theme.font(11.5, .medium)).foregroundStyle(Color(rgb: 0xc0352b))
        }
        Spacer()
        Button("取消") {
          if isNew { creatingSpec = false } else { editingSpecId = nil }
        }.modifier(DeskPillStyle())
        Button(isNew ? "创建并保存" : "保存蓝图") {
          let id = spec?.id ?? "spec_\(UUID().uuidString.prefix(8).lowercased())"
          let splitComma: (String) -> [String] = { text in
            text.split(separator: ",").map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
          }
          let parsedArgs = specArgsText.split(whereSeparator: { $0.isWhitespace }).map(String.init)
          let budgetObj: AgentSpecBudget? = {
            let t = Int(specBudgetTokens.trimmingCharacters(in: .whitespacesAndNewlines))
            let tr = Int(specBudgetTurns.trimmingCharacters(in: .whitespacesAndNewlines))
            let ms = Int(specBudgetTimeoutMs.trimmingCharacters(in: .whitespacesAndNewlines))
            let cost = Double(specBudgetMaxCostUsd.trimmingCharacters(in: .whitespacesAndNewlines))
            if t == nil && tr == nil && ms == nil && cost == nil { return nil }
            return AgentSpecBudget(maxTokens: t, maxTurns: tr, timeoutMs: ms, maxCostUsd: cost)
          }()
          let domains = splitComma(specEgressDomains)
          let secrets = splitComma(specEgressSecrets)
          let egressObj: AgentSpecEgress? = (domains.isEmpty && secrets.isEmpty)
            ? nil
            : AgentSpecEgress(allowedDomains: domains, secrets: secrets)
          let next = SuperAgentSpec(
            id: id,
            owner: spec?.owner,
            name: specName,
            avatar: specAvatar.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : specAvatar,
            description: specDescription.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : specDescription,
            kind: spec?.kind ?? .configured,
            summary: specDescription.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
              ? String(specSystemPrompt.trimmingCharacters(in: .whitespacesAndNewlines).prefix(140))
              : specDescription,
            defaultRuntimeId: specRuntimeId,
            iconAsset: spec?.iconAsset ?? (specRuntimeId.contains("codex") ? "codex" : "claude"),
            enforcement: specSandbox == .readOnly ? .hard : .approval,
            role: specRole,
            model: specModel,
            effort: AgentEffort(rawValue: specEffort),
            egress: egressObj,
            sandbox: specSandbox,
            sandboxTier: SuperAgentSpec.sandboxTier(for: specRuntimeId, sandbox: specSandbox),
            maxSensitivity: SuperAgentSpec.clampedMaxSensitivity(specMaxSensitivity, forRuntime: specRuntimeId),
            systemPrompt: specSystemPrompt,
            command: specCommand.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : specCommand,
            args: parsedArgs.isEmpty ? nil : parsedArgs,
            workspaceMode: specWorkspaceMode,
            defaultCwd: specDefaultCwd.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : specDefaultCwd,
            workspacePermission: specWorkspacePermission,
            memoryScope: specMemoryScope,
            sendMode: specSendMode,
            budget: budgetObj,
            tools: splitComma(specToolsText),
            toolsDeny: splitComma(specToolsDenyText),
            mcpServers: HarnessCockpitStore.parseMcpServersInput(specMcpServersText, preserving: spec?.mcpServers ?? []),
            skills: splitComma(specSkillsText),
            triggers: HarnessCockpitStore.parseTriggersInput(specTriggersText, preserving: spec?.triggers ?? []),
            dailyCheckins: specDailyCheckins,
            enabled: specEnabled
          )
          let ok = isNew ? harness.createSpec(next) : harness.saveSpec(next)
          if ok {
            if isNew { creatingSpec = false } else { editingSpecId = nil }
            resetSpecDraft()
          }
        }
        .font(Theme.font(12, .semibold)).foregroundStyle(.white)
        .padding(.horizontal, 14).frame(height: 28)
        .background(valid ? Theme.ink : Color(rgb: 0xd0d0d5), in: Capsule())
        .disabled(!valid)
      }
    }
    .padding(14)
    .background(Color(rgb: 0xfdece8), in: RoundedRectangle(cornerRadius: 12))
  }

  func resetSpecDraft() {
    specName = ""
    specRole = "reviewer"
    specAvatar = ""
    specDescription = ""
    specRuntimeId = harness.runtimes.first(where: { !$0.hidden })?.id ?? "local:claude"
    specModel = ""
    specEffort = ""
    specEgressDomains = ""
    specEgressSecrets = ""
    specSandbox = .readOnly
    specMaxSensitivity = "normal"
    specCommand = ""
    specArgsText = ""
    specWorkspaceMode = "worktree"
    specDefaultCwd = ""
    specWorkspacePermission = "read_only"
    specMemoryScope = "run"
    specSendMode = "default"
    specBudgetTokens = ""
    specBudgetTurns = ""
    specBudgetTimeoutMs = ""
    specBudgetMaxCostUsd = ""
    specDailyCheckins = false
    specEnabled = true
    specToolsText = ""
    specToolsDenyText = ""
    specSkillsText = ""
    specMcpServersText = ""
    specTriggersText = ""
    specSystemPrompt = ""
  }

  func loadSpecIntoDraft(_ sp: SuperAgentSpec) {
    specName = sp.name
    specRole = sp.role
    specAvatar = sp.avatar ?? ""
    specDescription = sp.description ?? sp.summary
    specRuntimeId = sp.defaultRuntimeId ?? harness.runtimes.first(where: { !$0.hidden })?.id ?? "local:claude"
    specModel = sp.model
    specEffort = sp.effort?.rawValue ?? ""
    specEgressDomains = (sp.egress?.allowedDomains ?? []).joined(separator: ", ")
    specEgressSecrets = (sp.egress?.secrets ?? []).joined(separator: ", ")
    specSandbox = sp.sandbox
    specMaxSensitivity = SuperAgentSpec.clampedMaxSensitivity(sp.maxSensitivity, forRuntime: specRuntimeId)
    specCommand = sp.command ?? ""
    specArgsText = (sp.args ?? []).joined(separator: " ")
    specWorkspaceMode = sp.workspaceMode
    specDefaultCwd = sp.defaultCwd ?? ""
    specWorkspacePermission = sp.workspacePermission
    specMemoryScope = sp.memoryScope
    specSendMode = sp.sendMode == "auto-60s" ? "default" : sp.sendMode
    specBudgetTokens = sp.budget?.maxTokens.map(String.init) ?? ""
    specBudgetTurns = sp.budget?.maxTurns.map(String.init) ?? ""
    specBudgetTimeoutMs = sp.budget?.timeoutMs.map(String.init) ?? ""
    specBudgetMaxCostUsd = sp.budget?.maxCostUsd.map { String($0) } ?? ""
    specDailyCheckins = sp.dailyCheckins
    specEnabled = sp.enabled
    specToolsText = sp.tools.joined(separator: ", ")
    specToolsDenyText = sp.toolsDeny.joined(separator: ", ")
    specSkillsText = sp.skills.joined(separator: ", ")
    specMcpServersText = HarnessCockpitStore.formatMcpServersInput(sp.mcpServers)
    specTriggersText = HarnessCockpitStore.formatTriggersInput(sp.triggers)
    specSystemPrompt = sp.systemPrompt.isEmpty ? sp.summary : sp.systemPrompt
  }
}
