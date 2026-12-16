import AppKit
import SwiftUI
import Vision
import UserNotifications
import SupaMecClient

private final class GalleryResponse: URLProtocol, @unchecked Sendable {
  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func stopLoading() {}
  private static let lock = NSLock()
  private static var reads = 0
  static var detailReads: Int { lock.withLock { reads } }
  override func startLoading() {
    let url = request.url!
    let common: [String: Any] = ["owner": "fixture-owner", "watchId": "watch/release-A",
      "reason": "发布 A 的灰度已满 72 小时，审批仍待处理。", "evidenceRefs": ["发布 A · 审批记录 @2"],
      "knowledgeRefs": ["发布 A · 观察期约定 @3"]]
    var body: [String: Any]
    if url.path == "/api/notifications" {
      var notice = common
      notice["id"] = "personal-1"
      notice["decisionId"] = 71
      notice["deliveredAt"] = 1_790_000_000_000 as Int64
      body = ["items": [notice], "hasMore": false]
    } else if url.path == "/api/decisions/71" && request.httpMethod == "GET" {
      Self.lock.withLock { Self.reads += 1 }
      body = common
      body["id"] = 71
      body["project"] = "发布 A"
      body["asOf"] = 1_790_000_000_000 as Int64
      body["choice"] = "remind_owner"
      body["nextCheckAt"] = 1_790_003_600_000 as Int64
    } else {
      client?.urlProtocol(self, didFailWithError: URLError(.unsupportedURL))
      return
    }
    let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
    client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: try! JSONSerialization.data(withJSONObject: body))
    client?.urlProtocolDidFinishLoading(self)
  }
}

