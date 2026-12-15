import AppKit
import CoreText
import SwiftUI
import SupaMecClient

struct Bubble: Shape {
  var own = false
  func path(in r: CGRect) -> Path {
    let big = min(16, r.height / 2, r.width / 2)
    let small = min(6, big)
    var p = Path()
    p.move(to: CGPoint(x: small, y: 0))
    p.addLine(to: CGPoint(x: r.maxX - big, y: 0))
    p.addQuadCurve(to: CGPoint(x: r.maxX, y: big), control: CGPoint(x: r.maxX, y: 0))
    p.addLine(to: CGPoint(x: r.maxX, y: r.maxY - big))
    p.addQuadCurve(to: CGPoint(x: r.maxX - big, y: r.maxY), control: CGPoint(x: r.maxX, y: r.maxY))
    p.addLine(to: CGPoint(x: big, y: r.maxY))
    p.addQuadCurve(to: CGPoint(x: 0, y: r.maxY - big), control: CGPoint(x: 0, y: r.maxY))
    p.addLine(to: CGPoint(x: 0, y: small))
    p.addQuadCurve(to: CGPoint(x: small, y: 0), control: .zero)
    p.closeSubpath()
    return own ? p.applying(CGAffineTransform(a: -1, b: 0, c: 0, d: 1, tx: r.width, ty: 0)) : p
  }
}
struct MessageRow: View {
  let message: Message
  let sample: Bool
  let maxMessageWidth: CGFloat
  let api: AccountControls
  @ObservedObject var actions: MessageActions
  let accountID: String?
  let ownerName: String
  @State private var hover = false
  @State private var expanded = false
  var reply: () -> Void = {}
  var zoom: () -> Void = {}
  var openAttachment: () -> Void = {}
  var readOnlySource = false
  @ObservedObject private var prefs = DesktopPreferences.shared
  private var human: Bool { message.role == "Human" || message.own }
  private var author: some View {
    HStack(spacing: 8) {
      Text(message.own ? ownerName : message.title).font(Theme.font(14, .semibold)).lineLimit(1)
      if let role = message.own ? prefs.text("你", "You") : message.role {
        Badge(
          text: role, foreground: human ? .white : Theme.agent,
          background: message.own ? Theme.ink : human ? Theme.green : Theme.purple)
      }
      Text(message.timeLabel).font(Theme.font(12.5)).foregroundStyle(Theme.muted).fixedSize()
      if !readOnlySource && !message.own && (sample || hover) {
        Button(action: reply) {
          Label(prefs.text("回复", "Reply"), systemImage: "arrowshape.turn.up.left")
        }
        .foregroundStyle(Theme.muted).font(Theme.font(12, .medium))
      }
      if message.decoration == "mention" {
        Badge(
          text: "Mentions you", foreground: Color(rgb: 0x865a09), background: Color(rgb: 0xfff2cd))
      }
    }.frame(minHeight: 19)
  }
  @ViewBuilder private var face: some View {
    if sample {
      Avatar(
        key: message.own ? nil : message.sender, label: message.own ? ownerName : message.title,
        size: 36)
    } else {
      LiveAvatar(
        api: api, kind: message.own ? .me : .user,
        id: message.own ? accountID ?? "" : message.sender,
        label: message.own ? ownerName : message.title, size: 36, accountID: accountID)
    }
  }
  private var messageText: Text {
    let body = readOnlySource ? message.text : message.body
    if message.decoration == "mention", body.hasPrefix("@Greg Holt") {
      return Text("@Greg Holt").foregroundColor(Theme.green).fontWeight(.semibold)
        + Text(String(body.dropFirst(10)))
    }
    return Text(verbatim: body)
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
        if message.decoration == "chart" {
          Button(action: zoom) {
            Picture("chart", 250, 129).clipShape(RoundedRectangle(cornerRadius: 16)).shadow(
              color: .black.opacity(0.055), radius: 7, y: 4
            ).padding(.top, 4)
          }.help(prefs.text("查看图片", "View image"))
        }
      }
      if message.own { face }
    }.frame(maxWidth: maxMessageWidth, alignment: message.own ? .trailing : .leading).frame(
      maxWidth: .infinity, alignment: message.own ? .trailing : .leading
    ).onHover { hover = $0 }
  }
  @ViewBuilder private var bubble: some View {
    if !readOnlySource, let content = message.richContent {
      RichMessageContent(
        message: message, content: content, live: !sample, api: api, actions: actions,
        accountID: accountID)
    } else if MessageActions.canDownload(message) && message.decoration != "chart" {
      Button(action: openAttachment) {
        HStack(spacing: 12) {
          Image(systemName: attachmentIcon).font(.system(size: 22, weight: .medium))
            .foregroundStyle(Theme.agent)
            .frame(width: 44, height: 44).background(
              Color.white, in: RoundedRectangle(cornerRadius: 10))
          VStack(alignment: .leading, spacing: 4) {
            Text(message.sdkAttachmentFilename ?? attachmentTitle).font(Theme.font(14, .semibold))
              .lineLimit(1).truncationMode(.middle)
            Text(prefs.text("预览附件", "Preview attachment")).font(Theme.font(12)).foregroundStyle(
              Theme.muted)
          }
          Image(systemName: "arrow.up.left.and.arrow.down.right").font(.caption2).foregroundStyle(
            Theme.muted)
        }.padding(10).background(Color(rgb: 0xf6f5f8), in: Bubble())
      }
    } else {
      let fold =
        !prefs.expandLongMessages
        && (message.body.count > 1000 || message.body.components(separatedBy: "\n").count > 18)
      VStack(alignment: .leading, spacing: 4) {
        messageText.font(Theme.font(prefs.messageFontSize)).foregroundStyle(Theme.ink)
          .lineLimit(fold && !expanded ? 12 : nil)
          .textSelection(.enabled)
          .fixedSize(horizontal: false, vertical: true).frame(minHeight: 22, alignment: .leading)
        if fold {
          Button(expanded ? prefs.text("收起", "Show less") : prefs.text("展开全文", "Show more")) {
            expanded.toggle()
          }.font(Theme.font(12, .semibold)).foregroundStyle(Theme.agent)
        }
      }.padding(.horizontal, 14).padding(.vertical, 9)
        .background(
          human ? Color(rgb: 0xe3f3ec) : Color(rgb: 0xf5f5f7), in: Bubble(own: message.own))
    }
  }
  private var attachmentIcon: String {
    switch message.type.lowercased() {
    case "image", "sticker", "图片": return "photo"
    case "audio", "语音": return "waveform"
    case "media", "video", "视频": return "film"
    default: return "doc"
    }
  }
  private var attachmentTitle: String {
    switch attachmentIcon {
    case "photo": return prefs.text("图片", "Image")
    case "waveform": return prefs.text("语音", "Audio")
    case "film": return prefs.text("视频", "Video")
    default: return prefs.text("文件", "File")
    }
  }
}
