import SwiftUI
import AppKit

struct LedgerItem: Decodable, Identifiable, Equatable {
  struct Entry: Decodable, Equatable { let state, occurredAt, reason: String }
  let id, state, conclusion, systemOfRecord: String
  let history: [Entry]
}
struct LedgerPage: Decodable {
  let pending_me, waiting_other, done_today, life: [LedgerItem]
  let verificationIncomplete: Bool?
  var items: [LedgerItem] { pending_me + waiting_other + done_today + life }
}

@MainActor final class LedgerReader: ObservableObject {
  @Published private(set) var page: LedgerPage?
  @Published private(set) var detail: LedgerItem?
  @Published private(set) var failed = false
  private var listRequest = UUID()
  private var detailRequest = UUID()
  private var opening: String?
  private let api: CoreReadClient
  init(_ api: CoreReadClient) { self.api = api }

  func close() { detailRequest = UUID(); opening = nil; detail = nil }
  func hide() { listRequest = UUID(); close(); page = nil; failed = false }
  func refresh() async {
    let key = UUID()
    listRequest = key
    do {
      let result: LedgerPage = try await api.request(["api","ledger"])
      guard listRequest == key, !Task.isCancelled else { return }
      guard Set(result.items.map(\.id)).count == result.items.count else { throw CoreReadError.badResponse }
      page = result; failed = false
      if let opening, !result.items.contains(where: { $0.id == opening }) { close() }
      if let selected = detail {
        if let fresh = result.items.first(where: { $0.id == selected.id }) { detail = fresh }
        else { close() }
      }
    } catch {
      guard listRequest == key, !Task.isCancelled else { return }
      hide(); failed = true
    }
  }
  func open(_ id: String) async {
    close()
    let key = detailRequest
    guard page?.items.contains(where: { $0.id == id }) == true else { return }
    opening = id
    do {
      let item: LedgerItem = try await api.request(["api","obligations",id])
      guard detailRequest == key, !Task.isCancelled, item.id == id,
            page?.items.contains(where: { $0.id == id }) == true else { return }
      detail = item
    } catch {
      guard detailRequest == key, !Task.isCancelled else { return }
      hide(); await refresh()
    }
  }
}

