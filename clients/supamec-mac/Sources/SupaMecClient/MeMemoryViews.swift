import SwiftUI

// MARK: - Module 5: Memory & Knowledge (Editorial Prose + Real Core Revision + Raw Markdown)

struct MeMemoryView: View {
  enum Mode: String, CaseIterable, Identifiable {
    case portrait, raw
    var id: String { rawValue }
    var label: String { self == .portrait ? "画像概览" : "Markdown 原文" }
  }

  @ObservedObject var store: SuperAgentStore
  @ObservedObject var memory: DualBrainMemoryStore
  @ObservedObject var desk: DeskStore
  let reduceMotion: Bool

  @State private var mode: Mode = .portrait
  @State private var input = ""
  @State private var editingId: String? = nil
  @State private var editDraft = ""
  @State private var rawFile = "Memory.md"
  @State private var rawDraft = ""
  @State private var organizingMemory = false
  @State private var expandedDreamDiffId: String? = nil

  var body: some View {
    VStack(spacing: 0) {
      meStageHeader(
        title: "记忆与知识",
        subtitle: "上次整理 \(SuperImageHelper.relativeTime(memory.profile.lastOrganizedAt)) · 共 \(memory.totalMarkdownLines) 行 · Core 双脑 API 同步"
      ) {
        HStack(spacing: 8) {
          HStack(spacing: 2) {
            ForEach(Mode.allCases) { m in
              Button {
                mode = m
                if m == .raw { syncRawDraft() }
              } label: {
                Text(verbatim: m.label)
                  .font(Theme.font(11.5, .semibold))
                  .foregroundStyle(mode == m ? Theme.ink : Theme.muted)
                  .padding(.horizontal, 10).frame(height: 26)
                  .background(mode == m ? Color.white : .clear, in: RoundedRectangle(cornerRadius: 7))
              }
            }
          }
          .padding(2.5)
          .background(Color(rgb: 0xf0f0f3), in: RoundedRectangle(cornerRadius: 9))

          Button(organizingMemory ? "整理中…" : "立即整理") {
            guard !organizingMemory else { return }
            organizingMemory = true
            Task {
              _ = await memory.organizeMemoryNow()
              organizingMemory = false
            }
          }
          .modifier(DeskPillStyle())
          .disabled(organizingMemory)

          HStack(spacing: 5) {
            Text("暂停").font(Theme.font(11.5, .medium)).foregroundStyle(Theme.muted)
            SupaMecCapsuleToggle(isOn: Binding(
              get: { memory.memoryPaused },
              set: { next in Task { _ = await memory.setPauseMemory(next) } }
            ), reduceMotion: reduceMotion)
          }
          Button("同步 Core") { Task { await memory.fetchMemoryFromCore() } }.modifier(DeskPillStyle())
        }
      }

      if mode == .portrait {
        portraitBody
      } else {
        rawMarkdownBody
      }
    }
  }

