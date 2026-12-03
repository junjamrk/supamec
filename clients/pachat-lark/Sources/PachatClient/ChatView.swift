import SwiftUI

public struct ChatView: View {
  @ObservedObject var inbox: ReadOnlyInbox
  @Environment(\.accessibilityReduceMotion) private var reduced
  @State private var following = true
  private var motion: Animation? { reduced ? nil : .easeOut(duration: 0.18) }

  public init(inbox: ReadOnlyInbox) { self.inbox = inbox }

  public var body: some View {
    HStack(spacing: 0) {
      VStack(alignment: .leading, spacing: 0) {
        Text("Pachat Lark").font(Theme.font(22, .bold)).padding(.horizontal, 24).frame(height: 67)
        Text("会话").font(Theme.font(14, .semibold)).padding(.horizontal, 24).padding(.bottom, 12)
        ScrollView {
          VStack(spacing: 0) { ForEach(inbox.rooms) { chat in roomRow(chat) } }
            .padding(.horizontal, 13).padding(.bottom, 16)
        }
      }.frame(width: 280).background(Theme.sidebar).overlay(alignment: .trailing) {
        Rectangle().fill(Theme.line).frame(width: 1)
      }
      VStack(alignment: .leading, spacing: 0) {
        if let room = inbox.room {
          Text(room.title).font(Theme.font(19, .semibold)).padding(.horizontal, 24).frame(height: 67)
          Divider()
          timeline.id(room.id)
        } else { Text("没有会话").foregroundStyle(Theme.muted).padding(24) }
      }.frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }.buttonStyle(.plain).foregroundStyle(Theme.ink).background(.white)
      .frame(minWidth: 740, minHeight: 460)
  }
  private func roomRow(_ c: Chat) -> some View {
    let chosen = c.id == inbox.selected
    return Button {
      withAnimation(motion) { inbox.choose(c) }
    } label: {
      HStack(spacing: 11) {
        Avatar(label: c.title, size: 42)
        VStack(alignment: .leading, spacing: 3) {
          HStack(spacing: 4) {
            Text(c.title).font(Theme.font(14, .bold)).lineLimit(1)
            Spacer(minLength: 0)
            let displayTime = c.time ?? Message.formattedTime(c.previewTime)
            if !displayTime.isEmpty {
              Text(displayTime).font(Theme.font(11)).foregroundStyle(Theme.muted).fixedSize()
            }
          }
          HStack(spacing: 4) {
            Text(c.preview ?? "").font(Theme.font(12.5)).foregroundStyle(Theme.muted).lineLimit(1)
            if let n = c.unread, n > 0 {
              Spacer(minLength: 0)
              Text(String(n)).font(Theme.font(10, .bold)).foregroundStyle(.white)
                .padding(.horizontal, 5).frame(minWidth: 18, minHeight: 18).background(
                  Color(rgb: 0xb5b5be), in: Capsule())
            }
          }
        }
      }.padding(.leading, 11).padding(.trailing, 11).frame(maxWidth: .infinity).frame(
        height: c.pinned == true ? 66 : 68
      )
      .background(
        chosen
          ? Color(rgb: c.pinned == true ? 0xe9e4f8 : 0xefeff3)
          : c.pinned == true ? Color(rgb: 0xf4effe) : .clear,
        in: RoundedRectangle(cornerRadius: 16)
      )
      .overlay(alignment: .leading) {
        if chosen { Capsule().fill(Theme.ink).frame(width: 4).padding(.vertical, 12) }
      }
      .contentShape(Rectangle())
    }.accessibilityLabel(c.title)
  }

  private var timeline: some View {
    GeometryReader { geometry in
      ScrollViewReader { proxy in
        ScrollView {
          LazyVStack(alignment: .leading, spacing: 0) {
            ForEach(inbox.timeline) { m in
              MessageRow(message: m, maxMessageWidth: min(720, (geometry.size.width - 48) * 0.88))
                .id(m.id).padding(.bottom, m.id == inbox.timeline.last?.id ? 0 : 15.5)
            }
            Color.clear.frame(height: 1).id("end-of-stream").onAppear { following = true }
              .onDisappear { following = false }
          }.padding(.horizontal, 24).padding(.top, 12).padding(.bottom, 6)
        }.onChange(of: inbox.timeline.last?.id) { _ in
          if following || inbox.timeline.last?.own == true {
            withAnimation(motion) { proxy.scrollTo("end-of-stream", anchor: .bottom) }
          }
        }.onAppear {
          if !inbox.timeline.isEmpty { proxy.scrollTo("end-of-stream", anchor: .bottom) }
        }
      }
    }
  }
}

struct MessageRow: View {
  let message: Message
  let maxMessageWidth: CGFloat
  @State private var expanded = false
  private var human: Bool { message.role == "Human" || message.own }
  private var face: some View { Avatar(label: message.title, size: 36) }
  private var author: some View {
    HStack(spacing: 8) {
      Text(message.title).font(Theme.font(14, .semibold)).lineLimit(1)
      if let role = message.own ? "你" : message.role {
        Badge(text: role, foreground: human ? Theme.green : Theme.agent,
              background: human ? Color(rgb: 0xe3f3ec) : Theme.purple)
      }
      Text(message.timeLabel).font(Theme.font(11)).foregroundStyle(Theme.muted)
    }.frame(minHeight: 19)
  }
  var body: some View {
    HStack(alignment: .top, spacing: 11) {
      if !message.own { face }
      VStack(alignment: message.own ? .trailing : .leading, spacing: 3) {
        author
        bubble
        if let quote = message.replyExcerpt, !quote.isEmpty {
          Label(quote, systemImage: "arrowshape.turn.up.left").font(Theme.font(12)).foregroundStyle(
            Theme.muted
          ).lineLimit(2).padding(.top, 3)
        }
      }
      if message.own { face }
    }.frame(maxWidth: maxMessageWidth, alignment: message.own ? .trailing : .leading).frame(
      maxWidth: .infinity, alignment: message.own ? .trailing : .leading
    )
  }
  private var bubble: some View {
    let fold = message.body.count > 1000 || message.body.components(separatedBy: "\n").count > 18
    return VStack(alignment: .leading, spacing: 4) {
      Text(verbatim: message.body).font(Theme.font(15)).foregroundStyle(Theme.ink)
        .lineLimit(fold && !expanded ? 12 : nil)
        .textSelection(.enabled)
        .fixedSize(horizontal: false, vertical: true).frame(minHeight: 22, alignment: .leading)
      if fold {
        Button(expanded ? "收起" : "展开全文") {
          expanded.toggle()
        }.font(Theme.font(12, .semibold)).foregroundStyle(Theme.agent)
      }
    }.padding(.horizontal, 14).padding(.vertical, 9)
      .background(
        human ? Color(rgb: 0xe3f3ec) : Color(rgb: 0xf5f5f7), in: Bubble(own: message.own))
  }
}
