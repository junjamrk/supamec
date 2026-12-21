import AppKit
import SwiftUI
import UserNotifications
import SupaMecClient
import SupaMecAPI

extension Gallery {
  func liveCoreRun(_ url: URL, cardSource: Bool) async throws {
    let token = ProcessInfo.processInfo.environment["MEC_FIXTURE_TOKEN"] ?? ""
    let client = try CoreClient(baseURL: url, token: token)
    let reader = CoreInbox(client: client)
    let workspace = CoreHostWorkspace(reader: reader, demo: try DemoData.load())
    defer { workspace.finish() }
    window = makeWindow(inbox: workspace.store, size: NSSize(width: 1280, height: 820))
    window.makeKeyAndOrderFront(nil)
    try await settle()
    let previousChat = workspace.store.selected
    let draft = "验收后继续这条会话。"
    if cardSource {
      guard let field = editor(in: window.contentView!) else { throw CoreError.badResponse }
      window.makeFirstResponder(field)
      field.insertText(draft, replacementRange: NSRange(location: NSNotFound, length: 0))
      window.makeFirstResponder(nil)
      try await settle()
      try capture("card-chat-before")
    }
    click(193, 189)
    try await settle()
    try require(workspace.store.remindersOpen, "原生导航未打开")
    try await press("查看判断依据")
    if cardSource {
      try capture("card-decision")
      if let businessID = ProcessInfo.processInfo.environment["MEC_GALLERY_BUSINESS_ID"] {
        try await press("查看业务查证")
        try require(try clickRenderedLabel(businessID,clickWhenFound:false),"未看到被引用的业务记录")
        try require(try clickRenderedLabel("当时查证时间",clickWhenFound:false),"缺少历史查证时间")
        try capture("business-evidence")
        window.setContentSize(NSSize(width: 960,height: 600))
        try await settle()
        try require(try clickRenderedLabel(businessID,clickWhenFound:false),"紧凑窗口未显示业务编号")
        try capture("business-evidence-compact")
        window.setContentSize(NSSize(width: 1280,height: 820))
        try await settle()
        if ProcessInfo.processInfo.environment["MEC_GALLERY_REVOKE"] == "1" { click(1244,118) } else { escape() }
        try await settle()
        try require(try clickRenderedLabel("下次核验",clickWhenFound:false),"未回到原决定")
      }
      try await press("查看会话原文")
      try require(try clickRenderedLabel("发布 A 工作群",clickWhenFound:false),"未显示来源会话")
      try require(try clickRenderedLabel("已完成",clickWhenFound:false),"原卡片未滚入可见区域")
      try capture("card-original-message")
      try await press("返回判断依据")
      try await press("灰度观察期@1")
      try capture("card-knowledge")
      try await press("查看文档原文")
      try require(try clickRenderedLabel("第5行",clickWhenFound:false),"文档来源行号未显示")
      try require(try clickRenderedLabel("观察期48小时",clickWhenFound:false),"文档摘录未显示")
      try capture("card-document")
      escape()
      try await settle()
      escape()
      try await settle()
      click(185, 324)
      try await settle()
      try require(!workspace.store.remindersOpen && workspace.store.selected == previousChat &&
        editor(in: window.contentView!)?.string == draft, "原会话或草稿未恢复")
      try capture("card-chat-returned")
      for area in [CGRect(x: 0, y: 36, width: 84, height: 784), CGRect(x: 364, y: 0, width: 916, height: 650)] {
        let before = try region("card-chat-before", area)
        try require(before == region("card-chat-returned", area), "普通会话固定区域出现像素差异")
      }
      if ProcessInfo.processInfo.environment["MEC_GALLERY_REVOKE"] == "1" {
        click(193,189)
        try await settle()
        try await press("查看判断依据")
        try await press("查看业务查证")
        try require(try clickRenderedLabel("DEP_042",clickWhenFound:false),"撤权前查证未打开")
        print("REVOKE_SYNTHETIC_BUSINESS_GRANT")
        fflush(stdout)
        for _ in 0..<45 {
          if try clickRenderedLabel("暂无个人提醒",clickWhenFound:false) { break }
          try await Task.sleep(nanoseconds:500_000_000)
        }
        try require(try clickRenderedLabel("暂无个人提醒",clickWhenFound:false),"撤权后仍有可见提醒")
        try require(try !clickRenderedLabel("DEP_042",clickWhenFound:false),"撤权后仍展示业务字段")
        try capture("business-revoked")
      }
      print("PASS · connector-created reminder, live Core decision, cited knowledge, original chat and draft")
      return
    }
    try await press("发布 A/灰度约定@1")
    try await press("更正这条知识")
    guard let field = window.firstResponder as? NSTextView, field.string == "48" else {
      try capture("failed-field")
      throw NSError(domain:"SupaMecGallery",code:4,userInfo:[NSLocalizedDescriptionKey:"未获得 48 小时输入框"])
    }
    field.selectAll(nil)
    field.insertText("72",replacementRange:field.selectedRange())
    try await press("核对修改")
    try capture("correction-review")
    try await press("确认更正")
    try await press("查看当前版本")
    try capture("corrected")
    try await press("查看上一版 · v1")
    try capture("cited-original")
    print("PASS · original SupaMec controls opened a cited revision, reviewed 48 → 72 hours, confirmed, and reopened history")
  }
  func feedWhileTyping(_ url: URL) async throws {
    let client=try CoreClient(baseURL:url,token:ProcessInfo.processInfo.environment["MEC_FIXTURE_TOKEN"] ?? "")
    let reader=CoreInbox(client:client)
    let workspace=CoreHostWorkspace(reader:reader,demo:try DemoData.load())
    defer { workspace.finish() }
    let store=workspace.store
    window=makeWindow(inbox:store,size:NSSize(width:1280,height:820))
    window.makeKeyAndOrderFront(nil)
    var delivered=0
    workspace.startReceipts { _ in delivered += 1 }
    try await settle()
    let original=store.selected, draft="我还在写这条消息。"
    guard let field=editor(in:window.contentView!) else { throw CoreError.badResponse }
    window.makeFirstResponder(field)
    field.insertText(draft,replacementRange:NSRange(location:NSNotFound,length:0))
    click(193,189)
    for _ in 0..<20 {
      try await settle()
      if try clickRenderedLabel("本地消息待服务端核对",clickWhenFound:false) { break }
    }
    try require(try clickRenderedLabel("本地消息待服务端核对",clickWhenFound:false),"未在个人提醒确认原始缺口")
    click(185,324)
    try await settle()
    guard let edit=editor(in:window.contentView!) else { throw CoreError.badResponse }
    try require(store.selected==original && edit.string==draft,"回原会话时丢失草稿")
    window.makeFirstResponder(edit)
    let selection=NSRange(location:2,length:2)
    edit.setSelectedRange(selection)
    try await settle()
    try capture("feed-typing-before")
    var changes=0
    let subscription=reader.objectWillChange.sink { changes += 1 }
    defer { subscription.cancel() }
    try Data().write(to:path.appendingPathComponent("gap-visible"))
    for _ in 0..<100 {
      if changes>0 && FileManager.default.fileExists(atPath:path.appendingPathComponent("repaired").path) { break }
      try await Task.sleep(nanoseconds:100_000_000)
    }
    try require(changes>0 && FileManager.default.fileExists(atPath:path.appendingPathComponent("repaired").path),
                "未观察到后台修复后客户端刷新")
    try await settle()
    try require(store.selected==original && !store.remindersOpen && window.firstResponder===edit &&
      edit.string==draft && edit.selectedRange()==selection && delivered==0,"来源状态影响了聊天输入或发出了通知")
    try capture("feed-typing-after")
    let full=CGRect(x:0,y:0,width:1280,height:820)
    let unchanged=try region("feed-typing-before",full)==region("feed-typing-after",full)
    try require(unchanged,"来源状态变化时普通聊天的画面发生变化")
    click(193,189)
    for _ in 0..<20 {
      try await settle()
      if try clickRenderedLabel("暂无个人提醒",clickWhenFound:false) { break }
    }
    try require(try clickRenderedLabel("暂无个人提醒",clickWhenFound:false),"打开个人提醒后未反映修复状态")
    let result:[String:Any]=["sourceRepairObserved":true,"fullWindowUnchanged":unchanged,"draftAndSelectionPreserved":true,
                             "firstResponderPreserved":true,"systemNotifications":delivered]
    try JSONSerialization.data(withJSONObject:result).write(to:path.appendingPathComponent("feed-typing.json"))
  }