  private var portraitBody: some View {
    VStack(spacing: 0) {
      ScrollView {
        VStack(alignment: .leading, spacing: 22) {
          // Locked Core Business Knowledge strip (real api.correct revision!)
          let kwList = desk.knowledge.values.sorted { $0.id < $1.id }
          if !kwList.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
              HStack {
                Image(systemName: "checkmark.seal.fill").foregroundStyle(Theme.agent).font(.system(size: 12))
                Text("锁定业务口径（真实 Core）").font(Theme.font(12.5, .bold)).foregroundStyle(Theme.agent)
                Spacer()
                Text("修改将写入 Core 新版本并检查关联 Session 过时状态")
                  .font(Theme.font(11)).foregroundStyle(Theme.muted)
              }
              ForEach(kwList) { kw in
                let nextH = Int(kw.hours) == 48 ? 72 : 48
                HStack(spacing: 10) {
                  Text(verbatim: kw.id).font(Theme.font(12.5, .semibold))
                  Text(verbatim: "\(kw.hoursLabel) 小时").font(.system(size: 12, weight: .bold, design: .monospaced)).foregroundStyle(Theme.ink)
                  Badge(text: "v\(kw.revision)", foreground: Theme.agent, background: .white)
                  Text(verbatim: kw.version.source.anchor).font(.system(size: 10.5, design: .monospaced)).foregroundStyle(Theme.muted)
                  Spacer()
                  if kw.canEdit {
                    Button("改为 \(nextH)h") {
                      Task {
                        await desk.reviseKnowledge(kw, hours: nextH, episodeId: nil)
                        store.showToast("Core 知识已更新为 \(nextH)h，已核对 Session 快照")
                      }
                    }
                    .font(Theme.font(11.5, .semibold)).foregroundStyle(Theme.agent)
                    .padding(.horizontal, 10).frame(height: 25)
                    .background(.white, in: Capsule())
                    .overlay(Capsule().stroke(Theme.agent.opacity(0.35), lineWidth: 1))
                  }
                }
              }
            }
            .padding(14)
            .background(Color(rgb: 0xfdece8), in: RoundedRectangle(cornerRadius: 15))
            .overlay(RoundedRectangle(cornerRadius: 15).stroke(Theme.agent.opacity(0.22), lineWidth: 1))
          }

          // Option C Dream Cycle GIF banner + Surface 5 Self-Evolution subsection ("自进化动态")
          SupaMecGifBannerView(name: "dream-cycle", aspect: 640.0 / 230.0, reduceMotion: reduceMotion)
          MeEvolutionRulesSection(memory: memory, desk: desk)

          if !memory.coreMemoryItems.isEmpty || !desk.ownerMemory.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
              Text("Core 本人记忆（/api/memory）").font(Theme.font(12, .bold)).foregroundStyle(Theme.muted)
              DeskFlowLayout(spacing: 8, lineSpacing: 7) {
                ForEach(memory.coreMemoryItems) { rec in
                  HStack(spacing: 6) {
                    Badge(text: rec.section, foreground: Theme.agent, background: Theme.purple)
                    Text(verbatim: "\(rec.key)：\(rec.value)").font(Theme.font(12))
                    Button("撤销") {
                      Task { _ = await memory.submitMemoryInputAsync("忘掉 \(rec.key)") }
                    }
                    .font(Theme.font(10.5, .semibold)).foregroundStyle(Theme.agent)
                  }
                  .padding(.horizontal, 10).padding(.vertical, 6)
                  .background(Color(rgb: 0xf4f4f6), in: Capsule())
                }
                ForEach(desk.ownerMemory.filter { dm in !memory.coreMemoryItems.contains(where: { $0.id == dm.id }) }) { rec in
                  HStack(spacing: 6) {
                    Text(verbatim: "\(rec.key)：\(rec.value)").font(Theme.font(12))
                    Button("撤销") {
                      Task { await desk.undoOwnerMemory(id: rec.id) }
                    }
                    .font(Theme.font(10.5, .semibold)).foregroundStyle(Theme.agent)
                  }
                  .padding(.horizontal, 10).padding(.vertical, 6)
                  .background(Color(rgb: 0xf4f4f6), in: Capsule())
                }
              }
            }
          }

          if let note = desk.morningNote {
            VStack(alignment: .leading, spacing: 8) {
              HStack(spacing: 8) {
                Image(systemName: "sun.max.fill").foregroundStyle(Color(rgb: 0xd4892a)).font(.system(size: 12))
                Text(verbatim: note.title).font(Theme.font(12.5, .bold))
                Badge(text: note.status, foreground: Theme.agent, background: Theme.purple)
                Spacer()
                Button("Keep") {
                  Task { _ = await desk.keepMorningNote() }
                }
                .font(Theme.font(11, .semibold)).foregroundStyle(.white)
                .padding(.horizontal, 10).frame(height: 24)
                .background(Theme.green, in: Capsule())
                Button("Undo") {
                  Task { _ = await desk.undoMorningNote() }
                }
                .font(Theme.font(11, .semibold)).foregroundStyle(Color(rgb: 0xc0352b))
                .padding(.horizontal, 10).frame(height: 24)
                .background(Color(rgb: 0xfdeeed), in: Capsule())
              }
              if !note.summary.isEmpty {
                Text(verbatim: note.summary).font(Theme.font(12)).foregroundStyle(Theme.ink)
              }
              if !note.pagesChanged.isEmpty {
                Text(verbatim: "变更页面：\(note.pagesChanged.joined(separator: " · "))")
                  .font(.system(size: 10.5, design: .monospaced)).foregroundStyle(Theme.muted)
              }
            }
            .padding(12)
            .background(Color(rgb: 0xfef9ef), in: RoundedRectangle(cornerRadius: 12))
            .overlay(RoundedRectangle(cornerRadius: 12).stroke(Color(rgb: 0xe8c68e), lineWidth: 1))
          }

