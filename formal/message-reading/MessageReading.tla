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
  Resent,        \* an edit comes as the same message with other text. Otherwise the source reports it as an edit
  Private,       \* the conversation is kept on this Mac and the reader is not local
  DuringScan,    \* messages may be written while the source is still going through its history
  Crashes, Drops, Slow, Failures, Changes, Edits, Late,   \* how often each of these may happen
  LevelChanges,  \* the owner changes how far the agent may go while a reply is being handed over
  SignIns,       \* the installed account signs in under another grant
  ArrivalFailures, \* how often handling an inbox receipt throws before it has a reading row
  ReplayWindows, \* zero or more hours of delayed arrivals, the first of them checked every other pass
  Retries,       \* how often a failed call is tried again by time (retryWaits)
  Break          \* checks taken out of the code, to see a rule fail. {} is the code as it is

VARIABLES
  \* One record per message, for the text it has now.
  \*   at the source:
  \*     at        "unsent", "hidden" (written, the source does not show it yet), "out" (shown, not in Core), "in" (stored)
  \*     fresh     written while the source was connected, and that connection has lasted since
  \*     window    0 inside the forward overlap, then the number of the hour a replay can find it in
  \*     old       its time is before the start of the last finished poll
  \*     gap       a recorded gap covers its time, so repairKnownGap asks for it
  \*     passed    the saved position is past it although it is not stored, so nothing asks for it again
  \*     edit      "none", "out" (changed at the source), "in" (the new text is stored and is what is read now)
  \*   in the database:
  \*     tag       receipt.live in its inbox entry: Core stored it as arriving live
  \*     inbox     inbox_entries.status: "none", "queued", "leased" (what it leads to is written, the entry not yet), "done"
  \*     errors    failure_count for the receipt. Waiting for the source never adds to this count
  \*     lane      reading_items.lane, "none" without a row
  \*     judged    judged_at is set
  \*     reads     how often this text was judged under this grant, for the rules
  \*     deep      deep_at is set
  \*     wait      judge_wait or deep_wait of the stage it is in: "none", "permission", "failed", "privacy"
  \*     replies   drafts handed to the outbound gate for this message
  \*   in memory:
  \*     tries     outdatedAnswers
  \*     failed    how often the stage it is in has failed, and
  \*     retry     whether a time is set at which it is tried again (retries)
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

New == [at |-> "unsent", fresh |-> FALSE, old |-> FALSE, window |-> 0, gap |-> FALSE, passed |-> FALSE, edit |-> "none", tag |-> FALSE, inbox |-> "none", errors |-> 0,
        lane |-> "none", judged |-> FALSE, reads |-> 0, deep |-> FALSE, wait |-> "none", replies |-> 0, tries |-> 0, failed |-> 0, retry |-> FALSE]
Free == [m |-> 0, stage |-> "none", step |-> "none", stale |-> FALSE, level |-> FALSE, gone |-> FALSE]

Init ==
  /\ m = [i \in Msgs |-> New]
  /\ blind = FALSE /\ conn = "off" /\ managed = FALSE /\ worker = "idle" /\ refused = FALSE /\ job = Free
  /\ left = [crash |-> Crashes, drop |-> Drops, slow |-> Slow, fail |-> Failures, change |-> Changes, edit |-> Edits, late |-> Late, turn |-> 1, arrival |-> ArrivalFailures, signIn |-> SignIns, level |-> LevelChanges]
  /\ offence = {}

Spend(what) == left[what] > 0 /\ left' = [left EXCEPT ![what] = @ - 1]
Set(i, r) == m' = [m EXCEPT ![i] = r]

\* The worker writes what an entry leads to and then the entry, with no wait between. Only a crash can come in between.
Quiet == \A i \in Msgs : m[i].inbox # "leased"

\* ReadingWork.next: a message that is not excluded, does not wait, and has a stage to go.
Due(r) == r.lane = "live" /\ r.wait = "none" /\ ~r.deep

\* The end of ChatWorker.arm: in a conversation that is refused, each live message that is still to be read says why it is not.
Armed(t, no) == [i \in Msgs |-> IF no /\ Due(t[i]) /\ "withheld" \notin Break THEN [t[i] EXCEPT !.wait = "privacy"] ELSE t[i]]

-----------------------------------------------------------------------------
(* The other person and the source *)

