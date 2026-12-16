import AppKit
import SwiftUI

// MARK: - Dual-Mode "我" Sidebar (Meta Muse + xAI Grok Bot Converged Model)

public struct SuperAgentMeSidebar: View {
  @ObservedObject var store: SuperAgentStore
  let reduceMotion: Bool
  let onExitMe: () -> Void
  let onStartCreatePage: () -> Void

  @State private var cardHover = false

  public init(
    store: SuperAgentStore,
    reduceMotion: Bool,
    onExitMe: @escaping () -> Void,
    onStartCreatePage: @escaping () -> Void = {}
  ) {
    self.store = store
    self.reduceMotion = reduceMotion
    self.onExitMe = onExitMe
    self.onStartCreatePage = onStartCreatePage
  }

  public var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      // Top return & live status strip (offset clear of macOS traffic lights)
      HStack(spacing: 8) {
        Button {
          withAnimation(reduceMotion ? nil : .easeOut(duration: 0.16)) {
            store.exitMe()
            onExitMe()
          }
        } label: {
          HStack(spacing: 4) {
            Image(systemName: "chevron.left").font(.system(size: 10.5, weight: .bold))
            Text("返回日常").font(Theme.font(12, .semibold))
          }
          .foregroundStyle(Theme.ink)
          .padding(.horizontal, 11).frame(height: 28)
          .background(.white.opacity(0.92), in: Capsule())
          .overlay(Capsule().stroke(Color.black.opacity(0.08), lineWidth: 1))
        }
        .buttonStyle(.plain)
        .help("返回日常工作区 (⌘0)")

        Spacer(minLength: 4)

        HStack(spacing: 5) {
          Circle().fill(Theme.green).frame(width: 6, height: 6)
          Text(verbatim: "\(store.activeRoutinesCount) 项运行")
            .font(Theme.font(11, .semibold))
            .foregroundStyle(Theme.green)
        }
        .padding(.horizontal, 9).frame(height: 24)
        .background(Color(rgb: 0xe8f3ec), in: Capsule())
      }
      .padding(.horizontal, 16)
      .padding(.top, 26)
      .padding(.bottom, 14)

      ScrollView(.vertical, showsIndicators: false) {
        VStack(alignment: .leading, spacing: 0) {
          ownerCard
            .padding(.horizontal, 13)
            .padding(.bottom, 14)

          VStack(spacing: 3) {
            ForEach(SuperMeSection.allCases) { sec in
              navRow(sec)
            }
          }
          .padding(.horizontal, 13)

          Rectangle()
            .fill(Theme.line)
            .frame(height: 1)
            .padding(.horizontal, 18)
            .padding(.vertical, 14)

          // Pinned Live Pages
          HStack {
            Text("已钉选活页面")
              .font(Theme.font(11.5, .semibold))
              .foregroundStyle(Theme.muted)
            Spacer()
            Button {
              store.meSection = .pages
              store.selectedPageId = nil
              store.createPageRequested = true
              onStartCreatePage()
            } label: {
              Text("+ 新建")
                .font(Theme.font(11.5, .semibold))
                .foregroundStyle(Theme.agent)
            }
            .buttonStyle(.plain)
          }
          .padding(.horizontal, 20)
          .padding(.bottom, 6)

          if store.pinnedPages.isEmpty {
            Text("暂无钉选页面，可在右侧点星标固定。")
              .font(Theme.font(11.5))
              .foregroundStyle(Theme.muted)
              .padding(.horizontal, 20).padding(.vertical, 6)
          } else {
            VStack(spacing: 2) {
              ForEach(store.pinnedPages) { pg in
                let isSel = store.meSection == .pages && store.selectedPageId == pg.id
                Button {
                  withAnimation(reduceMotion ? nil : .easeOut(duration: 0.14)) {
                    store.meSection = .pages
                    store.selectedPageId = pg.id
                  }
                } label: {
                  HStack(spacing: 8) {
                    Circle().fill(pg.kind.dotColor).frame(width: 7, height: 7)
                    Text(verbatim: pg.title)
                      .font(Theme.font(12.5, isSel ? .semibold : .medium))
                      .foregroundStyle(Theme.ink)
                      .lineLimit(1)
                    Spacer()
                  }
                  .padding(.horizontal, 12).frame(height: 32)
                  .background(isSel ? Color(rgb: 0xfdece8) : .clear, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                  .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
              }
            }
            .padding(.horizontal, 13)
          }
        }
        .padding(.bottom, 16)
      }

      Spacer(minLength: 0)

      // Footer shortcuts: Vault + Settings
      VStack(spacing: 2) {
        Rectangle().fill(Theme.line).frame(height: 1).padding(.bottom, 6)
        footerButton(icon: "lock.shield", title: "Vault 凭证保险箱", trailing: "\(store.vault.count)") {
          store.openSettings(tab: .vault)
        }
        footerButton(icon: "gearshape", title: "软件设置与审计", trailing: "⌘,") {
          store.openSettings(tab: .general)
        }
      }
      .padding(.horizontal, 13)
      .padding(.bottom, 12)
    }
    .background(Theme.sidebar)
    .overlay(alignment: .trailing) {
      Rectangle().fill(Theme.line).frame(width: 1)
    }
  }