  func receiptRun(_ url: URL, resume: Bool) async throws {
    let env = ProcessInfo.processInfo.environment
    guard let profile = env["MEC_RECEIPT_PROFILE"], UUID(uuidString: profile) != nil else { throw CoreError.badResponse }
    let domain = DesktopMigration.workspaceDomain(for: profile)
    let defaults = UserDefaults(suiteName: domain)!
    let reader = CoreInbox(client:try CoreClient(baseURL:url, token:env["MEC_FIXTURE_TOKEN"] ?? ""))
    let workspace = CoreHostWorkspace(reader:reader,demo:try DemoData.load(),profile:profile)
    defer {
      workspace.finish()
      if resume { defaults.removePersistentDomain(forName:domain) }
      defaults.synchronize()
    }
    let store = workspace.store
    window = makeWindow(inbox:store,size:NSSize(width:1280,height:820))
    window.makeKeyAndOrderFront(nil)
    try await settle()
    let initialCursor = defaults.string(forKey: "v2.lastReceipt")
    let draft = "An unfinished message."
    click(482, 781)
    try await settle()
    guard let field = window.firstResponder as? NSTextView else { throw CoreError.badResponse }
    field.insertText(draft, replacementRange: NSRange(location: NSNotFound, length: 0))
    let original = reader.superAgent.navigation.selection
    var received: [UNNotificationRequest] = []
    workspace.startReceipts { received.append($0) }
    func until(_ test: () -> Bool) async throws {
      for _ in 0..<160 {
        if test() { return }
        try await Task.sleep(nanoseconds:100_000_000)
      }
      throw NSError(domain:"ReceiptGallery",code:1,userInfo:[NSLocalizedDescriptionKey:"等待 Core 或原生回执超时"])
    }
    if !resume {
      try await until { defaults.string(forKey:"v2.lastReceipt") != nil }
      try capture("typing-before")
      try Data().write(to:path.appendingPathComponent("listening"))
    }
    try await until {
      let cursor = defaults.string(forKey: "v2.lastReceipt")
      return cursor?.hasPrefix("notice/") == true && cursor != initialCursor
    }
    guard let cursor = defaults.string(forKey: "v2.lastReceipt") else { throw CoreError.badResponse }
    try require(received.isEmpty && original == reader.superAgent.navigation.selection &&
      window.firstResponder === field && field.string == draft, "普通回执触发了横幅或打断了编辑")
    try capture(resume ? "typing-after-relaunch" : "typing-after")
    if resume {
      reader.stopLive()
      workspace.startReceipts { received.append($0) }
      await reader.refresh()
      try Data().write(to: path.appendingPathComponent("before-revocation"))
      try await until { FileManager.default.fileExists(atPath: self.path.appendingPathComponent("revoked").path) }
      await reader.refresh()
    } else {
      try Data().write(to: path.appendingPathComponent("ready-for-core-restart"))
      try await until { reader.liveOffline }
      try Data().write(to: path.appendingPathComponent("core-disconnected"))
      try await until { !reader.liveOffline }
    }
    try require(received.isEmpty && window.firstResponder === field && field.string == draft,
                "恢复连接打断了编辑或重复通知")
    try JSONSerialization.data(withJSONObject: ["id": cursor, "count": received.count, "draftPreserved": true,
      "resume": resume]).write(to: path.appendingPathComponent(resume ? "resumed.json" : "active.json"))
  }