@MainActor private final class Gallery: NSObject, NSApplicationDelegate {
  private let path = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
  private var window: NSWindow!
  private func require(_ condition: Bool, _ note: String) throws {
    guard condition else { throw NSError(domain: "SupaMecGallery", code: 1,
      userInfo: [NSLocalizedDescriptionKey: note]) }
  }
  private func settle() async throws { try await Task.sleep(nanoseconds: 300_000_000) }
  private func capture(_ name: String) throws {
    let view = window.contentView!.superview!
    view.layoutSubtreeIfNeeded()
    view.displayIfNeeded()
    let bitmap = view.bitmapImageRepForCachingDisplay(in: view.bounds)!
    view.cacheDisplay(in: view.bounds, to: bitmap)
    try bitmap.representation(using: .png, properties: [:])!.write(to: path.appendingPathComponent(name + ".png"))
  }
  private func region(_ name: String, _ points: CGRect) throws -> Data {
    let data = try Data(contentsOf: path.appendingPathComponent(name + ".png"))
    guard let source = NSBitmapImageRep(data: data)?.cgImage else { throw CoreHostWorkspace.connectionError }
    let scale = CGFloat(source.width) / 1280
    guard let crop = source.cropping(to: points.applying(CGAffineTransform(scaleX: scale, y: scale))) else {
      throw CoreHostWorkspace.connectionError
    }
    return NSBitmapImageRep(cgImage: crop).representation(using: .png, properties: [:])!
  }
  private func click(_ x: CGFloat, _ top: CGFloat) {
    let p = NSPoint(x: x, y: window.frame.height - top)
    for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
      if let event = NSEvent.mouseEvent(with: type, location: p, modifierFlags: [],
        timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil,
        eventNumber: 1, clickCount: 1, pressure: 1) { window.sendEvent(event) }
    }
  }
  private func escape() {
    let event = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [],
      timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil,
      characters: "\u{1b}", charactersIgnoringModifiers: "\u{1b}", isARepeat: false, keyCode: 53)!
    window.sendEvent(event)
  }
  private func editor(in v: NSView) -> NSTextView? {
    if let e = v as? DraftField.Editor { return e }
    return v.subviews.lazy.compactMap { self.editor(in: $0) }.first
  }
  // Some SwiftUI virtual controls are only exposed to an external accessibility client.
  // Locate their rendered labels in our own test window and send a normal AppKit click.
  private func clickRenderedLabel(_ label: String, clickWhenFound: Bool = true, occurrence: Int? = nil) throws -> Bool {
    guard let view = window.contentView?.superview, let pixels = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { return false }
    view.layoutSubtreeIfNeeded()
    view.cacheDisplay(in: view.bounds, to: pixels)
    guard let bitmap = pixels.cgImage else { return false }
    let scan = VNRecognizeTextRequest()
    scan.recognitionLanguages = ["zh-Hans", "en-US"]
    scan.recognitionLevel = .accurate
    scan.usesLanguageCorrection = false
    try VNImageRequestHandler(cgImage: bitmap).perform([scan])
    let key = label.filter { $0.isLetter || $0.isNumber }.lowercased()
    var seen=0
    let raw=scan.results ?? []
    let results=occurrence==nil ? raw : raw.sorted { $0.boundingBox.midY > $1.boundingBox.midY }
    for item in results {
      for candidate in item.topCandidates(3) {
        let text = candidate.string
        let letters = text.indices.filter { text[$0].isLetter || text[$0].isNumber }
        let normalized = String(letters.map { text[$0] }).lowercased()
        guard let range = normalized.range(of: key) else { continue }
        if seen<(occurrence ?? 0) { seen+=1; break }
        if !clickWhenFound { return true }
        let start = normalized.distance(from: normalized.startIndex, to: range.lowerBound)
        let end = normalized.distance(from: normalized.startIndex, to: range.upperBound)
        guard start < end, end <= letters.count else { continue }
        let original = letters[start]..<text.index(after: letters[end-1])
        let bounds = (try? candidate.boundingBox(for: original))?.boundingBox ?? item.boundingBox
        click(bounds.midX * view.bounds.width, (1 - bounds.midY) * view.bounds.height)
        return true
      }
    }
    return false
  }
  private func press(_ label: String) async throws {
    for attempt in 0..<10 {
      var visited = Set<ObjectIdentifier>()
      func find(_ node: NSAccessibilityProtocol) -> NSAccessibilityProtocol? {
        guard visited.insert(ObjectIdentifier(node)).inserted else { return nil }
        if [NSAccessibility.Role.button,.checkBox].contains(node.accessibilityRole()) && (node.accessibilityLabel() == label || node.accessibilityTitle() == label) {
          return node
        }
        for child in node.accessibilityChildren() ?? [] {
          if let item = child as? NSAccessibilityProtocol, let match = find(item) { return match }
        }
        return nil
      }
      if let item = find(window), item.accessibilityPerformPress() { try await settle(); return }
      if [2,6,9].contains(attempt), try clickRenderedLabel(label) { try await settle(); return }
      try await Task.sleep(nanoseconds: 100_000_000)
    }
    try capture("failed-control")
    throw NSError(domain:"SupaMecGallery",code:3,userInfo:[NSLocalizedDescriptionKey:"找不到按钮 " + label])
  }

  private func liveCoreRun(_ url: URL, cardSource: Bool) async throws {
    let token = ProcessInfo.processInfo.environment["SUPAMEC_FIXTURE_TOKEN"] ?? ""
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
      if let businessID = ProcessInfo.processInfo.environment["SUPAMEC_GALLERY_BUSINESS_ID"] {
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
        if ProcessInfo.processInfo.environment["SUPAMEC_GALLERY_REVOKE"] == "1" { click(1244,118) } else { escape() }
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
      if ProcessInfo.processInfo.environment["SUPAMEC_GALLERY_REVOKE"] == "1" {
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
  private func feedWhileTyping(_ url: URL) async throws {
    let client=try CoreReadClient(baseURL:url,token:ProcessInfo.processInfo.environment["SUPAMEC_FIXTURE_TOKEN"] ?? "")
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

  private func receiptRun(_ url: URL, resume: Bool) async throws {
    let env = ProcessInfo.processInfo.environment
    guard let profile = env["SUPAMEC_RECEIPT_PROFILE"], UUID(uuidString: profile) != nil else { throw CoreHostWorkspace.connectionError }
    let domain = "local.supamec.core.workspace." + profile
    let defaults = UserDefaults(suiteName: domain)!
    let reader = CoreInbox(client:try CoreReadClient(baseURL:url, token:env["SUPAMEC_FIXTURE_TOKEN"] ?? ""))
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
      click(185,324)
      try await settle()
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

  private func accountChatRun(_ url:URL,showSyntheticWindow:Bool) async throws {
    let workspace=try CoreHostWorkspace(url:url,token:ProcessInfo.processInfo.environment["SUPAMEC_FIXTURE_TOKEN"] ?? "",temporary:true)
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

  private func verifyLedgerReturnsToChat(_ url:URL) async throws {
    let client=try CoreReadClient(baseURL:url,token:ProcessInfo.processInfo.environment["SUPAMEC_FIXTURE_TOKEN"] ?? "")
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

  private func run() async throws {
    Theme.registerFont()
    UserDefaults.standard.setVolatileDomain(["desktop.language": "zh", "desktop.reduceMotion": true,
      "desktop.fontSize": 15.5], forName: UserDefaults.argumentDomain)
    if CommandLine.arguments.count == 4, let url = URL(string: CommandLine.arguments[3]) {
      if ["--account-chats","--account-contract"].contains(CommandLine.arguments[2]) {
        try await accountChatRun(url,showSyntheticWindow:CommandLine.arguments[2]=="--account-chats")
        return
      }
      if CommandLine.arguments[2]=="--feed-typing" { try await feedWhileTyping(url); return }
      if ["--live-inbox","--resume-inbox"].contains(CommandLine.arguments[2]) {
        try await receiptRun(url,resume:CommandLine.arguments[2] == "--resume-inbox")
        return
      }
      if ["--briefing","--approval-source","--mr-source","--approval-permissions","--feed-coverage","--feed-unverified","--feed-card","--argus-card","--ledger","--approval-ledger","--snooze","--reply-wait","--reply-arrived","--reply-source","--chat-snooze","--chat-reply-wait","--chat-reply-source","--chat-cross-room","--chat-reminder","--chat-request","--chat-promise","--chat-done","--rules"].contains(CommandLine.arguments[2]) {
        let workspace = try CoreHostWorkspace(url:url,token:ProcessInfo.processInfo.environment["SUPAMEC_FIXTURE_TOKEN"] ?? "",temporary:true)
        defer { workspace.finish() }
        window = makeWindow(inbox:workspace.store,size:NSSize(width:1280,height:820)) { throw CoreHostWorkspace.connectionError }
        window.makeKeyAndOrderFront(nil)
        try await settle()
        try require(workspace.store.remindersOpen && workspace.store.selected == nil,"未从正式空工作区进入个人提醒")
        if CommandLine.arguments[2]=="--briefing" {
          try await press("事项账本"); try await press("简报")
          try require(try clickRenderedLabel("本人关注",clickWhenFound:false),"缺少本期关注")
          try capture("briefing-list")
          try await press("约定的")
          try require(try clickRenderedLabel("判断依据",clickWhenFound:false),"未打开简报判断")
          window.setContentSize(NSSize(width:960,height:600));try await settle()
          try capture("briefing-reason-compact")
          try await press("查看当时查证")
          try require(try clickRenderedLabel("合并请求编号",clickWhenFound:false),"未打开当时的业务字段")
          escape();try await settle()
          try await press("合并请求评审时限")
          try require(try clickRenderedLabel("知识详情",clickWhenFound:false),"未打开该判断采用的约定版本")
          escape();try await settle()
          escape();try await settle()
          try require(try !clickRenderedLabel("判断依据",clickWhenFound:false),"Esc 未关闭原生右栏")
          try await press("账本")
          try require(workspace.store.ledgerOpen,"未返回事项账本")
          return
        }
        if CommandLine.arguments[2]=="--rules" {
          func shown(_ label:String) async throws -> Bool {
            for _ in 0..<20 { if try clickRenderedLabel(label,clickWhenFound:false) { return true }; try await Task.sleep(nanoseconds:150_000_000) }
            return false
          }
          try await press("事项账本"); try await press("核对周报")
          try require(try await shown("状态历史"),"缺少原有事项详情")
          try await press("以后这类不用管…")
          try require(try await shown("新建规则"),"未在原右栏打开规则草稿")
          try require(try await shown("按最近 7 天"),"干跑结果未显示")
          try capture("rule-draft")
          try await press("对方是「小林」")
          try require(try await shown("请逐条确认"),"缩小条件后未重新干跑")
          // The confirm checkbox shows only the item title: the third 核对周报 from the top, after the ledger row and the title condition.
          try require(try clickRenderedLabel("核对周报",occurrence:2),"缺少逐条确认的事项");try await settle()
          try capture("rule-confirm")
          try await press("启用规则")
          try require(try await shown("已启用规则"),"启用后未返回账本")
          try require(try await shown("我的规则"),"账本缺少规则分组")
          try require(try !clickRenderedLabel("状态历史",clickWhenFound:false),"启用后详情未收起")
          try capture("rule-enabled")
          try require(try clickRenderedLabel("已忽略 1 项"),"无法打开规则")
          try require(try await shown("规则详情"),"未在原右栏打开规则详情")
          try require(try !clickRenderedLabel("已启用规则",clickWhenFound:false),"打开规则后启用提示未收起")
          try require(try await shown("启用时确认忽略"),"规则详情缺少被忽略的事项")
          try capture("rule-detail")
          window.setContentSize(NSSize(width:960,height:600));try await settle()
          try capture("rule-detail-compact")
          try await press("停用规则")
          try require(try await shown("已停用"),"停用后状态未更新")
          try capture("rule-disabled")
          escape();try await settle()
          try require(try !clickRenderedLabel("规则详情",clickWhenFound:false),"Esc 未关闭规则详情")
          return
        }
        if ["--chat-request","--chat-promise","--chat-done"].contains(CommandLine.arguments[2]) {
          let done=CommandLine.arguments[2]=="--chat-done"
          try await press("事项账本")
          try await press("核对周报")
          try require(try clickRenderedLabel("状态历史",clickWhenFound:false),"缺少原有事项详情")
          if CommandLine.arguments[2]=="--chat-promise" {
            try require(try clickRenderedLabel("预计期限",clickWhenFound:false),"未显示承诺的期限")
            try capture("chat-promise")
            return
          }
          try capture(done ? "chat-done" : "chat-request")
          if !done {
            try await press("查看消息原文")
            try require(try clickRenderedLabel("请帮我核对周报",clickWhenFound:false),"未定位到该事项的消息原文")
            try capture("chat-request-source")
            escape();try await settle()
            try require(try clickRenderedLabel("状态历史",clickWhenFound:false),"Esc 未返回同一事项")
          }
          return
        }
        if CommandLine.arguments[2]=="--chat-cross-room" {
          try await press("事项账本")
          try await press("核对周报")
          try require(try clickRenderedLabel("发布协作",clickWhenFound:false),"未显示跟进消息所在会话")
          try capture("cross-room-detail")
          try await press("发布协作")
          try require(try clickRenderedLabel("请继续核对周报",clickWhenFound:false),"未打开第二个会话的跟进原话")
          try capture("cross-room-followup")
          escape();try await settle()
          try await press("小林")
          try require(try clickRenderedLabel("请帮我核对周报",clickWhenFound:false),"未打开最初的请求")
          try capture("cross-room-root")
          escape();try await settle()
          try require(try clickRenderedLabel("状态历史",clickWhenFound:false),"未返回同一事项详情")
          window.setContentSize(NSSize(width:960,height:600));try await settle()
          try require(try clickRenderedLabel("发布协作",clickWhenFound:false) && clickRenderedLabel("小林",clickWhenFound:false),"紧凑窗口中未找到两处原文入口")
          try capture("cross-room-compact")
          return
        }
        if CommandLine.arguments[2]=="--chat-reminder" {
          try await press("查看判断依据")
          try require(try clickRenderedLabel("聊天请求提醒时限",clickWhenFound:false),"判断缺少聊天约定版本")
          try capture("chat-reminder-decision")
          try await press("查看会话原文")
          try require(try clickRenderedLabel("请帮我核对周报",clickWhenFound:false),"提醒未定位到同一请求")
          try capture("chat-reminder-original")
          try await press("返回判断依据")
          try require(try clickRenderedLabel("聊天请求提醒时限",clickWhenFound:false),"未返回同一判断")
          return
        }
        if ["--reply-source","--chat-reply-source"].contains(CommandLine.arguments[2]) {
          let chat=CommandLine.arguments[2]=="--chat-reply-source"
          try await press("查看判断依据")
          // Vision can confuse the characters in 唤醒 at the original 12pt size.
          // 回复 uniquely identifies this action in the fixture; the following assertion checks its destination.
          try await press("回复")
          try require(try clickRenderedLabel(chat ? "表格放在文件夹里" : "可以继续",clickWhenFound:false),"未定位到实际唤醒回复")
          try capture(chat ? "chat-reply-trigger-source" : "reply-trigger-source")
          try await press("返回判断依据")
          try require(try clickRenderedLabel("知识版本",clickWhenFound:false),"未返回同一判断")
          return
        }
        if CommandLine.arguments[2]=="--reply-arrived" {
          try await press("事项账本"); try await press("APR_808")
          try require(try clickRenderedLabel("已核验到指定回复",clickWhenFound:false),"原生历史里缺少回复复核")
          try capture("reply-verified-history")
          return
        }
        if ["--snooze","--reply-wait","--chat-snooze","--chat-reply-wait"].contains(CommandLine.arguments[2]) {
          let chat=CommandLine.arguments[2].hasPrefix("--chat-")
          let reply=CommandLine.arguments[2].hasSuffix("reply-wait")
          let prefix=chat ? "chat-" : ""
          let option=reply ? "等小林回复" : "1 小时"
          try await press("事项账本"); try await press(chat ? "核对周报" : "APR_808")
          try capture(prefix+(reply ? "reply-wait-before" : "snooze-before"))
          let menuReport=path.appendingPathComponent("reply-menu.json")
          let center=NotificationCenter.default
          let observer=center.addObserver(forName:NSMenu.didBeginTrackingNotification,object:nil,queue:.main) { note in
            guard let menu=note.object as? NSMenu else { return }
            let timer=Timer(timeInterval:0.12,repeats:false) { _ in
              if reply, let data=try? JSONEncoder().encode(menu.items.map { $0.title }.filter { !$0.isEmpty }) {
                try? data.write(to:menuReport,options:.atomic)
              }
              let index=menu.indexOfItem(withTitle:option)
              guard index >= 0 else { menu.cancelTracking(); return }
              menu.performActionForItem(at:index); menu.cancelTracking()
            }
            RunLoop.main.add(timer,forMode:.common)
          }
          defer { center.removeObserver(observer) }
          try await press("推迟提醒")
          try require(try clickRenderedLabel("恢复提醒",clickWhenFound:false),"时间推迟未进入账本详情")
          if reply {
            try require(try clickRenderedLabel(chat ? "等待小林回复" : "等待指定回复",clickWhenFound:false),"回复等待条件未显示")
            try capture(prefix+"reply-wait-active")
            escape();try await settle()
            try require(try !clickRenderedLabel("状态历史",clickWhenFound:false),"Esc 未收起详情")
            return
          }
          try capture(prefix+"snooze-active")
          try await press("恢复提醒")
          try require(try clickRenderedLabel("本人恢复了这项提醒",clickWhenFound:false),"恢复操作未写入历史")
          try capture(prefix+"snooze-resumed")
          escape();try await settle()
          try require(try !clickRenderedLabel("状态历史",clickWhenFound:false),"Esc 未收起详情")
          return
        }
        if CommandLine.arguments[2]=="--approval-ledger" {
          try await press("事项账本")
          try await press("APR_808")
          try require(try clickRenderedLabel("状态历史",clickWhenFound:false),"未打开审批责任历史")
          try capture("approval-ledger-history")
          try require(try clickRenderedLabel("查看当时查证",occurrence:0),"找不到转交时的证据")
          try await settle()
          try require(try clickRenderedLabel("TRANSFERRED",clickWhenFound:false),"未显示转交时的本人节点证据")
          try require(try clickRenderedLabel("PENDING",clickWhenFound:false),"错误地把单据流转判为结束")
          try capture("approval-ledger-transferred")
          escape();try await settle()
          try require(try clickRenderedLabel("状态历史",clickWhenFound:false),"Esc 未退回历史")
          try require(try clickRenderedLabel("查看当时查证",occurrence:1),"找不到此前待审时的证据")
          try await settle()
          try require(try clickRenderedLabel("PENDING",clickWhenFound:false),"未展示此前的待审节点")
          try require(try !clickRenderedLabel("TRANSFERRED",clickWhenFound:false),"用了现在的节点覆盖历史证据")
          window.setContentSize(NSSize(width:960,height:600));try await settle()
          try require(try clickRenderedLabel("APR_808",clickWhenFound:false),"窄窗丢失审批编号")
          try capture("approval-ledger-pending-compact")
          escape();try await settle();escape();try await settle()
          try require(try clickRenderedLabel("今天已了结",clickWhenFound:false),"未从证据经历史返回分组")
          try await press("APR_808")
          try require(try clickRenderedLabel("查看当时查证",occurrence:1),"无法重新打开同一条历史查证")
          try await settle()
          try require(try clickRenderedLabel("PENDING",clickWhenFound:false),"撤权前查证未打开")
          try Data().write(to:path.appendingPathComponent("proof-open"))
          var hidden=false
          for _ in 0..<60 {
            try await Task.sleep(nanoseconds:500_000_000)
            if try clickRenderedLabel("暂无事项",clickWhenFound:false) { hidden=true;break }
          }
          try require(hidden,"实时撤权后账本仍显示事项")
          try require(try !clickRenderedLabel("APR_808",clickWhenFound:false),"撤权后仍显示审批编号")
          try require(try !clickRenderedLabel("PENDING",clickWhenFound:false),"撤权后仍显示查证字段")
          try capture("approval-ledger-revoked")
          return
        }
        if CommandLine.arguments[2]=="--ledger" {
          try await press("事项账本")
          try require(workspace.store.ledgerOpen,"原生会话列表未选中事项账本")
          try await press("demo/work!17 · 我在等评审")
          try require(try clickRenderedLabel("状态历史",clickWhenFound:false),"状态历史未打开")
          try require(try clickRenderedLabel("待我评审",clickWhenFound:false),"之前的评审责任未显示")
          try capture("ledger-history")
          try require(try clickRenderedLabel("查看当时查证",occurrence:1),"未找到早一版 MR 查证")
          try await settle()
          try require(try clickRenderedLabel("合并请求编号",clickWhenFound:false),"通用查证缺少 MR 的已登记字段")
          try require(try clickRenderedLabel("待我评审",clickWhenFound:false),"未显示历史上的 MR 责任字段")
          try capture("mr-ledger-proof")
          escape();try await settle()
          try require(try clickRenderedLabel("状态历史",clickWhenFound:false),"MR 查证未返回历史")
          window.setContentSize(NSSize(width:960,height:600))
          try await settle()
          try require(try clickRenderedLabel("状态历史",clickWhenFound:false),"紧凑窗口丢失状态历史")
          try capture("ledger-compact")
          escape();try await settle()
          try require(try !clickRenderedLabel("状态历史",clickWhenFound:false),"Esc 未关闭详情")
          try require(try clickRenderedLabel("等别人",clickWhenFound:false),"Esc 未回到账本分组")
          try capture("ledger-list")
          try await press("个人提醒")
          try require(!workspace.store.ledgerOpen && workspace.store.remindersOpen,"未返回个人提醒")
          try await verifyLedgerReturnsToChat(url)
          return
        }
        if ["--feed-coverage","--feed-unverified"].contains(CommandLine.arguments[2]) {
          let local=CommandLine.arguments[2]=="--feed-unverified"
          let label=local ? "本地消息待服务端核对" : "段历史待补"
          workspace.startReceipts { _ in }
          var visible=false
          for _ in 0..<12 {
            visible=try clickRenderedLabel(label,clickWhenFound:false)
            if visible { break }
            try await Task.sleep(nanoseconds:250_000_000)
          }
          try require(visible,"未显示飞书历史缺口")
          try require(try !clickRenderedLabel("暂无个人提醒",clickWhenFound:false),"将缺口误报为空收件箱")
          try capture(local ? "feed-local-unverified" : "feed-gap")
          window.setContentSize(NSSize(width:960,height:600))
          try await settle()
          try require(try clickRenderedLabel(label,clickWhenFound:false),"窄窗未完整显示来源状态")
          try capture(local ? "feed-local-unverified-compact" : "feed-gap-compact")
          try Data().write(to:path.appendingPathComponent("gap-visible"))
          for _ in 0..<100 {
            if FileManager.default.fileExists(atPath:path.appendingPathComponent("repaired").path) { break }
            try await Task.sleep(nanoseconds:100_000_000)
          }
          for _ in 0..<30 {
            try await settle()
            if try clickRenderedLabel("暂无个人提醒",clickWhenFound:false) { break }
          }
          try require(try !clickRenderedLabel(label,clickWhenFound:false),"修复后缺口仍然可见")
          try require(try clickRenderedLabel("暂无个人提醒",clickWhenFound:false),"修复后未恢复空收件箱")
          try capture("feed-recovered")
          return
        }
        if ["--feed-card","--argus-card","--ledger","--approval-ledger"].contains(CommandLine.arguments[2]) {
          let argus=CommandLine.arguments[2]=="--argus-card"
          let room=argus ? "代码评审" : "发布 A 工作群"
          let title=argus ? "Argus 自动修复 MR 待合入提醒" : "合成审批卡片"
          let entity=argus ? "demo/work!17" : "APR_808"
          let name=argus ? "argus" : "feed-card"
          try await press("查看判断依据")
          try await press("查看会话原文")
          try require(try clickRenderedLabel(room,clickWhenFound:false),"归档原会话名称错误")
          try require(try clickRenderedLabel(title,clickWhenFound:false),"未定位到来源卡片")
          try capture(name+"-source")
          try await press("返回判断依据")
          try await press("查看业务查证")
          try require(try clickRenderedLabel(entity,clickWhenFound:false),"业务记录与原卡片不一致")
          try capture(name+"-business")
          if argus {
            window.setContentSize(NSSize(width:960,height:600))
            try await settle()
            try require(try clickRenderedLabel(entity,clickWhenFound:false),"窄窗丢失 MR 编号")
            try capture(name+"-compact")
          }
          return
        }
        if CommandLine.arguments[2] == "--approval-permissions" {
          var found=false
          for _ in 0..<12 {
            found=try clickRenderedLabel("缺少读取权限",clickWhenFound:false)
            if found { break }
            try await Task.sleep(nanoseconds:250_000_000)
          }
          try require(found,"未显示读取权限状态")
          try require(try !clickRenderedLabel("暂无个人提醒",clickWhenFound:false),"将权限缺失显示为空收件箱")
          try capture("approval-permissions")
          return
        }
        try await press("查看判断依据")
        try await press("查看业务查证")
        if CommandLine.arguments[2] == "--mr-source" {
          try require(try clickRenderedLabel("demo/work!17",clickWhenFound:false),"未显示当前合并请求")
          try require(try clickRenderedLabel("待我评审",clickWhenFound:false),"未显示按人核验的评审状态")
          try capture("mr-evidence")
          window.setContentSize(NSSize(width:960,height:600))
          try await settle()
          try require(try clickRenderedLabel("demo/work!17",clickWhenFound:false),"窄窗丢失业务编号")
          try capture("mr-compact")
          escape()
          try await settle()
          try await press("研发项目/合并请求评审时限@2")
          try await press("查看文档原文")
          try require(try clickRenderedLabel("提醒时限72小时",clickWhenFound:false),"未显示当时生效的评审约定")
          try capture("mr-agreement")
          return
        }
        try require(try clickRenderedLabel("APR_808",clickWhenFound:false),"未看到来自审批中心的实例")
        try require(try clickRenderedLabel("本人节点",clickWhenFound:false),"未看到本人节点")
        try capture("approval-center")
        escape()
        try await settle()
        try await press("发布 A/审批提醒时限@2")
        try await press("查看文档原文")
        try require(try clickRenderedLabel("观察期72小时",clickWhenFound:false),"未看到生效的 72 小时约定")
        try capture("approval-deadline")
        return
      }
      try await liveCoreRun(url, cardSource: CommandLine.arguments[2] == "--card-source")
      return
    }
    let cfg = URLSessionConfiguration.ephemeral
    cfg.protocolClasses = [GalleryResponse.self]
    let client = try CoreReadClient(baseURL: URL(string: "http://127.0.0.1:18765")!, token: "fixture", configuration: cfg)
    let reader = CoreInbox(client: client)
    let workspace = CoreHostWorkspace(reader: nil, demo: try DemoData.load())
    defer { workspace.finish() }
    let store = workspace.store
    window = makeWindow(inbox: store, size: NSSize(width: 1280, height: 820)) { throw CoreHostWorkspace.connectionError }
    window.makeKeyAndOrderFront(nil)
    try await settle()
    let original = store.selected
    guard let field = editor(in: window.contentView!) else { throw CoreHostWorkspace.connectionError }
    window.makeFirstResponder(field)
    field.insertText("这条草稿留给原会话。", replacementRange: NSRange(location: NSNotFound, length: 0))
    window.makeFirstResponder(nil)
    try await settle()
    try capture("ordinary")
    store.personalInbox = reader
    try await settle()
    click(193, 189)
    try await settle()
    try require(store.remindersOpen, "个人提醒行未打开")
    try capture("reminders")
    click(469, 176)
    try await settle()
    try require(GalleryResponse.detailReads > 0, "判断详情控件未请求对应 Decision")
    try capture("decision")
    escape()
    try await settle()
    try capture("dismissed")
    let detailArea = CGRect(x: 980, y: 88, width: 300, height: 732)
    let before = try region("reminders", detailArea), open = try region("decision", detailArea)
    let closed = try region("dismissed", detailArea)
    try require(before != open && before == closed, "Esc 未恢复抽屉覆盖前的时间线")
    click(185, 324)
    try await settle()
    try require(!store.remindersOpen && store.selected == original, "未返回原会话")
    try require(editor(in: window.contentView!) === field && field.string == "这条草稿留给原会话。", "编辑器或原有草稿丢失")
    try capture("returned")
    for area in [CGRect(x: 0, y: 36, width: 84, height: 784),
                 CGRect(x: 364, y: 0, width: 916, height: 650)] {
      let originalPixels = try region("ordinary", area), restoredPixels = try region("returned", area)
      try require(originalPixels == restoredPixels, "身份栏、会话页头或时间线位置发生变化")
    }
    click(193, 189)
    try await settle()
    click(469, 176)
    try await settle()
    window.setContentSize(NSSize(width: 960, height: 600))
    try await settle()
    try capture("decision-small")
    store.contacts = true
    try require(!store.remindersOpen && !store.canOpenReminders, "联系人导航未退出提醒")
    print("PASS · original SupaMec host, reminder row, decision GET, return to the same editor and draft, contact isolation, two sizes")
  }
  func applicationDidFinishLaunching(_ n: Notification) {
    Task {
      do { try await run(); exit(0) }
      catch { FileHandle.standardError.write(Data((error.localizedDescription + "\n").utf8)); exit(1) }
    }
  }
}

@main enum RunGallery {
  @MainActor static func main() {
    guard CommandLine.arguments.count == 2 || (CommandLine.arguments.count == 4 &&
      ["--correction", "--card-source","--briefing","--approval-source","--mr-source","--approval-permissions","--live-inbox","--resume-inbox",
       "--account-chats","--account-contract","--feed-coverage","--feed-unverified","--feed-card","--argus-card","--ledger","--approval-ledger","--snooze","--reply-wait","--reply-arrived","--reply-source","--chat-snooze","--chat-reply-wait","--chat-reply-source","--chat-cross-room","--chat-reminder","--chat-request","--chat-promise","--chat-done","--feed-typing","--rules"].contains(CommandLine.arguments[2])) else { exit(64) }
    let app = NSApplication.shared, gallery = Gallery()
    app.setActivationPolicy(.accessory)
    app.delegate = gallery
    withExtendedLifetime(gallery) { app.run() }
  }
}
