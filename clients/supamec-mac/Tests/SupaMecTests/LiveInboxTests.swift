import Testing
import SupaMecAPI

@Test func receiptHintsHandleSplitFramesHeartbeatsAndBoundSize() throws {
  var parser = SSEParser(maxFrameBytes: 4096)
  let bytes = ": ping\r\n\r\nevent: ready\r\ndata: {}\r\n\r\nevent: unknown\ndata: {}\n\nevent: inbox.changed\ndata: {}\n\n"
  let names = try bytes.utf8.compactMap { try parser.consume($0) }.map { $0.name }
  #expect(names == ["ready", "unknown", "inbox.changed"])
  #expect(throws: SSEParser.Failure.frameTooLarge) {
    for _ in 0...4096 { _ = try parser.consume(65) }
  }
}