  private var ownerCard: some View {
    Button {
      store.openProfile(tab: .me)
    } label: {
      HStack(spacing: 11) {
        ZStack(alignment: .bottomTrailing) {
          SuperOwnerAvatarView(store: store, size: 44)
            .overlay(Circle().stroke(.white, lineWidth: 2))
          Circle()
            .fill(.white)
            .frame(width: 18, height: 18)
            .shadow(color: .black.opacity(0.12), radius: 2, y: 1)
            .overlay {
              Image(systemName: "pencil")
                .font(.system(size: 9, weight: .bold))
                .foregroundStyle(Theme.ink)
            }
            .opacity(cardHover ? 1 : 0.78)
            .offset(x: 2, y: 2)
        }
        VStack(alignment: .leading, spacing: 2) {
          Text(verbatim: store.profile.title)
            .font(Theme.font(14, .bold))
            .foregroundStyle(Theme.ink)
            .lineLimit(1)
          Text(verbatim: "\(store.profile.name) · \(store.profile.role)")
            .font(Theme.font(11.5))
            .foregroundStyle(Theme.muted)
            .lineLimit(1)
          Text("更换头像与资料 ›")
            .font(Theme.font(11, .semibold))
            .foregroundStyle(Theme.agent)
            .padding(.top, 1)
        }
        Spacer(minLength: 0)
      }
      .padding(12)
      .background(
        LinearGradient(
          colors: [Color(rgb: 0xfff2e9), Color(rgb: 0xf8effc), Color(rgb: 0xedf0ff)],
          startPoint: .topLeading,
          endPoint: .bottomTrailing
        ),
        in: RoundedRectangle(cornerRadius: 17, style: .continuous)
      )
      .overlay(
        RoundedRectangle(cornerRadius: 17, style: .continuous)
          .stroke(cardHover ? Theme.agent.opacity(0.38) : Color.black.opacity(0.06), lineWidth: 1)
      )
      .contentShape(RoundedRectangle(cornerRadius: 17, style: .continuous))
    }
    .buttonStyle(.plain)
    .onHover { cardHover = $0 }
    .help("点击更换个人头像、昵称与助手形象")
  }

  private func countFor(_ sec: SuperMeSection) -> Int {
    switch sec {
    case .pages: return store.pages.count
    case .routines: return store.activeRoutinesCount
    case .skills: return store.skills.count + store.specs.count
    case .connectors: return store.activeConnectorsCount
    case .memory: return store.memorySentences.count
    }
  }

