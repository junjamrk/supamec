import AppKit
import SwiftUI

// MARK: - Dual-Mode "我" Sidebar (Meta Muse + xAI Grok Bot Converged Model)

public struct SuperAgentMeSidebar: View {
  @ObservedObject var store: SuperAgentStore
  @ObservedObject var memory: DualBrainMemoryStore
  @ObservedObject var harness: HarnessCockpitStore
  @ObservedObject var policy: PolicyAndVaultStore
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
    self.memory = store.memory
    self.harness = store.harness
    self.policy = store.policy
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
          Text(verbatim: "\(harness.routines.filter(\.enabled).count) 项运行")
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

          if memory.pinnedPages.isEmpty {
            Text("暂无钉选页面，可在右侧点星标固定。")
              .font(Theme.font(11.5))
              .foregroundStyle(Theme.muted)
              .padding(.horizontal, 20).padding(.vertical, 6)
          } else {
            VStack(spacing: 2) {
              ForEach(memory.pinnedPages) { pg in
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
        footerButton(icon: "lock.shield", title: "Vault 凭证保险箱", trailing: "\(policy.vault.count)") {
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
          Text(verbatim: memory.profile.title)
            .font(Theme.font(14, .bold))
            .foregroundStyle(Theme.ink)
            .lineLimit(1)
          Text(verbatim: "\(memory.profile.name) · \(memory.profile.role)")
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

  private func countFor(_ sec: SuperMeSection) -> Int? {
    switch sec {
    case .clues, .preferences: return nil
    case .pages: return memory.pages.count
    case .routines: return harness.routines.filter(\.enabled).count
    case .skills: return memory.skills.count + harness.specs.count
    case .connectors: return policy.activeConnectorsCount
    case .memory: return memory.memorySentences.count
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
        if let count = countFor(sec) {
          Text(verbatim: "\(count)")
            .font(.system(size: 11, weight: .semibold, design: .monospaced))
            .foregroundStyle(active ? Theme.agent : Theme.muted)
            .padding(.horizontal, 6).frame(height: 19)
            .background(active ? Color.white.opacity(0.85) : Color.black.opacity(0.04), in: Capsule())
        }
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
  @ObservedObject var memory: DualBrainMemoryStore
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
    let sa = inbox.superAgent
    self.store = sa
    self.memory = sa.memory
    self.reduceMotion = reduceMotion
    self.onOpenDesk = onOpenDesk
  }

  public var body: some View {
    ZStack {
      Group {
        switch store.meSection {
        case .clues:
          MeCluesView(connection: store.transport)
        case .preferences:
          MePreferencesView(connection: store.transport)
        case .pages:
          if let pid = store.selectedPageId, let pg = memory.pages.first(where: { $0.id == pid }) {
            LivePageDetailView(
              page: pg,
              store: store,
              memory: store.memory,
              harness: store.harness,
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
              memory: store.memory,
              harness: store.harness,
              desk: desk,
              onOpenPage: { store.selectedPageId = $0 }
            )
          }
        case .routines:
          MeRoutinesView(store: store, harness: store.harness, desk: desk, reduceMotion: reduceMotion)
        case .skills:
          MeSkillsView(store: store, memory: store.memory, harness: store.harness, policy: store.policy)
        case .connectors:
          MeConnectorsView(store: store, policy: store.policy, voice: store.voice, harness: store.harness, liveOffline: inbox.liveOffline, reduceMotion: reduceMotion)
        case .memory:
          MeMemoryView(store: store, memory: store.memory, desk: desk, reduceMotion: reduceMotion)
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


// MARK: - Shared Header

func meStageHeader<Trailing: View>(title: String, subtitle: String, @ViewBuilder trailing: () -> Trailing) -> some View {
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
