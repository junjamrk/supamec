import AppKit
import Testing
@testable import SupaMecClient

@Test func aReviewCommentIsFiledUnderTheLineItWasWrittenOn() {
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
let rows = ReviewDiffLine.parse(diff)
let first = rows.filter { $0.file == "first" }
#expect(first.compactMap(\.newLine) == [40,41,42,103])
#expect(first.first(where: {$0.text == "deleted"})?.anchor == 9)
#expect(rows.filter { $0.file == "周" }.compactMap(\.newLine) == [1])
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
  let rows = ReviewDiffLine.parse(diff)
  #expect(rows.contains { $0.text == "removed" && $0.file == "gone" })
  #expect(rows.compactMap(\.newLine).isEmpty)
}
