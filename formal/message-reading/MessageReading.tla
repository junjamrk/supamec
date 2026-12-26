--------------------------- MODULE MessageReading ---------------------------
(* One direct conversation on one installed source, and the messages the other person sends in it: from the source
   to the store, the inbox and the reader, up to the moment a reply is handed to the outbound gate.
   README.md maps every step to its function and says what is left out.

   One step here is one stretch of code between two waits that can really last. Core is one process with
   synchronous SQL, so nothing else in Core runs inside such a stretch. A crash can fall between two commits. *)
EXTENDS Integers, FiniteSets

CONSTANTS
  Msgs,          \* 1..n, in the order in which they are written
  Poll,          \* deliveryMode "poll". Otherwise "push" with watchResume "history", like every push source in packs/
  Overlap,       \* a poll goes back a minute before the last one. It does once the owner has allowed history, and not otherwise
  Resent,        \* an edit comes as the same message with other text. Otherwise the source reports it as an edit
  Private,       \* the conversation is kept on this Mac and the reader is not local
  DuringScan,    \* messages may be written while the source is still going through its history
  Crashes, Drops, Slow, Failures, Changes, Edits, Late,   \* how often each of these may happen
  Break,         \* checks taken out of the code, to see a rule fail
  Repair         \* findings taken as repaired. {} is the code as it is

VARIABLES
  \* One record per message, for the text it has now.
  \*   at the source:
  \*     at        "unsent", "hidden" (written, the source does not show it yet), "out" (shown, not in Core), "in" (stored)
  \*     fresh     written while the source was connected, and that connection has lasted since
  \*     old       its time is before the start of the last finished poll
  \*     gap       a recorded gap covers its time, so repairKnownGap asks for it
  \*     passed    the saved position is past it although it is not stored, so nothing asks for it again
  \*     edit      "none", "out" (changed at the source), "in" (the new text is stored and is what is read now)
  \*   in the database:
  \*     tag       receipt.live in its inbox entry: Core stored it as arriving live
  \*     inbox     inbox_entries.status: "none", "queued", "leased" (what it leads to is written, the entry not yet), "done"
  \*     lane      reading_items.lane, "none" without a row
  \*     judged    judged_at is set
  \*     reads     how often this text was judged, for the rules
  \*     deep      deep_at is set
  \*     wait      judge_wait or deep_wait of the stage it is in: "none", "permission", "failed", "privacy"
  \*     replies   drafts handed to the outbound gate for this message
  \*   in memory:
  \*     tries     outdatedAnswers
  m,
  blind,       \* lostSince: the push source dropped in this run of Core, and the time since then will be recorded as a gap
  conn,        \* the runner: "off", "scan" (connected, going through history), "on"
  managed,     \* SourceService counts the source as mounted. Without it scopeFor names no conversation
  worker,      \* the inbox worker: "idle", or "waiting" for an arrival that calls the network
  refused,     \* ChatWorker.refused has the conversation: no job is planned for it
  job,         \* the live slot. m = 0 when it is free. stage "judge" or "deep". step "asking", "handing" (readingDraft runs), "handed"
               \*   stale: what the agent was given has changed. gone: the message was edited
  left,        \* how often each outside event may still happen
  offence      \* only for the rules

vars == <<m, blind, conn, managed, worker, refused, job, left, offence>>

New == [at |-> "unsent", fresh |-> FALSE, old |-> FALSE, gap |-> FALSE, passed |-> FALSE, edit |-> "none", tag |-> FALSE, inbox |-> "none",
        lane |-> "none", judged |-> FALSE, reads |-> 0, deep |-> FALSE, wait |-> "none", replies |-> 0, tries |-> 0]
Free == [m |-> 0, stage |-> "none", step |-> "none", stale |-> FALSE, gone |-> FALSE]

Init ==
  /\ m = [i \in Msgs |-> New]
  /\ blind = FALSE /\ conn = "off" /\ managed = FALSE /\ worker = "idle" /\ refused = FALSE /\ job = Free
  /\ left = [crash |-> Crashes, drop |-> Drops, slow |-> Slow, fail |-> Failures, change |-> Changes, edit |-> Edits, late |-> Late]
  /\ offence = {}

Spend(what) == left[what] > 0 /\ left' = [left EXCEPT ![what] = @ - 1]
Set(i, r) == m' = [m EXCEPT ![i] = r]

\* The worker writes what an entry leads to and then the entry, with no wait between. Only a crash can come in between.
Quiet == \A i \in Msgs : m[i].inbox # "leased"

