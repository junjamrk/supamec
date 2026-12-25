--------------------------- MODULE HandedOutWork ---------------------------
(* One run with one batch of tasks, each with its own helper: helper h carries task h.
   Files are in core/harness/ unless a path is given. README.md maps every step to its
   function and says what is left out.

   One step here is one stretch of code between two waits that can really last. Core is one
   process with synchronous SQL, so nothing else in Core runs inside such a stretch. *)
EXTENDS Integers, FiniteSets

CONSTANTS
  Tasks,       \* 1..n, in the order in which spawn() creates their helpers
  First, Then, \* task Then waits for task First. 0 for no dependency
  Cap,         \* maxConcurrentSessions
  Spare,       \* another idle helper, or a helper description, fits the role of task Then
  Crashes, Quits, Failures, Pauses, Stops, Kills, Messages, Writes,   \* how often each of these may happen
  Break,       \* checks taken out of the code, to see a rule fail
  Repair       \* changes to the code that would close a finding

VARIABLES
  \* One record per helper and its task.
  \*   survives a restart:
  \*     task      shared_tasks.status: "open", "claimed", "done", "blocked"; "taken" by another helper; "gone" when deleted
  \*     sess      sessions.state, "none" before the row exists
  \*     begun     a native session id or a transcript exists, so the session can be resumed
  \*     saved     harness_pending_launches: "none", "deferred" or what is queued
  \*     mail      an undelivered wake-up in wakeup_queue
  \*     abort     sessions.abort_intent is set
  \*   in memory:
  \*     queue     LaunchQueue.waiting: "none", "task" (the assignment), "notice" (a message only), "resume" ("Continue.")
  \*     deferred  LaunchQueue.deferred holds the assignment
  \*     exec      "none", "starting" (launchingSessions), "running" (its program works), "closing" (turn recorded, execution not over)
  \*     with      the prompt of the current or last launch, same values as queue
  \*     via       who launched: "batch", "queue", "retry", "mail", "write"
  \*     intr      interruptedExternalSessions
  \*     review    settleClaimedSessionTasksOnSuccess waits for the host: "none", "valid", "stale" (the row changed since)
  \*     retries   sessionRetryCounts
  \*   only for the rules:
  \*     knows     its program has been given the assignment
  \*     ended     how the last turn ended: "none", "finished", "failed", "cut"
  \*     told      a wake-up about that end was written for the parent
  \*     cut       what a restart interrupted: "none", "working", "settling", "failed"; or "refused": its start failed
  s,
  hand,        \* executeSpawn: the next helper to create, 0 when it is done or gone, -1 before the batch is handed out
  paused,      \* harness_run_controls.paused
  toPause, pausing,   \* pauseHarnessRun: sessions still to interrupt, and the one it waits for (0 for none)
  frozen,      \* runs.outbox_frozen, the first thing Stop writes
  left,        \* how often each outside event may still happen
  offence      \* only for the rules

vars == <<s, hand, paused, toPause, pausing, frozen, left, offence>>
run  == <<paused, toPause, pausing, frozen>>

New == [task |-> "open", sess |-> "none", begun |-> FALSE, saved |-> "none", mail |-> FALSE, abort |-> FALSE,
        queue |-> "none", deferred |-> FALSE, exec |-> "none", with |-> "none", via |-> "none", intr |-> FALSE,
        review |-> "none", retries |-> 0, knows |-> FALSE, ended |-> "none", told |-> FALSE, cut |-> "none"]

Init ==
  /\ s = [h \in Tasks |-> New]
  /\ hand = -1 /\ paused = FALSE /\ toPause = {} /\ pausing = 0 /\ frozen = FALSE
  /\ left = [crash |-> Crashes, quit |-> Quits, fail |-> Failures, pause |-> Pauses, stop |-> Stops,
             kill |-> Kills, message |-> Messages, write |-> Writes]
  /\ offence = {}

