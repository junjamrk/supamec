import SwiftUI

// The isolated reader has one identity. The full SupaMec host supplies its own rail and sidebar.
struct ReaderShell<Rows: View, Content: View>: View {
  @ViewBuilder let rows: () -> Rows
  @ViewBuilder let content: () -> Content

  var body: some View {
    HStack(spacing: 0) {
      VStack(spacing: 6) {
        Avatar(label: "我", size: 44).overlay {
          Circle().stroke(.white, lineWidth: 2).padding(-1)
          Circle().stroke(Theme.ink, lineWidth: 2).padding(-3)
        }
        Text("我").font(Theme.font(11, .semibold))
        Spacer()
      }.padding(.top, 46).frame(width: 84).background(Theme.rail)
        .overlay(alignment: .trailing) { Rectangle().fill(Theme.line).frame(width: 1) }
      VStack(alignment: .leading, spacing: 0) {
        Text("SupaMec").font(Theme.font(23, .bold)).padding(.leading, 24).frame(height: 67)
        Text("会话").font(Theme.font(14, .semibold)).frame(maxWidth: .infinity).frame(height: 32)
          .background(.white, in: RoundedRectangle(cornerRadius: 9)).padding(3)
          .background(Color(rgb: 0xf0edea), in: RoundedRectangle(cornerRadius: 12))
          .padding(.horizontal, 18).padding(.bottom, 11)
        InboxScroll { VStack(spacing: 0, content: rows).padding(.horizontal, 13) }
      }.frame(width: 280).background(Theme.sidebar)
        .overlay(alignment: .trailing) { Rectangle().fill(Theme.line).frame(width: 1) }
      content().frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }.buttonStyle(.plain).foregroundStyle(Theme.ink).background(.white)
      .preferredColorScheme(.light).ignoresSafeArea()
  }
}

struct ReaderHeader<Actions: View>: View {
  let title: String
  let subtitle: String
  @ViewBuilder let actions: () -> Actions
  var body: some View {
    HStack(spacing: 11) {
      VStack(alignment: .leading, spacing: 5) {
        Text(verbatim: title).font(Theme.font(19, .semibold)).tracking(-0.35).lineLimit(1)
        Text(verbatim: subtitle).font(Theme.font(14)).foregroundStyle(Theme.muted).lineLimit(1)
      }
      Spacer(minLength: 6)
      actions()
    }.padding(.horizontal, 24).frame(height: 88).overlay(alignment: .bottom) {
      Rectangle().fill(Theme.line).frame(height: 1)
    }
  }
}

struct InboxScroll<Content: View>: View {
  @ViewBuilder let content: () -> Content
  var body: some View {
    ViewThatFits(in: .vertical) {
      content().fixedSize(horizontal: false, vertical: true)
      ScrollView { content() }
    }.frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
  }
}

struct ReaderInspectorStyle: ViewModifier {
  func body(content: Content) -> some View {
    content.frame(width: 300)
      .background { Color(rgb: 0xfbfbfc).shadow(color: Color(rgb: 0x1e1446).opacity(0.08), radius: 15, x: -5) }
      .overlay(alignment: .leading) { Rectangle().fill(Theme.line).frame(width: 1) }
  }
}