  func accountChatRun(_ url: URL, showSyntheticWindow: Bool) async throws {
    let client = try CoreClient(baseURL: url, token: ProcessInfo.processInfo.environment["MEC_FIXTURE_TOKEN"] ?? "")
    let navigation = SessionNavigation()
    await navigation.reload(client)
    let channels = navigation.rows.filter { $0.kind == .group || $0.kind == .person }
    guard let row = channels.first else { throw CoreError.forbidden }
    let detail = try await client.send(CoreAPI.getSession(sessionId: row.id))
    guard detail.session.owner == row.owner, detail.session.id == row.id,
          !detail.messages.isEmpty else { throw CoreError.identityChanged }
    // A read-only smoke check never opens a window or logs channel contents.
    if !showSyntheticWindow {
      print("PASS · owner session and authorized conversation history")
      return
    }
    guard url.host == "127.0.0.1", row.owner == "session-demo-owner" else { throw CoreError.forbidden }
    let reader = CoreInbox(client: client)
    let workspace = CoreHostWorkspace(reader: reader, demo: DemoData(chats: [], messages: [], identities: [Identity(label: "Me", icon: "me")]))
    defer { workspace.finish() }
    let state = reader.superAgent.navigation
    await state.reload(client)
    state.open(row.id)
    window = makeWindow(inbox: workspace.store, size: NSSize(width: 1280, height: 820))
    window.makeKeyAndOrderFront(nil)
    try await settle()
    try require(state.current?.id == row.id, "原生会话没有打开")
    try capture("account-chat")
    if let other = channels.first(where: { $0.id != row.id }) {
      state.open(other.id)
      try await settle()
      try require(state.current?.id == other.id, "没有切换到另一个会话")
      state.open(row.id)
    }
    window.setContentSize(NSSize(width: 960, height: 600))
    try await settle()
    try capture("account-chat-compact")
    state.clear()
    try require(state.current == nil && state.rows.isEmpty, "账号更换后仍能看到旧会话")
    print("PASS · two session sizes, history and identity isolation")
  }

