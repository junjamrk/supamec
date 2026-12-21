// Copyright (c) 2026 Lovecast Inc. MIT license in third_party/orca/LICENSE.
// Modified for SupaMec from native/computer-use-macos at d337d7a.
import Darwin
import Foundation

private struct RequestID: Decodable {
    let id: Int
}

private func response(to line: Data?, provider: Provider) -> [String: Any] {
    let decoder = JSONDecoder()
    var id = -1
    let failure: ProviderError
    do {
        guard let line else { throw ProviderError("invalid_argument", "The request exceeds 65536 bytes.") }
        id = try decoder.decode(RequestID.self, from: line).id
        let request = try decoder.decode(Request.self, from: line)
        let result = try provider.handle(request)
        guard JSONSerialization.isValidJSONObject(result) else { throw ProviderError.uncertain }
        return ["id": request.id, "ok": true, "result": result]
    } catch let error as ProviderError {
        failure = error
    } catch is DecodingError {
        failure = .invalid
    } catch {
        failure = ProviderError("accessibility_error", "Unable to complete the target request.")
    }
    return ["id": id, "ok": false, "error": ["code": failure.code, "message": failure.message]]
}

private func runStdio() throws {
    let provider = Provider()
    var buffer = [UInt8](repeating: 0, count: 8192)
    var line = Data()
    var oversized = false

    func reply() throws {
        let object = response(to: oversized ? nil : line, provider: provider)
        var data = try JSONSerialization.data(withJSONObject: object, options: [.withoutEscapingSlashes])
        data.append(10)
        try FileHandle.standardOutput.write(contentsOf: data)
        line.removeAll(keepingCapacity: true)
        oversized = false
    }

    while true {
        let count = read(STDIN_FILENO, &buffer, buffer.count)
        if count < 0 && errno == EINTR { continue }
        guard count > 0 else {
            if count == 0 && !line.isEmpty { try autoreleasepool { try reply() } }
            return
        }
        for byte in buffer.prefix(count) {
            if byte == 10 {
                try autoreleasepool { try reply() }
            } else if line.count < 65_536 {
                line.append(byte)
            } else {
                oversized = true
            }
        }
    }
}

guard CommandLine.arguments.count == 1 else { exit(EXIT_FAILURE) }
signal(SIGPIPE, SIG_IGN)
// NSRunningApplication refreshes its state on the main run loop while stdin is blocked.
DispatchQueue.global(qos: .userInitiated).async {
    do {
        try runStdio()
        exit(EXIT_SUCCESS)
    } catch {
        exit(EXIT_FAILURE)
    }
}
CFRunLoopRun()
