---------------------------- MODULE HeldReplies ----------------------------
EXTENDS Naturals

(* The reply and timer are different intents on the same unchanged conversation head.
   See README.md for the durable boundaries, bounds and executable replays. *)
CONSTANTS Scenario, Break
VARIABLES matter, reader, row, writer, posted, clock, core, faults
vars == <<matter, reader, row, writer, posted, clock, core, faults>>
Drafts == {"answer", "reminder"}
Other(d) == IF d = "answer" THEN "reminder" ELSE "answer"
Competing == Scenario \in {"race", "joined"}
Mutable == Scenario \in {"hold", "joined"}
Has(guard) == Break # guard

(* Parent 0 open, 1 closed, 2 reopened, 3 closed again. Conflict 0 absent, 1 open, 2 closed.
   A reopened parent has no valid proof, even when its state matches an earlier open sample. *)
Ready == matter.parent \in {1,3} /\ matter.conflict # 1
Proof == IF Ready THEN <<matter.parent, matter.conflict>> ELSE <<0,0>>
Current == Ready /\ reader.ticket = Proof
Waiting == [phase |-> "held", ticket |-> <<0,0>>, pointer |-> FALSE]
Empty == [state |-> "missing", asked |-> FALSE, visible |-> FALSE]
Pending(d) == row[d].state \in {"draft", "owner"}
Init ==
  /\ matter = [parent |-> IF Scenario = "hold" THEN 0 ELSE 1, conflict |-> 0,
               closed |-> FALSE, timer |-> IF Competing THEN "scheduled" ELSE "none"]
  /\ reader = [Waiting EXCEPT !.phase = "ready"]
  /\ row = [d \in Drafts |-> Empty]
  /\ writer = [d \in Drafts |-> "idle"]
  /\ posted = [d \in Drafts |-> 0]
  /\ clock = "fresh"
  /\ core \in [up : {TRUE}, restarted : {FALSE},
                route : IF Scenario = "receipt" THEN {"source","automatic","manual"} ELSE {"source"}]
  /\ faults = {}

(* applySourceItem and owner edits change the ledger independently of the reading queue. *)
ParentChanges ==
  /\ core.up /\ Mutable /\ ~matter.closed /\ matter.parent < 3
  /\ matter' = [matter EXCEPT !.parent = @ + 1]
  /\ UNCHANGED <<reader,row,writer,posted,clock,core,faults>>
ConflictChanges ==
  /\ core.up /\ Scenario = "hold" /\ ~matter.closed /\ matter.conflict < 2
  /\ matter' = [matter EXCEPT !.conflict = @ + 1]
  /\ UNCHANGED <<reader,row,writer,posted,clock,core,faults>>
CloseTarget ==
  /\ core.up /\ Scenario # "receipt" /\ ~matter.closed
  /\ matter' = [matter EXCEPT !.closed = TRUE, !.timer = IF Has("cleanup") /\ @ # "none" THEN "cancelled" ELSE @]
  /\ row' = [d \in Drafts |-> IF Pending(d) /\ Has("cleanup") THEN [row[d] EXCEPT !.state = "denied"] ELSE row[d]]
  /\ UNCHANGED <<reader,writer,posted,clock,core,faults>>

(* The 15 s tick uses the same release and withdrawal steps as an owner edit. *)
Release ==
  /\ core.up /\ reader.phase = "held" /\ Ready /\ ~matter.closed /\ Has("release")
  /\ reader' = [reader EXCEPT !.phase = "ready"]
  /\ UNCHANGED <<matter,row,writer,posted,clock,core,faults>>
Retire ==
  /\ core.up /\ reader.phase = "held" /\ matter.closed
  /\ reader' = [reader EXCEPT !.phase = "done"]
  /\ UNCHANGED <<matter,row,writer,posted,clock,core,faults>>
Withdraw ==
  /\ core.up /\ Pending("answer") /\ ~Current /\ ~matter.closed /\ Has("withdraw")
  /\ row' = [row EXCEPT !["answer"] = Empty]
  /\ reader' = IF reader.pointer \/ Has("pointer") THEN Waiting ELSE reader
  /\ UNCHANGED <<matter,writer,posted,clock,core,faults>>