public struct PersonalLedgerConversation: View {
  @ObservedObject private var ledger: LedgerReader
  @Environment(\.accessibilityReduceMotion) private var osReduceMotion
  @FocusState private var focus: String?
  @State private var selected: String?
  @State private var active = true
  private let messageSize: CGFloat
  private let english, reduceMotion: Bool
  public init(inbox: CoreInbox, messageSize: CGFloat, english: Bool, reduceMotion: Bool) {
    ledger = inbox.ledger; self.messageSize = messageSize; self.english = english; self.reduceMotion = reduceMotion
  }
  private func t(_ zh: String, _ en: String) -> String { english ? en : zh }
  private func title(_ item: String) -> String {
    guard english, let divider = item.range(of:" · ", options:.backwards) else { return item }
    let suffix = String(item[divider.upperBound...])
    let names = ["待我评审":"My review is due","我在等评审":"Waiting for a reviewer","已合入":"Merged","已关闭":"Closed","当前没有评审责任":"No current review responsibility"]
    return String(item[..<divider.lowerBound]) + " · " + (names[suffix] ?? suffix)
  }
  private func date(_ raw: String) -> String {
    let format = ISO8601DateFormatter()
    format.formatOptions = [.withInternetDateTime,.withFractionalSeconds]
    guard let date = format.date(from:raw) else { return raw }
    return date.formatted(.dateTime.year().month().day().hour().minute().locale(Locale(identifier:english ? "en" : "zh_CN")))
  }
  private func group(_ name: String, _ items: [LedgerItem]) -> some View {
    VStack(alignment:.leading,spacing:9) {
      if !items.isEmpty {
        Text(verbatim:name).font(Theme.font(13,.semibold)).foregroundStyle(Theme.muted)
        ForEach(items) { item in
          Button { selected = item.id; Task { await ledger.open(item.id) } } label: {
            HStack(spacing:8) {
              Text(verbatim:title(item.conclusion)).font(Theme.font(messageSize))
                .multilineTextAlignment(.leading)
              Spacer(minLength:4)
              Image(systemName:"chevron.right").font(.system(size:11,weight:.medium)).foregroundStyle(Theme.muted)
            }.padding(.horizontal,14).padding(.vertical,10)
              .background(Color(rgb:0xf5f5f7),in:RoundedRectangle(cornerRadius:12))
          }.focused($focus,equals:item.id)
        }
      }
    }
  }
  private func dismiss() { ledger.close(); focus = selected }
  public var body: some View {
    VStack(spacing:0) {
      ReaderHeader(title:t("事项账本","My ledger"),subtitle:t("仅自己可见","Only visible to you")) {
        Button { Task { await ledger.refresh() } } label: {
          Image(systemName:"arrow.clockwise").font(.system(size:15,weight:.medium))
            .frame(width:38,height:38).background(Color(rgb:0xf4f4f4),in:Circle())
        }.accessibilityLabel(t("刷新事项","Refresh items")).help(t("刷新事项","Refresh items"))
      }
      ZStack(alignment:.topTrailing) {
        InboxScroll {
          VStack(alignment:.leading,spacing:14) {
            if let page = ledger.page {
              group(t("需要我","Needs me"),page.pending_me)
              group(t("等别人","Waiting on others"),page.waiting_other)
              group(t("今天已了结","Completed today"),page.done_today)
              group(t("生活","Personal"),page.life)
              if page.verificationIncomplete == true { Text(t("部分事项暂时无法查证","Some items could not be verified")) }
              else if page.items.isEmpty { Text(t("暂无事项","No items")) }
            } else if ledger.failed { Text(t("暂时无法读取账本","Ledger unavailable")) }
            else { ProgressView().controlSize(.small) }
          }.font(Theme.font(14)).foregroundStyle(Theme.ink).padding(.horizontal,24).padding(.vertical,16)
            .frame(maxWidth:.infinity,alignment:.leading)
        }
        if let item = ledger.detail {
          ScrollView {
            VStack(alignment:.leading,spacing:14) {
              HStack {
                Text(t("事项详情","Item details")).font(Theme.font(15,.bold))
                Spacer()
                Button(action:dismiss) { Image(systemName:"xmark").font(.system(size:13,weight:.semibold)).frame(width:32,height:32) }
                  .accessibilityLabel(t("关闭详情","Close details")).help(t("关闭详情","Close details"))
                  .keyboardShortcut(.cancelAction).focused($focus,equals:"close")
              }
              Text(verbatim:title(item.conclusion)).font(Theme.font(messageSize,.semibold)).textSelection(.enabled)
              Text(verbatim:item.systemOfRecord == "codebase-mr" ? "Codebase" : item.systemOfRecord).font(Theme.font(12)).foregroundStyle(Theme.muted)
              Text(t("状态历史","State history")).font(Theme.font(13,.semibold))
              ForEach(Array(item.history.reversed().enumerated()), id:\.offset) { _, entry in
                VStack(alignment:.leading,spacing:4) {
                  Text(verbatim:title(entry.reason)).font(Theme.font(14)).textSelection(.enabled)
                  Text(verbatim:date(entry.occurredAt)).font(Theme.font(12)).foregroundStyle(Theme.muted)
                }
              }
            }.padding(18).frame(maxWidth:.infinity,alignment:.leading)
          }.modifier(ReaderInspectorStyle())
            .transition(.move(edge:.trailing).combined(with:.opacity))
        }
      }
    }.buttonStyle(.plain).foregroundStyle(Theme.ink).background(.white)
      .animation(osReduceMotion || reduceMotion ? nil : .easeOut(duration:0.22),value:ledger.detail != nil)
      .onChange(of:ledger.detail?.id) { if $0 != nil { focus = "close" } }
      .onReceive(NotificationCenter.default.publisher(for:NSApplication.didResignActiveNotification)) { _ in
        active = false; ledger.hide()
      }.onReceive(NotificationCenter.default.publisher(for:NSApplication.didBecomeActiveNotification)) { _ in active = true }
      .task(id:active) {
        guard active else { return }
        while !Task.isCancelled {
          await ledger.refresh()
          do { try await Task.sleep(nanoseconds:30_000_000_000) } catch { return }
        }
      }.onDisappear { ledger.hide() }
  }
}
