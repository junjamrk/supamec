import AppKit
import SwiftUI
import UniformTypeIdentifiers

// MARK: - Module 1: Pages & Files

struct MePagesGalleryView: View {
  @ObservedObject var store: SuperAgentStore
  @ObservedObject var memory: DualBrainMemoryStore
  @ObservedObject var harness: HarnessCockpitStore
  @ObservedObject var desk: DeskStore
  let onOpenPage: (String) -> Void

  @State private var creatingPage = false
  @State private var newPageTitle = ""
  @State private var newPagePrompt = ""
  @State private var creatingFile = false
  @State private var newFileName = "notes.md"
  @State private var newFileFolder = ""
  @State private var newFileBody = ""
  @State private var expandedFileId: String? = nil

  private let columns = [
    GridItem(.adaptive(minimum: 225, maximum: 340), spacing: 14, alignment: .top),
  ]

  var body: some View {
    VStack(spacing: 0) {
      meStageHeader(
        title: "活页面与文件",
        subtitle: "自动同步本机 Core 与开发机产物的活文档，以及 ~/.mec/files/ 共享文件区"
      ) {
        Button {
          withAnimation(.easeOut(duration: 0.14)) { creatingPage.toggle() }
        } label: {
          HStack(spacing: 5) {
            Image(systemName: "plus").font(.system(size: 11, weight: .bold))
            Text("新建活页面").font(Theme.font(12, .semibold))
          }
          .foregroundStyle(.white)
          .padding(.horizontal, 13).frame(height: 30)
          .background(Theme.ink, in: Capsule())
        }
      }

      ScrollView {
        VStack(alignment: .leading, spacing: 24) {
          if creatingPage {
            VStack(alignment: .leading, spacing: 10) {
              Text("新建持续活页面").font(Theme.font(13, .bold))
              TextField("页面标题（可选，如「Q4 稳定性追踪」）", text: $newPageTitle)
                .textFieldStyle(.plain).font(Theme.font(13))
                .padding(.horizontal, 11).frame(height: 34)
                .background(.white, in: RoundedRectangle(cornerRadius: 10))
                .overlay(RoundedRectangle(cornerRadius: 10).stroke(Theme.line, lineWidth: 1))
              TextField("描述希望自动追踪什么（如「汇总每周灰度 MR、未结会话与风险」）", text: $newPagePrompt)
                .textFieldStyle(.plain).font(Theme.font(13))
                .padding(.horizontal, 11).frame(height: 34)
                .background(.white, in: RoundedRectangle(cornerRadius: 10))
                .overlay(RoundedRectangle(cornerRadius: 10).stroke(Theme.agent.opacity(0.6), lineWidth: 1))
              HStack {
                Spacer()
                Button("取消") { creatingPage = false }.modifier(DeskPillStyle())
                Button("生成并钉选") {
                  if let created = memory.createPage(title: newPageTitle, prompt: newPagePrompt) {
                    newPageTitle = ""
                    newPagePrompt = ""
                    creatingPage = false
                    onOpenPage(created.id)
                  }
                }
                .font(Theme.font(12, .semibold)).foregroundStyle(.white)
                .padding(.horizontal, 14).frame(height: 29)
                .background(newPagePrompt.trimmingCharacters(in: .whitespaces).isEmpty ? Color(rgb: 0xd0d0d5) : Theme.agent, in: Capsule())
                .disabled(newPagePrompt.trimmingCharacters(in: .whitespaces).isEmpty)
              }
            }
            .padding(16)
            .background(Color(rgb: 0xfdece8), in: RoundedRectangle(cornerRadius: 16))
            .overlay(RoundedRectangle(cornerRadius: 16).stroke(Theme.agent.opacity(0.35), lineWidth: 1))
          }

          LazyVGrid(columns: columns, spacing: 14) {
            ForEach(memory.pages) { pg in
              pageCard(pg)
            }
          }

          // Unified Shared Files & CLI Artifacts
          VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
              Text("共享文件与 CLI 产物").font(Theme.font(14.5, .bold))
              Text(verbatim: "\(memory.sharedFiles.count) 文件 · \(harness.harnessSessions.count) 会话")
                .font(Theme.font(11.5)).foregroundStyle(Theme.muted)
              Spacer()
              Button("导入本地文件…") {
                let panel = NSOpenPanel()
                panel.canChooseFiles = true
                panel.canChooseDirectories = false
                panel.allowsMultipleSelection = true
                panel.prompt = "导入"
                if panel.runModal() == .OK {
                  for url in panel.urls { memory.importSharedFile(from: url) }
                }
              }.modifier(DeskPillStyle())
              Button("+ 新建笔记") { creatingFile.toggle() }.modifier(DeskPillStyle())
              Button("从 Core 同步") {
                Task { await memory.fetchPagesFromCore() }
              }.modifier(DeskPillStyle())
            }

            if creatingFile {
              VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 8) {
                  TextField("文件名（如 plan.md）", text: $newFileName)
                    .textFieldStyle(.plain).font(.system(size: 12, design: .monospaced))
                    .padding(.horizontal, 10).frame(height: 30)
                    .background(.white, in: RoundedRectangle(cornerRadius: 8))
                  TextField("子目录（可选）", text: $newFileFolder)
                    .textFieldStyle(.plain).font(Theme.font(12))
                    .padding(.horizontal, 10).frame(height: 30)
                    .background(.white, in: RoundedRectangle(cornerRadius: 8))
                }
                TextEditor(text: $newFileBody)
                  .font(.system(size: 12, design: .monospaced))
                  .frame(height: 90)
                  .padding(6)
                  .background(.white, in: RoundedRectangle(cornerRadius: 8))
                HStack {
                  Spacer()
                  Button("取消") { creatingFile = false }.modifier(DeskPillStyle())
                  Button("存入共享空间") {
                    memory.createSharedFile(name: newFileName, folder: newFileFolder, content: newFileBody)
                    newFileBody = ""
                    creatingFile = false
                  }
                  .font(Theme.font(12, .semibold)).foregroundStyle(.white)
                  .padding(.horizontal, 13).frame(height: 28)
                  .background(Theme.ink, in: Capsule())
                }
              }
              .padding(14)
              .background(Color(rgb: 0xf4f4f6), in: RoundedRectangle(cornerRadius: 14))
            }

            VStack(spacing: 0) {
              ForEach(Array(memory.sharedFiles.enumerated()), id: \.element.id) { idx, file in
                let isOpen = expandedFileId == file.id
                VStack(alignment: .leading, spacing: 8) {
                  Button {
                    expandedFileId = isOpen ? nil : file.id
                  } label: {
                    HStack(spacing: 10) {
                      Text(verbatim: file.badgeExt)
                        .font(.system(size: 9.5, weight: .bold, design: .monospaced))
                        .foregroundStyle(Theme.agent)
                        .frame(width: 38, height: 22)
                        .background(Theme.purple, in: RoundedRectangle(cornerRadius: 6))
                      VStack(alignment: .leading, spacing: 1) {
                        Text(verbatim: file.name).font(Theme.font(13, .semibold)).lineLimit(1)
                        Text(verbatim: "\(file.folder) · \(file.sizeLabel) · \(SuperImageHelper.relativeTime(file.updatedAt))")
                          .font(Theme.font(11)).foregroundStyle(Theme.muted)
                      }
                      Spacer()
                      Button("Finder") {
                        NSWorkspace.shared.activateFileViewerSelecting([file.url])
                      }
                      .font(Theme.font(11, .medium)).foregroundStyle(Theme.muted)
                      .padding(.horizontal, 8).frame(height: 22)
                      .background(Color(rgb: 0xf2f2f5), in: Capsule())
                      Image(systemName: isOpen ? "chevron.up" : "chevron.down")
                        .font(.system(size: 10, weight: .semibold)).foregroundStyle(Theme.muted)
                    }
                    .padding(.horizontal, 14).padding(.vertical, 10)
                    .contentShape(Rectangle())
                  }
                  if isOpen {
                    VStack(alignment: .leading, spacing: 8) {
                      Text(verbatim: file.preview)
                        .font(.system(size: 11.5, design: .monospaced))
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(12)
                        .background(Color(rgb: 0xf7f7f9), in: RoundedRectangle(cornerRadius: 10))
                      HStack {
                        Text(verbatim: file.url.path)
                          .font(.system(size: 10, design: .monospaced))
                          .foregroundStyle(Theme.muted)
                          .lineLimit(1)
                          .truncationMode(.middle)
                        Spacer()
                        Button("删除文件") {
                          memory.deleteSharedFile(file.id)
                          if expandedFileId == file.id { expandedFileId = nil }
                        }
                        .font(Theme.font(11, .medium)).foregroundStyle(Color(rgb: 0xc0352b))
                      }
                    }
                    .padding(.horizontal, 14).padding(.bottom, 12)
                  }
                }
                if idx < memory.sharedFiles.count - 1 { Divider().padding(.leading, 62) }
              }
            }
            .background(.white, in: RoundedRectangle(cornerRadius: 15))
            .overlay(RoundedRectangle(cornerRadius: 15).stroke(Theme.line, lineWidth: 1))

            let recentSessions = Array(harness.harnessSessions.prefix(6))
            if !recentSessions.isEmpty {
              Text("Harness 会话产出快照").font(Theme.font(12, .bold)).foregroundStyle(Theme.muted).padding(.top, 4)
              VStack(spacing: 0) {
                ForEach(Array(recentSessions.enumerated()), id: \.element.sessionId) { idx, hs in
                  let rt = harness.runtimes.first(where: { $0.id == hs.runtimeId })
                  Button {
                    store.openSession(hs.sessionId)
                  } label: {
                    HStack(spacing: 10) {
                      if let rt {
                        CliSpriteIconView(preset: rt.preset, size: 18, reduceMotion: true)
                          .frame(width: 30, height: 30)
                          .background(Color(rgb: 0xf5f5f8), in: RoundedRectangle(cornerRadius: 8))
                      }
                      VStack(alignment: .leading, spacing: 1) {
                        HStack(spacing: 6) {
                          Text(verbatim: hs.agentSpecId ?? hs.role).font(Theme.font(12.5, .semibold)).lineLimit(1)
                          HarnessStateBadge(sessionState: hs.state)
                        }
                        Text(verbatim: hs.summary ?? "\(hs.runtimeId) · \(hs.cwd)")
                          .font(Theme.font(11)).foregroundStyle(Theme.muted).lineLimit(1)
                      }
                      Spacer()
                      Image(systemName: "chevron.right").font(.system(size: 10, weight: .semibold)).foregroundStyle(Theme.muted)
                    }
                    .padding(.horizontal, 14).padding(.vertical, 10)
                    .contentShape(Rectangle())
                  }
                  if idx < recentSessions.count - 1 { Divider().padding(.leading, 54) }
                }
              }
              .background(.white, in: RoundedRectangle(cornerRadius: 15))
              .overlay(RoundedRectangle(cornerRadius: 15).stroke(Theme.line, lineWidth: 1))
            }
          }
        }
        .frame(maxWidth: 960, alignment: .leading)
        .padding(26)
        .frame(maxWidth: .infinity, alignment: .center)
      }
    }
    .onChange(of: store.createPageRequested) { val in
      if val {
        creatingPage = true
        store.createPageRequested = false
      }
    }
    .onAppear {
      if store.createPageRequested {
        creatingPage = true
        store.createPageRequested = false
      }
    }
  }

  private func pageCard(_ pg: LivePage) -> some View {
    let kpi: (String, String) = {
      switch pg.kind {
      case .tracker: return ("\(desk.pendingCount)", L10n.text("待处理", "To Do"))
      case .briefing: return ("\(max(1, desk.briefings.count))", "已封刊")
      case .report: return ("+14 -2", harness.pendingApprovals.count > 0 ? "待单测审批" : "已核验")
      case .custom: return ("LIVE", "自动同步")
      }
    }()

    return VStack(alignment: .leading, spacing: 0) {
      LinearGradient(colors: pg.kind.accentColors, startPoint: .leading, endPoint: .trailing)
        .frame(height: 3)

      VStack(alignment: .leading, spacing: 10) {
        HStack(alignment: .top, spacing: 6) {
          VStack(alignment: .leading, spacing: 3) {
            Text(verbatim: pg.title)
              .font(Theme.font(14.5, .bold))
              .lineLimit(1)
            Text(verbatim: pg.subtitle)
              .font(Theme.font(11.5))
              .foregroundStyle(Theme.muted)
              .lineLimit(1)
          }
          Spacer(minLength: 4)
          Button {
            memory.togglePinPage(pg.id)
          } label: {
            Image(systemName: pg.pinned ? "pin.fill" : "pin")
              .font(.system(size: 11))
              .foregroundStyle(pg.pinned ? Theme.agent : Theme.muted)
              .frame(width: 24, height: 24)
              .background(pg.pinned ? Theme.purple : Color(rgb: 0xf4f4f6), in: Circle())
          }
          .help(pg.pinned ? "取消钉选" : "钉选到左侧栏")
        }

        Text(verbatim: pg.summary)
          .font(Theme.font(12))
          .foregroundStyle(Color(rgb: 0x45454d))
          .lineLimit(3)
          .fixedSize(horizontal: false, vertical: true)

        Spacer(minLength: 4)

        HStack(alignment: .firstTextBaseline, spacing: 6) {
          Text(verbatim: kpi.0)
            .font(.system(size: 16, weight: .bold, design: .monospaced))
            .foregroundStyle(pg.kind.dotColor)
          Text(verbatim: kpi.1)
            .font(Theme.font(11, .medium))
            .foregroundStyle(Theme.muted)
          Spacer()
          Button {
            memory.refreshPage(pg.id)
          } label: {
            Image(systemName: "arrow.clockwise")
              .font(.system(size: 10.5, weight: .semibold))
              .foregroundStyle(Theme.muted)
          }
          .help("刷新活页面")
          Text(verbatim: SuperImageHelper.relativeTime(pg.updatedAt))
            .font(Theme.font(10.5))
            .foregroundStyle(Theme.muted)
        }
      }
      .padding(15)
      .frame(minHeight: 162, alignment: .topLeading)
      .contentShape(Rectangle())
      .onTapGesture { onOpenPage(pg.id) }
    }
    .background(.white, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
    .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(Theme.line, lineWidth: 1))
    .shadow(color: .black.opacity(0.03), radius: 6, y: 2)
  }
}