-----------------------------------------------------------------------------
(* The other person and the source *)

Write(i) ==
  /\ Quiet /\ m[i].at = "unsent" /\ \A k \in Msgs : k < i => m[k].at # "unsent"
  /\ conn = "scan" => DuringScan
  /\ \/ Set(i, [m[i] EXCEPT !.at = "out", !.fresh = conn # "off"]) /\ UNCHANGED left
     \/ Poll /\ Spend("late") /\ Set(i, [m[i] EXCEPT !.at = "hidden", !.fresh = conn # "off"])
  /\ UNCHANGED <<blind, conn, managed, worker, refused, job, offence>>

\* The source shows a message it did not show before. This takes less than the minute by which polls overlap.
Appears(i) ==
  /\ Quiet /\ m[i].at = "hidden"
  /\ Set(i, [m[i] EXCEPT !.at = "out"])
  /\ UNCHANGED <<blind, conn, managed, worker, refused, job, left, offence>>

Edit(i) ==
  /\ Quiet /\ m[i].at = "in" /\ m[i].edit = "none" /\ conn = "on" /\ Spend("edit")
  /\ Set(i, [m[i] EXCEPT !.edit = "out"])
  /\ UNCHANGED <<blind, conn, managed, worker, refused, job, offence>>

-----------------------------------------------------------------------------
(* SourceRunner *)

\* Store.ingest, ChatQueue.put and the inbox entry, in one transaction.
Stored(r, live) == [r EXCEPT !.at = "in", !.tag = live, !.inbox = "queued"]

\* ChatWorker.registered: seed, seedArtifacts, ReadingWork.register and wake. Every stored message without a row gets one.
\* `first`: this version was not known in this run of Core.
Registered(t, first) ==
  [i \in Msgs |->
    LET r == IF t[i].at = "in" /\ t[i].lane = "none"
             THEN [t[i] EXCEPT !.lane = IF "lane" \in Repair /\ t[i].tag /\ t[i].inbox = "queued" THEN "live" ELSE "history"] ELSE t[i]
    IN [r EXCEPT !.wait = IF @ = "failed" \/ (first /\ @ \in {"permission", "privacy"}) THEN "none" ELSE @]]

\* connect() up to the history scan. The time without a connection is recorded first (recordInterruption). A source
\* that is not mounted yet registers nothing here.
Connect ==
  /\ Quiet /\ conn = "off" /\ conn' = "scan"
  /\ LET t == [i \in Msgs |-> [m[i] EXCEPT !.gap = @ \/ (blind /\ m[i].at # "in")]]
     IN m' = IF managed THEN Registered(t, FALSE) ELSE t
  /\ blind' = FALSE
  /\ UNCHANGED <<managed, worker, refused, job, left, offence>>

\* What a finished scan leaves of a message the source did not show yet. Without the overlap no later scan asks for its time.
Unseen(r) == [r EXCEPT !.old = TRUE, !.passed = ~Overlap /\ "lost" \notin Repair]

\* The scan has stored what was written before this connection, as history. Then ready(), which clears "permission", and
\* on the first connection SourceService sets entry.mounted and resumeProjections registers, in one stretch.
ScanEnds ==
  LET read == [i \in Msgs |-> IF m[i].fresh \/ m[i].passed THEN m[i] ELSE IF m[i].at = "out" THEN Stored(m[i], FALSE)
                               ELSE IF m[i].at = "hidden" THEN Unseen(m[i]) ELSE m[i]]
      ready == [i \in Msgs |-> [read[i] EXCEPT !.wait = IF @ = "permission" THEN "none" ELSE @]]
  IN /\ Quiet /\ conn = "scan" /\ conn' = "on" /\ managed' = TRUE
     /\ m' = IF managed THEN ready ELSE Registered(read, TRUE)
     /\ UNCHANGED <<blind, worker, refused, job, left, offence>>

\* live(): a pushed message. A source that catches up from history does not move that stream's saved position.
Push(i) ==
  /\ ~Poll /\ Quiet /\ conn # "off" /\ m[i].at = "out" /\ m[i].fresh
  /\ m' = [k \in Msgs |-> IF k = i THEN Stored(m[k], TRUE)
                          ELSE IF "position" \in Break /\ k < i /\ m[k].at = "out" /\ ~m[k].gap THEN [m[k] EXCEPT !.passed = TRUE] ELSE m[k]]
  /\ UNCHANGED <<blind, conn, managed, worker, refused, job, left, offence>>

\* pollSync: everything the source shows. Live is what was written since the start of the poll before.
PollPass ==
  /\ Poll /\ Quiet /\ conn = "on" /\ \E i \in Msgs : m[i].at \in {"out", "hidden"} /\ ~m[i].passed
  /\ m' = [i \in Msgs |-> IF m[i].passed THEN m[i] ELSE IF m[i].at = "out" THEN Stored(m[i], IF "late" \in Repair THEN m[i].fresh ELSE ~m[i].old)
                          ELSE IF m[i].at = "hidden" THEN Unseen(m[i]) ELSE m[i]]
  /\ UNCHANGED <<blind, conn, managed, worker, refused, job, left, offence>>

\* The new text is stored: the old row is excluded and the edit takes its place (withdrawn, replaceRevision, received).
\* An edit the source reports arrives like a message. One found because the text differs is stored with live = false.
EditStored(i) ==
  /\ Quiet /\ conn = "on" /\ m[i].edit = "out"
  /\ LET live == IF Resent /\ "edit" \notin Repair THEN FALSE ELSE m[i].tag
         r == [Stored(m[i], live) EXCEPT !.edit = "in", !.lane = "none", !.judged = FALSE, !.reads = 0, !.deep = FALSE, !.wait = "none", !.tries = 0]
     IN /\ Set(i, r)
        /\ offence' = offence \cup (IF m[i].tag /\ ~live THEN {"edit became history"} ELSE {})
  /\ job' = IF job.m = i THEN [job EXCEPT !.gone = TRUE] ELSE job
  /\ UNCHANGED <<blind, conn, managed, worker, refused, left>>

\* disconnect(), after a watch that ended, a failed poll or a status that says offline.
Unconnected(t) == [i \in Msgs |-> [t[i] EXCEPT !.fresh = FALSE]]
Drop ==
  /\ Quiet /\ conn # "off" /\ Spend("drop") /\ conn' = "off"
  /\ m' = Unconnected(m) /\ blind' = ~Poll
  /\ UNCHANGED <<managed, worker, refused, job, offence>>

-----------------------------------------------------------------------------
(* InboxWorker *)

\* An entry whose handler calls the network, as the renewal of a subscription does.
WorkerWaits ==
  /\ Quiet /\ worker = "idle" /\ Spend("slow") /\ worker' = "waiting"
  /\ UNCHANGED <<m, blind, conn, managed, refused, job, offence>>
WorkerGoesOn ==
  /\ Quiet /\ worker = "waiting" /\ worker' = "idle"
  /\ UNCHANGED <<m, blind, conn, managed, refused, job, left, offence>>

\* consider(): the row is inserted, or ignored if there is one. Without a conversation nobody reads here, and the entry is
\* over. The connector of an unmounted source is known from the start of its first scan; before that the entry waits.
Handle(i) ==
  LET r == m[i]
      row == IF r.lane = "none" \/ "once" \in Break
             THEN [r EXCEPT !.lane = IF r.tag THEN "live" ELSE "history", !.judged = FALSE, !.deep = FALSE] ELSE r
  IN /\ Quiet /\ worker = "idle" /\ r.inbox = "queued"
     /\ managed \/ (conn = "scan" /\ "lane" \notin Repair)
     /\ Set(i, [IF managed THEN row ELSE r EXCEPT !.inbox = "leased"])
     /\ UNCHANGED <<blind, conn, managed, worker, refused, job, left, offence>>

\* commitBatchFenced
Commit(i) ==
  /\ m[i].inbox = "leased" /\ Set(i, [m[i] EXCEPT !.inbox = "done"])
  /\ UNCHANGED <<blind, conn, managed, worker, refused, job, left, offence>>

-----------------------------------------------------------------------------
(* The reader: ChatWorker.arm and run, createBatchReader, readDetail *)

\* ReadingWork.next: a message that is not excluded, does not wait, and has a stage to go.
Due(i) == m[i].lane = "live" /\ m[i].wait = "none" /\ ~m[i].deep
Planned(i) == managed /\ Due(i) /\ (~refused \/ "refused" \in Repair)

Start(i) ==
  /\ Quiet /\ job.m = 0 /\ Planned(i)
  /\ job' = [Free EXCEPT !.m = i, !.stage = IF m[i].judged THEN "deep" ELSE "judge", !.step = "asking"]
  /\ UNCHANGED <<m, blind, conn, managed, worker, refused, left, offence>>

\* A page about the person, a card, a file or another message the agent was given is different now.
MaterialChanges ==
  /\ Quiet /\ job.m # 0 /\ job.step # "handed" /\ ~job.stale /\ Spend("change")
  /\ job' = [job EXCEPT !.stale = TRUE]
  /\ UNCHANGED <<m, blind, conn, managed, worker, refused, offence>>

\* ReadingWork.outdated: asked again, and the third time it waits.
Outdated(r) == IF r.tries >= 2 /\ "bound" \notin Break THEN [r EXCEPT !.tries = 0, !.wait = "permission"] ELSE [r EXCEPT !.tries = @ + 1]

Newest(i) == \A k \in Msgs : k > i => m[k].at # "in"

\* The agent has answered. What it was given is checked again in the same stretch as what is stored.
Answered ==
  LET i == job.m  r == m[i]  unchecked == "current" \in Break IN
  /\ Quiet /\ job.step = "asking"
  /\ IF job.gone THEN job' = Free /\ UNCHANGED <<m, refused, offence>>
     ELSE IF Private
     THEN job' = Free /\ refused' = TRUE /\ Set(i, [r EXCEPT !.wait = "privacy"]) /\ UNCHANGED offence
     ELSE IF job.stale /\ ~unchecked
     THEN job' = Free /\ Set(i, Outdated(r)) /\ UNCHANGED <<refused, offence>>
     ELSE IF job.stage = "judge"
     THEN /\ job' = Free /\ Set(i, [r EXCEPT !.judged = TRUE, !.reads = @ + 1, !.tries = 0]) /\ UNCHANGED refused
          /\ offence' = offence \cup (IF job.stale THEN {"judged on old material"} ELSE {})
     ELSE /\ UNCHANGED <<refused, offence>>
          /\ IF r.edit = "in" THEN job' = Free /\ Set(i, [r EXCEPT !.deep = TRUE])       \* an edited message gets no draft
             ELSE job' = [job EXCEPT !.step = "handing"] /\ UNCHANGED m
  /\ UNCHANGED <<blind, conn, managed, worker, left>>

\* readingDraft asks the source several times. The last check and the draft are one stretch. If it is refused, readDetail
\* closes the stage all the same.
HandedOver ==
  LET i == job.m  r == m[i]
      over == job' = Free /\ Set(i, [r EXCEPT !.deep = TRUE])
  IN
  /\ Quiet /\ job.step = "handing"
  /\ IF job.gone THEN job' = Free /\ UNCHANGED <<m, offence>>
     ELSE IF ~Newest(i) \/ (r.replies > 0 /\ "previous" \notin Break) THEN over /\ UNCHANGED offence
     ELSE IF job.stale /\ "handover" \notin Break
     THEN IF "handover" \in Repair THEN job' = Free /\ Set(i, Outdated(r)) /\ UNCHANGED offence
          ELSE over /\ offence' = offence \cup {"reply dropped"}
     ELSE /\ Set(i, [r EXCEPT !.replies = @ + 1]) /\ job' = [job EXCEPT !.step = "handed"]
          /\ offence' = offence \cup (IF job.stale THEN {"reply from old material"} ELSE {})
  /\ UNCHANGED <<blind, conn, managed, worker, refused, left>>

\* finishStage, once the gate has answered: at the latest after the undo window.
StageEnds ==
  /\ Quiet /\ job.step = "handed" /\ job' = Free
  /\ IF job.gone THEN UNCHANGED m ELSE Set(job.m, [m[job.m] EXCEPT !.deep = TRUE])
  /\ UNCHANGED <<blind, conn, managed, worker, refused, left, offence>>

\* "failed": the agent did not answer in time or not usably. "permission": something threw, such as one call to the source.
Fails ==
  /\ Quiet /\ job.step \in {"asking", "handing"} /\ Spend("fail") /\ job' = Free
  /\ \E why \in {"failed", "permission"} :
       /\ job.step = "handing" => why = "permission"
       /\ IF job.gone THEN UNCHANGED m
          ELSE Set(job.m, [m[job.m] EXCEPT !.wait = IF "said" \in Break THEN "lost" ELSE why])
  /\ UNCHANGED <<blind, conn, managed, worker, refused, offence>>

\* The history lane has its own slot and only judges here. It drafts nothing, and its failures are not shown.
ReadHistory(i) ==
  /\ Quiet /\ managed /\ ~refused /\ m[i].lane = "history" /\ ~m[i].judged /\ m[i].wait = "none"
  /\ IF Private THEN Set(i, [m[i] EXCEPT !.wait = "privacy"]) /\ refused' = TRUE
     ELSE Set(i, [m[i] EXCEPT !.judged = TRUE, !.reads = @ + 1]) /\ UNCHANGED refused
  /\ UNCHANGED <<blind, conn, managed, worker, job, left, offence>>

\* Not in the code: what a repair of "parked" would do.
TriedAgain(i) ==
  /\ "parked" \in Repair /\ Quiet /\ m[i].wait \in {"failed", "permission"} /\ Set(i, [m[i] EXCEPT !.wait = "none"])
  /\ UNCHANGED <<blind, conn, managed, worker, refused, job, left, offence>>

-----------------------------------------------------------------------------
(* Core dies and starts again. InboxWorker releases the leases of the process before it. *)
Crash ==
  /\ Spend("crash")
  /\ m' = [i \in Msgs |-> [Unconnected(m)[i] EXCEPT !.tries = 0, !.inbox = IF @ = "leased" THEN "queued" ELSE @]]
  /\ blind' = FALSE /\ conn' = "off" /\ managed' = FALSE /\ worker' = "idle" /\ refused' = FALSE /\ job' = Free
  /\ UNCHANGED offence

Next ==
  \/ \E i \in Msgs : Write(i)
  \/ \E i \in Msgs : Appears(i)
  \/ \E i \in Msgs : Edit(i)
  \/ Connect \/ ScanEnds \/ PollPass \/ Drop
  \/ \E i \in Msgs : Push(i)
  \/ \E i \in Msgs : EditStored(i)
  \/ WorkerWaits \/ WorkerGoesOn
  \/ \E i \in Msgs : Handle(i)
  \/ \E i \in Msgs : Commit(i)
  \/ \E i \in Msgs : Start(i)
  \/ MaterialChanges \/ Answered \/ HandedOver \/ StageEnds \/ Fails
  \/ \E i \in Msgs : ReadHistory(i)
  \/ \E i \in Msgs : TriedAgain(i)
    \/ Crash

Spec == Init /\ [][Next]_vars

(* What the source, Core and the agent do without the owner. *)
FairSpec ==
  /\ Spec /\ WF_vars(Connect) /\ WF_vars(ScanEnds) /\ WF_vars(PollPass) /\ WF_vars(WorkerGoesOn)
  /\ WF_vars(Answered) /\ WF_vars(HandedOver) /\ WF_vars(StageEnds)
  /\ \A i \in Msgs : /\ WF_vars(Appears(i)) /\ WF_vars(Push(i)) /\ WF_vars(EditStored(i)) /\ WF_vars(Handle(i)) /\ WF_vars(Commit(i))
                     /\ SF_vars(Start(i)) /\ WF_vars(ReadHistory(i)) /\ WF_vars(TriedAgain(i))

-----------------------------------------------------------------------------
(* The rules *)

\* readingNotices: live, and one of the reasons it has words for.
Shown(i) == m[i].lane = "live" /\ m[i].wait \in {"failed", "permission", "privacy"}

NothingSkipped == \A i \in Msgs : ~m[i].passed
ReadOnce == \A i \in Msgs : m[i].reads <= 1
JudgedOnCurrent == "judged on old material" \notin offence
HandedOnCurrent == "reply from old material" \notin offence
OneReply == \A i \in Msgs : m[i].replies <= 1
\* A live message that is not read has somebody who will take it, or the owner sees that it is not read. While the source
\* is not connected, the source itself is shown as not connected.
NotReadIsShown ==
  \A i \in Msgs : m[i].at = "in" /\ m[i].tag /\ ~m[i].deep /\ conn = "on" =>
    m[i].inbox \in {"queued", "leased"} \/ job.m = i \/ Planned(i) \/ Shown(i) \/ m[i].lane = "history"
AskedAtMostThreeTimes == \A i \in Msgs : m[i].tries <= 2

LiveStaysLive == \A i \in Msgs : m[i].at = "in" /\ m[i].tag => m[i].lane # "history"
ConnectedMeansLive == \A i \in Msgs : m[i].at = "in" /\ m[i].fresh /\ m[i].edit = "none" => m[i].tag
EditKeepsLane == "edit became history" \notin offence
NoReplyDropped == "reply dropped" \notin offence

InCore(i) == m[i].at = "in"
\* Each one ends as judged or shown, also after crashes and drops.
EveryMessageEnds == \A i \in Msgs : InCore(i) ~> (m[i].judged \/ Shown(i))
\* And without another drop or restart it is judged.
FailureIsTriedAgain == \A i \in Msgs : InCore(i) ~> m[i].judged
EveryMessageIsStored == \A i \in Msgs : (m[i].at \in {"out", "hidden"}) ~> InCore(i)
=============================================================================
