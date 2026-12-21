// Copyright (c) 2026 Lovecast Inc. MIT license in third_party/orca/LICENSE.
// Modified for SupaMec from native/computer-use-macos at d337d7a.
import ApplicationServices
import Darwin
import Foundation

extension Input {
    func screenPoint(_ local: CGPoint) throws -> CGPoint {
        let bounds = window.bounds
        guard local.x >= 0, local.y >= 0, local.x < bounds.width, local.y < bounds.height else {
            throw ProviderError("invalid_argument", "The coordinates are outside the selected window.")
        }
        return CGPoint(x: bounds.minX + local.x, y: bounds.minY + local.y)
    }

    func press(_ code: CGKeyCode, shift: Bool, on node: AXNode) throws -> Delivery {
        guard let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true),
              let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false) else {
            throw ProviderError.unsupported
        }
        down.flags = shift ? .maskShift : []
        up.flags = down.flags
        try send([down, up], to: node, point: nil)
        return Delivery("pressKey", path: "synthetic")
    }

    func pointerClick(on node: AXNode, at location: CGPoint?) throws -> Delivery {
        let point = try location ?? visibleCenter(node)
        guard let down = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: point, mouseButton: .left),
              let up = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: point, mouseButton: .left)
        else { throw ProviderError.unsupported }
        for event in [down, up] {
            event.flags = []
            event.setIntegerValueField(.mouseEventClickState, value: 1)
        }
        try send([down, up], to: node, point: point)
        return Delivery("click", path: "synthetic")
    }

    private func visibleCenter(_ node: AXNode) throws -> CGPoint {
        guard let frame = try node.frame() else { throw ProviderError.unsupported }
        let visible = frame.intersection(window.bounds)
        guard !visible.isEmpty else { throw ProviderError.unsupported }
        return CGPoint(x: visible.midX, y: visible.midY)
    }

    private func hitMatches(_ node: AXNode, at point: CGPoint) throws -> Bool {
        guard window.bounds.contains(point) else { return false }
        var hit = try window.app.root.hit(at: point)
        try window.requireMember(hit)
        for _ in 0..<64 {
            if hit == node { return true }
            guard hit != window.node, let parent = try hit.node("AXParent") else { return false }
            hit = parent
        }
        return false
    }

    private func send(_ events: [CGEvent], to node: AXNode, point: CGPoint?) throws {
        guard CGPreflightPostEventAccess() else { throw ProviderError.permission }
        if let point {
            guard try hitMatches(node, at: point) else { throw ProviderError.stale }
            for event in events { try stamp(event, at: point) }
        }
        try validate(node, focused: true)
        if point == nil, try focused(checkSelection: true) != node { throw ProviderError.notFocused }
        for (offset, event) in events.enumerated() {
            if offset > 0 {
                if point != nil { usleep(28_000) }
                do { try window.check(focused: true) } catch { throw ProviderError.uncertain }
            }
            event.postToPid(window.app.root.pid)
        }
        usleep(50_000)
    }

    // AppKit needs both the window number and the location in that window for PID-directed events.
    private func stamp(_ event: CGEvent, at point: CGPoint) throws {
        typealias SetLocation = @convention(c) (CGEvent, CGPoint) -> Void
        guard let field = CGEventField(rawValue: 51),
              let address = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "CGEventSetWindowLocation") else {
            throw ProviderError.unsupported
        }
        let setLocation = unsafeBitCast(address, to: SetLocation.self)
        event.location = point
        event.setIntegerValueField(field, value: Int64(window.id))
        setLocation(event, CGPoint(x: point.x - window.bounds.minX, y: point.y - window.bounds.minY))
    }

    func scroll(_ direction: ScrollDirection, pages: Double, at locator: Locator?) throws -> Delivery {
        let node: AXNode
        let point: CGPoint?
        switch locator {
        case let .element(index):
            node = try indexed(index)
            point = nil
        case let .point(local):
            let absolute = try screenPoint(local)
            node = try window.app.root.hit(at: absolute)
            point = absolute
        case nil:
            let center = CGPoint(x: window.bounds.midX, y: window.bounds.midY)
            node = try window.app.root.hit(at: center)
            point = center
        }
        try validate(node)
        if let count = Int(exactly: pages), let area = try scrollArea(from: node, action: direction.pageAction) {
            var verified = false
            do {
                let name = direction.axis == .vertical ? "AXVerticalScrollBar" : "AXHorizontalScrollBar"
                let bar = try area.node(name)
                let before = try (bar?.read("AXValue") as? NSNumber)?.doubleValue
                for _ in 0..<count { try performAX(direction.pageAction, on: area) }
                usleep(50_000)
                if let before, let after = try (bar?.read("AXValue") as? NSNumber)?.doubleValue {
                    verified = (after - before) * direction.expectedSign > 0
                }
            } catch { throw ProviderError.uncertain }
            return Delivery(direction.pageAction, verified: verified ? "scrollPosition" : nil)
        }

        let absolute = try point ?? visibleCenter(node)
        let delta = Int32(max(1, (12 * pages).rounded()) * -direction.expectedSign)
        guard let wheel = CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 2,
                                  wheel1: direction.axis == .vertical ? delta : 0,
                                  wheel2: direction.axis == .horizontal ? delta : 0, wheel3: 0) else {
            throw ProviderError.unsupported
        }
        wheel.flags = []
        try send([wheel], to: node, point: absolute)
        return Delivery("scroll", path: "synthetic")
    }

    private func scrollArea(from start: AXNode, action: String) throws -> AXNode? {
        var current = start
        for _ in 0..<64 {
            if try current.actions().contains(action) { return current }
            guard current != window.node, let parent = try current.node("AXParent") else { break }
            current = parent
        }
        return nil
    }
}
