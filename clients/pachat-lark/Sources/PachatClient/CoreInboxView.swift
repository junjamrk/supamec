import SwiftUI

public struct CoreInboxView: View {
  @ObservedObject var inbox: CoreInbox
  @Environment(\.locale) private var locale
  public init(inbox: CoreInbox) { self.inbox = inbox }

  private func time(_ ms: Int64) -> String {
    Date(timeIntervalSince1970: Double(ms) / 1000)
      .formatted(.dateTime.year().month(.abbreviated).day().hour().minute().locale(locale))
  }
  private func choiceLabel(_ choice: String) -> String {
    switch choice {
    case "silent": return "保持静默"
    case "wait": return "继续等待"
    case "verify": return "安排核验"
    case "digest": return "纳入摘要"
    case "remind_owner": return "提醒我"
    default: return choice
    }
  }

  public var body: some View {
    HStack(spacing: 0) {
      VStack(alignment: .leading, spacing: 0) {
        HStack {
          Text("个人提醒").font(Theme.font(22, .bold))
          Spacer()
          Button { Task { await inbox.refresh() } } label: {
            Image(systemName: "arrow.clockwise").frame(width: 30, height: 30)
          }.accessibilityLabel("刷新提醒").help("刷新提醒").disabled(inbox.loading)
        }.padding(.horizontal, 20).frame(height: 68)
        if let error = inbox.listError {
          Text(verbatim: error).foregroundStyle(Theme.muted).padding(.horizontal, 20).padding(.bottom, 12)
        }
        InboxScroll {
          VStack(alignment: .leading, spacing: 5) {
            ForEach(inbox.notices) { notice in
              Button {
                Task { await inbox.select(notice) }
              } label: {
                VStack(alignment: .leading, spacing: 6) {
                  Text(verbatim: time(notice.deliveredAt)).font(Theme.font(11)).foregroundStyle(Theme.muted)
                  Text(verbatim: notice.reason).font(Theme.font(14, .semibold)).lineLimit(3)
                    .frame(maxWidth: .infinity, alignment: .leading)
                }.padding(.horizontal, 14).padding(.vertical, 12).contentShape(Rectangle())
                  .background(inbox.selected?.id == notice.id ? Theme.purple : .clear, in: RoundedRectangle(cornerRadius: 12))
              }.accessibilityLabel(notice.reason)
            }
            if inbox.loading { ProgressView().controlSize(.small).padding() }
            else if inbox.hasMore {
              Button("读取更多提醒") { Task { await inbox.loadMore() } }.foregroundStyle(Theme.agent).padding()
            } else if inbox.notices.isEmpty && inbox.listError == nil {
              Text("暂无个人提醒").foregroundStyle(Theme.muted).padding()
            }
          }.padding(.horizontal, 10).padding(.bottom, 14)
        }
      }.frame(width: 290).background(Theme.sidebar)
      Divider()
      VStack(alignment: .leading, spacing: 0) {
        Text("提醒详情").font(Theme.font(19, .semibold)).padding(.horizontal, 26).frame(height: 68)
        Divider()
        if let decision = inbox.decision {
          InboxScroll {
            VStack(alignment: .leading, spacing: 18) {
              if let stale = inbox.detailError {
                Text(verbatim: stale).font(Theme.font(13, .semibold)).foregroundStyle(Theme.muted)
              } else if inbox.loading || inbox.loadingDetail {
                Text("正在重新核验可见性…").font(Theme.font(13)).foregroundStyle(Theme.muted)
              }
              Text(verbatim: decision.project).font(Theme.font(13, .semibold)).foregroundStyle(Theme.agent)
              Text(verbatim: decision.reason).font(Theme.font(21, .semibold))
                .fixedSize(horizontal: false, vertical: true)
              Grid(alignment: .leading, horizontalSpacing: 20, verticalSpacing: 8) {
                fact("决定", choiceLabel(decision.choice))
                fact("判断时间", time(decision.asOf))
                fact("下次核验", decision.nextCheckAt.map(time) ?? "未安排")
              }
              Divider()
              references("来源证据", decision.evidenceRefs)
              references("知识版本", decision.knowledgeRefs)
            }.textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading).padding(26)
          }
        } else if inbox.loadingDetail {
          ProgressView("读取判断依据…").controlSize(.small).padding(26)
        } else if let message = inbox.detailError {
          VStack(alignment: .leading, spacing: 12) {
            Text(verbatim: message)
            if let item = inbox.selected {
              Button("重新读取详情") { Task { await inbox.select(item) } }.foregroundStyle(Theme.agent)
            }
          }.padding(26)
        } else {
          Text("选择一条提醒查看判断依据。").foregroundStyle(Theme.muted).padding(26)
        }
      }.frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }.frame(minWidth: 740, minHeight: 460).buttonStyle(.plain).foregroundStyle(Theme.ink).background(.white)
      .task { if !inbox.loaded { await inbox.refresh() } }
  }

  private func fact(_ label: String, _ value: String) -> some View {
    GridRow {
      Text(verbatim: label).foregroundStyle(Theme.muted)
      Text(verbatim: value)
    }.font(Theme.font(13))
  }
  private func references(_ title: String, _ values: [String]) -> some View {
    VStack(alignment: .leading, spacing: 7) {
      Text(verbatim: title).font(Theme.font(14, .semibold))
      if values.isEmpty {
        Text("暂无引用").font(Theme.font(12)).foregroundStyle(Theme.muted)
      } else {
        ForEach(Array(values.enumerated()), id: \.offset) { _, reference in
          Text(verbatim: reference).font(.system(size: 12, design: .monospaced))
            .fixedSize(horizontal: false, vertical: true)
        }
      }
    }
  }
}

// Short inboxes and decisions fit directly; longer content keeps native scrolling.
private struct InboxScroll<Content: View>: View {
  let content: Content
  init(@ViewBuilder content: () -> Content) { self.content = content() }
  var body: some View {
    ViewThatFits(in: .vertical) {
      content.fixedSize(horizontal: false, vertical: true)
      ScrollView { content }
    }.frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
  }
}