Write(i) ==
  /\ Quiet /\ m[i].at = "unsent" /\ \A k \in Msgs : k < i => m[k].at # "unsent"
  /\ conn = "scan" => DuringScan
  /\ \/ Set(i, [m[i] EXCEPT !.at = "out", !.fresh = conn # "off"]) /\ UNCHANGED left
     \/ Poll /\ Spend("late") /\ Set(i, [m[i] EXCEPT !.at = "hidden", !.fresh = conn # "off"])
  /\ UNCHANGED <<blind, conn, managed, worker, refused, job, offence>>

\* The source shows a message it did not show before.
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
Stored(r, live) == [r EXCEPT !.at = "in", !.tag = live, !.inbox = "queued", !.errors = 0]

\* ChatWorker.registered: takeLiveArrivals, ReadingWork.register and wake. Every stored message without a row gets one. What
\* arrived live and is still in the inbox gets it as live, the rest as history.
\* `first`: this version was not known in this run of Core.
Registered(t, first) ==
  [i \in Msgs |->
    LET r == IF t[i].at = "in" /\ t[i].lane = "none"
             THEN [t[i] EXCEPT !.lane = IF t[i].tag /\ t[i].inbox # "done" /\ "lane" \notin Break THEN "live" ELSE "history"] ELSE t[i]
    IN IF r.wait = "failed" \/ (first /\ r.wait \in {"permission", "privacy"}) THEN [r EXCEPT !.wait = "none", !.retry = FALSE] ELSE r]

\* connect() up to the history scan. The time without a connection is recorded first (recordInterruption). A source
\* that is not mounted yet registers nothing here.
Connect ==
  /\ Quiet /\ conn = "off" /\ conn' = "scan"
  /\ LET t == [i \in Msgs |-> [m[i] EXCEPT !.gap = @ \/ (blind /\ m[i].at # "in")]]
     IN m' = IF managed THEN Armed(Registered(t, FALSE), refused) ELSE t
  /\ blind' = FALSE
  /\ UNCHANGED <<managed, worker, refused, job, left, offence>>

\* What a finished scan leaves of a message the source did not show yet. The next one goes back a minute (overlapMs), whether
\* the owner has allowed history or not. Without that no later scan asks for its time.
Unseen(r) == [r EXCEPT !.old = TRUE, !.passed = "overlap" \in Break]

\* The scan has stored what was written before this connection, as history. Then ready(), which clears "permission", and
\* on the first connection SourceService sets entry.mounted and resumeProjections registers, in one stretch.
ScanEnds ==
  LET read == [i \in Msgs |-> IF m[i].fresh \/ m[i].passed \/ m[i].window > 0 THEN m[i] ELSE IF m[i].at = "out" THEN Stored(m[i], FALSE)
                               ELSE IF m[i].at = "hidden" THEN Unseen(m[i]) ELSE m[i]]
      ready == [i \in Msgs |-> IF read[i].wait = "permission" THEN [read[i] EXCEPT !.wait = "none", !.retry = FALSE] ELSE read[i]]
  IN /\ Quiet /\ conn = "scan" /\ conn' = "on" /\ managed' = TRUE
     /\ m' = IF managed THEN Armed(ready, refused) ELSE Registered(read, TRUE)
     /\ UNCHANGED <<blind, worker, refused, job, left, offence>>

\* A new grant for the same account. Work.renew transfers only the unfinished
\* arrivals. The new reader must check the evidence and judge again. A reply
\* that already exists still counts. Registered places those still in the inbox.
Renewed(r) ==
  IF r.at # "in" \/ ~r.tag \/ r.deep THEN r ELSE
    [r EXCEPT !.lane = IF (IF @ = "none" THEN "grant-inbox" ELSE "grant-work") \in Break THEN "history" ELSE @,
              !.judged = FALSE, !.reads = 0, !.tries = 0, !.failed = 0, !.retry = FALSE, !.wait = "none"]

SignIn ==
  /\ Quiet /\ conn = "on" /\ Spend("signIn")
  /\ m' = Armed(Registered([i \in Msgs |-> Renewed(m[i])], TRUE), refused)
  /\ job' = Free
  /\ UNCHANGED <<blind, conn, managed, worker, refused, offence>>

\* live(): a pushed message. A source that catches up from history does not move that stream's saved position.
Push(i) ==
  /\ ~Poll /\ Quiet /\ conn # "off" /\ m[i].at = "out" /\ m[i].fresh
  /\ m' = [k \in Msgs |-> IF k = i THEN Stored(m[k], TRUE)
                          ELSE IF "position" \in Break /\ k < i /\ m[k].at = "out" /\ ~m[k].gap THEN [m[k] EXCEPT !.passed = TRUE] ELSE m[k]]
  /\ UNCHANGED <<blind, conn, managed, worker, refused, job, left, offence>>

\* pollSync: everything the source shows. What was not there in the scan before is live, whatever its time (`continues`).
PollPass ==
  /\ Poll /\ Quiet /\ conn = "on" /\ \E i \in Msgs : m[i].at \in {"out", "hidden"} /\ ~m[i].passed /\ m[i].window = 0
  /\ m' = [i \in Msgs |-> IF m[i].passed \/ m[i].window > 0 THEN m[i] ELSE IF m[i].at = "out" THEN Stored(m[i], ~m[i].old \/ "late" \notin Break)
                          ELSE IF m[i].at = "hidden" THEN Unseen(m[i]) ELSE m[i]]
  /\ UNCHANGED <<blind, conn, managed, worker, refused, job, left, offence>>

\* A delayed message can move beyond overlapMs and beyond the most recent replay window before the source shows it.
Age(i) ==
  /\ Quiet /\ Poll /\ m[i].at = "hidden" /\ m[i].old /\ m[i].window < ReplayWindows
  /\ m[i].fresh \/ m[i].window > 0   \* only the live interval since the first poll is revisited
  /\ Set(i, [m[i] EXCEPT !.window = @ + 1])
  /\ UNCHANGED <<blind, conn, managed, worker, refused, job, left, offence>>

\* replayLate reads one complete range and only then advances its cursor. With three windows the order is 1, 2, 1, 3.
\* An interruption before the cursor write simply revisits a range whose events already have immutable ids.
ReplayPass ==
  LET window == IF left.turn % 2 = 1 THEN 1 ELSE 1 + left.turn \div 2
      last == IF "replay" \in Break THEN 2 ELSE 2 * (ReplayWindows - 1)
  IN /\ Poll /\ Quiet /\ conn = "on" /\ \E i \in Msgs : m[i].at = "out" /\ m[i].window > 0
     /\ m' = [i \in Msgs |-> IF m[i].at = "out" /\ m[i].window = window THEN Stored(m[i], m[i].fresh \/ "replay-lane" \notin Break) ELSE m[i]]
     /\ left' = [left EXCEPT !.turn = IF @ >= last THEN 1 ELSE @ + 1]
     /\ UNCHANGED <<blind, conn, managed, worker, refused, job, offence>>

\* The new text is stored: the old row is excluded and the edit takes its place (withdrawn, replaceRevision, received).
\* An edit the source reports arrives like a message. One found because the text differs keeps the lane of what it replaces.
EditStored(i) ==
  /\ Quiet /\ conn = "on" /\ m[i].edit = "out"
  /\ LET live == IF Resent /\ "edit" \in Break THEN FALSE ELSE m[i].tag
         r == [Stored(m[i], live) EXCEPT !.edit = "in", !.lane = "none", !.judged = FALSE, !.reads = 0, !.deep = FALSE, !.wait = "none", !.tries = 0,
                                                !.failed = 0, !.retry = FALSE]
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

\* consider(): the row is inserted, or ignored if there is one. What arrived live waits until its source is mounted
\* (awaitsSource). For the rest nobody reads here before that, and the entry is over: `registered` finds the message itself.
Handle(i) ==
  LET r == m[i]
      row == IF r.lane = "none" \/ "once" \in Break
             THEN [r EXCEPT !.lane = IF r.tag THEN "live" ELSE "history", !.judged = FALSE, !.deep = FALSE] ELSE r
  IN /\ Quiet /\ worker = "idle" /\ r.inbox = "queued"
     /\ managed \/ (conn = "scan" /\ (~r.tag \/ "mount" \in Break))
     /\ m' = LET t == [m EXCEPT ![i] = [IF managed THEN row ELSE r EXCEPT !.inbox = "leased"]] IN IF managed THEN Armed(t, refused) ELSE t
     /\ UNCHANGED <<blind, conn, managed, worker, refused, job, left, offence>>

\* The handler throws. commitBatchFenced records the count and the next eligible time under this lease in one write.
\* After five failures, the entry stays queued at a slower cadence and the owner sees why the message has no answer.
ArrivalFails(i) ==
  LET r == m[i] IN
  /\ Quiet /\ managed /\ worker = "idle" /\ r.inbox = "queued" /\ r.tag /\ r.lane = "none" /\ Spend("arrival")
  /\ Set(i, [r EXCEPT !.errors = @ + 1, !.inbox = IF r.errors >= 4 /\ "abandon" \in Break THEN "failed" ELSE "queued"])
  /\ UNCHANGED <<blind, conn, managed, worker, refused, job, offence>>

\* commitBatchFenced
Commit(i) ==
  /\ m[i].inbox = "leased" /\ Set(i, [m[i] EXCEPT !.inbox = "done"])
  /\ UNCHANGED <<blind, conn, managed, worker, refused, job, left, offence>>

-----------------------------------------------------------------------------
(* The reader: ChatWorker.arm and run, createBatchReader, readDetail *)

Planned(i) == managed /\ Due(m[i]) /\ ~refused

Start(i) ==
  /\ Quiet /\ job.m = 0 /\ Planned(i)
  /\ job' = [Free EXCEPT !.m = i, !.stage = IF m[i].judged THEN "deep" ELSE "judge", !.step = "asking"]
  /\ UNCHANGED <<m, blind, conn, managed, worker, refused, left, offence>>

\* A page about the person, a card, a file or another message the agent was given is different now.
MaterialChanges ==
  /\ Quiet /\ job.m # 0 /\ ~job.stale /\ Spend("change")
  /\ job' = [job EXCEPT !.stale = TRUE]
  /\ UNCHANGED <<m, blind, conn, managed, worker, refused, offence>>

\* A change to the session level invalidates both the outgoing draft and
\* the snapshot given to the reader (pagesHold). Only the latter causes a retry.
LevelChanged ==
  /\ Quiet /\ job.step \in {"handing", "handed"} /\ ~job.stale /\ Spend("level")
  /\ job' = [job EXCEPT !.stale = TRUE, !.level = TRUE]
  /\ UNCHANGED <<m, blind, conn, managed, worker, refused, offence>>

Reask == "dropped" \notin Break /\ (~job.level \/ "level" \notin Break)

\* ReadingWork.outdated: asked again at once, and the third time it waits, with no time set to try again.
Outdated(r) == IF r.tries >= 2 /\ "bound" \notin Break THEN [r EXCEPT !.tries = 0, !.wait = "permission"] ELSE [r EXCEPT !.tries = @ + 1]

Newest(i) == \A k \in Msgs : k > i => m[k].at # "in"

\* The agent has answered. What it was given is checked again in the same stretch as what is stored.
Answered ==
  LET i == job.m  r == m[i]  unchecked == "current" \in Break IN
  /\ Quiet /\ job.step = "asking"
  /\ IF job.gone THEN job' = Free /\ UNCHANGED <<m, refused, offence>>
     ELSE IF Private
     THEN job' = Free /\ refused' = TRUE /\ m' = Armed([m EXCEPT ![i].wait = "privacy"], TRUE) /\ UNCHANGED offence
     ELSE IF job.stale /\ ~unchecked
     THEN job' = Free /\ Set(i, Outdated(r)) /\ UNCHANGED <<refused, offence>>
     ELSE IF job.stage = "judge"
     THEN /\ job' = Free /\ Set(i, [r EXCEPT !.judged = TRUE, !.reads = @ + 1, !.tries = 0, !.failed = 0]) /\ UNCHANGED refused
          /\ offence' = offence \cup (IF job.stale THEN {"judged on old material"} ELSE {})
     ELSE /\ UNCHANGED <<refused, offence>>
          /\ IF r.edit = "in" THEN job' = Free /\ Set(i, [r EXCEPT !.deep = TRUE])       \* an edited message gets no draft
             ELSE job' = [job EXCEPT !.step = "handing"] /\ UNCHANGED m
  /\ UNCHANGED <<blind, conn, managed, worker, left>>

\* readingDraft asks the source several times. The last check and the draft are one stretch. If it is refused because
\* something changed, the message has no answer yet and is asked about again.
HandedOver ==
  LET i == job.m  r == m[i]
      over == job' = Free /\ Set(i, [r EXCEPT !.deep = TRUE])
  IN
  /\ Quiet /\ job.step = "handing"
  /\ IF job.gone THEN job' = Free /\ UNCHANGED <<m, offence>>
     ELSE IF ~Newest(i) \/ (r.replies > 0 /\ "previous" \notin Break) THEN over /\ UNCHANGED offence
     ELSE IF job.stale /\ "handover" \notin Break
     THEN IF Reask THEN job' = Free /\ Set(i, Outdated(r)) /\ UNCHANGED offence
          ELSE over /\ offence' = offence \cup {"reply dropped"}
     ELSE /\ Set(i, [r EXCEPT !.replies = @ + 1]) /\ job' = [job EXCEPT !.step = "handed"]
          /\ offence' = offence \cup (IF job.stale THEN {"reply from old material"} ELSE {})
  /\ UNCHANGED <<blind, conn, managed, worker, refused, left>>

\* finishStage, once the gate has answered: at the latest after the undo window.
StageEnds ==
  /\ Quiet /\ job.step = "handed" /\ job' = Free
  /\ IF job.gone THEN UNCHANGED m ELSE Set(job.m, [m[job.m] EXCEPT !.deep = TRUE])
  /\ UNCHANGED <<blind, conn, managed, worker, refused, left, offence>>

\* handleInbound, after the gate: a draft the owner has not seen is taken back if what it was written from has changed by
\* now. It never went out, so another one may take its place.
TakenBack ==
  LET i == job.m IN
  /\ Quiet /\ job.step = "handed" /\ job.stale /\ ~job.gone /\ job' = Free
  /\ IF Reask THEN Set(i, Outdated([m[i] EXCEPT !.replies = @ - 1])) /\ UNCHANGED offence
     ELSE Set(i, [m[i] EXCEPT !.replies = @ - 1, !.deep = TRUE]) /\ offence' = offence \cup {"reply dropped"}
  /\ UNCHANGED <<blind, conn, managed, worker, refused, left>>

\* "failed": the agent did not answer in time or not usably. "permission": something threw, such as one call to the source.
\* Either way a time is set to try again, a few times.
Fails ==
  /\ Quiet /\ job.step \in {"asking", "handing"} /\ Spend("fail") /\ job' = Free
  /\ \E why \in {"failed", "permission"} :
       /\ job.step = "handing" => why = "permission"
       /\ IF job.gone THEN UNCHANGED m
          ELSE Set(job.m, [m[job.m] EXCEPT !.wait = IF "said" \in Break THEN "lost" ELSE why, !.failed = @ + 1,
                                          !.retry = "parked" \notin Break /\ (m[job.m].failed < Retries \/ "retries" \in Break)])
  /\ UNCHANGED <<blind, conn, managed, worker, refused, offence>>

\* The history lane has its own slot and only judges here. It drafts nothing, and its failures are not shown.
ReadHistory(i) ==
  /\ Quiet /\ managed /\ ~refused /\ m[i].lane = "history" /\ ~m[i].judged /\ m[i].wait = "none"
  /\ IF Private THEN m' = Armed([m EXCEPT ![i].wait = "privacy"], TRUE) /\ refused' = TRUE
     ELSE Set(i, [m[i] EXCEPT !.judged = TRUE, !.reads = @ + 1]) /\ UNCHANGED refused
  /\ UNCHANGED <<blind, conn, managed, worker, job, left, offence>>

\* ReadingWork.retryFailed, from the timer that arm sets. The message is shown as not read until then.
TriedAgain(i) ==
  /\ Quiet /\ managed /\ m[i].retry /\ m' = Armed([m EXCEPT ![i].wait = "none", ![i].retry = FALSE], refused)
  /\ UNCHANGED <<blind, conn, managed, worker, refused, job, left, offence>>

-----------------------------------------------------------------------------
(* Core dies and starts again. InboxWorker releases the leases of the process before it. *)
Crash ==
  /\ Spend("crash")
  /\ m' = [i \in Msgs |-> [Unconnected(m)[i] EXCEPT !.tries = 0, !.failed = 0, !.retry = FALSE, !.inbox = IF @ = "leased" THEN "queued" ELSE @]]
  /\ blind' = FALSE /\ conn' = "off" /\ managed' = FALSE /\ worker' = "idle" /\ refused' = FALSE /\ job' = Free
  /\ UNCHANGED offence

Next ==
  \/ \E i \in Msgs : Write(i)
  \/ \E i \in Msgs : Appears(i)
  \/ \E i \in Msgs : Edit(i)
  \/ \E i \in Msgs : Age(i)
  \/ Connect \/ ScanEnds \/ SignIn \/ PollPass \/ ReplayPass \/ Drop
  \/ \E i \in Msgs : Push(i)
  \/ \E i \in Msgs : EditStored(i)
  \/ WorkerWaits \/ WorkerGoesOn
  \/ \E i \in Msgs : ArrivalFails(i)
  \/ \E i \in Msgs : Handle(i)
  \/ \E i \in Msgs : Commit(i)
  \/ \E i \in Msgs : Start(i)
  \/ MaterialChanges \/ LevelChanged \/ Answered \/ HandedOver \/ StageEnds \/ TakenBack \/ Fails
  \/ \E i \in Msgs : ReadHistory(i)
  \/ \E i \in Msgs : TriedAgain(i)
  \/ Crash

Spec == Init /\ [][Next]_vars

(* What the source, Core and the agent do without the owner. *)
FairSpec ==
  /\ Spec /\ WF_vars(Connect) /\ WF_vars(ScanEnds) /\ WF_vars(PollPass) /\ WF_vars(ReplayPass) /\ WF_vars(WorkerGoesOn)
  /\ WF_vars(Answered) /\ WF_vars(HandedOver) /\ WF_vars(StageEnds)
  /\ \A i \in Msgs : /\ WF_vars(Appears(i)) /\ WF_vars(Push(i)) /\ WF_vars(EditStored(i)) /\ WF_vars(Handle(i)) /\ WF_vars(Commit(i))
                     /\ SF_vars(Start(i)) /\ WF_vars(ReadHistory(i)) /\ WF_vars(TriedAgain(i))

-----------------------------------------------------------------------------
(* The rules *)

\* readingNotices: live, and one of the reasons it has words for.
Shown(i) ==
  \/ m[i].lane = "live" /\ m[i].wait \in {"failed", "permission", "privacy"}
  \/ m[i].lane = "none" /\ m[i].tag /\ m[i].errors >= 5 /\ m[i].inbox = "queued" /\ "notice" \notin Break

ArrivalWaitIsShown == \A i \in Msgs : m[i].errors >= 5 /\ m[i].lane = "none" /\ conn = "on" => Shown(i)

NothingSkipped == \A i \in Msgs : ~m[i].passed
ReadOnce == \A i \in Msgs : m[i].reads <= 1
JudgedOnCurrent == "judged on old material" \notin offence
HandedOnCurrent == "reply from old material" \notin offence
OneReply == \A i \in Msgs : m[i].replies <= 1
\* A live message that is not read has somebody who will take it, or the owner sees that it is not read. While the source
\* is not connected, the source itself is shown as not connected.
NotReadIsShown ==
  \A i \in Msgs : m[i].at = "in" /\ m[i].tag /\ ~m[i].deep /\ conn = "on" =>
    m[i].inbox \in {"queued", "leased"} \/ job.m = i \/ Planned(i) \/ Shown(i)
AskedAtMostThreeTimes == \A i \in Msgs : m[i].tries <= 2
\* Holds while the source stays connected: each reconnect asks once more.
RetriesEnd == \A i \in Msgs : m[i].failed <= Retries + 1

LiveStaysLive == \A i \in Msgs : m[i].at = "in" /\ m[i].tag => m[i].lane # "history"
ConnectedMeansLive == \A i \in Msgs : m[i].at = "in" /\ (m[i].fresh \/ m[i].window > 0) /\ m[i].edit = "none" => m[i].tag
EditKeepsLane == "edit became history" \notin offence
NoReplyDropped == "reply dropped" \notin offence

InCore(i) == m[i].at = "in"
\* What arrived live ends as judged or shown, also after crashes and drops, and where nobody may read it.
EveryLiveMessageEnds == \A i \in Msgs : (InCore(i) /\ m[i].tag) ~> (m[i].judged \/ Shown(i))
\* Where it may be read, every message is judged in the end. A failed call does not need a reconnect or a restart for that.
FailureIsTriedAgain == \A i \in Msgs : InCore(i) ~> m[i].judged
EveryMessageIsStored == \A i \in Msgs : (m[i].at \in {"out", "hidden"}) ~> InCore(i)
=============================================================================
