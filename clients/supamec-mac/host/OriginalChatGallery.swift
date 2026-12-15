import AppKit

// Built with the original SupaMec Sources and Resources. Only the executable entry point is replaced.
@MainActor private final class OriginalChatGallery: NSObject, NSApplicationDelegate {
  private var window: NSWindow!
  private func editor(in view: NSView) -> NSTextView? {
    if let field = view as? DraftField.Editor { return field }
    return view.subviews.lazy.compactMap { self.editor(in:$0) }.first
  }
  func applicationDidFinishLaunching(_ notification: Notification) {
    Task {
      let domain = "com.supamec.mac.baseline." + UUID().uuidString
      let defaults = UserDefaults(suiteName:domain)!
      do {
        Theme.registerFont()
        UserDefaults.standard.setVolatileDomain(["desktop.language":"zh","desktop.reduceMotion":true,"desktop.fontSize":15.5],
                                               forName:UserDefaults.argumentDomain)
        let inbox = Inbox(demo:try DemoData.load(),api:AccountControls(),defaults:defaults,localDisplayName:"我")
        window = makeWindow(inbox:inbox,size:NSSize(width:1280,height:820)) { throw URLError(.notConnectedToInternet) }
        window.makeKeyAndOrderFront(nil)
        try await Task.sleep(nanoseconds:300_000_000)
        guard let field = editor(in:window.contentView!) else { throw URLError(.cannotDecodeContentData) }
        window.makeFirstResponder(field)
        field.insertText("这条还在写的消息留在原会话。",replacementRange:NSRange(location:NSNotFound,length:0))
        try await Task.sleep(nanoseconds:300_000_000)
        let view = window.contentView!.superview!
        view.layoutSubtreeIfNeeded()
        view.displayIfNeeded()
        let bitmap = view.bitmapImageRepForCachingDisplay(in:view.bounds)!
        view.cacheDisplay(in:view.bounds,to:bitmap)
        try bitmap.representation(using:.png,properties:[:])!.write(to:URL(fileURLWithPath:CommandLine.arguments[1]))
        defaults.removePersistentDomain(forName:domain)
        exit(0)
      } catch {
        defaults.removePersistentDomain(forName:domain)
        FileHandle.standardError.write(Data((error.localizedDescription+"\n").utf8))
        exit(1)
      }
    }
  }
}

@main enum OriginalGalleryMain {
  @MainActor static func main() {
    guard CommandLine.arguments.count == 2 else { exit(64) }
    let app = NSApplication.shared, gallery = OriginalChatGallery()
    app.setActivationPolicy(.accessory)
    app.delegate = gallery
    withExtendedLifetime(gallery) { app.run() }
  }
}
