import AppKit
import Combine
import SwiftUI
import SupaMecClient
import UniformTypeIdentifiers
import UserNotifications

@MainActor
final class DesktopDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, UNUserNotificationCenterDelegate {
  private let coreURL: URL
  private let token: String
  init(coreURL: URL, token: String) { self.coreURL = coreURL; self.token = token }
  private var coreWorkspace: CoreHostWorkspace?
  var window: NSWindow?
  var inbox: Inbox?
  private let preferences = DesktopPreferences.shared
  private var statusItem: NSStatusItem?
  private var subscriptions: Set<AnyCancellable> = []
  private var wakeObserver: NSObjectProtocol?
  private var hideAfterFullScreen = false
  private var quitting = false
  private func t(_ zh: String, _ en: String) -> String { preferences.text(zh, en) }

  func applicationDidFinishLaunching(_ notification: Notification) {
    Theme.registerFont()
    do {
      let workspace = try CoreHostWorkspace(url: coreURL, token: token)
      coreWorkspace = workspace
      let store = workspace.store
      inbox = store
      let screen = NSScreen.main?.visibleFrame.size ?? NSSize(width: 1440, height: 820)
      let size = NSSize(width: min(1280, screen.width), height: min(820, screen.height))
      let main = makeWindow(inbox: store, size: size)
      main.delegate = self
      main.setFrameAutosaveName("SupaMecChatWindow")
      window = main
      observe(store)
      if Bundle.main.bundleURL.pathExtension == "app" {
        UNUserNotificationCenter.current().delegate = self
      }
      workspace.startReceipts()
      workspace.startAccountChats()
      showMain()
      if Bundle.main.bundleIdentifier == DesktopMigration.appDomain,
         DesktopMigration.needsPermissionNotice() {
        let alert = NSAlert()
        alert.messageText = t("请为 SupaMec 确认系统权限", "Review system permissions for SupaMec")
        alert.informativeText = t(
          "SupaMec 的应用标识已更新。要继续使用语音、屏幕采集或辅助功能，请在「系统设置 → 隐私与安全性」中为 SupaMec 重新授权麦克风、屏幕录制和辅助功能。",
          "SupaMec has a new application identifier. To use voice, screen capture, or accessibility features, enable Microphone, Screen Recording, and Accessibility for SupaMec in System Settings → Privacy & Security.")
        alert.addButton(withTitle: t("知道了", "OK"))
        alert.beginSheetModal(for: main) { _ in DesktopMigration.acknowledgePermissionNotice() }
      }
    } catch {
      NSAlert(error: error).runModal()
      NSApp.terminate(nil)
    }
  }

