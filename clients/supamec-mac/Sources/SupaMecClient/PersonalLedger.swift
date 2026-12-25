import SwiftUI
import AppKit
import SupaMecAPI

struct LedgerItem: Decodable, Identifiable, Equatable {
  struct Evidence: Decodable, Equatable { let kind, ref: String }
  struct Entry: Decodable, Equatable {
    let state, occurredAt, reason: String
    let evidence: [Evidence]?
  }
  let owner, project, entityKey, conclusionEn: String?
  struct ReplyTarget: Decodable, Equatable, Identifiable {
    let token, label, sentAt:String
    let excerpt, qualifier:String?
    var id:String { token }
  }
  let replyTargets:[ReplyTarget]?
  var offeredReplies:[ReplyTarget] {
    (replyTargets ?? []).filter { t in
      t.token.utf8.count==64 && t.token.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) } &&
        !t.label.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty
    }
  }
  struct Until: Decodable, Equatable { let time, condition: String? }
  let actionVersion: String?
  private(set) var actionAsOf: String?
  let undoUntil: String?
  let until: Until?
  struct Counterparty: Decodable, Equatable { let ref, name: String }
  var counterparty: Counterparty? = nil
  var pendingSince: String? = nil
  var freshness: String? = nil
  var streams: [String]? = nil
  var sourceNames: [String:String]? = nil
  var waitingFor: String? = nil
  var calendarReservationAccount: String? = nil
  var dueAt: String? = nil
  var direction: String? = nil
  struct Progress: Decodable, Equatable { let kind, event: String }
  /// What the agent last read about this item from a message.
  var progress: Progress? = nil
  struct Resolution: Decodable, Equatable { let kind: String }
  var resolution: Resolution? = nil
  var deadlineBasis: String? = nil
  let sourceTitle: EvidenceLabel?
  let id, state, conclusion, systemOfRecord: String
  let history: [Entry]

  /// How a wrong "done" is taken back. A close the source itself reports has no way back from here.
  enum Reopening: Equatable { case progress(String), owner }
  var reopening: Reopening? {
    guard state == "done" else { return nil }
    if let progress, progress.kind == "done" { return .progress(progress.event) }
    return resolution?.kind == "manual" ? .owner : nil
  }

  func sameTask(as other: LedgerItem) -> Bool {
    // Only the observation time changes on every read.
    var snapshot = self
    snapshot.actionAsOf = other.actionAsOf
    return snapshot == other
  }
}
struct LedgerPage: Decodable {
  let pending_me, waiting_other, done_today, life: [LedgerItem]
  let snoozed: [LedgerItem]?
  let verificationIncomplete: Bool?

  func sameTasks(as other: LedgerPage) -> Bool {
    verificationIncomplete == other.verificationIncomplete &&
      pending_me.elementsEqual(other.pending_me) { $0.sameTask(as: $1) } &&
      waiting_other.elementsEqual(other.waiting_other) { $0.sameTask(as: $1) } &&
      done_today.elementsEqual(other.done_today) { $0.sameTask(as: $1) } &&
      life.elementsEqual(other.life) { $0.sameTask(as: $1) } &&
      (snoozed ?? []).elementsEqual(other.snoozed ?? []) { $0.sameTask(as: $1) }
  }
}