struct LivePageDetailView: View {
  let page: LivePage
  @ObservedObject var store: SuperAgentStore
  @ObservedObject var memory: DualBrainMemoryStore
  @ObservedObject var harness: HarnessCockpitStore
  @ObservedObject var desk: DeskStore
  let onBack: () -> Void
  let onOpenDesk: (String?, DeskSubView) -> Void
  let onOpenNewspaper: () -> Void

  var body: some View {
    VStack(spacing: 0) {
      HStack(spacing: 10) {
        Button {
          onBack()
        } label: {
          HStack(spacing: 4) {
            Image(systemName: "chevron.left").font(.system(size: 11, weight: .bold))
            Text("活页面与文件").font(Theme.font(12, .semibold))
          }
          .padding(.horizontal, 11).frame(height: 29)
          .background(Color(rgb: 0xf4f4f6), in: Capsule())
        }
        Spacer()
        if page.kind == .briefing {
          Button(L10n.text("阅读完整简报", "Open Full Digest"), action: onOpenNewspaper)
            .font(Theme.font(12, .semibold)).foregroundStyle(.white)
            .padding(.horizontal, 13).frame(height: 29)
            .background(Theme.ink, in: Capsule())
        }
        Button(page.pinned ? "已钉选" : "钉选") { memory.togglePinPage(page.id) }.modifier(DeskPillStyle())
        Button("立即刷新") { memory.refreshPage(page.id) }.modifier(DeskPillStyle())
        if page.kind == .custom {
          Button("删除") { memory.deletePage(page.id) }
            .font(Theme.font(12, .medium)).foregroundStyle(Color(rgb: 0xc0352b))
            .padding(.horizontal, 10).frame(height: 29)
            .background(Color(rgb: 0xfdeeed), in: Capsule())
        }
      }
      .padding(.horizontal, 24)
      .frame(height: 60)
      .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }

      ScrollView {
        VStack(alignment: .leading, spacing: 20) {
          LinearGradient(colors: page.kind.accentColors, startPoint: .leading, endPoint: .trailing)
            .frame(height: 4)
            .clipShape(Capsule())

          VStack(alignment: .leading, spacing: 6) {
            Text(verbatim: "\(page.sourceLabel) · \(page.autoRefresh)")
              .font(Theme.font(11.5, .semibold)).foregroundStyle(page.kind.dotColor)
            Text(verbatim: page.title)
              .font(.system(size: 26, weight: .bold, design: .serif))
            Text(verbatim: page.summary)
              .font(Theme.font(14)).foregroundStyle(Theme.muted)
              .fixedSize(horizontal: false, vertical: true)
          }

          HStack(spacing: 12) {
            kpiBox(L10n.text("待处理", "To Do"), value: "\(desk.pendingCount)", color: Theme.agent)
            kpiBox(L10n.text("今日已完成", "Completed Today"), value: "\(desk.doneEpisodes.count)", color: Theme.green)
            kpiBox("CLI 待审批", value: "\(harness.pendingApprovals.count)", color: Color(rgb: 0x9a5b13))
            kpiBox("最近刷新", value: SuperImageHelper.relativeTime(page.updatedAt), color: Theme.ink)
          }

          if page.kind == .tracker && !desk.rankedPending.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
              Text(L10n.text("关联待处理事项", "Linked Open Tasks")).font(Theme.font(13, .bold))
              ForEach(desk.rankedPending.prefix(4)) { ep in
                HStack {
                  VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: ep.title).font(Theme.font(13, .semibold))
                    Text(verbatim: "\(ep.stageLabel) · \(ep.tag)").font(Theme.font(11.5)).foregroundStyle(Theme.muted)
                  }
                  Spacer()
                  Button(L10n.text("去待办处理", "Open in Tasks")) { onOpenDesk(ep.id, .queue) }
                    .font(Theme.font(11.5, .semibold)).foregroundStyle(Theme.agent)
                    .padding(.horizontal, 10).frame(height: 26)
                    .background(Theme.purple, in: Capsule())
                }
                .padding(12)
                .background(Color(rgb: 0xf8f8fa), in: RoundedRectangle(cornerRadius: 12))
              }
            }
          }

          ForEach(page.sections) { sec in
            VStack(alignment: .leading, spacing: 8) {
              Text(verbatim: sec.heading).font(Theme.font(14, .bold))
              ForEach(sec.bullets, id: \.self) { b in
                HStack(alignment: .top, spacing: 8) {
                  Circle().fill(page.kind.dotColor).frame(width: 5, height: 5).padding(.top, 7)
                  Text(verbatim: b).font(Theme.font(13.5)).foregroundStyle(Color(rgb: 0x2e2e34))
                    .fixedSize(horizontal: false, vertical: true)
                }
              }
            }
            .padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color(rgb: 0xfafafa), in: RoundedRectangle(cornerRadius: 14))
            .overlay(RoundedRectangle(cornerRadius: 14).stroke(Theme.line, lineWidth: 1))
          }
        }
        .frame(maxWidth: 780, alignment: .leading)
        .padding(30)
        .frame(maxWidth: .infinity, alignment: .center)
      }
    }
  }

  private func kpiBox(_ label: String, value: String, color: Color) -> some View {
    VStack(alignment: .leading, spacing: 3) {
      Text(verbatim: label).font(Theme.font(11)).foregroundStyle(Theme.muted)
      Text(verbatim: value).font(.system(size: 16, weight: .bold, design: .monospaced)).foregroundStyle(color)
    }
    .padding(12)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(Color(rgb: 0xf6f6f9), in: RoundedRectangle(cornerRadius: 12))
  }
}