          let activeProposals = desk.proposals.isEmpty ? memory.proposals : desk.proposals
          if !activeProposals.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
              Text(verbatim: "智能策略与知识建议 Proposals（\(activeProposals.count)）")
                .font(Theme.font(12, .bold)).foregroundStyle(Theme.muted)
              ForEach(activeProposals) { p in
                HStack(alignment: .top, spacing: 10) {
                  VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                      Badge(text: p.kind.displayTitle, foreground: Theme.agent, background: Theme.purple)
                      Text(verbatim: p.title).font(Theme.font(12.5, .semibold))
                      if !p.scopeKey.isEmpty {
                        Text(verbatim: p.scopeKey).font(.system(size: 10, design: .monospaced)).foregroundStyle(Theme.muted)
                      }
                    }
                    if !p.summary.isEmpty {
                      Text(verbatim: p.summary).font(Theme.font(11.5)).foregroundStyle(Theme.muted)
                    }
                  }
                  Spacer()
                  Button("确认") {
                    Task { _ = await desk.actOnProposal(id: p.id, action: "confirm") }
                  }
                  .font(Theme.font(11, .semibold)).foregroundStyle(.white)
                  .padding(.horizontal, 10).frame(height: 24)
                  .background(Theme.ink, in: Capsule())
                  Button("忽略") {
                    Task { _ = await desk.actOnProposal(id: p.id, action: "dismiss") }
                  }
                  .font(Theme.font(11, .medium)).foregroundStyle(Theme.muted)
                  .padding(.horizontal, 9).frame(height: 24)
                  .background(Color(rgb: 0xf2f2f5), in: Capsule())
                }
                .padding(10)
                .background(.white, in: RoundedRectangle(cornerRadius: 10))
                .overlay(RoundedRectangle(cornerRadius: 10).stroke(Theme.line, lineWidth: 1))
              }
            }
          }

          if let brief = memory.latestDreamBrief {
            VStack(alignment: .leading, spacing: 8) {
              HStack(spacing: 10) {
                Image(systemName: "sparkles").foregroundStyle(Theme.agent).font(.system(size: 12))
                Text(verbatim: brief.summaryText)
                  .font(Theme.font(12.5, .medium))
                  .foregroundStyle(Theme.ink)
                Spacer()
                Button("查看 diff") {
                  if expandedDreamDiffId == brief.dreamId {
                    expandedDreamDiffId = nil
                  } else {
                    expandedDreamDiffId = brief.dreamId
                    Task { _ = await memory.fetchDreamDiff(dreamId: brief.dreamId) }
                  }
                }.modifier(DeskPillStyle())
                if brief.status == "committed" {
                  Button("一键撤销 (git revert)") {
                    Task { _ = await memory.revertDreamRun(dreamId: brief.dreamId) }
                  }
                  .font(Theme.font(11.5, .semibold)).foregroundStyle(Color(rgb: 0xc0352b))
                  .padding(.horizontal, 10).frame(height: 26)
                  .background(Color(rgb: 0xfdeeed), in: Capsule())
                }
              }
              if expandedDreamDiffId == brief.dreamId {
                let diffText = memory.dreamDiffs[brief.dreamId] ?? brief.diffSummary
                Text(verbatim: diffText.isEmpty ? "暂无详细 diff" : diffText)
                  .font(.system(size: 11.5, design: .monospaced))
                  .textSelection(.enabled)
                  .padding(10)
                  .frame(maxWidth: .infinity, alignment: .leading)
                  .background(Color(rgb: 0xf7f7f9), in: RoundedRectangle(cornerRadius: 9))
              }
            }
            .padding(12)
            .background(Color(rgb: 0xf8f8fa), in: RoundedRectangle(cornerRadius: 12))
            .overlay(RoundedRectangle(cornerRadius: 12).stroke(Theme.line, lineWidth: 1))
          }

          if memory.memoryPaused {
            Text("新记忆记录已暂停。已有画像保持生效，随时可在右上角恢复。")
              .font(Theme.font(12)).foregroundStyle(Color(rgb: 0x9a5b13))
              .padding(10)
              .frame(maxWidth: .infinity, alignment: .leading)
              .background(Color(rgb: 0xfef6e7), in: RoundedRectangle(cornerRadius: 10))
          }

          ForEach(MemorySectionKind.allCases) { sec in
            let rows = memory.memorySentences.filter { $0.section == sec }
            if !rows.isEmpty {
              VStack(alignment: .leading, spacing: 8) {
                Text(verbatim: sec.heading)
                  .font(Theme.font(12, .bold))
                  .foregroundStyle(Theme.muted)
                VStack(alignment: .leading, spacing: 4) {
                  ForEach(rows) { item in
                    MemoryProseRow(
                      item: item,
                      isFlashing: memory.flashSentenceId == item.id,
                      isEditing: editingId == item.id,
                      editDraft: $editDraft,
                      onStartEdit: {
                        editingId = item.id
                        editDraft = item.text
                      },
                      onSaveEdit: {
                        memory.editMemorySentence(item.id, text: editDraft)
                        editingId = nil
                      },
                      onCancelEdit: { editingId = nil },
                      onForget: { memory.deleteMemorySentence(item.id) }
                    )
                  }
                }
              }
            }
          }
        }
        .frame(maxWidth: 740, alignment: .leading)
        .padding(.horizontal, 30).padding(.vertical, 24)
        .frame(maxWidth: .infinity, alignment: .center)
      }

      // Sticky bottom conversational memory bar
      VStack(alignment: .leading, spacing: 7) {
        HStack(spacing: 6) {
          quickChip("记住 每周三下午不排评审")
          quickChip("记住 周报控制在五条以内")
          quickChip("忘掉 小林")
        }
        HStack(spacing: 10) {
          TextField("直接说「记住 xxx」或「忘掉 xxx」，优先持久化到 Core（离线时暂存 Memory.md）…", text: $input)
            .textFieldStyle(.plain).font(Theme.font(13.5))
            .onSubmit { submit() }
          Button(action: submit) {
            Image(systemName: "arrow.up")
              .font(.system(size: 12, weight: .bold))
              .foregroundStyle(.white)
              .frame(width: 30, height: 30)
              .background(input.trimmingCharacters(in: .whitespaces).isEmpty ? Color(rgb: 0xd0d0d5) : Theme.ink, in: Circle())
          }
          .disabled(input.trimmingCharacters(in: .whitespaces).isEmpty)
        }
        .padding(.horizontal, 14).padding(.vertical, 9)
        .background(.white, in: RoundedRectangle(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).stroke(Theme.ink, lineWidth: 1.15))
      }
      .frame(maxWidth: 740)
      .padding(.horizontal, 30).padding(.vertical, 13)
      .frame(maxWidth: .infinity)
      .background(Color(rgb: 0xfafafb))
      .overlay(alignment: .top) { Rectangle().fill(Theme.line).frame(height: 1) }
    }
  }

  private func quickChip(_ text: String) -> some View {
    Button {
      input = text
    } label: {
      Text(verbatim: text)
        .font(Theme.font(11))
        .foregroundStyle(Theme.muted)
        .padding(.horizontal, 9).frame(height: 22)
        .background(.white, in: Capsule())
        .overlay(Capsule().stroke(Theme.line, lineWidth: 1))
    }
  }

  private func submit() {
    let val = input
    input = ""
    memory.submitMemoryInput(val)
  }

  private var rawMarkdownBody: some View {
    VStack(spacing: 0) {
      HStack(spacing: 8) {
        ForEach(["Memory.md", "Soul.md", "Identity.md"], id: \.self) { file in
          let active = rawFile == file
          Button {
            rawFile = file
            syncRawDraft()
          } label: {
            Text(verbatim: file)
              .font(.system(size: 12, weight: active ? .bold : .medium, design: .monospaced))
              .foregroundStyle(active ? Theme.agent : Theme.muted)
              .padding(.horizontal, 12).frame(height: 28)
              .background(active ? Theme.purple : Color(rgb: 0xf4f4f6), in: Capsule())
          }
        }
        Spacer()
        Text(verbatim: "~/.mec/\(rawFile)")
          .font(.system(size: 11, design: .monospaced)).foregroundStyle(Theme.muted)
        Button("保存至磁盘") {
          memory.saveRawMarkdown(fileName: rawFile, content: rawDraft)
        }
        .font(Theme.font(12, .semibold)).foregroundStyle(.white)
        .padding(.horizontal, 14).frame(height: 28)
        .background(Theme.ink, in: Capsule())
      }
      .padding(.horizontal, 26).padding(.vertical, 12)
      .background(Color(rgb: 0xf8f8fa))
      .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }

      TextEditor(text: $rawDraft)
        .font(.system(size: 13, design: .monospaced))
        .padding(22)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color(rgb: 0xfcfbf8))
        .onAppear { syncRawDraft() }
    }
  }

  private func syncRawDraft() {
    switch rawFile {
    case "Identity.md": rawDraft = memory.identityMarkdown
    case "Soul.md": rawDraft = memory.soulMarkdown
    default: rawDraft = memory.memoryMarkdown
    }
  }
}