(* The task ticket, the parent read, the target read and the agent's draft are separated by awaits. *)
ReadStarts ==
  /\ core.up /\ reader.phase = "ready" /\ ~matter.closed
  /\ reader' = IF ~Ready /\ Has("snapshot") THEN Waiting
               ELSE IF row["answer"].state # "missing" THEN [reader EXCEPT !.phase = "done"]
               ELSE [reader EXCEPT !.phase = "reading", !.ticket = Proof]
  /\ UNCHANGED <<matter,row,writer,posted,clock,core,faults>>
ReadParent ==
  /\ core.up /\ reader.phase = "reading" /\ ~matter.closed
  /\ reader' = IF Ready THEN [reader EXCEPT !.phase = "target"] ELSE Waiting
  /\ UNCHANGED <<matter,row,writer,posted,clock,core,faults>>
ReadTarget ==
  /\ core.up /\ reader.phase = "target" /\ ~matter.closed
  /\ reader' = IF reader.ticket = Proof THEN [reader EXCEPT !.phase = "writing"] ELSE Waiting
  /\ faults' = IF reader.ticket = Proof /\ ~Ready THEN faults \cup {"ticket"} ELSE faults
  /\ UNCHANGED <<matter,row,writer,posted,clock,core>>
DraftSaved ==
  /\ core.up /\ reader.phase = "writing" /\ ~matter.closed
  /\ IF Current THEN /\ row' = [row EXCEPT !["answer"].state = "draft"]
                     /\ reader' = [reader EXCEPT !.phase = "saved"]
     ELSE /\ reader' = Waiting /\ UNCHANGED row
  /\ UNCHANGED <<matter,writer,posted,clock,core,faults>>
PointerSaved ==
  /\ core.up /\ reader.phase = "saved" /\ ~matter.closed
  /\ reader' = IF Current THEN [reader EXCEPT !.phase = "done", !.pointer = TRUE] ELSE Waiting
  /\ UNCHANGED <<matter,row,writer,posted,clock,core,faults>>

(* The reminder has its own idempotency key and may be offered before the answer. *)
TimerDue ==
  /\ core.up /\ matter.timer = "scheduled" /\ ~matter.closed
  /\ matter' = [matter EXCEPT !.timer = "queued"]
  /\ UNCHANGED <<reader,row,writer,posted,clock,core,faults>>
ReminderSaved ==
  /\ core.up /\ matter.timer = "queued" /\ row["reminder"].state = "missing" /\ ~matter.closed
  /\ row' = [row EXCEPT !["reminder"].state = "draft"]
  /\ UNCHANGED <<reader,matter,writer,posted,clock,core,faults>>
(* Lowered covers the effective session level, contact or action policy, and turning initiative off. *)
ChangeConversation ==
  /\ core.up /\ Competing /\ clock \in {"fresh","lowered"}
  /\ clock' \in IF clock = "lowered" THEN {"restored"} ELSE {"lowered","newer","late"}
  /\ UNCHANGED <<matter,reader,row,writer,posted,core,faults>>

(* sessionAllowed's synchronous permit runs in claimSubmission and once more after channel checks. *)
DirectWaiting(d) == d = "reminder" /\ Pending("answer")
Blocked(d) == (Has("priority") /\ DirectWaiting(d))
           \/ (Has("serial") /\ row[Other(d)].state \in {"submitted","confirmed","unknown"})
Claim(d) ==
  /\ core.up /\ row[d].state = "draft" /\ writer[d] = "idle"
  /\ LET eligible == ~matter.closed /\ clock = "fresh" /\ ~Blocked(d)
                     /\ (d = "reminder" \/ Current \/ ~Has("claim"))
     IN /\ row' = [row EXCEPT ![d].state = IF eligible THEN "submitted" ELSE "owner"]
        /\ writer' = [writer EXCEPT ![d] = IF eligible THEN "checking" ELSE "idle"]
        /\ faults' = IF eligible /\ d = "answer" /\ ~Current THEN faults \cup {"claim"} ELSE faults
  /\ UNCHANGED <<matter,reader,posted,clock,core>>

(* Only an explicit refusal before the provider call may return an unwritten row to the owner. *)
Post(d) ==
  /\ core.up /\ writer[d] = "checking"
  /\ LET reason == CASE matter.closed -> "closed"
                      [] d = "answer" /\ ~Current -> "reopen"
                      [] clock # "fresh" -> clock
                      [] DirectWaiting(d) -> "priority"
                      [] OTHER -> "ok"
         allowed == reason = "ok" \/ ~Has(reason)
     IN /\ writer' = [writer EXCEPT ![d] = IF allowed THEN "sent" ELSE "idle"]
        /\ posted' = [posted EXCEPT ![d] = IF allowed THEN @ + 1 ELSE @]
        /\ row' = [row EXCEPT ![d].state = IF allowed THEN @ ELSE IF matter.closed THEN "denied" ELSE "owner"]
        /\ faults' = IF allowed /\ reason # "ok" THEN faults \cup {reason} ELSE faults
  /\ UNCHANGED <<matter,reader,clock,core>>
ReadBack(d) ==
  /\ core.up /\ writer[d] = "sent"
  /\ row' \in {[row EXCEPT ![d].state = "confirmed"], [row EXCEPT ![d].state = "unknown"]}
  /\ writer' = [writer EXCEPT ![d] = "idle"]
  /\ UNCHANGED <<matter,reader,posted,clock,core,faults>>

(* An interrupted claim may or may not have reached the provider. An approval or sweep never reissues it. *)
Crash ==
  /\ core.up /\ ~core.restarted
  /\ core' = [core EXCEPT !.up = FALSE]
  /\ writer' = [d \in Drafts |-> "idle"]
  /\ reader' = IF reader.phase \in {"reading","target","writing","saved"}
               THEN [reader EXCEPT !.phase = "ready"] ELSE reader
  /\ UNCHANGED <<matter,row,posted,clock,faults>>
Restart ==
  /\ ~core.up
  /\ core' = [core EXCEPT !.up = TRUE, !.restarted = TRUE]
  /\ UNCHANGED <<matter,reader,row,writer,posted,clock,faults>>
LookupAllowed(d) ==
  /\ core.up /\ row[d].state \in {"submitted","unknown"} /\ ~row[d].asked
  /\ (Has("allRoutes") \/ core.route = "source")
  /\ (writer[d] = "idle" \/ ~Has("active"))
Lookup(d) ==
  /\ LookupAllowed(d)
  /\ LET channel == IF Has("route") THEN core.route ELSE "manual"
         found == channel = core.route /\ row[d].visible
     IN /\ row' = [row EXCEPT ![d].state = IF found THEN "confirmed" ELSE "unknown", ![d].asked = TRUE]
        /\ faults' = IF channel # core.route THEN faults \cup {"route"} ELSE faults
  /\ UNCHANGED <<matter,reader,writer,posted,clock,core>>
ReceiptAppears(d) ==
  /\ core.up /\ row[d].state = "unknown" /\ posted[d] > 0 /\ ~row[d].visible
  /\ row' = [row EXCEPT ![d].visible = TRUE, ![d].asked = IF Has("later") THEN FALSE ELSE @]
  /\ UNCHANGED <<matter,reader,writer,posted,clock,core,faults>>
RetryUnknown(d) ==
  /\ ~Has("retry") /\ core.up /\ row[d].state = "unknown" /\ posted[d] < 2
  /\ row' = [row EXCEPT ![d] = [Empty EXCEPT !.state = "draft"]]
  /\ UNCHANGED <<matter,reader,writer,posted,clock,core,faults>>

Service == Release \/ Retire \/ Withdraw \/ ReadStarts \/ ReadParent \/ ReadTarget \/ DraftSaved \/ PointerSaved
        \/ Restart \/ \E d \in Drafts : Claim(d) \/ Post(d) \/ ReadBack(d) \/ Lookup(d)
Idle == UNCHANGED vars
Next == Service \/ ParentChanges \/ ConflictChanges \/ CloseTarget \/ TimerDue \/ ReminderSaved
     \/ ChangeConversation \/ Crash \/ (\E d \in Drafts : ReceiptAppears(d) \/ RetryUnknown(d))
     \/ Idle
Spec == Init /\ [][Next]_vars /\ WF_vars(Service)

TicketRequiresClosure == "ticket" \notin faults
OnlyClaimReady == "claim" \notin faults
NoLostReply == ~matter.closed /\ reader.phase = "done" => row["answer"].state # "missing"
CanRehold == core.up /\ Pending("answer") /\ ~Current /\ ~matter.closed => ENABLED Withdraw
Notice == IF reader.phase = "held" /\ Has("notice") THEN "prerequisite" ELSE "none"
HoldVisible == reader.phase = "held" /\ ~matter.closed => Notice = "prerequisite"
CanRelease == core.up /\ reader.phase = "held" /\ ~matter.closed /\ Ready => ENABLED Release
ClosedStopsWork == matter.closed => matter.timer \in {"none","cancelled"} /\ (\A d \in Drafts : ~Pending(d)) /\ "closed" \notin faults
NoStaleProof == "reopen" \notin faults
NoLateSend == "late" \notin faults
NoOldHead == "newer" \notin faults
NoOldLevel == "lowered" \notin faults /\ "restored" \notin faults
AnswerFirst == "priority" \notin faults
OneCopy == posted["answer"] + posted["reminder"] <= 1
LiveWriterOwnsClaim == \A d \in Drafts : writer[d] # "idle" => row[d].state = "submitted"
OriginalChannel == "route" \notin faults
(* Both feeds are queried for the corresponding session and stream, within the seven-day review window. *)
InReview(d) == row[d].state = "unknown" /\ (core.route = "source" \/ Has("chatNotice"))
UnknownVisible == \A d \in Drafts : row[d].state = "unknown" => InReview(d)
CanRecover == \A d \in Drafts : core.up /\ writer[d] = "idle" /\
    (row[d].state = "submitted" \/ (row[d].state = "unknown" /\ row[d].visible)) => LookupAllowed(d)
(* The service runs again and external changes are bounded. A closed target owes no reply.
   An open target eventually has a live draft, a recorded outcome or a visible hold. *)
AnswerAccountedFor == matter.closed \/ (Notice = "prerequisite" /\ ~Ready)
                   \/ InReview("answer") \/ row["answer"].state \in {"owner","confirmed","denied"}
Progress == <>[]AnswerAccountedFor
=============================================================================
