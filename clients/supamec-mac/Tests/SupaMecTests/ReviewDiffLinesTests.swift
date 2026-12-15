import AppKit
import Testing
@testable import SupaMecClient

@Test func reviewDiffUsesFileLinesAndResetsSingleSelection() {
let diff = #"""
diff --git a/old b/first
--- a/old
+++ b/first
@@ -8,2 +40,3 @@
 same
-deleted
+++looks like a header
+new
@@ -99 +103 @@
-last
+other
diff --git "a/\345\221\250" "b/\345\221\250"
--- /dev/null
+++ "b/\345\221\250"
@@ -0,0 +1 @@
+second file
"""#
let first = ReviewDiffLine.lines(in: diff, file: "first")
#expect(first.compactMap(\.newLine) == [40,41,42,103])
#expect(first.first(where: {$0.text == "-deleted"})?.newLine == nil)
#expect(ReviewDiffLine.lines(in: diff, file: "周").compactMap(\.newLine) == [1])
var selected = ReviewLineSelection()
selected.select(40, extending: false)
#expect(selected.range == 40...40)
selected.select(38, extending: true)
#expect(selected.range == 38...40)
selected.select(103, extending: false)
#expect(selected.range == 103...103)
#expect(ReviewLineSelection().anchor == nil)
}

@Test func calendarReservationBindsDisplayedTimeAndDuration() throws {
  let start = "2031-03-16T03:00:00Z"
  let data = try LedgerChoice.reserve(title: "周报复盘", start: start, minutes: 45).payload(version: "version2")
  let decoded = try JSONSerialization.jsonObject(with: data)
  let body = try #require(decoded as? [String: Any])
  #expect(body["baseVersion"] as? String == "version2")
  #expect(body["confirm"] as? Bool == true)
  #expect(body["durationMinutes"] as? Int == 45)
  #expect(body["startIso"] as? String == start)
}

@Test func deletedFilesRemainVisibleAndReadOnly() {
  let diff = "diff --git a/gone b/gone\n--- a/gone\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-removed"
  let rows = ReviewDiffLine.lines(in: diff, file: "gone")
  #expect(rows.contains { $0.text == "-removed" })
  #expect(rows.compactMap(\.newLine).isEmpty)
}
