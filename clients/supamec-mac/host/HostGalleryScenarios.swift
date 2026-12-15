import AppKit
import SwiftUI
import UserNotifications
import SupaMecClient

extension Gallery {
  func liveCoreRun(_ url: URL, cardSource: Bool) async throws {
    let token = ProcessInfo.processInfo.environment["MEC_FIXTURE_TOKEN"] ?? ""
    let client = try CoreReadClient(baseURL: url, token: token)
    let reader = CoreInbox(client: client)
    let workspace = CoreHostWorkspace(reader: reader, demo: try DemoData.load())
    defer { workspace.finish() }
    window = makeWindow(inbox: workspace.store, size: NSSize(width: 1280, height: 820)) { throw CoreHostWorkspace.connectionError }
    window.makeKeyAndOrderFront(nil)
    try await settle()
    let previousChat = workspace.store.selected
    let draft = "验收后继续这条会话。"
    if cardSource {
      guard let field = editor(in: window.contentView!) else { throw CoreHostWorkspace.connectionError }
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
    let client=try CoreReadClient(baseURL:url,token:ProcessInfo.processInfo.environment["MEC_FIXTURE_TOKEN"] ?? "")
    let reader=CoreInbox(client:client)
    let workspace=CoreHostWorkspace(reader:reader,demo:try DemoData.load())
    defer { workspace.finish() }
    let store=workspace.store
    window=makeWindow(inbox:store,size:NSSize(width:1280,height:820)) { throw CoreHostWorkspace.connectionError }
    window.makeKeyAndOrderFront(nil)
    var delivered=0
    workspace.startReceipts { _ in delivered += 1 }
    try await settle()
    let original=store.selected, draft="我还在写这条消息。"
    guard let field=editor(in:window.contentView!) else { throw CoreHostWorkspace.connectionError }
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
    guard let edit=editor(in:window.contentView!) else { throw CoreHostWorkspace.connectionError }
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
    guard let profile = env["MEC_RECEIPT_PROFILE"], UUID(uuidString: profile) != nil else { throw CoreHostWorkspace.connectionError }
    let domain = "com.supamec.mac.workspace." + profile
    let defaults = UserDefaults(suiteName: domain)!
    let reader = CoreInbox(client:try CoreReadClient(baseURL:url, token:env["MEC_FIXTURE_TOKEN"] ?? ""))
    let workspace = CoreHostWorkspace(reader:reader,demo:try DemoData.load(),profile:profile)
    defer {
      workspace.finish()
      if resume { defaults.removePersistentDomain(forName:domain) }
      defaults.synchronize()
    }
    let store = workspace.store
    window = makeWindow(inbox:store,size:NSSize(width:1280,height:820)) { throw CoreHostWorkspace.connectionError }
    window.makeKeyAndOrderFront(nil)
    try await settle()
    let original = store.selected, draft = "这条还在写的消息留在原会话。"
    guard let field = editor(in: window.contentView!) else { throw CoreHostWorkspace.connectionError }
    window.makeFirstResponder(field)
    if resume {
      try require(field.string == draft,"冷启动未还原之前的原会话草稿")
    } else {
      field.insertText(draft,replacementRange:NSRange(location:NSNotFound,length:0))
    }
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
    try await until { !received.isEmpty }
    let request = received[0], info = request.content.userInfo
    try require(received.count == 1 && store.selected == original && !store.remindersOpen &&
      window.firstResponder === field && field.string == draft,"被动通知改变了输入焦点、会话或草稿")
    try require(Set(info.keys.compactMap { $0 as? String }) == ["receipt","workspace","decision"] &&
      request.content.title == "SupaMec" && !request.content.body.contains(draft),"系统通知携带了私有正文")
    try capture(resume ? "typing-after-relaunch" : "typing-after")
    var wrong = info
    wrong["workspace"] = "different-workspace"
    try require(await workspace.openReceipt(wrong) == false && !store.remindersOpen,"跨工作区通知跳转了")
    if resume {
      reader.stopLive()
      workspace.startReceipts { received.append($0) }
      await reader.refresh()
      try require(received.count == 1,"重连重复通知")
      try Data().write(to:path.appendingPathComponent("before-revocation"))
      try await until { FileManager.default.fileExists(atPath:path.appendingPathComponent("revoked").path) }
      try require(await workspace.openReceipt(info) == false && !store.remindersOpen && field.string == draft,
                  "失去权限的通知改变了会话")
    } else {
      try require(await workspace.openReceipt(info) && store.remindersOpen,"点击未打开同一提醒")
      try await settle()
      try require(try clickRenderedLabel("判断时间",clickWhenFound:false),"点击后未展示原生判断详情")
      try capture("opened-from-notification")
      escape()
      try await settle()
      try require(try !clickRenderedLabel("判断时间",clickWhenFound:false),"Esc 未关闭通知判断详情")
      guard let room = store.room, room.id == original else { throw CoreHostWorkspace.connectionError }
      // The sidebar truncates the title and shifts as session rows are added.
      try await press(String(room.title.prefix(9)))
      try require(!store.remindersOpen && store.selected == original && editor(in:window.contentView!) === field &&
        field.string == draft,"返回原会话时丢失了编辑器或草稿")
      window.makeFirstResponder(field)
      try Data().write(to:path.appendingPathComponent("ready-for-core-restart"))
      try await until { reader.liveOffline }
      try Data().write(to:path.appendingPathComponent("core-disconnected"))
      try await until { !reader.liveOffline }
      try require(received.count == 1 && window.firstResponder === field && field.string == draft,
                  "Core 重启后重复提醒或丢失原编辑状态")
    }
    try JSONSerialization.data(withJSONObject:["id":request.identifier,"decision":info["decision"]!,
      "count":received.count,"draftPreserved":true,"resume":resume]).write(to:path.appendingPathComponent(resume ? "resumed.json" : "active.json"))
  }

  func accountChatRun(_ url:URL,showSyntheticWindow:Bool) async throws {
    let workspace=try CoreHostWorkspace(url:url,token:ProcessInfo.processInfo.environment["MEC_FIXTURE_TOKEN"] ?? "",temporary:true)
    defer { workspace.finish() }
    let store=workspace.store
    guard let feed=store.accountFeed else { throw CoreHostWorkspace.connectionError }
    func until(_ test:()->Bool) async throws {
      for _ in 0..<200 {
        if test() { return }
        try await Task.sleep(nanoseconds:100_000_000)
      }
      throw NSError(domain:"AccountGallery",code:1,userInfo:[NSLocalizedDescriptionKey:"等待账号会话超时"])
    }
    if showSyntheticWindow {
      window=makeWindow(inbox:store,size:NSSize(width:1280,height:820)) { throw CoreHostWorkspace.connectionError }
      window.makeKeyAndOrderFront(nil)
    }
    workspace.startAccountChats()
    try await until { !store.accountTimeline.isEmpty || feed.directoryError != nil || feed.historyError != nil }
    guard let first=store.room,let original=store.selectedAccountRoom, !store.accountTimeline.isEmpty else {
      throw NSError(domain:"AccountGallery",code:2,userInfo:[NSLocalizedDescriptionKey:"未取得经账号校验的会话和消息"])
    }
    // The account smoke never opens a window or emits IDs, text, titles, screenshots or drafts.
    if !showSyntheticWindow { print("PASS · pinned account, native room and nonempty authorized history"); return }
    try require(first.title=="项目交接群" && store.timeline.contains(where:{$0.text=="这条消息刚到。"}),"原生会话没有显示最近的消息")
    try await settle()
    try await press("加载较早的消息")
    try await until { store.timeline.first?.text=="最早的交接记录。" }
    try require(store.timeline.map(\.id)==["om_early","om_mid","om_latest"],"翻历史顺序错误或重复")
    guard let field=editor(in:window.contentView!) else { throw CoreHostWorkspace.connectionError }
    window.makeFirstResponder(field)
    let draft="这条草稿留在项目交接群。"
    field.insertText(draft,replacementRange:NSRange(location:NSNotFound,length:0))
    let send=NSEvent.keyEvent(with:.keyDown,location:.zero,modifierFlags:.command,timestamp:ProcessInfo.processInfo.systemUptime,
      windowNumber:window.windowNumber,context:nil,characters:"\r",charactersIgnoringModifiers:"\r",isARepeat:false,keyCode:36)!
    window.sendEvent(send)
    try await settle()
    try require(field.string==draft && store.timeline.count==3 && store.local.added[first.id,default:[]].isEmpty,
                "只读会话的发送快捷键清空草稿或产生了假回显")
    try capture("account-chat")
    try await press("更多飞书会话")
    try await press("设计协调")
    try await until { store.selectedAccountRoom=="oc_pair" && store.timeline.contains(where:{$0.text=="在这里确认。"}) }
    try require(editor(in:window.contentView!)?.string.isEmpty==true,"不同会话共用了草稿")
    try await press("项目交接群")
    try await until { store.selectedAccountRoom==original && !store.timeline.isEmpty }
    try require(editor(in:window.contentView!)?.string==draft,"切回原会话未恢复草稿")
    window.setContentSize(NSSize(width:960,height:600))
    try await settle()
    try capture("account-chat-compact")
    try Data().write(to:path.appendingPathComponent("before-revoke"))
    try await until { FileManager.default.fileExists(atPath:path.appendingPathComponent("revoked").path) }
    await store.readSelectedAccountRoom()
    try require(store.room==nil && store.accountTimeline.isEmpty && feed.directoryError != nil,"账号更换后仍能看到旧会话")
    try await settle()
    try capture("account-changed")
    print("PASS · native list, paging, original editor, no false send, scoped drafts and revocation")
  }

  func verifyLedgerReturnsToChat(_ url:URL) async throws {
    let client=try CoreReadClient(baseURL:url,token:ProcessInfo.processInfo.environment["MEC_FIXTURE_TOKEN"] ?? "")
    let workspace=CoreHostWorkspace(reader:CoreInbox(client:client),demo:try DemoData.load())
    defer { workspace.finish() }
    window.orderOut(nil)
    window=makeWindow(inbox:workspace.store,size:NSSize(width:1280,height:820)) { throw CoreHostWorkspace.connectionError }
    window.makeKeyAndOrderFront(nil)
    try await settle()
    let previous=workspace.store.selected, draft="回到账本原来的草稿。"
    guard let field=editor(in:window.contentView!) else { throw CoreHostWorkspace.connectionError }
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
