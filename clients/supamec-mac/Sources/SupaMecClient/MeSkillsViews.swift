import SwiftUI

// MARK: - Module 3: Skills & Agents

struct MeSkillsView: View {
  enum Filter: String, CaseIterable, Identifiable {
    case all, skills, agents
    var id: String { rawValue }
    var label: String { self == .all ? "全部" : self == .skills ? "技能" : "Agent 蓝图" }
  }

  @ObservedObject var store: SuperAgentStore
  @ObservedObject var memory: DualBrainMemoryStore
  @ObservedObject var harness: HarnessCockpitStore
  @ObservedObject var policy: PolicyAndVaultStore
  @State var filter: Filter = .all
  @State var editingSkillId: String? = nil
  @State var editorBuffer: String = ""
  @State var creating = false
  @State var newCmd = ""
  @State var newName = ""
  @State var newSummary = ""

  // Custom SuperAgentSpec Create / Edit & + Add Agent state
  @State var creatingSpec = false
  @State var editingSpecId: String? = nil
  @State var specName = ""
  @State var specRole = "reviewer"
  @State var specAvatar = ""
  @State var specDescription = ""
  @State var specRuntimeId = "local:claude"
  @State var specModel = ""
  @State var specEffort: String = ""
  @State var specEgressDomains: String = ""
  @State var specEgressSecrets: String = ""
  @State var specSandbox: SandboxMode = .readOnly
  @State var specMaxSensitivity: String = "normal"
  @State var specCommand: String = ""
  @State var specArgsText: String = ""
  @State var specWorkspaceMode: String = "worktree"
  @State var specDefaultCwd: String = ""
  @State var specWorkspacePermission: String = "read_only"
  @State var specMemoryScope: String = "run"
  @State var specSendMode: String = "default"
  @State var specBudgetTokens: String = ""
  @State var specBudgetTurns: String = ""
  @State var specBudgetTimeoutMs: String = ""
  @State var specBudgetMaxCostUsd: String = ""
  @State var specDailyCheckins: Bool = false
  @State var specEnabled: Bool = true
  @State var specToolsText: String = ""
  @State var specToolsDenyText: String = ""
  @State var specSkillsText: String = ""
  @State var specMcpServersText: String = ""
  @State var specTriggersText: String = ""
  @State var specSystemPrompt = ""
  @State var selectedBoardRunId = ""
  @State var importingSpec = false
  @State var importMarkdownText = ""
  @State var exportedSpecPreview: (id: String, markdown: String)? = nil