  private func observe(_ store: Inbox) {
    preferences.$language.removeDuplicates().sink { [weak self] _ in
      DispatchQueue.main.async {
        guard let self else { return }
        self.installMenu()
      }
    }.store(in: &subscriptions)
    preferences.$showInMenuBar.removeDuplicates().sink { [weak self] show in
      self?.configureStatusItem(show)
    }.store(in: &subscriptions)
    wakeObserver = NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: .main) { [weak self] _ in
      Task { @MainActor in
        guard let reader = self?.inbox?.personalInbox else { return }
        await reader.refresh()
        await reader.desk.refresh()
      }
    }
  }

  @objc private func showMain() {
    if window?.isMiniaturized == true { window?.deminiaturize(nil) }
    window?.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
  }
  /// Settings live in one place: the in-app settings sheet (⌘, opens it from anywhere).
  @objc private func showSettings() {
    showMain()
    inbox?.personalInbox?.superAgent.openSettings(tab: .general)
  }
  @objc private func showAbout() {
    showMain()
    inbox?.personalInbox?.superAgent.openSettings(tab: .about)
  }
  @objc private func checkForUpdates() {
    showAbout()
    preferences.checkRelease()
  }

  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
    showMain()
    return false
  }
  func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }
  func windowShouldClose(_ sender: NSWindow) -> Bool {
    guard sender === window, !quitting else { return true }
    if let reader = inbox?.personalInbox {
      let sa = reader.superAgent
      if sa.pendingDispatch != nil { sa.pendingDispatch = nil; return false }
      if sa.profileOpen { sa.profileOpen = false; return false }
      if sa.addCliOpen { sa.addCliOpen = false; return false }
      if sa.settingsOpen { sa.settingsOpen = false; return false }
    }
    if sender.styleMask.contains(.fullScreen) {
      hideAfterFullScreen = true
      sender.toggleFullScreen(nil)
    } else { sender.orderOut(nil) }
    return false
  }
  func windowDidExitFullScreen(_ notification: Notification) {
    if hideAfterFullScreen { hideAfterFullScreen = false; window?.orderOut(nil) }
  }

  func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
    quitting = true
    return .terminateNow
  }
  func applicationWillTerminate(_ notification: Notification) {
    if let wakeObserver { NSWorkspace.shared.notificationCenter.removeObserver(wakeObserver) }
    coreWorkspace?.finish()
  }

  private func configureStatusItem(_ show: Bool) {
    guard show else {
      if let statusItem { NSStatusBar.system.removeStatusItem(statusItem) }
      statusItem = nil
      return
    }
    if statusItem == nil {
      let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
      item.button?.image = NSImage(systemSymbolName: "bubble.left.and.bubble.right", accessibilityDescription: "SupaMec")
      item.button?.image?.isTemplate = true
      item.button?.imagePosition = .imageLeading
      item.button?.toolTip = "SupaMec"
      item.button?.target = self
      item.button?.action = #selector(statusClicked)
      item.button?.sendAction(on: [.leftMouseUp, .rightMouseUp])
      statusItem = item
    }
  }
  @objc private func statusClicked() {
    if NSApp.currentEvent?.type == .rightMouseUp || NSApp.currentEvent?.modifierFlags.contains(.control) == true,
       let item = statusItem {
      item.menu = quickMenu(includeQuit: true)
      item.button?.performClick(nil)
      item.menu = nil
    } else { showMain() }
  }
  func applicationDockMenu(_ sender: NSApplication) -> NSMenu? { quickMenu(includeQuit: false) }
  private func quickMenu(includeQuit: Bool) -> NSMenu {
    let menu = NSMenu()
    menuItem(menu, t("打开 SupaMec", "Open SupaMec"), #selector(showMain))
    menu.addItem(.separator())
    menuItem(menu, t("设置…", "Settings…"), #selector(showSettings))
    if includeQuit {
      menu.addItem(withTitle: t("退出 SupaMec", "Quit SupaMec"), action: #selector(NSApplication.terminate(_:)), keyEquivalent: "")
    }
    return menu
  }
  nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter,
    willPresent notification: UNNotification, withCompletionHandler completion: @escaping (UNNotificationPresentationOptions) -> Void) {
    completion([.banner, .list, .sound])
  }
  nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
    withCompletionHandler completion: @escaping () -> Void) {
    let info = response.notification.request.content.userInfo
    let clicked = response.actionIdentifier == UNNotificationDefaultActionIdentifier
    Task { @MainActor in
      if clicked, info["receipt"] != nil {
        if await self.coreWorkspace?.openReceipt(info) == true {
          self.inbox?.personalInbox?.resetSuperAgentToNormal()
          self.showMain()
        }
      }
      completion()
    }
  }

  @discardableResult private func menuItem(_ menu: NSMenu, _ title: String, _ action: Selector, key: String = "") -> NSMenuItem {
    let item = menu.addItem(withTitle: title, action: action, keyEquivalent: key)
    item.target = self
    return item
  }
  private func installMenu() {
    let bar = NSMenu()
    func append(_ label: String) -> NSMenu {
      let top = NSMenuItem()
      let menu = NSMenu(title: label)
      top.submenu = menu
      bar.addItem(top)
      return menu
    }
    let app = append("SupaMec")
    menuItem(app, t("关于 SupaMec", "About SupaMec"), #selector(showAbout))
    menuItem(app, t("检查更新…", "Check for Updates…"), #selector(checkForUpdates))
    app.addItem(.separator())
    menuItem(app, t("设置…", "Settings…"), #selector(showSettings), key: ",")
    app.addItem(.separator())
    app.addItem(withTitle: t("隐藏 SupaMec", "Hide SupaMec"), action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
    app.addItem(withTitle: t("退出 SupaMec", "Quit SupaMec"), action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
    let file = append(t("文件", "File"))
    menuItem(file, t("导出当前会话…", "Export Current Conversation…"), #selector(exportChat))
    let edit = append(t("编辑", "Edit"))
    for (title, action, key) in [
      (t("撤销", "Undo"), "undo:", "z"), (t("重做", "Redo"), "redo:", "Z"),
      (t("剪切", "Cut"), "cut:", "x"), (t("拷贝", "Copy"), "copy:", "c"),
      (t("粘贴", "Paste"), "paste:", "v"), (t("全选", "Select All"), "selectAll:", "a"),
    ] {
      edit.addItem(withTitle: title, action: NSSelectorFromString(action), keyEquivalent: key)
    }
    let wm = append(t("窗口", "Window"))
    menuItem(wm, t("打开聊天窗口", "Open Chat Window"), #selector(showMain))
    wm.addItem(withTitle: t("关闭窗口", "Close Window"), action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
    wm.addItem(withTitle: t("最小化", "Minimize"), action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
    NSApp.mainMenu = bar
  }
  @objc private func exportChat() {
    guard let store = inbox, !store.remindersOpen, let chat = store.room, let window else { return }
    let messages = store.timeline
    let transcript = ([chat.title] + messages.map { "\($0.timeLabel) \($0.title)\n\($0.body)" }).joined(separator: "\n\n") + "\n"
    let title = chat.title.components(separatedBy: CharacterSet(charactersIn: "/:\n")).joined(separator: "-")
    let panel = NSSavePanel()
    panel.allowedContentTypes = [.plainText]
    panel.canCreateDirectories = true
    panel.directoryURL = preferences.downloadDirectory
    panel.nameFieldStringValue = String(title.prefix(80)) + ".txt"
    panel.title = t("导出已加载的消息", "Export Loaded Messages")
    showMain()
    panel.beginSheetModal(for: window) { result in
      guard result == .OK, let url = panel.url else { return }
      do { try transcript.write(to: url, atomically: true, encoding: .utf8) }
      catch { NSAlert(error: error).beginSheetModal(for: window) }
    }
  }
  @objc func validateMenuItem(_ item: NSMenuItem) -> Bool {
    if item.action == #selector(exportChat) { return inbox?.room != nil && inbox?.remindersOpen == false && window?.attachedSheet == nil }
    return true
  }
}
