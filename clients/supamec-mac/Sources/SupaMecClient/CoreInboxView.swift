import SwiftUI

public struct CoreInboxView: View {
  @ObservedObject var inbox: CoreInbox
  public init(inbox: CoreInbox) { self.inbox = inbox }

  public var body: some View {
    ReaderShell {
      PersonalReminderRow(selected: true) { inbox.closeDetail() }
    } content: {
      PersonalReminderConversation(inbox: inbox)
    }
  }
}

private struct ReminderAvatar: View {
  let size: CGFloat
  var symbol = "bell.fill"
  var body: some View {
    Image(systemName: symbol).font(.system(size: size * 0.40, weight: .medium))
      .foregroundStyle(Theme.agent).frame(width: size, height: size)
      .background(Theme.purple, in: Circle()).accessibilityHidden(true)
  }
}

public struct PersonalReminderRow: View {
  let selected: Bool
  let ledger: Bool
  let english: Bool
  let action: () -> Void

  public init(selected: Bool, english: Bool = false, ledger: Bool = false, action: @escaping () -> Void) {
    self.ledger = ledger
    self.selected = selected
    self.english = english
    self.action = action
  }

  public var body: some View {
    Button(action: action) {
      HStack(spacing: 11) {
        ReminderAvatar(size: 42,symbol: ledger ? "checklist" : "bell.fill")
        VStack(alignment: .leading, spacing: 3) {
          Text(ledger ? (english ? "My ledger" : "事项账本") : (english ? "Personal reminders" : "个人提醒")).font(Theme.font(14, .bold))
          Text(english ? "Only visible to you" : "仅自己可见").font(Theme.font(12.5)).foregroundStyle(Theme.muted)
        }
        Spacer(minLength: 4)
        Image(systemName: "pin.fill").font(.system(size: 9)).foregroundStyle(.gray)
      }.padding(.horizontal, 11).frame(height: 66)
        .background(Color(rgb: selected ? 0xf9dad3 : 0xfdece8), in: RoundedRectangle(cornerRadius: 16))
        .overlay(alignment: .leading) {
          if selected { Capsule().fill(Theme.ink).frame(width: 4).padding(.vertical, 12) }
        }.contentShape(Rectangle())
    }.buttonStyle(.plain).accessibilityAddTraits(selected ? .isSelected : [])
  }
}

private enum Inspection { case knowledge(KnowledgeReference), observation(String) }

public struct PersonalReminderConversation: View {
  @ObservedObject var inbox: CoreInbox
  @Environment(\.accessibilityReduceMotion) private var systemReduced
  @Environment(\.locale) private var locale
  @FocusState private var focus: String?
  @State private var returnFocus: String?
  @State private var inspection: Inspection?
  @State private var recheckOnActivation = false
  private let sourceRow: ((SourceMessage, CGFloat) -> AnyView)?
  private let messageSize: CGFloat
  private let reduceMotion: Bool
  private let english: Bool