  func verifyLedgerReturnsToChat(_ url:URL) async throws {
    let client=try CoreClient(baseURL:url,token:ProcessInfo.processInfo.environment["MEC_FIXTURE_TOKEN"] ?? "")
    let workspace=CoreHostWorkspace(reader:CoreInbox(client:client),demo:try DemoData.load())
    defer { workspace.finish() }
    window.orderOut(nil)
    window=makeWindow(inbox:workspace.store,size:NSSize(width:1280,height:820))
    window.makeKeyAndOrderFront(nil)
    try await settle()
    let previous=workspace.store.selected, draft="回到账本原来的草稿。"
    guard let field=editor(in:window.contentView!) else { throw CoreError.badResponse }
    window.makeFirstResponder(field)
    field.insertText(draft,replacementRange:NSRange(location:NSNotFound,length:0))
    window.makeFirstResponder(nil)
    try await settle();try capture("ledger-chat-before")
    try await press("事项账本")
    try await press("demo/work!17 · 我在等评审")
    escape();try await settle();click(185,324);try await settle()
    try require(!workspace.store.remindersOpen && workspace.store.selected==previous &&
      editor(in:window.contentView!)===field && field.string==draft,"切回聊天后编辑器或草稿发生变化")
    try capture("ledger-chat-returned")
    for area in [CGRect(x:0,y:36,width:84,height:784),CGRect(x:364,y:0,width:916,height:650)] {
      try require(try region("ledger-chat-before",area)==region("ledger-chat-returned",area),"往返账本后普通聊天像素发生变化")
    }
  }
}
