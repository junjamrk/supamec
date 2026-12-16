import AppKit
import SwiftUI

// MARK: - Option C Single Status Pill + Quick-Approval Popover

public struct SuperAgentBrandStatusView: View {
  @ObservedObject var inbox: CoreInbox
  @ObservedObject var store: SuperAgentStore
  @ObservedObject var harness: HarnessCockpitStore
  @ObservedObject var desk: DeskStore

  @State private var popoverOpen = false

  public init(inbox: CoreInbox, store: SuperAgentStore, desk: DeskStore) {
    self.inbox = inbox
    self.store = store
    self.harness = store.harness
    self.desk = desk
  }

  private var pendingApprovals: [HarnessApprovalEvent] {
    harness.pendingApprovals
  }

  private var runningCount: Int {
    harness.harnessSessions.filter { $0.state == .running }.count
  }

  private var pillStyle: (dot: Color, fg: Color, bg: Color, border: Color, text: String) {
    if inbox.liveOffline {
      return (Color(rgb: 0xdc2626), Color(rgb: 0xb91c1c), Color(rgb: 0xfee2e2), Color(rgb: 0xfca5a5), "离线")
    }
    let blocked = pendingApprovals.count
    if blocked > 0 {
      return (Color(rgb: 0xd4892a), Color(rgb: 0x8f530d), Color(rgb: 0xfef6e7), Color(rgb: 0xe8c68e), "\(blocked) 待批")
    }
    if runningCount > 0 {
      return (Theme.agent, Theme.agent, Color(rgb: 0xfdece8), Theme.agent.opacity(0.26), "\(runningCount) 运行")
    }
    return (Theme.green, Theme.muted, Color(rgb: 0xf6ede2), Color(rgb: 0xe5d8c8), "在线")
  }

  public var body: some View {
    let style = pillStyle
    Button {
      popoverOpen.toggle()
    } label: {
      HStack(spacing: 4.5) {
        Circle().fill(style.dot).frame(width: 6, height: 6)
        Text(verbatim: style.text)
          .font(Theme.font(10.5, .bold))
          .foregroundStyle(style.fg)
          .fixedSize()
      }
      .padding(.horizontal, 8.5)
      .frame(height: 22)
      .background(style.bg, in: Capsule())
      .overlay(Capsule().strokeBorder(style.border, lineWidth: 1))
      .contentShape(Capsule())
    }
    .buttonStyle(.plain)
    .help(inbox.liveOffline ? "本机 Core 实时流重连中" : "本机 Core 在线 · 点击查看运行态速览")
    .popover(isPresented: $popoverOpen, arrowEdge: .bottom) {
      companionPopover
    }
  }

  private var companionPopover: some View {
    VStack(alignment: .leading, spacing: 11) {
      HStack {
        Text("运行态速览").font(Theme.font(13, .bold))
        Spacer()
        HStack(spacing: 4) {
          Circle().fill(inbox.liveOffline ? Color(rgb: 0xd4892a) : Theme.green).frame(width: 6, height: 6)
          Text(inbox.liveOffline ? "重连中" : "Core 在线")
            .font(Theme.font(10.5, .semibold))
            .foregroundStyle(inbox.liveOffline ? Color(rgb: 0x9a5b13) : Theme.green)
        }
      }

      HStack(spacing: 8) {
        statTile(L10n.text("待处理", "To Do"), value: "\(desk.pendingCount)", color: Theme.agent)
        statTile("待审批", value: "\(pendingApprovals.count)", color: pendingApprovals.isEmpty ? Theme.muted : Color(rgb: 0x9a5b13))
        statTile("自动化", value: "\(harness.routines.filter(\.enabled).count)", color: Theme.green)
      }

      if !pendingApprovals.isEmpty {
        Divider()
        Text("待审批执行").font(Theme.font(11, .bold)).foregroundStyle(Color(rgb: 0x9a5b13))
        VStack(spacing: 6) {
          ForEach(pendingApprovals.prefix(4)) { approval in
            HStack(spacing: 8) {
              VStack(alignment: .leading, spacing: 1) {
                Text(verbatim: approval.toolName).font(Theme.font(12, .semibold)).lineLimit(1)
                Text(verbatim: approval.argsSummary ?? approval.reason)
                  .font(.system(size: 10, design: .monospaced))
                  .foregroundStyle(Theme.muted)
                  .lineLimit(1)
              }
              Spacer(minLength: 4)
              Button("放行") {
                Task { _ = await harness.resolveHarnessApproval(approvalId: approval.id, decision: .approveOnce) }
              }
              .font(Theme.font(10.5, .semibold)).foregroundStyle(.white)
              .padding(.horizontal, 8).frame(height: 22)
              .background(Theme.ink, in: Capsule())

              if let sid = approval.sessionId {
                Button("查看") {
                  popoverOpen = false
                  store.openSession(sid)
                }
                .font(Theme.font(10.5, .semibold)).foregroundStyle(Theme.agent)
                .padding(.horizontal, 7).frame(height: 22)
                .background(Theme.purple, in: Capsule())
              }
            }
            .padding(8)
            .background(Color(rgb: 0xfef9ef), in: RoundedRectangle(cornerRadius: 10))
            .overlay(RoundedRectangle(cornerRadius: 10).stroke(Color(rgb: 0xe8c68e), lineWidth: 1))
          }
        }
      }

      Divider()
      HStack(spacing: 7) {
        Button("Agent 库") {
          popoverOpen = false
          store.openMe(section: .skills)
        }
        .font(Theme.font(11, .semibold)).foregroundStyle(Theme.agent)
        .padding(.horizontal, 10).frame(height: 25)
        .background(Theme.purple, in: Capsule())

        Button(store.dockCollapsed ? "展开左轨" : "折叠左轨") {
          popoverOpen = false
          store.dockCollapsed.toggle()
        }
        .font(Theme.font(11, .medium)).foregroundStyle(Theme.ink)
        .padding(.horizontal, 10).frame(height: 25)
        .background(Color(rgb: 0xf2f2f5), in: Capsule())

        Spacer()
        Button("设置") {
          popoverOpen = false
          store.openSettings(tab: .general)
        }
        .font(Theme.font(11, .medium)).foregroundStyle(Theme.muted)
      }
    }
    .padding(14)
    .frame(width: 288)
    .background(.white)
    .foregroundStyle(Theme.ink)
    .buttonStyle(.plain)
  }

  private func statTile(_ label: String, value: String, color: Color) -> some View {
    VStack(alignment: .leading, spacing: 2) {
      Text(verbatim: label).font(Theme.font(10)).foregroundStyle(Theme.muted)
      Text(verbatim: value).font(.system(size: 14, weight: .bold, design: .monospaced)).foregroundStyle(color)
    }
    .padding(.horizontal, 9).padding(.vertical, 7)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(Color(rgb: 0xf5f5f8), in: RoundedRectangle(cornerRadius: 9))
  }
}
