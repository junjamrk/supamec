// Copyright (c) 2026 Lovecast Inc. MIT license in third_party/orca/LICENSE.
// Modified for SupaMec from native/computer-use-macos at d337d7a.
import CoreGraphics

/// NSTableView can expose the whole document as its frame.
enum VisibleRowSelection {
    static let maxFallbackRows = 20

    static func clipRect(
        windowSize: CGSize,
        parentFrame: CGRect?,
        scrollAreaFrames: [CGRect]
    ) -> CGRect? {
        var clip: CGRect?
        if windowSize.width > 0, windowSize.height > 0 {
            clip = CGRect(origin: .zero, size: windowSize)
        }
        for scrollAreaFrame in scrollAreaFrames where !scrollAreaFrame.isEmpty {
            clip = clip.map { $0.intersection(scrollAreaFrame) } ?? scrollAreaFrame
        }
        if let parentFrame, !parentFrame.isEmpty {
            clip = clip.map { $0.intersection(parentFrame) } ?? parentFrame
        }
        guard let clip, !clip.isEmpty else { return nil }
        return clip
    }

    static func select<Row>(
        visibleRows: [Row]?,
        allRows: () throws -> [Row],
        clipRect: CGRect?,
        rowFrame: (Row) throws -> CGRect?
    ) rethrows -> [Row] {
        if let visibleRows, !visibleRows.isEmpty {
            guard let clipRect else { return Array(visibleRows.prefix(maxFallbackRows)) }
            let intersecting = try visibleRows.filter { row in
                guard let frame = try rowFrame(row), !frame.isEmpty else { return false }
                return frame.intersects(clipRect)
            }
            if !intersecting.isEmpty {
                return intersecting
            }
        }
        let rows = try allRows()
        if !rows.isEmpty, let clipRect {
            let intersecting = try rows.filter { row in
                guard let frame = try rowFrame(row), !frame.isEmpty else { return false }
                return frame.intersects(clipRect)
            }
            if !intersecting.isEmpty {
                return intersecting
            }
        }
        if let visibleRows, !visibleRows.isEmpty {
            return Array(visibleRows.prefix(maxFallbackRows))
        }
        return Array(rows.prefix(maxFallbackRows))
    }
}
