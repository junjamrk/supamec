import SwiftUI

struct SourceAnchor: Decodable, Equatable {
  let event: String
  let stream: String
  var evidenceRef: String? = nil
  var citation: String { evidenceRef ?? event }
}
public struct SourceMessage: Decodable, Identifiable {
  public let id, stream, author, name, role, text: String
  public let own: Bool
  public let at: Int64
}
struct SourceWindow: Decodable {
  struct Gap: Decodable { let from, to: String }
  struct Related: Decodable { let decisions: [Int]; var obligations: [String]? = nil }
  let stream, event, focus, owner, title: String
  let before, after: String?
  let checkedAt: Int64
  let items: [SourceMessage]
  let gaps: [Gap]
  let related: Related
}
struct SourceConversation: View {
  @ObservedObject var inbox: CoreInbox
  let english: Bool
  let row: ((SourceMessage, CGFloat) -> AnyView)?
  let back: () -> Void
  private func t(_ zh:String,_ en:String) -> String { english ? en : zh }
  private func page(_ cursor:String) {
    if let anchor = inbox.sourceAnchor { Task { await inbox.openSource(anchor,around:cursor) } }
  }
  var body: some View {
    VStack(spacing:0) {
      ReaderHeader(title:inbox.sourceWindow?.title ?? t("原会话","Source conversation"),subtitle:t("引用的消息","Cited message")) {
        if let window=inbox.sourceWindow, window.focus != window.event {
          Button(t("定位原文","Locate citation")) { page(window.event) }.font(Theme.font(13,.semibold)).foregroundStyle(Theme.agent)
        }
        Button(action:back) {
          Label(t("返回判断依据","Back to reasoning"),systemImage:"chevron.backward")
            .font(Theme.font(13,.semibold)).foregroundStyle(Theme.agent)
        }.keyboardShortcut(.cancelAction)
      }
      if let window = inbox.sourceWindow {
        GeometryReader { geometry in
          ScrollViewReader { proxy in
            ScrollView {
              LazyVStack(alignment:.leading,spacing:15.5) {
                if let before=window.before {
                  Button(t("较早的消息","Earlier messages")) { page(before) }.font(Theme.font(12)).foregroundStyle(Theme.agent)
                }
                ForEach(window.items) { message in
                  Group {
                    if let row { row(message,max(160,(geometry.size.width-48)*0.88)) }
                    else {
                      MessageRow(message:Message(id:message.id,chatId:message.stream,sender:message.author,name:message.name,
                        own:message.own,text:message.text,type:"text",position:0,time:Double(message.at),
                        role:message.role=="human" ? "Human" : nil),maxMessageWidth:max(160,(geometry.size.width-48)*0.88))
                    }
                  }.padding(.vertical,4).background {
                    if message.id == window.event { RoundedRectangle(cornerRadius:12).fill(Theme.purple.opacity(0.4)) }
                  }.id(message.id)
                }
                if !window.gaps.isEmpty {
                  let checked=Date(timeIntervalSince1970:Double(window.checkedAt)/1000).formatted(date:.abbreviated,time:.shortened)
                  Text(t("这段会话的历史记录仍有缺口。上次核验于 ","Part of this history is missing. Last checked ") + checked)
                    .font(Theme.font(12)).foregroundStyle(Theme.muted)
                }
                if let after=window.after {
                  Button(t("较新的消息","Later messages")) { page(after) }.font(Theme.font(12)).foregroundStyle(Theme.agent)
                }
              }.padding(.horizontal,24).padding(.vertical,12)
            }.onAppear { proxy.scrollTo(window.focus,anchor:.center) }
              .onChange(of:window.focus) { proxy.scrollTo($0,anchor:.center) }
          }
        }
      } else if let error=inbox.sourceError {
        VStack(spacing:12) {
          Text(verbatim:error).font(Theme.font(14)).foregroundStyle(Theme.muted)
          Button(t("重新读取原文","Retry source")) { if let anchor=inbox.sourceAnchor { Task { await inbox.openSource(anchor) } } }
        }.frame(maxWidth:.infinity,maxHeight:.infinity)
      } else { ProgressView().controlSize(.small).frame(maxWidth:.infinity,maxHeight:.infinity) }
    }.background(.white)
  }
}
