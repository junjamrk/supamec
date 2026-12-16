import AppKit
import SwiftUI
import UniformTypeIdentifiers

/// NSTextView owns the insertion point, marked text, pasteboard and undo stack.
struct DraftField: NSViewRepresentable {
  @Binding var text: String
  @Binding var height: CGFloat
  let focusRequest: Int
  let send: () -> Void
  let attach: (URL, Bool) -> Void
  let pastedImage: (Data) -> Void
  let focused: (Bool) -> Void
  final class Editor: NSTextView {
    var onSend: (() -> Void)?
    var onAttach: ((URL, Bool) -> Void)?
    var onImage: ((Data) -> Void)?
    var onFocus: ((Bool) -> Void)?
    var onResize: (() -> Void)?
    override func keyDown(with event: NSEvent) {
      let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
      if [36, 76].contains(event.keyCode), !hasMarkedText(),
        flags.intersection([.shift, .option, .control]).isEmpty
      {
        onSend?()
        return
      }
      super.keyDown(with: event)
    }
    override func becomeFirstResponder() -> Bool {
      let result = super.becomeFirstResponder()
      if result { onFocus?(true) }
      return result
    }
    override func resignFirstResponder() -> Bool {
      let result = super.resignFirstResponder()
      if result { onFocus?(false) }
      return result
    }
    override func setFrameSize(_ size: NSSize) {
      let changed = frame.width != size.width
      super.setFrameSize(size)
      if changed { onResize?() }
    }
    override func paste(_ sender: Any?) {
      let board = NSPasteboard.general
      if let path = board.string(forType: .fileURL), let file = URL(string: path), file.isFileURL {
        let type = try? file.resourceValues(forKeys: [.contentTypeKey]).contentType
        onAttach?(file, type?.conforms(to: .image) == true)
        return
      }
      if board.string(forType: .string) == nil, let image = NSImage(pasteboard: board),
        let bytes = image.tiffRepresentation, let bitmap = NSBitmapImageRep(data: bytes),
        let png = bitmap.representation(using: .png, properties: [:])
      {
        onImage?(png)
        return
      }
      super.pasteAsPlainText(sender)
    }
  }
  final class Coordinator: NSObject, NSTextViewDelegate {
    var content: DraftField
    var lastFocus: Int
    init(_ content: DraftField) {
      self.content = content
      lastFocus = content.focusRequest
    }
    func textDidChange(_ notification: Notification) {
      guard let editor = notification.object as? Editor else { return }
      content.text = editor.string
      measure(editor)
    }
    func measure(_ editor: Editor) {
      guard let container = editor.textContainer, let manager = editor.layoutManager,
        editor.bounds.width > 5
      else { return }
      manager.ensureLayout(for: container)
      let needed = min(
        180,
        max(
          22,
          ceil(
            manager.usedRect(for: container).height
              + (editor.string.hasSuffix("\n")
                ? manager.defaultLineHeight(for: editor.font ?? .systemFont(ofSize: 15)) : 0))))
      if abs(content.height - needed) > 0.5 {
        DispatchQueue.main.async { self.content.height = needed }
      }
    }
  }
  func makeCoordinator() -> Coordinator { Coordinator(self) }
  func makeNSView(context: Context) -> NSScrollView {
    let scroll = NSScrollView()
    scroll.drawsBackground = false
    scroll.hasVerticalScroller = true
    scroll.autohidesScrollers = true
    scroll.scrollerStyle = .overlay
    scroll.borderType = .noBorder
    let editor = Editor()
    editor.isRichText = false
    editor.importsGraphics = false
    editor.allowsUndo = true
    editor.drawsBackground = false
    editor.textContainerInset = .zero
    editor.textContainer?.lineFragmentPadding = 0
    editor.isVerticallyResizable = true
    editor.isHorizontallyResizable = false
    editor.autoresizingMask = [.width]
    editor.minSize = .zero
    editor.maxSize = NSSize(
      width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
    editor.textContainer?.widthTracksTextView = true
    editor.textContainer?.containerSize = NSSize(width: 0, height: CGFloat.greatestFiniteMagnitude)
    editor.font = Theme.nativeFont(15)
    editor.textColor = .labelColor
    editor.delegate = context.coordinator
    editor.setAccessibilityLabel("Message text")
    let coordinator = context.coordinator
    editor.onResize = { [weak editor, weak coordinator] in
      if let editor { coordinator?.measure(editor) }
    }
    scroll.documentView = editor
    return scroll
  }
  func updateNSView(_ scroll: NSScrollView, context: Context) {
    guard let editor = scroll.documentView as? Editor else { return }
    let coordinator = context.coordinator
    coordinator.content = self
    editor.onSend = send
    editor.onAttach = attach
    editor.onImage = pastedImage
    editor.onFocus = focused
    if editor.string != text && !editor.hasMarkedText() {
      editor.string = text
      coordinator.measure(editor)
    }
    if coordinator.lastFocus != focusRequest {
      coordinator.lastFocus = focusRequest
      DispatchQueue.main.async { editor.window?.makeFirstResponder(editor) }
    }
  }
}