  private func navRow(_ sec: SuperMeSection) -> some View {
    let active = store.meSection == sec && (sec != .pages || store.selectedPageId == nil)
    return Button {
      withAnimation(reduceMotion ? nil : .easeOut(duration: 0.14)) {
        store.meSection = sec
        store.selectedPageId = nil
      }
    } label: {
      HStack(spacing: 10) {
        Image(systemName: sec.sfSymbol)
          .font(.system(size: 13.5, weight: .semibold))
          .foregroundStyle(active ? Theme.agent : Color(rgb: 0x52525b))
          .frame(width: 28, height: 28)
          .background(active ? Color(rgb: 0xe7dffd) : Color.black.opacity(0.045), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        VStack(alignment: .leading, spacing: 1) {
          Text(verbatim: sec.title)
            .font(Theme.font(13, active ? .bold : .semibold))
            .foregroundStyle(Theme.ink)
            .lineLimit(1)
          Text(verbatim: sec.subtitle)
            .font(Theme.font(10.5))
            .foregroundStyle(Theme.muted)
            .lineLimit(1)
        }
        Spacer(minLength: 4)
        Text(verbatim: "\(countFor(sec))")
          .font(.system(size: 11, weight: .semibold, design: .monospaced))
          .foregroundStyle(active ? Theme.agent : Theme.muted)
          .padding(.horizontal, 6).frame(height: 19)
          .background(active ? Color.white.opacity(0.85) : Color.black.opacity(0.04), in: Capsule())
      }
      .padding(.horizontal, 10)
      .frame(height: 46)
      .background(active ? Color(rgb: 0xfdece8) : .clear, in: RoundedRectangle(cornerRadius: 13, style: .continuous))
      .overlay(alignment: .leading) {
        if active {
          Capsule().fill(Theme.ink).frame(width: 3.5).padding(.vertical, 10)
        }
      }
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
  }

  private func footerButton(icon: String, title: String, trailing: String, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      HStack(spacing: 9) {
        Image(systemName: icon)
          .font(.system(size: 13, weight: .medium))
          .foregroundStyle(Theme.muted)
          .frame(width: 20)
        Text(verbatim: title)
          .font(Theme.font(12.5, .medium))
          .foregroundStyle(Theme.ink)
        Spacer()
        Text(verbatim: trailing)
          .font(.system(size: 10.5, weight: .medium, design: .monospaced))
          .foregroundStyle(Theme.muted)
      }
      .padding(.horizontal, 10).frame(height: 34)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
  }
}

// MARK: - Main Full-Bleed "我" Stage Router

public struct SuperAgentMeStageView: View {
  @ObservedObject var inbox: CoreInbox
  @ObservedObject var desk: DeskStore
  @ObservedObject var store: SuperAgentStore
  let reduceMotion: Bool
  let onOpenDesk: (String?, DeskSubView) -> Void

  @State private var paperOpen = false
  @State private var paperSlot: Int64? = nil

  public init(
    inbox: CoreInbox,
    reduceMotion: Bool,
    onOpenDesk: @escaping (String?, DeskSubView) -> Void
  ) {
    self.inbox = inbox
    self.desk = inbox.desk
    self.store = inbox.superAgent
    self.reduceMotion = reduceMotion
    self.onOpenDesk = onOpenDesk
  }

  public var body: some View {
    ZStack {
      Group {
        switch store.meSection {
        case .pages:
          if let pid = store.selectedPageId, let pg = store.pages.first(where: { $0.id == pid }) {
            LivePageDetailView(
              page: pg,
              store: store,
              desk: desk,
              onBack: { store.selectedPageId = nil },
              onOpenDesk: { epId, sub in
                store.route = .normal
                onOpenDesk(epId, sub)
              },
              onOpenNewspaper: {
                paperSlot = desk.briefings.first?.slot
                paperOpen = true
              }
            )
          } else {
            MePagesGalleryView(
              store: store,
              desk: desk,
              onOpenPage: { store.selectedPageId = $0 }
            )
          }
        case .routines:
          MeRoutinesView(store: store, desk: desk, reduceMotion: reduceMotion)
        case .skills:
          MeSkillsView(store: store)
        case .connectors:
          MeConnectorsView(store: store, liveOffline: inbox.liveOffline, reduceMotion: reduceMotion)
        case .memory:
          MeMemoryView(store: store, desk: desk, reduceMotion: reduceMotion)
        }
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity)
      .blur(radius: desk.privacyMasked ? 12 : 0)
      .allowsHitTesting(!desk.privacyMasked)

      if paperOpen {
        NewspaperSheetView(
          desk: desk,
          selectedSlot: $paperSlot,
          onClose: { paperOpen = false },
          onOpenDesk: { epId, sub in
            paperOpen = false
            store.route = .normal
            onOpenDesk(epId, sub)
          }
        )
        .transition(.opacity)
      }

      if desk.privacyMasked { DeskPrivacyOverlay(desk: desk) }
    }
    .background(.white)
    .foregroundStyle(Theme.ink)
    .buttonStyle(.plain)
  }
}

// MARK: - Module 1: Pages & Files

private struct MePagesGalleryView: View {
  @ObservedObject var store: SuperAgentStore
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
      stageHeader(
        title: "活页面与文件",
        subtitle: "自动同步本机 Core 与开发机产物的活文档，以及 ~/.superagent/files/ 共享文件区"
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
                  if let created = store.createPage(title: newPageTitle, prompt: newPagePrompt) {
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
            ForEach(store.pages) { pg in
              pageCard(pg)
            }
          }

          // Unified Shared Files & CLI Artifacts
          VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
              Text("共享文件与 CLI 产物").font(Theme.font(14.5, .bold))
              Text(verbatim: "\(store.sharedFiles.count) 文件 · \(store.allCliArtifacts().count) 产物")
                .font(Theme.font(11.5)).foregroundStyle(Theme.muted)
              Spacer()
              Button("导入本地文件…") {
                let panel = NSOpenPanel()
                panel.canChooseFiles = true
                panel.canChooseDirectories = false
                panel.allowsMultipleSelection = true
                panel.prompt = "导入"
                if panel.runModal() == .OK {
                  for url in panel.urls { store.importSharedFile(from: url) }
                }
              }.modifier(DeskPillStyle())
              Button("+ 新建笔记") { creatingFile.toggle() }.modifier(DeskPillStyle())
              Button("在 Finder 打开") {
                store.revealSuperAgentFolderInFinder(subpath: "files")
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
                  Button("存入 ~/.superagent/files") {
                    store.createSharedFile(name: newFileName, folder: newFileFolder, content: newFileBody)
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
              ForEach(Array(store.sharedFiles.enumerated()), id: \.element.id) { idx, file in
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
                          store.deleteSharedFile(file.id)
                          if expandedFileId == file.id { expandedFileId = nil }
                        }
                        .font(Theme.font(11, .medium)).foregroundStyle(Color(rgb: 0xc0352b))
                      }
                    }
                    .padding(.horizontal, 14).padding(.bottom, 12)
                  }
                }
                if idx < store.sharedFiles.count - 1 { Divider().padding(.leading, 62) }
              }
            }
            .background(.white, in: RoundedRectangle(cornerRadius: 15))
            .overlay(RoundedRectangle(cornerRadius: 15).stroke(Theme.line, lineWidth: 1))

            let cliArts = store.allCliArtifacts()
            if !cliArts.isEmpty {
              Text("CLI Session 产出快照").font(Theme.font(12, .bold)).foregroundStyle(Theme.muted).padding(.top, 4)
              VStack(spacing: 0) {
                ForEach(Array(cliArts.enumerated()), id: \.element.artifact.id) { idx, row in
                  Button {
                    store.openSession(row.session.id)
                  } label: {
                    HStack(spacing: 10) {
                      if let rt = row.runtime {
                        CliSpriteIconView(preset: rt.preset, size: 18, reduceMotion: true)
                          .frame(width: 30, height: 30)
                          .background(Color(rgb: 0xf5f5f8), in: RoundedRectangle(cornerRadius: 8))
                      }
                      VStack(alignment: .leading, spacing: 1) {
                        HStack(spacing: 6) {
                          Text(verbatim: row.artifact.title).font(Theme.font(12.5, .semibold)).lineLimit(1)
                          Text(verbatim: row.artifact.kind)
                            .font(.system(size: 9.5, weight: .semibold, design: .monospaced))
                            .foregroundStyle(Theme.muted)
                            .padding(.horizontal, 5).frame(height: 16)
                            .background(Color(rgb: 0xf2f2f5), in: RoundedRectangle(cornerRadius: 4))
                        }
                        Text(verbatim: "\(row.session.title) · Turn #\(row.turnSeq) · \(row.artifact.summary)")
                          .font(Theme.font(11)).foregroundStyle(Theme.muted).lineLimit(1)
                      }
                      Spacer()
                      Text(verbatim: "sha256:\(row.artifact.sha256.prefix(8))")
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundStyle(Theme.agent)
                      Image(systemName: "chevron.right").font(.system(size: 10, weight: .semibold)).foregroundStyle(Theme.muted)
                    }
                    .padding(.horizontal, 14).padding(.vertical, 10)
                    .contentShape(Rectangle())
                  }
                  if idx < cliArts.count - 1 { Divider().padding(.leading, 54) }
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
      case .report: return ("+14 -2", store.blockedSessionsCount > 0 ? "待单测审批" : "已核验")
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
            store.togglePinPage(pg.id)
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
            store.refreshPage(pg.id)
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

private struct LivePageDetailView: View {
  let page: LivePage
  @ObservedObject var store: SuperAgentStore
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
          Button("展开完整刊物阅读器", action: onOpenNewspaper)
            .font(Theme.font(12, .semibold)).foregroundStyle(.white)
            .padding(.horizontal, 13).frame(height: 29)
            .background(Theme.ink, in: Capsule())
        }
        Button(page.pinned ? "已钉选" : "钉选") { store.togglePinPage(page.id) }.modifier(DeskPillStyle())
        Button("立即刷新") { store.refreshPage(page.id) }.modifier(DeskPillStyle())
        if page.kind == .custom {
          Button("删除") { store.deletePage(page.id) }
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
            kpiBox("CLI 待审批", value: "\(store.blockedSessionsCount)", color: Color(rgb: 0x9a5b13))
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

// MARK: - Module 2: Routines (with Shimmer Run + 7-Day Dry-Run Preview)

private struct MeRoutinesView: View {
  @ObservedObject var store: SuperAgentStore
  @ObservedObject var desk: DeskStore
  let reduceMotion: Bool

  @State private var creating = false
  @State private var name = ""
  @State private var triggerKind: RoutineTriggerKind = .schedule
  @State private var triggerLabel = "工作日 09:00"
  @State private var runtimeId = "local:claude"
  @State private var instruction = ""
  @State private var runningId: String? = nil
  @State private var dryRunIds: Set<String> = []
  @State private var logsIds: Set<String> = []

  var body: some View {
    VStack(spacing: 0) {
      stageHeader(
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
                  ForEach(store.runtimes.filter { !$0.hidden }) { rt in
                    Text(verbatim: rt.id).tag(rt.id)
                  }
                }
                .frame(width: 190)
              }
              TextField("执行指令（默认独立子线程只读运行，绝不自动外发）", text: $instruction)
                .textFieldStyle(.plain).font(Theme.font(12.5))
                .padding(.horizontal, 10).frame(height: 34)
                .background(.white, in: RoundedRectangle(cornerRadius: 9))
              HStack {
                Spacer()
                Button("取消") { creating = false }.modifier(DeskPillStyle())
                Button("创建") {
                  store.createRoutine(name: name, triggerKind: triggerKind, triggerLabel: triggerLabel, runtimeId: runtimeId, instruction: instruction)
                  name = ""
                  instruction = ""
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

          ForEach(store.routines) { r in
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
          set: { _ in store.toggleRoutine(r.id) }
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
            store.runRoutineNow(r.id)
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
          Button("删除") { store.deleteRoutine(r.id) }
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

// MARK: - Module 3: Skills & Agents

private struct MeSkillsView: View {
  enum Filter: String, CaseIterable, Identifiable {
    case all, skills, agents
    var id: String { rawValue }
    var label: String { self == .all ? "全部" : self == .skills ? "技能" : "Agent 蓝图" }
  }

  @ObservedObject var store: SuperAgentStore
  @State private var filter: Filter = .all
  @State private var editingSkillId: String? = nil
  @State private var editorBuffer: String = ""
  @State private var creating = false
  @State private var newCmd = ""
  @State private var newName = ""
  @State private var newSummary = ""

  // Custom SuperAgentSpec Create / Edit & + Add Agent state
  @State private var creatingSpec = false
  @State private var editingSpecId: String? = nil
  @State private var specName = ""
  @State private var specRole = "reviewer"
  @State private var specAvatar = ""
  @State private var specDescription = ""
  @State private var specRuntimeId = "local:claude"
  @State private var specModel = ""
  @State private var specEffort: String = ""
  @State private var specEgressMode: String = "inherit"
  @State private var specEgressHosts: String = ""
  @State private var specSandbox: SandboxMode = .readOnly
  @State private var specMaxSensitivity: String = "normal"
  @State private var specCommand: String = ""
  @State private var specArgsText: String = ""
  @State private var specWorkspaceMode: String = "worktree"
  @State private var specDefaultCwd: String = ""
  @State private var specWorkspacePermission: String = "ro"
  @State private var specMemoryScope: String = "run"
  @State private var specSendMode: String = "confirm"
  @State private var specBudgetTokens: String = ""
  @State private var specBudgetTurns: String = ""
  @State private var specBudgetTimeoutMs: String = ""
  @State private var specToolsText: String = ""
  @State private var specToolsDenyText: String = ""
  @State private var specSkillsText: String = ""
  @State private var specSystemPrompt = ""
  @State private var selectedBoardRunId = ""
  @State private var importingSpec = false
  @State private var importMarkdownText = ""
  @State private var exportedSpecPreview: (id: String, markdown: String)? = nil

  var body: some View {
    VStack(spacing: 0) {
      stageHeader(
        title: "技能与 Agent",
        subtitle: "本机 ~/.superagent/skills/*.md 可复用技能与 Agent 蓝图库"
      ) {
        HStack(spacing: 8) {
          Button("从 MR!17 沉淀 Skill") {
            store.createSkill(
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
            Button("在 Finder 打开 skills/") {
              store.revealSuperAgentFolderInFinder(subpath: "skills")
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
                  store.createSkill(command: newCmd, name: newName, summary: newSummary)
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
            Text(verbatim: "技能库 · SKILL.md（\(store.skills.count)）").font(Theme.font(12.5, .bold)).foregroundStyle(Theme.muted)
            ForEach(store.skills) { sk in
              skillCard(sk)
            }
          }

          if filter == .all || filter == .agents {
            HStack {
              Text(verbatim: "Agent 蓝图（\(store.specs.count)）").font(Theme.font(12.5, .bold)).foregroundStyle(Theme.muted)
              Button("同步 Core 蓝图") {
                Task { await store.fetchSpecsFromCore() }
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
              if !store.harnessRuns.isEmpty {
                Picker("目标面板", selection: $selectedBoardRunId) {
                  ForEach(store.harnessRuns) { r in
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
                      if await store.importSpecMarkdown(md) != nil {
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

            ForEach(store.specs) { sp in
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
      if selectedBoardRunId.isEmpty, let first = store.harnessRuns.first {
        selectedBoardRunId = first.runId
      }
      if specRuntimeId.isEmpty, let rt = store.runtimes.first(where: { !$0.hidden }) {
        specRuntimeId = rt.id
      }
    }
    .task {
      if store.isCoreAPIConfigured {
        await store.fetchSpecsFromCore()
      }
    }
  }

  private func skillCard(_ sk: SuperSkill) -> some View {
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
          Text(verbatim: "\(sk.source) · 调用 \(sk.usageCount) 次 · ~/.superagent/skills/\(sk.fileName)")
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
          set: { _ in store.toggleSkill(sk.id) }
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
              store.deleteSkill(sk.id)
              editingSkillId = nil
            }
            .font(Theme.font(11.5, .medium)).foregroundStyle(Color(rgb: 0xc0352b))
            Spacer()
            Button("保存至磁盘") {
              store.saveSkillMarkdown(sk.id, markdown: editorBuffer)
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

  private func specCard(_ sp: SuperAgentSpec) -> some View {
    let isEditing = editingSpecId == sp.id
    let targetRunId = selectedBoardRunId.isEmpty ? (store.harnessRuns.first?.runId ?? "") : selectedBoardRunId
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
          }
        }
        Spacer()
        if !targetRunId.isEmpty {
          Button("+ Add Agent (Standby)") {
            let rid = sp.defaultRuntimeId ?? store.runtimes.first(where: { !$0.hidden })?.id ?? "local:claude"
            let model = sp.model.isEmpty ? nil : sp.model
            Task {
              await store.addAgentToBoard(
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
            store.promoteSpec(sp.id)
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
            if let md = await store.exportSpecMarkdown(sp.id) {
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

  private func specEditorCard(isNew: Bool, spec: SuperAgentSpec?) -> some View {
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
          ForEach(store.runtimes.filter { !$0.hidden }) { rt in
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
            Text("sensitive").tag("sensitive")
            Text("l4").tag("l4")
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
        Picker("出网模式 (egress)", selection: $specEgressMode) {
          Text("inherit").tag("inherit")
          Text("none").tag("none")
          Text("allowlist").tag("allowlist")
        }
        .frame(maxWidth: 165)
        if specEgressMode == "allowlist" {
          TextField("允许域名（逗号分隔）", text: $specEgressHosts)
            .textFieldStyle(.plain).font(.system(size: 11.5, design: .monospaced))
            .padding(.horizontal, 10).frame(height: 28)
            .background(.white, in: RoundedRectangle(cornerRadius: 8))
        }
      }

      // Section 4: Workspace, Memory & SendMode
      Text("工作区、记忆作用域与外发模式").font(Theme.font(11, .bold)).foregroundStyle(Theme.muted)
      HStack(spacing: 8) {
        Picker("工作区", selection: $specWorkspaceMode) {
          ForEach(AgentWorkspaceMode.allCases, id: \.rawValue) { wm in
            Text(verbatim: wm.rawValue).tag(wm.rawValue)
          }
        }
        .frame(maxWidth: 150)
        Picker("权限", selection: $specWorkspacePermission) {
          Text("ro").tag("ro")
          Text("rw").tag("rw")
          Text("none").tag("none")
        }
        .frame(maxWidth: 110)
        Picker("记忆域", selection: $specMemoryScope) {
          Text("run").tag("run")
          Text("owner").tag("owner")
          Text("none").tag("none")
        }
        .frame(maxWidth: 120)
        Picker("外发模式", selection: $specSendMode) {
          Text("confirm").tag("confirm")
          Text("never").tag("never")
          Text("auto_60s").tag("auto_60s")
          Text("default").tag("default")
        }
        .frame(maxWidth: 150)
      }
      TextField("默认工作目录 (default_cwd，可选)", text: $specDefaultCwd)
        .textFieldStyle(.plain).font(.system(size: 11.5, design: .monospaced))
        .padding(.horizontal, 10).frame(height: 28)
        .background(.white, in: RoundedRectangle(cornerRadius: 8))

      // Section 5: Budget & Tools/Skills
      Text("预算与工具/技能白黑名单").font(Theme.font(11, .bold)).foregroundStyle(Theme.muted)
      HStack(spacing: 8) {
        TextField("Token 上限", text: $specBudgetTokens)
          .textFieldStyle(.plain).font(.system(size: 11.5, design: .monospaced))
          .padding(.horizontal, 8).frame(height: 28)
          .background(.white, in: RoundedRectangle(cornerRadius: 8))
        TextField("轮次上限 (turns)", text: $specBudgetTurns)
          .textFieldStyle(.plain).font(.system(size: 11.5, design: .monospaced))
          .padding(.horizontal, 8).frame(height: 28)
          .background(.white, in: RoundedRectangle(cornerRadius: 8))
        TextField("超时 ms", text: $specBudgetTimeoutMs)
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
            store.deleteSpec(spec.id)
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
            if t == nil && tr == nil && ms == nil { return nil }
            return AgentSpecBudget(tokens: t, turns: tr, timeoutMs: ms)
          }()
          let egressObj = AgentSpecEgress(
            mode: specEgressMode,
            allowHosts: specEgressMode == "allowlist" ? splitComma(specEgressHosts) : nil
          )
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
            mcpServers: spec?.mcpServers ?? [:],
            skills: splitComma(specSkillsText),
            triggers: spec?.triggers ?? [],
            dailyCheckins: spec?.dailyCheckins ?? []
          )
          let ok = isNew ? store.createSpec(next) : store.saveSpec(next)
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

  private func resetSpecDraft() {
    specName = ""
    specRole = "reviewer"
    specAvatar = ""
    specDescription = ""
    specRuntimeId = store.runtimes.first(where: { !$0.hidden })?.id ?? "local:claude"
    specModel = ""
    specEffort = ""
    specEgressMode = "inherit"
    specEgressHosts = ""
    specSandbox = .readOnly
    specMaxSensitivity = "normal"
    specCommand = ""
    specArgsText = ""
    specWorkspaceMode = "worktree"
    specDefaultCwd = ""
    specWorkspacePermission = "ro"
    specMemoryScope = "run"
    specSendMode = "confirm"
    specBudgetTokens = ""
    specBudgetTurns = ""
    specBudgetTimeoutMs = ""
    specToolsText = ""
    specToolsDenyText = ""
    specSkillsText = ""
    specSystemPrompt = ""
  }

  private func loadSpecIntoDraft(_ sp: SuperAgentSpec) {
    specName = sp.name
    specRole = sp.role
    specAvatar = sp.avatar ?? ""
    specDescription = sp.description ?? sp.summary
    specRuntimeId = sp.defaultRuntimeId ?? store.runtimes.first(where: { !$0.hidden })?.id ?? "local:claude"
    specModel = sp.model
    specEffort = sp.effort?.rawValue ?? ""
    specEgressMode = sp.egress?.mode ?? "inherit"
    specEgressHosts = (sp.egress?.allowHosts ?? []).joined(separator: ", ")
    specSandbox = sp.sandbox
    specMaxSensitivity = SuperAgentSpec.clampedMaxSensitivity(sp.maxSensitivity, forRuntime: specRuntimeId)
    specCommand = sp.command ?? ""
    specArgsText = (sp.args ?? []).joined(separator: " ")
    specWorkspaceMode = sp.workspaceMode
    specDefaultCwd = sp.defaultCwd ?? ""
    specWorkspacePermission = sp.workspacePermission
    specMemoryScope = sp.memoryScope
    specSendMode = sp.sendMode
    specBudgetTokens = sp.budget?.tokens.map(String.init) ?? ""
    specBudgetTurns = sp.budget?.turns.map(String.init) ?? ""
    specBudgetTimeoutMs = sp.budget?.timeoutMs.map(String.init) ?? ""
    specToolsText = sp.tools.joined(separator: ", ")
    specToolsDenyText = sp.toolsDeny.joined(separator: ", ")
    specSkillsText = sp.skills.joined(separator: ", ")
    specSystemPrompt = sp.systemPrompt.isEmpty ? sp.summary : sp.systemPrompt
  }
}

// MARK: - Module 4: Connectors (Meta Muse 3-Tier Sliding Permission Switch)

private struct MeConnectorsView: View {
  @ObservedObject var store: SuperAgentStore
  let liveOffline: Bool
  let reduceMotion: Bool

  var body: some View {
    VStack(spacing: 0) {
      stageHeader(
        title: "连接器",
        subtitle: "三档权限开关（关闭 / 只读 / 可交互），关键审批红线由系统硬锁定只读"
      ) { EmptyView() }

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

          OrcaPolicyDialsCard(store: store)

          if store.connectors.isEmpty {
            Text(store.coreStatusOfflineReason ?? "当前暂无在线通道连接器（请确认本机 Core 服务已启动并连接）。")
              .font(Theme.font(12))
              .foregroundStyle(Theme.muted)
              .padding(14)
              .frame(maxWidth: .infinity, alignment: .leading)
              .background(Color(rgb: 0xf8f8fa), in: RoundedRectangle(cornerRadius: 12))
          }

          ForEach(store.connectors) { conn in
            ConnectorCardRow(conn: conn, liveOffline: liveOffline, reduceMotion: reduceMotion) { level in
              store.setConnectorLevel(conn.id, level: level)
            }
          }
        }
        .frame(maxWidth: 860, alignment: .leading)
        .padding(26)
        .frame(maxWidth: .infinity, alignment: .center)
      }
      .task {
        if store.isCoreAPIConfigured {
          await store.refreshCoreStatus()
          await store.fetchPacksFromCore()
          await store.fetchPolicyDials(scopeKey: store.policyDialScopeKey)
        }
      }
    }
  }
}

private struct OrcaPolicyDialsCard: View {
  @ObservedObject var store: SuperAgentStore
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
          Task { await store.fetchPolicyDials(scopeKey: sk.isEmpty ? "owner" : sk) }
        }
        .font(Theme.font(11, .semibold))
        .buttonStyle(.bordered)
        .controlSize(.small)
      }

      if let dials = store.policyDials {
        dialStringRow(
          title: "外发模式 (sendMode)",
          field: "sendMode",
          chosen: dials.sendMode,
          options: ["strict", "default", "auto-60s", "auto-silent"]
        )
        dialInitiativeRow(
          title: "主动性 (initiative)",
          field: "initiative",
          chosen: dials.initiative
        )
        dialBoolRow(
          title: "允许 60s 自动缓冲 (allowAuto60s)",
          field: "allowAuto60s",
          chosen: dials.allowAuto60s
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
      scopeInput = store.policyDialScopeKey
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
            Task { _ = await store.setPolicyDial(scopeKey: targetScope, field: field, value: opt) }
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
        Task { _ = await store.resetPolicyDial(scopeKey: targetScope, field: field) }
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
      (3, "3 · 有来源可答"),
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
            Task { _ = await store.setPolicyDial(scopeKey: targetScope, field: field, value: val) }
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
        Task { _ = await store.resetPolicyDial(scopeKey: targetScope, field: field) }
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
        Task { _ = await store.setPolicyDial(scopeKey: targetScope, field: field, value: !chosen.value) }
      }
      .font(Theme.font(11, .semibold))
      .padding(.horizontal, 9).frame(height: 24)
      .background(Theme.purple, in: Capsule())
      .foregroundStyle(Theme.agent)

      Button("恢复继承") {
        Task { _ = await store.resetPolicyDial(scopeKey: targetScope, field: field) }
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

// MARK: - Module 5: Memory & Knowledge (Editorial Prose + Real Core Revision + Raw Markdown)

private struct MeMemoryView: View {
  enum Mode: String, CaseIterable, Identifiable {
    case portrait, raw
    var id: String { rawValue }
    var label: String { self == .portrait ? "画像概览" : "Markdown 原文" }
  }

  @ObservedObject var store: SuperAgentStore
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
      stageHeader(
        title: "记忆与知识",
        subtitle: "上次整理 \(SuperImageHelper.relativeTime(store.profile.lastOrganizedAt)) · 共 \(store.totalMarkdownLines) 行 · 存放在 ~/.superagent/"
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
              _ = await store.organizeMemoryNow()
              organizingMemory = false
            }
          }
          .modifier(DeskPillStyle())
          .disabled(organizingMemory)

          HStack(spacing: 5) {
            Text("暂停").font(Theme.font(11.5, .medium)).foregroundStyle(Theme.muted)
            SupaMecCapsuleToggle(isOn: Binding(
              get: { store.profile.pauseMemory },
              set: { next in Task { _ = await store.setPauseMemory(next) } }
            ), reduceMotion: reduceMotion)
          }
          Button("Finder") { store.revealSuperAgentFolderInFinder() }.modifier(DeskPillStyle())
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

          if !desk.ownerMemory.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
              Text("Core 本人记忆").font(Theme.font(12, .bold)).foregroundStyle(Theme.muted)
              DeskFlowLayout(spacing: 8, lineSpacing: 7) {
                ForEach(desk.ownerMemory) { rec in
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

          let activeProposals = desk.proposals.isEmpty ? store.proposals : desk.proposals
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

          if let brief = store.latestDreamBrief {
            VStack(alignment: .leading, spacing: 10) {
              SupaMecGifBannerView(name: "dream-cycle", aspect: 640.0 / 230.0, reduceMotion: reduceMotion)
                .frame(maxHeight: 172)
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
                    Task { _ = await store.fetchDreamDiff(dreamId: brief.dreamId) }
                  }
                }.modifier(DeskPillStyle())
                if brief.status == "committed" {
                  Button("一键撤销 (git revert)") {
                    Task { _ = await store.revertDreamRun(dreamId: brief.dreamId) }
                  }
                  .font(Theme.font(11.5, .semibold)).foregroundStyle(Color(rgb: 0xc0352b))
                  .padding(.horizontal, 10).frame(height: 26)
                  .background(Color(rgb: 0xfdeeed), in: Capsule())
                }
              }
              if expandedDreamDiffId == brief.dreamId {
                let diffText = store.dreamDiffs[brief.dreamId] ?? brief.diffSummary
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

          if store.profile.pauseMemory {
            Text("新记忆记录已暂停。已有画像保持生效，随时可在右上角恢复。")
              .font(Theme.font(12)).foregroundStyle(Color(rgb: 0x9a5b13))
              .padding(10)
              .frame(maxWidth: .infinity, alignment: .leading)
              .background(Color(rgb: 0xfef6e7), in: RoundedRectangle(cornerRadius: 10))
          }

          ForEach(MemorySectionKind.allCases) { sec in
            let rows = store.memorySentences.filter { $0.section == sec }
            if !rows.isEmpty {
              VStack(alignment: .leading, spacing: 8) {
                Text(verbatim: sec.heading)
                  .font(Theme.font(12, .bold))
                  .foregroundStyle(Theme.muted)
                VStack(alignment: .leading, spacing: 4) {
                  ForEach(rows) { item in
                    MemoryProseRow(
                      item: item,
                      isFlashing: store.flashSentenceId == item.id,
                      isEditing: editingId == item.id,
                      editDraft: $editDraft,
                      onStartEdit: {
                        editingId = item.id
                        editDraft = item.text
                      },
                      onSaveEdit: {
                        store.editMemorySentence(item.id, text: editDraft)
                        editingId = nil
                      },
                      onCancelEdit: { editingId = nil },
                      onForget: { store.deleteMemorySentence(item.id) }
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
          TextField("直接说「记住 xxx」或「忘掉 xxx」，自动写入 ~/.superagent/Memory.md…", text: $input)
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
    store.submitMemoryInput(val)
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
        Text(verbatim: "~/.superagent/\(rawFile)")
          .font(.system(size: 11, design: .monospaced)).foregroundStyle(Theme.muted)
        Button("保存至磁盘") {
          store.saveRawMarkdown(fileName: rawFile, content: rawDraft)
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
    case "Identity.md": rawDraft = store.identityMarkdown
    case "Soul.md": rawDraft = store.soulMarkdown
    default: rawDraft = store.memoryMarkdown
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

// MARK: - Shared Header

private func stageHeader<Trailing: View>(title: String, subtitle: String, @ViewBuilder trailing: () -> Trailing) -> some View {
  HStack(spacing: 12) {
    VStack(alignment: .leading, spacing: 2) {
      Text(verbatim: title).font(Theme.font(19, .bold))
      Text(verbatim: subtitle).font(Theme.font(12)).foregroundStyle(Theme.muted).lineLimit(1)
    }
    Spacer(minLength: 8)
    trailing()
  }
  .padding(.horizontal, 26)
  .frame(height: 68)
  .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }
}