  var body: some View {
    VStack(spacing: 0) {
      meStageHeader(
        title: "技能与 Agent",
        subtitle: "Core 同步技能指令与 Agent 蓝图库"
      ) {
        HStack(spacing: 8) {
          Button("从 MR!17 沉淀 Skill") {
            memory.createSkill(
              command: "retry-race-check",
              name: "Go 重试上限与竞态核查",
              summary: "自动检查 MaxRetries == 0 兜底并在审批后运行 go test -race。",
              source: "从 sess_mr17_bj02 沉淀"
            )
          }.modifier(DeskPillStyle())
          Button {
            editingSpecId = nil
            resetSpecDraft()
            creatingSpec.toggle()
            if creatingSpec { filter = .agents }
          } label: {
            Text("+ 新建 Agent")
              .font(Theme.font(12, .semibold)).foregroundStyle(Theme.agent)
              .padding(.horizontal, 12).frame(height: 30)
              .background(Theme.purple, in: Capsule())
          }
          Button {
            creating.toggle()
          } label: {
            Text("+ 新建 Skill")
              .font(Theme.font(12, .semibold)).foregroundStyle(.white)
              .padding(.horizontal, 13).frame(height: 30)
              .background(Theme.ink, in: Capsule())
          }
        }
      }

      ScrollView {
        VStack(alignment: .leading, spacing: 18) {
          HStack {
            HStack(spacing: 2) {
              ForEach(Filter.allCases) { f in
                Button {
                  filter = f
                } label: {
                  Text(verbatim: f.label)
                    .font(Theme.font(12, .semibold))
                    .foregroundStyle(filter == f ? Theme.ink : Theme.muted)
                    .padding(.horizontal, 12).frame(height: 27)
                    .background(filter == f ? Color.white : .clear, in: RoundedRectangle(cornerRadius: 7))
                }
              }
            }
            .padding(2.5)
            .background(Color(rgb: 0xf0f0f3), in: RoundedRectangle(cornerRadius: 9))
            Spacer()
            Button("从 Core 刷新") {
              Task { await harness.fetchSpecsFromCore() }
            }.modifier(DeskPillStyle())
          }

          if creating {
            VStack(alignment: .leading, spacing: 9) {
              HStack(spacing: 8) {
                TextField("命令（如 weekly-digest）", text: $newCmd)
                  .textFieldStyle(.plain).font(.system(size: 12, design: .monospaced))
                  .padding(.horizontal, 10).frame(height: 32)
                  .background(.white, in: RoundedRectangle(cornerRadius: 8))
                TextField("技能名称", text: $newName)
                  .textFieldStyle(.plain).font(Theme.font(12.5))
                  .padding(.horizontal, 10).frame(height: 32)
                  .background(.white, in: RoundedRectangle(cornerRadius: 8))
              }
              TextField("一句话说明用途", text: $newSummary)
                .textFieldStyle(.plain).font(Theme.font(12.5))
                .padding(.horizontal, 10).frame(height: 32)
                .background(.white, in: RoundedRectangle(cornerRadius: 8))
              HStack {
                Spacer()
                Button("取消") { creating = false }.modifier(DeskPillStyle())
                Button("写入 .md") {
                  memory.createSkill(command: newCmd, name: newName, summary: newSummary)
                  newCmd = ""
                  newName = ""
                  newSummary = ""
                  creating = false
                }
                .font(Theme.font(12, .semibold)).foregroundStyle(.white)
                .padding(.horizontal, 14).frame(height: 28)
                .background((newCmd.isEmpty || newName.isEmpty) ? Color(rgb: 0xd0d0d5) : Theme.ink, in: Capsule())
                .disabled(newCmd.trimmingCharacters(in: .whitespaces).isEmpty || newName.trimmingCharacters(in: .whitespaces).isEmpty)
              }
            }
            .padding(14)
            .background(Color(rgb: 0xfdece8), in: RoundedRectangle(cornerRadius: 14))
          }

          if filter == .all || filter == .skills {
            Text(verbatim: "技能库 · SKILL.md（\(memory.skills.count)）").font(Theme.font(12.5, .bold)).foregroundStyle(Theme.muted)
            ForEach(memory.skills) { sk in
              skillCard(sk)
            }
          }

          if filter == .all || filter == .agents {
            HStack {
              Text(verbatim: "Agent 蓝图（\(harness.specs.count)）").font(Theme.font(12.5, .bold)).foregroundStyle(Theme.muted)
              Button("同步 Core 蓝图") {
                Task { await harness.fetchSpecsFromCore() }
              }
              .font(Theme.font(11, .medium))
              .foregroundStyle(Theme.agent)
              .padding(.horizontal, 8).frame(height: 22)
              .background(Theme.purple, in: Capsule())
              Button("导入 .md") {
                importingSpec.toggle()
              }
              .font(Theme.font(11, .medium))
              .foregroundStyle(Theme.ink)
              .padding(.horizontal, 8).frame(height: 22)
              .background(Color(rgb: 0xf0f0f3), in: Capsule())
              Spacer()
              if !harness.harnessRuns.isEmpty {
                Picker("目标面板", selection: $selectedBoardRunId) {
                  ForEach(harness.harnessRuns) { r in
                    Text(verbatim: r.title.isEmpty ? r.runId : r.title).tag(r.runId)
                  }
                }
                .labelsHidden()
                .frame(maxWidth: 200)
              }
            }
            .padding(.top, 4)

            if importingSpec {
              VStack(alignment: .leading, spacing: 8) {
                Text("粘贴 AgentSpec Markdown 导入至 Core").font(Theme.font(12, .bold))
                TextEditor(text: $importMarkdownText)
                  .font(.system(size: 11.5, design: .monospaced))
                  .frame(height: 110)
                  .padding(6)
                  .background(.white, in: RoundedRectangle(cornerRadius: 8))
                  .overlay(RoundedRectangle(cornerRadius: 8).stroke(Theme.line, lineWidth: 1))
                HStack {
                  Spacer()
                  Button("取消") { importingSpec = false }.modifier(DeskPillStyle())
                  Button("导入至 Core") {
                    let md = importMarkdownText
                    Task {
                      if await harness.importSpecMarkdown(md) != nil {
                        importMarkdownText = ""
                        importingSpec = false
                      }
                    }
                  }
                  .font(Theme.font(11.5, .semibold)).foregroundStyle(.white)
                  .padding(.horizontal, 12).frame(height: 26)
                  .background(importMarkdownText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? Color(rgb: 0xd0d0d5) : Theme.ink, in: Capsule())
                  .disabled(importMarkdownText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
              }
              .padding(12)
              .background(Color(rgb: 0xfdece8), in: RoundedRectangle(cornerRadius: 12))
            }

            if let preview = exportedSpecPreview {
              VStack(alignment: .leading, spacing: 8) {
                HStack {
                  Text(verbatim: "导出 Markdown（\(preview.id)）").font(Theme.font(12, .bold))
                  Spacer()
                  Button("复制") {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(preview.markdown, forType: .string)
                    store.showToast("已复制 Markdown")
                  }.modifier(DeskPillStyle())
                  Button("关闭") { exportedSpecPreview = nil }.modifier(DeskPillStyle())
                }
                Text(verbatim: preview.markdown)
                  .font(.system(size: 11, design: .monospaced))
                  .textSelection(.enabled)
                  .padding(8)
                  .frame(maxWidth: .infinity, alignment: .leading)
                  .background(.white, in: RoundedRectangle(cornerRadius: 8))
              }
              .padding(12)
              .background(Color(rgb: 0xf7f7f9), in: RoundedRectangle(cornerRadius: 12))
            }

            if creatingSpec {
              specEditorCard(isNew: true, spec: nil)
            }

            ForEach(harness.specs) { sp in
              specCard(sp)
            }
          }
        }
        .frame(maxWidth: 860, alignment: .leading)
        .padding(26)
        .frame(maxWidth: .infinity, alignment: .center)
      }
    }
    .onAppear {
      if selectedBoardRunId.isEmpty, let first = harness.harnessRuns.first {
        selectedBoardRunId = first.runId
      }
      if specRuntimeId.isEmpty, let rt = harness.runtimes.first(where: { !$0.hidden }) {
        specRuntimeId = rt.id
      }
    }
    .task {
      if store.isCoreAPIConfigured {
        await harness.fetchSpecsFromCore()
      }
    }
  }

  func skillCard(_ sk: SuperSkill) -> some View {
    let isEditing = editingSkillId == sk.id
    return VStack(alignment: .leading, spacing: 9) {
      HStack(spacing: 10) {
        Text(verbatim: sk.command)
          .font(.system(size: 12, weight: .bold, design: .monospaced))
          .foregroundStyle(Theme.agent)
          .padding(.horizontal, 9).frame(height: 24)
          .background(Theme.purple, in: RoundedRectangle(cornerRadius: 7))
        VStack(alignment: .leading, spacing: 1) {
          Text(verbatim: sk.name).font(Theme.font(13.5, .bold))
          Text(verbatim: "\(sk.source) · 调用 \(sk.usageCount) 次 · ~/.mec/skills/\(sk.fileName)")
            .font(Theme.font(11)).foregroundStyle(Theme.muted)
        }
        Spacer()
        Button(isEditing ? "收起" : "编辑 .md") {
          if isEditing {
            editingSkillId = nil
          } else {
            editingSkillId = sk.id
            editorBuffer = sk.markdown
          }
        }.modifier(DeskPillStyle())
        SupaMecCapsuleToggle(isOn: Binding(
          get: { sk.enabled },
          set: { _ in memory.toggleSkill(sk.id) }
        ), reduceMotion: false)
      }
      Text(verbatim: sk.summary).font(Theme.font(12.5)).foregroundStyle(Color(rgb: 0x3a3a42))

      if isEditing {
        VStack(alignment: .leading, spacing: 8) {
          TextEditor(text: $editorBuffer)
            .font(.system(size: 12, design: .monospaced))
            .scrollContentBackground(.hidden)
            .foregroundStyle(Color(rgb: 0xeef2f6))
            .padding(10)
            .frame(height: 170)
            .background(Color(rgb: 0x16171d), in: RoundedRectangle(cornerRadius: 11))
          HStack {
            Button("删除技能") {
              memory.deleteSkill(sk.id)
              editingSkillId = nil
            }
            .font(Theme.font(11.5, .medium)).foregroundStyle(Color(rgb: 0xc0352b))
            Spacer()
            Button("保存至磁盘") {
              memory.saveSkillMarkdown(sk.id, markdown: editorBuffer)
              editingSkillId = nil
            }
            .font(Theme.font(12, .semibold)).foregroundStyle(.white)
            .padding(.horizontal, 14).frame(height: 28)
            .background(Theme.ink, in: Capsule())
          }
        }
      }
    }
    .padding(15)
    .background(.white, in: RoundedRectangle(cornerRadius: 15))
    .overlay(RoundedRectangle(cornerRadius: 15).stroke(Theme.line, lineWidth: 1))
  }

  func specCard(_ sp: SuperAgentSpec) -> some View {
    let isEditing = editingSpecId == sp.id
    let targetRunId = selectedBoardRunId.isEmpty ? (harness.harnessRuns.first?.runId ?? "") : selectedBoardRunId
    return VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 12) {
        DeskAssetAvatar(assetName: sp.iconAsset, label: sp.name, color: sp.kind == .ephemeral ? Color(rgb: 0x9a5b13) : Theme.agent, size: 36)
        VStack(alignment: .leading, spacing: 3) {
          HStack(spacing: 6) {
            Text(verbatim: sp.name).font(.system(size: 13, weight: .bold, design: .monospaced))
            Badge(
              text: sp.kind.label,
              foreground: sp.kind == .ephemeral ? Color(rgb: 0x9a5b13) : Theme.green,
              background: sp.kind == .ephemeral ? Color(rgb: 0xfef6e7) : Color(rgb: 0xe8f3ec)
            )
            Badge(text: sp.role, foreground: Theme.agent, background: Theme.purple)
            Badge(text: sp.sandbox.label, foreground: Theme.ink, background: Color(rgb: 0xf2f2f5))
            if !sp.enabled {
              Badge(text: "已停用", foreground: Theme.muted, background: Color(rgb: 0xf2f2f5))
            }
            EnforcementMicroPill(level: sp.enforcement)
          }
          Text(verbatim: sp.summary).font(Theme.font(12)).foregroundStyle(Theme.muted)
          HStack(spacing: 10) {
            if let rid = sp.defaultRuntimeId {
              Text(verbatim: "运行时：\(rid)").font(.system(size: 10.5, design: .monospaced)).foregroundStyle(Theme.muted)
            }
            if !sp.model.isEmpty {
              Text(verbatim: "模型：\(sp.model)").font(.system(size: 10.5, design: .monospaced)).foregroundStyle(Theme.muted)
            }
            if !sp.mcpServers.isEmpty {
              Text(verbatim: "MCP：\(sp.mcpServers.count)").font(.system(size: 10.5, design: .monospaced)).foregroundStyle(Theme.agent)
            }
            if !sp.triggers.isEmpty {
              Text(verbatim: "触发器：\(sp.triggers.count)").font(.system(size: 10.5, design: .monospaced)).foregroundStyle(Theme.green)
            }
          }
        }
        Spacer()
        if !targetRunId.isEmpty {
          Button("+ Add Agent (Standby)") {
            let rid = sp.defaultRuntimeId ?? harness.runtimes.first(where: { !$0.hidden })?.id ?? "local:claude"
            let model = sp.model.isEmpty ? nil : sp.model
            Task {
              await harness.addAgentToBoard(
                runId: targetRunId,
                specId: sp.id,
                runtimeId: rid,
                model: model,
                standby: true
              )
            }
          }
          .font(Theme.font(11.5, .semibold)).foregroundStyle(.white)
          .padding(.horizontal, 11).frame(height: 28)
          .background(Theme.agent, in: Capsule())
        }
        Button(isEditing ? "收起" : "编辑") {
          if isEditing {
            editingSpecId = nil
          } else {
            creatingSpec = false
            loadSpecIntoDraft(sp)
            editingSpecId = sp.id
          }
        }.modifier(DeskPillStyle())
        if sp.kind == .ephemeral {
          Button("固化") {
            harness.promoteSpec(sp.id)
          }
          .font(Theme.font(12, .semibold)).foregroundStyle(.white)
          .padding(.horizontal, 13).frame(height: 28)
          .background(Theme.agent, in: Capsule())
          .help("固化为 Core 正式 AgentSpec")
        } else if let rid = sp.defaultRuntimeId {
          Button("打开运行时") {
            store.openRuntime(rid)
          }.modifier(DeskPillStyle())
        }
        Button("导出 .md") {
          Task {
            if let md = await harness.exportSpecMarkdown(sp.id) {
              exportedSpecPreview = (id: sp.id, markdown: md)
            }
          }
        }.modifier(DeskPillStyle())
      }

      if isEditing {
        specEditorCard(isNew: false, spec: sp)
      }
    }
    .padding(14)
    .background(.white, in: RoundedRectangle(cornerRadius: 15))
    .overlay(RoundedRectangle(cornerRadius: 15).stroke(Theme.line, lineWidth: 1))
  }

}