  public init(inbox: CoreInbox, messageSize: CGFloat = 15.5, reduceMotion: Bool = false, english: Bool = false,
              sourceRow: ((SourceMessage, CGFloat) -> AnyView)? = nil) {
    self.inbox = inbox
    self.messageSize = messageSize
    self.reduceMotion = reduceMotion
    self.english = english
    self.sourceRow = sourceRow
  }
  private func t(_ zh: String, _ en: String) -> String { english ? en : zh }
  private func time(_ ms: Int64) -> String {
    Date(timeIntervalSince1970: Double(ms) / 1000)
      .formatted(.dateTime.year().month(.abbreviated).day().hour().minute().locale(english ? Locale(identifier: "en") :
        (locale.language.languageCode?.identifier == "zh" ? locale : Locale(identifier: "zh_CN"))))
  }
  private func choice(_ key: String) -> String {
    switch key {
    case "silent": return t("保持静默", "Stay silent")
    case "wait": return t("继续等待", "Wait")
    case "verify": return t("安排核验", "Verify")
    case "digest": return t("纳入摘要", "Include in digest")
    case "remind_owner": return t("提醒我", "Remind me")
    default: return key
    }
  }
  private func close() {
    if let opened = inspection {
      inspection = nil
      switch opened {
      case .knowledge(let item): focus = item.id + "@" + String(item.revision)
      case .observation(let ref): focus = ref
      }
      return
    }
    inbox.closeDetail()
    focus = returnFocus
  }
  private var showsDetail: Bool { inbox.selected != nil || inbox.detailError != nil }
  public var body: some View {
    ZStack {
      reminders.opacity(inbox.sourceAnchor == nil ? 1 : 0)
        .disabled(inbox.sourceAnchor != nil).accessibilityHidden(inbox.sourceAnchor != nil)
      if let anchor = inbox.sourceAnchor {
        SourceConversation(inbox:inbox,english:english,row:sourceRow) {
          Task { await inbox.returnFromSource(); focus=anchor.event }
        }
      }
    }.onDisappear { inbox.closeSource() }
      .onReceive(NotificationCenter.default.publisher(for:NSApplication.didResignActiveNotification)) { _ in
        inbox.closeSource()
        if case .observation = inspection { inspection = nil; inbox.closeDetail(); recheckOnActivation = true }
      }
      .onReceive(NotificationCenter.default.publisher(for:NSApplication.didBecomeActiveNotification)) { _ in
        if recheckOnActivation { recheckOnActivation = false; Task { await inbox.refresh() } }
      }
  }
  private var reminders: some View {
    VStack(spacing: 0) {
      ReaderHeader(title: t("个人提醒", "Personal reminders"), subtitle: t("仅自己可见", "Only visible to you")) {
        Button { Task { await inbox.refresh() } } label: {
          Image(systemName: "arrow.clockwise").font(.system(size: 15, weight: .medium))
            .frame(width: 38, height: 38).background(Color(rgb: 0xf4f4f4), in: Circle())
        }.accessibilityLabel(t("刷新提醒", "Refresh reminders")).help(t("刷新提醒", "Refresh reminders"))
          .disabled(inbox.loading)
      }
      ZStack(alignment: .topTrailing) {
        InboxScroll {
          VStack(alignment: .leading, spacing: 16) {
            if inbox.liveOffline {
              Text(t("实时提醒已断开，正在重连。", "Live reminders disconnected. Reconnecting."))
                .font(Theme.font(13)).foregroundStyle(Theme.muted)
            }
            if let error = inbox.listError { Text(verbatim: error).font(Theme.font(13)).foregroundStyle(Theme.muted) }
            ForEach(inbox.sourceIssues, id: \.self) { issue in
              Text(verbatim: (issue.title?.text(english) ?? issue.source) + " · " + issue.summary(english:english))
                .font(Theme.font(13)).foregroundStyle(Theme.muted).textSelection(.enabled)
            }
            ForEach(inbox.notices) { notice in
              HStack(alignment: .top, spacing: 11) {
                ReminderAvatar(size: 36)
                VStack(alignment: .leading, spacing: 4) {
                  HStack(spacing: 8) {
                    Text("Chief").font(Theme.font(14, .semibold))
                    Text(verbatim: time(notice.deliveredAt)).font(Theme.font(11)).foregroundStyle(Theme.muted)
                  }
                  Text(verbatim: notice.reason).font(Theme.font(messageSize)).textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true).padding(.horizontal, 14).padding(.vertical, 9)
                    .background(Color(rgb: 0xf5f5f7), in: Bubble())
                  Button {
                    returnFocus = notice.id
                    Task { await inbox.select(notice) }
                  } label: {
                    HStack(spacing: 4) {
                      Text(t("查看判断依据", "View reasoning"))
                      Image(systemName: "chevron.right").font(.system(size: 9, weight: .semibold))
                    }.font(Theme.font(12, .semibold)).foregroundStyle(Theme.agent).padding(.vertical, 3)
                  }.focused($focus, equals: notice.id)
                }
              }
            }
            if inbox.loading { ProgressView().controlSize(.small) }
            else if inbox.hasMore {
              Button(t("读取更多提醒", "Load more")) { Task { await inbox.loadMore() } }.font(Theme.font(13, .semibold))
            } else if inbox.notices.isEmpty && inbox.listError == nil && !inbox.liveOffline && inbox.sourceIssues.isEmpty {
              Text(t("暂无个人提醒", "No personal reminders")).font(Theme.font(14)).foregroundStyle(Theme.muted)
            }
          }.padding(.horizontal, 24).padding(.vertical, 16).frame(maxWidth: .infinity, alignment: .topLeading)
        }
        if showsDetail {
          drawer.transition(.move(edge: .trailing).combined(with: .opacity))
        }
      }
    }.buttonStyle(.plain).foregroundStyle(Theme.ink).background(.white)
      .animation(systemReduced || reduceMotion ? nil : .easeOut(duration: 0.22), value: showsDetail)
      .onChange(of: showsDetail) { if $0 { focus = "close-detail" } else { inspection = nil } }
      .onChange(of: inbox.selected?.id) { _ in inspection = nil }
      .task { await inbox.refresh() }
  }

  private var drawer: some View {
    Group {
      if inspection == nil {
        InboxScroll { drawerContent }
      } else {
        ScrollView { drawerContent }
          .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
      }
    }.modifier(ReaderInspectorStyle())
  }
  private var drawerTitle: String {
    switch inspection {
    case .knowledge: return t("知识详情", "Knowledge")
    case .observation: return t("业务查证", "Business evidence")
    case nil: return t("判断依据", "Reasoning")
    }
  }
  private var drawerContent: some View {
      VStack(alignment: .leading, spacing: 14) {
        HStack {
          Text(verbatim: drawerTitle).font(Theme.font(15, .bold))
          Spacer()
          Button(action: close) {
            Image(systemName: inspection == nil ? "xmark" : "chevron.backward").font(.system(size: 13, weight: .semibold))
              .frame(width: 32, height: 32).contentShape(Circle())
          }.accessibilityLabel(inspection == nil ? t("关闭判断依据", "Close reasoning") : t("返回判断依据", "Back to reasoning")).keyboardShortcut(.cancelAction)
            .help(inspection == nil ? t("关闭判断依据", "Close reasoning") : t("返回判断依据", "Back to reasoning"))
            .focused($focus, equals: "close-detail")
        }
        if let error = inbox.detailError {
          Text(verbatim: error).font(Theme.font(13)).foregroundStyle(Theme.muted)
          if let item = inbox.selected {
            Button(t("重新读取详情", "Retry")) { Task { await inbox.select(item) } }.font(Theme.font(13, .semibold))
          }
        } else if inbox.loadingDetail || inbox.loading {
          ProgressView(t("正在核验", "Checking access")).controlSize(.small)
        }
        if case .observation(let ref) = inspection, let decision = inbox.decision, decision.observationRef == ref {
          if !inbox.loading && !inbox.loadingDetail && inbox.detailError == nil {
            ObservationInspector(ref: ref, subject: .decision(decision), api: inbox.api, english: english) {
              inspection = nil
              inbox.closeDetail()
              await inbox.refresh()
            }.id(ref)
          }
        } else if case .knowledge(let item) = inspection, let decision = inbox.decision, decision.knowledgeRefs.contains(item.id + "@" + String(item.revision)) {
          if !inbox.loading && !inbox.loadingDetail && inbox.detailError == nil {
            KnowledgeInspector(item, api: inbox.api, english: english).id(item)
          }
        } else if let decision = inbox.decision {
          Text(verbatim: decision.project).font(Theme.font(17, .semibold))
          Text(verbatim: decision.reason).font(Theme.font(14)).fixedSize(horizontal: false, vertical: true)
          Divider()
          fact(t("决定", "Decision"), choice(decision.choice))
          fact(t("判断时间", "Decision time"), time(decision.asOf))
          fact(t("下次核验", "Next check"), decision.nextCheckAt.map(time) ?? t("未安排", "Unscheduled"))
          Divider()
          references(t("原文与来源", "Original Sources"), decision.evidenceRefs)
          references(t("知识版本", "Knowledge revisions"), decision.knowledgeRefs, openKnowledge: true)
        }
      }.padding(.horizontal, 20).padding(.top, 14).padding(.bottom, 18)
  }
  private func fact(_ label: String, _ value: String) -> some View {
    VStack(alignment: .leading, spacing: 3) {
      Text(verbatim: label).font(Theme.font(12)).foregroundStyle(Theme.muted)
      Text(verbatim: value).font(Theme.font(14)).textSelection(.enabled)
    }
  }
  private func references(_ label: String, _ values: [String], openKnowledge: Bool = false) -> some View {
    VStack(alignment: .leading, spacing: 5) {
      Text(verbatim: label).font(Theme.font(14, .semibold))
      if values.isEmpty { Text(t("暂无引用", "No references")).font(Theme.font(12)).foregroundStyle(Theme.muted) }
      ForEach(Array(values.enumerated()), id: \.offset) { _, value in
        if !openKnowledge, let anchor=inbox.decision?.messageAnchors?.first(where: { $0.citation == value }) {
          Button { Task { await inbox.openSource(anchor) } } label: {
            Label(anchor.evidenceRef == nil ? t("查看会话原文","Open source conversation") : t("查看唤醒回复","View triggering reply"),systemImage:"text.bubble")
              .font(Theme.font(12,.semibold)).foregroundStyle(Theme.agent)
          }.focused($focus,equals:value)
            .accessibilityLabel(anchor.evidenceRef == nil ? t("查看会话原文","Open source conversation") : t("查看唤醒回复","View triggering reply"))
        } else if !openKnowledge, value.hasPrefix("owner-action/") {
          Text(t("本人设置的推迟条件","Your snooze instruction")).font(Theme.font(12)).foregroundStyle(Theme.muted)
        } else if !openKnowledge, value.hasPrefix("reply-check/") {
          Text(t("回复原文当前不可用","Reply currently unavailable")).font(Theme.font(12)).foregroundStyle(Theme.muted)
        } else if !openKnowledge, inbox.decision?.discoveryRef == value {
          Text(t("本人业务待办列表","My pending work")).font(Theme.font(12)).foregroundStyle(Theme.muted)
        } else if !openKnowledge, inbox.decision?.observationRef == value {
          Button { inspection = .observation(value); focus = "close-detail" } label: {
            Label(t("查看业务查证","View business evidence"),systemImage:"doc.text.magnifyingglass")
              .font(Theme.font(12,.semibold)).foregroundStyle(Theme.agent)
          }.focused($focus,equals:value)
        } else if openKnowledge, let ref = KnowledgeReference(value) {
          Button {
            inspection = .knowledge(ref)
            focus = "close-detail"
          } label: {
            HStack(spacing: 4) {
              Text(verbatim: value).fixedSize(horizontal: false, vertical: true)
              Image(systemName: "chevron.right").font(.system(size: 9))
            }.font(Theme.font(12, .semibold)).foregroundStyle(Theme.agent)
          }.focused($focus, equals: value)
        } else {
          Text(verbatim: value).font(Theme.font(12)).foregroundStyle(Theme.muted)
            .fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
        }
      }
    }
  }
}