private struct MemoryProseRow: View {
  let item: MemorySentence
  let isFlashing: Bool
  let isEditing: Bool
  @Binding var editDraft: String
  let onStartEdit: () -> Void
  let onSaveEdit: () -> Void
  let onCancelEdit: () -> Void
  let onForget: () -> Void

  @State private var hovering = false

  var body: some View {
    if isEditing {
      HStack(spacing: 8) {
        TextField("", text: $editDraft, axis: .vertical)
          .textFieldStyle(.plain)
          .font(Theme.font(14))
          .padding(9)
          .background(.white, in: RoundedRectangle(cornerRadius: 10))
          .overlay(RoundedRectangle(cornerRadius: 10).stroke(Theme.agent, lineWidth: 1.2))
        Button("保存", action: onSaveEdit)
          .font(Theme.font(11.5, .semibold)).foregroundStyle(.white)
          .padding(.horizontal, 11).frame(height: 27)
          .background(Theme.ink, in: Capsule())
        Button("取消", action: onCancelEdit).modifier(DeskPillStyle())
      }
      .padding(.vertical, 4)
    } else {
      HStack(alignment: .firstTextBaseline, spacing: 10) {
        VStack(alignment: .leading, spacing: 2) {
          Text(verbatim: item.text)
            .font(Theme.font(14.5))
            .foregroundStyle(Theme.ink)
            .fixedSize(horizontal: false, vertical: true)
          Text(verbatim: "\(item.source) · \(SuperImageHelper.relativeTime(item.updatedAt))")
            .font(Theme.font(10.5))
            .foregroundStyle(Theme.muted.opacity(hovering ? 1 : 0.65))
        }
        Spacer(minLength: 10)
        if hovering {
          HStack(spacing: 5) {
            Button("编辑", action: onStartEdit)
              .font(Theme.font(11, .medium)).foregroundStyle(Theme.ink)
              .padding(.horizontal, 8).frame(height: 22)
              .background(.white, in: Capsule())
              .overlay(Capsule().stroke(Theme.line, lineWidth: 1))
            Button("忘掉", action: onForget)
              .font(Theme.font(11, .medium)).foregroundStyle(Color(rgb: 0xc0352b))
              .padding(.horizontal, 8).frame(height: 22)
              .background(Color(rgb: 0xfdeeed), in: Capsule())
          }
          .fixedSize()
        }
      }
      .padding(.horizontal, 12).padding(.vertical, 9)
      .background(
        isFlashing ? Color(rgb: 0xfdece8) : (hovering ? Color(rgb: 0xf7f7f9) : .clear),
        in: RoundedRectangle(cornerRadius: 11, style: .continuous)
      )
      .onHover { hovering = $0 }
    }
  }
}