-----------------------------------------------------------------------------
(* Pieces of code that several steps share. Each takes a helper's record and gives it back changed. *)

Waits(h) == h = Then /\ First # 0
Ready(t, h) == Waits(h) => t[First].task = "done"

\* tryAcquireConcurrencySlot: what works and what is starting takes a slot. A turn under review does not.
Busy(t) == Cardinality({h \in Tasks : t[h].exec \in {"running", "closing"} \/ (t[h].exec = "starting" /\ "slot" \notin Break)})
Free(t) == Busy(t) < Cap

Touched(r) == [r EXCEPT !.review = IF @ = "none" THEN "none" ELSE "stale"]     \* sessions.updated_at moved on

\* enqueueSessionForConcurrency. A resume keeps an earlier launch; a launch replaces whatever was there.
Enqueue(r, what) ==
  LET kept == IF what = "resume" /\ r.queue \in {"task", "notice"} THEN r.queue ELSE what
  IN [Touched(r) EXCEPT !.queue = kept, !.saved = IF "saved" \in Break THEN @ ELSE kept, !.sess = "waiting"]

\* launchSession up to its first wait: the slot is reserved in the same stretch.
Begin(r, what, via) == [r EXCEPT !.exec = "starting", !.with = what, !.via = via, !.intr = FALSE]

LaunchOrQueue(t, h, r, what, via) ==
  IF paused \/ ~Free([t EXCEPT ![h] = r]) THEN Enqueue(r, what) ELSE Begin(r, what, via)

\* The row turns to stopped, and the trigger harness_dispatch_stop blocks its claimed task.
Stopped(r) == [Touched(r) EXCEPT !.sess = "stopped", !.abort = FALSE, !.task = IF @ = "claimed" THEN "blocked" ELSE @]
Killed(r) ==
  [Stopped(r) EXCEPT !.queue = "none", !.deferred = FALSE, !.saved = "none", !.intr = TRUE,
                     !.exec = IF @ = "running" THEN "closing" ELSE @,
                     !.ended = IF r.exec = "running" THEN "cut" ELSE @]

\* The catch of executeSpawn: every helper made so far is killed and every task of the batch is deleted.
RolledBack(t) ==
  [h \in Tasks |-> IF t[h].sess = "none" THEN [t[h] EXCEPT !.task = "gone"]
                   ELSE [Killed(t[h]) EXCEPT !.task = "gone", !.exec = IF @ = "starting" THEN @ ELSE "none"]]

\* wakeUnlockedDagTasks, inside the transaction that settles task h.
Unlock(t, h) ==
  IF ~(First = h /\ t[Then].task = "open") \/ "unlock" \in Break THEN t
  ELSE LET r == t[Then] IN
    IF r.sess = "waiting" /\ r.exec = "none" /\ r.queue = "none"
    THEN [t EXCEPT ![Then] = LaunchOrQueue(t, Then, [r EXCEPT !.task = "claimed", !.deferred = FALSE, !.saved = "none"], "task", "queue")]
    ELSE IF r.sess = "none" /\ hand # 0 /\ Spare /\ "batch" \notin Repair
    THEN [t EXCEPT ![Then].task = "taken"]
    ELSE t      \* only a wake-up for the root session

Give(h, r) == s' = [s EXCEPT ![h] = r]

\* The loop of executeSpawn waits only for a launch. Otherwise it goes on to the next helper in the same stretch.
Launching == \E h \in Tasks : s[h].exec = "starting" /\ s[h].via = "batch"
Handing == hand > 0 /\ ~Launching
\* pauseHarnessRun waits only while an interrupt does, and that wait is over when the execution is. Then it goes on to
\* the next session in the same stretch.
Interrupting == IF pausing = 0 THEN toPause # {} ELSE s[pausing].exec = "none"
Quiet == ~Handing /\ ~Interrupting

-----------------------------------------------------------------------------
(* Handing out: SessionSpawner.executeSpawn *)

HandOut ==
  /\ Quiet /\ hand = -1 /\ ~frozen /\ hand' = 1
  /\ UNCHANGED <<s, run, left, offence>>

Create(h) ==
  /\ hand = h /\ ~Launching /\ ~Interrupting
  /\ IF s[h].task = "taken" \/ frozen
     THEN /\ s' = RolledBack(s) /\ hand' = 0
          /\ offence' = offence \cup (IF frozen THEN {} ELSE {"batch undone"})
     ELSE /\ hand' = IF h + 1 \in Tasks THEN h + 1 ELSE 0
          /\ UNCHANGED offence
          /\ IF Ready(s, h) \/ "deps" \in Break
             THEN Give(h, LaunchOrQueue(s, h, [s[h] EXCEPT !.task = "claimed", !.sess = "waiting"], "task", "batch"))
             ELSE Give(h, [s[h] EXCEPT !.sess = "waiting", !.deferred = TRUE, !.saved = "deferred"])
  /\ UNCHANGED <<run, left>>

\* drainConcurrencyQueue: when a slot is freed, on Resume, at boot and every 30 s. The row goes before the program starts.
Drain(h) ==
  LET r == s[h] IN
  /\ Quiet /\ r.queue # "none" /\ r.sess = "waiting" /\ r.exec = "none" /\ ~frozen /\ Free(s)
  /\ ~paused \/ "paused" \in Break
  /\ LET out == [r EXCEPT !.queue = "none", !.saved = "none"]
     IN Give(h, IF r.queue = "resume" /\ ~r.begun THEN [out EXCEPT !.sess = "blocked", !.cut = "refused"] ELSE Begin(out, r.queue, "queue"))
  /\ offence' = offence \cup (IF paused THEN {"launched while paused"} ELSE {})
  /\ UNCHANGED <<hand, run, left>>

-----------------------------------------------------------------------------
(* One launch: SessionRunner.launchSession, external-runtime.ts *)

\* What a launch that throws leaves behind depends on who asked for it.
StartRefused(h) ==
  LET r == [s[h] EXCEPT !.exec = "none"] IN
  CASE r.via = "batch"                                                              \* launchSpawnedChildSession, then the rollback
         -> s' = RolledBack([s EXCEPT ![h] = r]) /\ hand' = 0
    [] r.via \in {"queue", "retry"}                                                 \* handleQueuedLaunchFailure; the catch in bindExecutionTokenCleanup
         -> Give(h, IF r.sess = "stopped" THEN r ELSE [Touched(r) EXCEPT !.sess = "blocked", !.cut = "refused"]) /\ UNCHANGED hand
    [] OTHER -> Give(h, r) /\ UNCHANGED hand                                        \* flushWakeups tries again; the owner gets the error

\* A launch that did not come from the queue leaves the queued one there today. The repair takes it along.
Kept(r) == [r EXCEPT !.queue = "none", !.saved = IF @ = "deferred" THEN @ ELSE "none"]

\* startExternalAdapterHandle returns, then attachExternalRuntimeExecution in the same stretch.
ProgramStarts(h) ==
  LET r == s[h] IN
  /\ Quiet /\ r.exec = "starting"
  /\ IF (frozen \/ r.sess = "stopped") /\ "late" \notin Break
     THEN StartRefused(h) /\ UNCHANGED offence
     ELSE IF paused /\ "pause" \in Repair
     THEN /\ Give(h, Enqueue([r EXCEPT !.exec = "none", !.mail = IF r.via = "mail" THEN FALSE ELSE @], r.with))
          /\ UNCHANGED <<hand, offence>>
     ELSE /\ Give(h, [Touched(IF "message" \in Repair THEN Kept(r) ELSE r) EXCEPT !.exec = "running", !.sess = "running", !.abort = FALSE, !.begun = TRUE,
                        !.knows = @ \/ r.with = "task", !.mail = IF r.via = "mail" THEN FALSE ELSE @,
                        !.ended = "none", !.told = FALSE, !.cut = "none"])
          /\ offence' = offence \cup (IF frozen \/ r.sess = "stopped" THEN {"started after stop"} ELSE {})
                                \cup (IF r.task = "done" /\ (r.with = "task" \/ (r.with = "resume" /\ r.ended = "finished")) THEN {"worked after done"} ELSE {})
                                \cup (IF r.cut = "refused" /\ ~r.knows /\ r.with # "task" THEN {"restarted without assignment"} ELSE {})
          /\ UNCHANGED hand
  /\ UNCHANGED <<run, left>>

StartFails(h) ==
  /\ Quiet /\ s[h].exec = "starting" /\ left.fail > 0
  /\ left' = [left EXCEPT !.fail = @ - 1]
  /\ StartRefused(h)
  /\ UNCHANGED <<run, offence>>

\* The `completed` event. The transaction reads the row again: an abort in between turns it into an interruption.
TurnFinishes(h) ==
  LET r == [s[h] EXCEPT !.exec = "closing"] IN
  /\ Quiet /\ s[h].exec = "running"
  /\ Give(h, IF r.abort \/ r.sess = "stopped"
             THEN [r EXCEPT !.abort = FALSE, !.ended = "cut", !.sess = IF @ = "stopped" THEN @ ELSE "waiting"]
             ELSE [r EXCEPT !.sess = "waiting", !.ended = "finished", !.told = "wake" \notin Break])
  /\ UNCHANGED <<hand, run, left, offence>>

\* A fatal `error` event, or a stream that ends without a result.
TurnFails(h) ==
  /\ Quiet /\ s[h].exec = "running" /\ left.fail > 0
  /\ left' = [left EXCEPT !.fail = @ - 1]
  /\ Give(h, [s[h] EXCEPT !.exec = "closing", !.abort = FALSE, !.ended = "failed", !.told = TRUE,
                          !.sess = IF @ = "stopped" THEN @ ELSE "blocked"])
  /\ UNCHANGED <<hand, run, offence>>

\* The execution is over: bindExecutionTokenCleanup settles the turn or tries once more.
ExecutionEnds(h) ==
  LET r == [s[h] EXCEPT !.exec = "none", !.intr = FALSE] IN
  /\ Quiet /\ s[h].exec = "closing"
  /\ IF s[h].intr \/ r.abort THEN Give(h, r) /\ UNCHANGED offence
     ELSE IF r.sess = "waiting"
     THEN Give(h, [r EXCEPT !.retries = 0, !.review = IF r.task = "claimed" THEN "valid" ELSE @]) /\ UNCHANGED offence
     ELSE \/ Give(h, r) /\ UNCHANGED offence                       \* not an error worth another try
          \/ /\ r.sess = "blocked" /\ ~frozen /\ (r.retries = 0 \/ "retry" \in Break)
             /\ LET again == [r EXCEPT !.retries = 1, !.sess = "waiting"]
                IN Give(h, LaunchOrQueue(s, h, again, r.with, "retry"))
             /\ offence' = offence \cup (IF r.retries = 0 THEN {} ELSE {"tried again twice"})
  /\ UNCHANGED <<hand, run, left>>

\* reviewChildWork has answered. The session is read again, then one transaction settles the task and unlocks the next.
ReviewEnds(h) ==
  LET r == [s[h] EXCEPT !.review = "none", !.told = @ \/ "wake" \in Break] IN
  /\ Quiet /\ s[h].review # "none"
  /\ IF s[h].review = "valid" /\ r.sess = "waiting" /\ ~r.abort /\ ~frozen /\ r.task = "claimed"
     THEN \/ s' = Unlock([s EXCEPT ![h] = [r EXCEPT !.task = "done"]], h)
          \/ Give(h, [r EXCEPT !.sess = "blocked"])                \* the host saw a failing check or no change
     ELSE Give(h, r)
  /\ UNCHANGED <<hand, run, left, offence>>

-----------------------------------------------------------------------------
(* The owner: pause, resume, stop; the owner or the chief: stop one helper *)

\* pauseHarnessRun up to its first wait. The sessions to interrupt are chosen here, once.
Pause ==
  /\ Quiet /\ ~paused /\ ~frozen /\ left.pause > 0 /\ toPause = {} /\ pausing = 0
  /\ left' = [left EXCEPT !.pause = @ - 1]
  /\ paused' = TRUE
  /\ toPause' = {h \in Tasks : s[h].sess = "running" \/ s[h].exec # "none"}
  /\ UNCHANGED <<s, hand, pausing, frozen, offence>>

Interrupted(r) ==
  LET back == [Touched(r) EXCEPT !.abort = r.exec = "closing", !.sess = "waiting"]
  IN IF r.sess = "stopped" /\ "revive" \in Repair THEN r
     ELSE IF "requeue" \in Break THEN back ELSE Enqueue(back, "resume")

\* interruptSession. A session without a handle or an execution has nothing to wait for, so it goes on at once.
InterruptBegins(h) ==
  LET r == [s[h] EXCEPT !.queue = "none", !.deferred = FALSE, !.saved = "none", !.intr = TRUE] IN
  /\ pausing = 0 /\ h \in toPause /\ \A x \in toPause : h <= x
  /\ toPause' = toPause \ {h}
  /\ IF s[h].sess = "stopped" \/ ("pause" \in Repair /\ s[h].exec # "running")
     THEN UNCHANGED <<s, pausing>>
     ELSE IF s[h].exec \in {"none", "starting"} THEN Give(h, Interrupted(r)) /\ UNCHANGED pausing
     ELSE Give(h, [Touched(r) EXCEPT !.abort = TRUE]) /\ pausing' = h
  /\ UNCHANGED <<hand, paused, frozen, left, offence>>

\* The program's turn is over. The execution may still be closing when 1.5 s have passed.
InterruptEnds ==
  /\ ~Handing /\ pausing # 0 /\ s[pausing].exec # "running"
  /\ Give(pausing, Interrupted(s[pausing])) /\ pausing' = 0
  /\ UNCHANGED <<hand, paused, toPause, frozen, left, offence>>

Resume ==
  /\ Quiet /\ paused /\ ~frozen
  /\ paused' = FALSE
  /\ UNCHANGED <<s, hand, toPause, pausing, frozen, left, offence>>

\* stopRun: the run is frozen first, then each session in turn.
Stop ==
  /\ Quiet /\ ~frozen /\ left.stop > 0
  /\ left' = [left EXCEPT !.stop = @ - 1] /\ frozen' = TRUE
  /\ UNCHANGED <<s, hand, paused, toPause, pausing, offence>>

StopReaches(h) ==
  /\ Quiet /\ frozen /\ s[h].sess \notin {"none", "stopped"}
  /\ Give(h, Killed(s[h]))
  /\ UNCHANGED <<hand, run, left, offence>>

\* killSession
Kill(h) ==
  /\ Quiet /\ left.kill > 0 /\ s[h].sess \notin {"none", "stopped"}
  /\ left' = [left EXCEPT !.kill = @ - 1]
  /\ Give(h, Killed(s[h]))
  /\ UNCHANGED <<hand, run, offence>>

-----------------------------------------------------------------------------
(* Messages *)

HoldsAssignment(r) == r.queue = "task" \/ r.deferred
Asks(r) == IF "message" \in Repair /\ r.task = "claimed" /\ ~r.knows THEN "task" ELSE "notice"
Lost(r) == IF r.queue = "notice" /\ "message" \notin Repair THEN {"message lost"} ELSE {}      \* a launch replaces the queued one

\* postBoard to one helper: the wake-up is stored.
Message(h) ==
  /\ Quiet /\ left.message > 0 /\ ~s[h].mail /\ s[h].sess \notin {"none", "stopped"}
  /\ left' = [left EXCEPT !.message = @ - 1]
  /\ Give(h, [s[h] EXCEPT !.mail = TRUE])
  /\ UNCHANGED <<hand, run, offence>>

\* MailboxRouter.deliver. While the session is starting launchSession throws, and while it closes the delivery is put off.
Deliver(h) ==
  LET r == s[h] IN
  /\ Quiet /\ r.mail /\ ~frozen /\ r.exec # "closing"
  /\ r.exec # "starting" \/ (r.via # "mail" /\ "busy" \in Break)
  /\ "message" \in Repair => ~r.deferred
  /\ \/ r.sess = "running" /\ r.exec = "running" /\ Give(h, [r EXCEPT !.mail = FALSE]) /\ UNCHANGED offence
     \/ /\ r.sess = "waiting"
        /\ LET next == LaunchOrQueue(s, h, r, Asks(r), "mail")
           IN /\ Give(h, IF next.exec = "starting" THEN next ELSE [next EXCEPT !.mail = FALSE])
              /\ offence' = offence \cup (IF next.queue = "notice" THEN Lost(r) ELSE {})
                                    \cup (IF r.exec = "starting" THEN {"second program"} ELSE {})
  /\ UNCHANGED <<hand, run, left>>

\* steerSession, from the owner's session page or the chief.
OwnerWrites(h) ==
  LET r == s[h] IN
  /\ Quiet /\ left.write > 0 /\ ~frozen /\ r.sess \notin {"none", "stopped"} /\ r.exec # "closing"
  /\ "message" \in Repair => ~(r.deferred \/ r.exec = "starting")
  /\ left' = [left EXCEPT !.write = @ - 1]
  /\ CASE r.exec = "running" -> UNCHANGED <<s, offence>>
       [] r.exec = "starting" -> Give(h, [Touched(r) EXCEPT !.sess = "running"]) /\ offence' = offence \cup {"message lost"}
       [] OTHER -> LET next == LaunchOrQueue(s, h, r, Asks(r), "write")
                   IN Give(h, next) /\ offence' = offence \cup (IF next.queue = "notice" THEN Lost(r) ELSE {})
  /\ UNCHANGED <<hand, run>>

-----------------------------------------------------------------------------
(* Core stops and starts again: recoverOnStartup, then the queue is read back. Tasks are not looked at. *)

Recovered(r) ==
  LET kept == r.begun \/ r.saved # "none"
      was == IF r.task # "claimed" \/ r.saved # "none" THEN "none"
             ELSE IF r.sess = "blocked" THEN "failed"
             ELSE IF r.exec = "closing" \/ r.review # "none" THEN "settling" ELSE "working"
      back == [r EXCEPT !.queue = IF r.saved = "deferred" THEN "none" ELSE r.saved, !.deferred = r.saved = "deferred",
                        !.exec = "none", !.with = "none", !.via = "none", !.intr = FALSE, !.review = "none", !.retries = 0]
      again == [back EXCEPT !.abort = FALSE, !.sess = "waiting", !.cut = was]
  IN IF r.sess = "none" THEN [back EXCEPT !.task = IF "restart" \in Repair /\ @ = "open" THEN "blocked" ELSE @]
     ELSE IF r.sess = "stopped" THEN back
     ELSE IF ~kept THEN Stopped(back)
     ELSE IF "restart" \in Repair /\ was = "failed" THEN back
     ELSE IF "restart" \in Repair /\ was # "none" THEN [again EXCEPT !.queue = "resume", !.saved = "resume"]
     ELSE again

Restart(before) ==
  /\ s' = [h \in Tasks |-> Recovered(before[h])]
  /\ offence' = offence \cup (IF \E h \in Tasks : before[h].queue \notin {"none", before[h].saved} THEN {"queue lost"} ELSE {})
  /\ hand' = 0 /\ toPause' = {} /\ pausing' = 0
  /\ UNCHANGED <<paused, frozen>>

Crash ==
  /\ hand # -1 /\ left.crash > 0 /\ left' = [left EXCEPT !.crash = @ - 1]
  /\ Restart(s)

\* shutdownActiveExecutions stops every session that is running. It does not know the ones that are still starting,
\* and one of those may come up while Core closes.
Quit ==
  /\ Quiet /\ hand # -1 /\ left.quit > 0 /\ left' = [left EXCEPT !.quit = @ - 1]
  /\ \E up \in SUBSET {h \in Tasks : s[h].exec = "starting" /\ s[h].sess # "stopped" /\ ~frozen} :
       Restart([h \in Tasks |->
         IF s[h].exec = "running" /\ s[h].sess = "running" THEN Stopped([s[h] EXCEPT !.exec = "none", !.ended = "cut"])
         ELSE IF h \in up THEN [s[h] EXCEPT !.begun = TRUE, !.knows = @ \/ s[h].with = "task"]
         ELSE s[h]])

-----------------------------------------------------------------------------
Next ==
  \/ HandOut
  \/ \E h \in Tasks : Create(h)
  \/ \E h \in Tasks : Drain(h)
  \/ \E h \in Tasks : ProgramStarts(h)
  \/ \E h \in Tasks : StartFails(h)
  \/ \E h \in Tasks : TurnFinishes(h)
  \/ \E h \in Tasks : TurnFails(h)
  \/ \E h \in Tasks : ExecutionEnds(h)
  \/ \E h \in Tasks : ReviewEnds(h)
  \/ Pause
  \/ \E h \in Tasks : InterruptBegins(h)
  \/ InterruptEnds \/ Resume \/ Stop
  \/ \E h \in Tasks : StopReaches(h)
  \/ \E h \in Tasks : Kill(h)
  \/ \E h \in Tasks : Message(h)
  \/ \E h \in Tasks : Deliver(h)
  \/ \E h \in Tasks : OwnerWrites(h)
  \/ Crash \/ Quit

Spec == Init /\ [][Next]_vars

(* What Core and the programs do without the owner, for the one rule about an end. *)
FairSpec ==
  /\ Spec /\ WF_vars(HandOut) /\ WF_vars(InterruptEnds)
  /\ \A h \in Tasks :
       /\ WF_vars(Create(h)) /\ SF_vars(Drain(h)) /\ WF_vars(ProgramStarts(h)) /\ WF_vars(TurnFinishes(h))
       /\ WF_vars(ExecutionEnds(h)) /\ WF_vars(ReviewEnds(h)) /\ WF_vars(InterruptBegins(h)) /\ WF_vars(StopReaches(h))

-----------------------------------------------------------------------------
(* Rules the code keeps *)

SeenAsEnded(h) == s[h].task \in {"done", "blocked", "gone"} \/ s[h].sess \in {"blocked", "stopped"}
Handled(h) == s[h].exec # "none" \/ s[h].review # "none" \/ s[h].queue # "none" \/ h \in toPause \/ pausing = h
Stranded(h) == s[h].task = "claimed" /\ s[h].sess = "waiting" /\ ~Handled(h) /\ ~frozen

OneProgramPerHelper == "second program" \notin offence
WaitsForPredecessors == \A h \in Tasks : s[h].task = "claimed" \/ s[h].knows => Ready(s, h) \/ s[h].task = "gone"
WithinCap == Cardinality({h \in Tasks : s[h].exec \in {"starting", "running", "closing"}}) <= Cap
NothingStartsAfterStop == "started after stop" \notin offence
NoLaunchWhilePaused == "launched while paused" \notin offence
QueueSurvivesRestart == "queue lost" \notin offence
TriedAgainOnce == "tried again twice" \notin offence
FinishedWakesParent == \A h \in Tasks : s[h].ended \in {"finished", "failed"} => s[h].told
ClaimedWorkMoves == \A h \in Tasks : Stranded(h) => s[h].cut \in {"working", "settling", "failed"}

\* Without a pause that lasts. A task behind one that failed waits in sight of the owner.
EveryTaskEnds == \A h \in Tasks : <>[](SeenAsEnded(h) \/ (Waits(h) /\ SeenAsEnded(First) /\ s[First].task # "done"))

(* Rules the code breaks today. Each is a finding in README.md. *)
PauseHolds == paused /\ toPause = {} /\ pausing = 0 => \A h \in Tasks : s[h].exec # "running"
NoWorkAfterDone == "worked after done" \notin offence
AssignmentIsKept ==
  \A h \in Tasks : s[h].task = "claimed" /\ ~s[h].knows /\ s[h].sess \notin {"blocked", "stopped"} /\ ~frozen
                     => HoldsAssignment(s[h]) \/ (s[h].exec = "starting" /\ s[h].with = "task")
DoneOnlyIfAssigned == \A h \in Tasks : s[h].task = "done" => s[h].knows
RestartedWithAssignment == "restarted without assignment" \notin offence
MessageIsKept == "message lost" \notin offence
DependentStarts == \A h \in Tasks : s[h].task = "open" /\ s[h].sess = "waiting" /\ ~frozen => ~Ready(s, h)
BatchFailsForCause == "batch undone" \notin offence
CutWorkGoesOn == \A h \in Tasks : ~(Stranded(h) /\ s[h].cut = "working")
FinishedWorkIsSettled == \A h \in Tasks : ~(Stranded(h) /\ s[h].cut = "settling")
FailureStaysVisible == \A h \in Tasks : ~(Stranded(h) /\ s[h].cut = "failed")
BatchSurvivesRestart == \A h \in Tasks : s[h].task = "open" /\ s[h].sess = "none" => hand # 0 \/ frozen
StoppedStaysStopped == \A h \in Tasks : s[h].task = "blocked" /\ s[h].sess # "none" => s[h].sess = "stopped"

\* buildRunCockpitView: the stage reads "completed". The run is `waiting` once nothing in it works.
CalledFinished ==
  /\ hand = 0 /\ ~frozen /\ ~paused
  /\ \A h \in Tasks : s[h].task \in {"done", "blocked", "gone"} /\ s[h].sess \notin {"running", "blocked"}
                        /\ s[h].queue = "none" /\ s[h].exec = "none"
  /\ \E h \in Tasks : s[h].sess = "waiting"
FinishedMeansDone == CalledFinished => \A h \in Tasks : s[h].task # "blocked" \/ "stage" \in Repair
=============================================================================
