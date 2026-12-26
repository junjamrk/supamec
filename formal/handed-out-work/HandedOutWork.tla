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
  Spare,       \* another idle helper, or a helper description, fits the role of task Then. Matters only without "batch"
  Crashes, Quits, Failures, Pauses, Stops, Kills, Messages, Writes,   \* how often each of these may happen
  Flow,        \* the helpers are the steps of a workflow the chief runs in its turn, handed out one after the other
  TurnEnds,    \* how often the chief's turn may be stopped, or end without finishing
  Break        \* checks and fixes taken out of the code, to see a rule fail

VARIABLES
  \* One record per helper and its task.
  \*   survives a restart:
  \*     task      shared_tasks.status: "open", "claimed", "done", "blocked"; "taken" by another helper; "gone" when deleted;
  \*               "step" for a step of a workflow, which has no such row
  \*     sess      sessions.state, "none" before the row exists
  \*     begun     a native session id or a transcript exists, so the session can be resumed
  \*     queue     harness_pending_launches, which LaunchQueue writes through. What its program has not been given yet starts with
  \*               "task" (the assignment), "resume" ("Continue.") or "notice" (a message only). "none" without an entry
  \*     said      how many messages follow in that entry (for "notice" the first one counts too)
  \*     deferred  the entry waits for an earlier task
  \*     mail      an undelivered wake-up in wakeup_queue
  \*     abort     sessions.abort_intent is set
  \*   in memory:
  \*     exec      "none", "starting" (launchingSessions), "refused" (its program came up too late and is being closed),
  \*               "running" (its program works), "closing" (turn recorded, execution not over)
  \*     with, took   the prompt of the current or last launch: how it starts, and how many messages it has
  \*     via       who launched: "batch", "queue", "retry", "mail", "write", "step"
  \*     intr      interruptedExternalSessions
  \*     review    settleClaimedSessionTasksOnSuccess waits for the host: "none", "valid", "stale" (the row changed since)
  \*     retries   sessionRetryCounts
  \*   only for the rules:
  \*     owed      messages that were accepted and that no program has been given
  \*     knows     its program has been given the assignment
  \*     ended     how the last turn ended: "none", "finished", "failed", "cut"
  \*     told      a wake-up about that end was written for the parent
  \*     cut       what a restart interrupted: "none", "working", "settling", "failed"; or "refused": its start failed
  s,
  hand,        \* executeSpawn: the next helper to launch, 0 when it is done or gone, -1 before the batch is handed out
  paused,      \* harness_run_controls.paused
  toPause, pausing,   \* pauseHarnessRun: sessions still to interrupt, and the one it waits for (0 for none)
  frozen,      \* runs.outbox_frozen, the first thing Stop writes
  flow,        \* the workflow, in memory: turn ("none", "on", "over"), the chief's turn it belongs to; call, the tool call that runs it is
               \* still open; next, the step it hands out next; making, executeSpawn has not stored that step yet; busy, the step it waits for, 0 for none
  left,        \* how often each outside event may still happen
  offence      \* only for the rules

vars == <<s, hand, paused, toPause, pausing, frozen, flow, left, offence>>
run  == <<paused, toPause, pausing, frozen>>

New == [task |-> "open", sess |-> "none", begun |-> FALSE, queue |-> "none", said |-> 0, deferred |-> FALSE,
        mail |-> FALSE, abort |-> FALSE, exec |-> "none", with |-> "none", took |-> 0, via |-> "none", intr |-> FALSE,
        review |-> "none", retries |-> 0, owed |-> 0, knows |-> FALSE, ended |-> "none", told |-> FALSE, cut |-> "none"]

Init ==
  /\ s = [h \in Tasks |-> IF Flow THEN [New EXCEPT !.task = "step"] ELSE New]
  /\ hand = (IF Flow THEN 0 ELSE -1) /\ paused = FALSE /\ toPause = {} /\ pausing = 0 /\ frozen = FALSE
  /\ left = [crash |-> Crashes, quit |-> Quits, fail |-> Failures, pause |-> Pauses, stop |-> Stops,
             kill |-> Kills, message |-> Messages, write |-> Writes, turn |-> TurnEnds]
  /\ flow = [turn |-> IF Flow THEN "on" ELSE "none", call |-> Flow, next |-> 1, making |-> FALSE, busy |-> 0]
  /\ offence = {}

-----------------------------------------------------------------------------
(* Pieces of code that several steps share. Each takes a helper's record and gives it back changed. *)

Waits(h) == h = Then /\ First # 0
Ready(t, h) == Waits(h) => t[First].task = "done"

\* tryAcquireConcurrencySlot: what works and what is starting takes a slot. A turn under review does not.
Busy(t) == Cardinality({h \in Tasks : t[h].exec \in {"running", "closing", "refused"} \/ (t[h].exec = "starting" /\ "slot" \notin Break)})
Free(t) == Busy(t) < Cap

Touched(r) == [r EXCEPT !.review = IF @ = "none" THEN "none" ELSE "stale"]     \* sessions.updated_at moved on

\* LaunchQueue.add and append. The assignment stays first, and nothing is replaced.
Add(r, what, messages) ==
  IF "replace" \in Break THEN [r EXCEPT !.queue = what, !.said = messages, !.deferred = FALSE]
  ELSE [r EXCEPT !.queue = IF @ = "none" \/ what = "task" THEN what ELSE @, !.said = @ + messages, !.deferred = FALSE]
Empty(r) == [r EXCEPT !.queue = "none", !.said = 0, !.deferred = FALSE]
\* LaunchQueue.handOver and withdraw: only what was said since the prompt was made stays, as `rest`.
Left(r, rest) == [r EXCEPT !.queue = IF r.said > r.took THEN rest ELSE "none", !.said = @ - r.took, !.owed = @ - r.took]

\* startQueued up to its first wait: the slot is reserved in the same stretch, and the entry stays.
Begin(r, via) ==
  LET out == [r EXCEPT !.exec = "starting", !.with = r.queue, !.took = r.said, !.via = via, !.intr = FALSE]
  IN IF "early" \in Break THEN Empty(out) ELSE out

\* startQueued. Without a slot, or in a paused run, markQueued.
LaunchOrQueue(t, h, r, via) ==
  IF paused \/ ~Free([t EXCEPT ![h] = r]) THEN [Touched(r) EXCEPT !.sess = "waiting"] ELSE Begin(r, via)

\* The row turns to stopped, and the trigger harness_dispatch_stop blocks its claimed task.
Stopped(r) == [Touched(r) EXCEPT !.sess = "stopped", !.abort = FALSE, !.task = IF @ = "claimed" THEN "blocked" ELSE @]
Killed(r) ==
  [Empty(Stopped(r)) EXCEPT !.owed = 0, !.intr = TRUE,
                            !.exec = IF @ = "running" THEN "closing" ELSE @,
                            !.ended = IF r.exec = "running" THEN "cut" ELSE @]

\* The catch of executeSpawn: every helper made so far is killed and every task of the batch is deleted.
RolledBack(t) ==
  [h \in Tasks |-> IF t[h].sess = "none" THEN [t[h] EXCEPT !.task = "gone"]
                   ELSE [Killed(t[h]) EXCEPT !.task = "gone", !.exec = IF @ \in {"starting", "refused"} THEN @ ELSE "none"]]

\* wakeUnlockedDagTasks, inside the transaction that settles task h.
Unlock(t, h) ==
  IF ~(First = h /\ t[Then].task = "open") \/ "unlock" \in Break THEN t
  ELSE LET r == t[Then] IN
    IF r.sess = "waiting" /\ r.exec = "none"
    THEN [t EXCEPT ![Then] = LaunchOrQueue(t, Then, Add([r EXCEPT !.task = "claimed"], "task", 0), "queue")]
    ELSE IF r.sess = "none" /\ hand # 0 /\ Spare
    THEN [t EXCEPT ![Then].task = "taken"]
    ELSE t      \* only a wake-up for the root session

Give(h, r) == s' = [s EXCEPT ![h] = r]

\* The loop of executeSpawn waits only for a launch. Otherwise it goes on to the next helper in the same stretch.
Launching == \E h \in Tasks : s[h].exec \in {"starting", "refused"} /\ s[h].via = "batch"
Handing == hand > 0 /\ ~Launching
\* pauseHarnessRun waits only while an interrupt does, and that wait is over when the execution is. Then it goes on to
\* the next session in the same stretch.
Interrupting == IF pausing = 0 THEN toPause # {} ELSE s[pausing].exec = "none"
Quiet == ~Handing /\ ~Interrupting

-----------------------------------------------------------------------------
(* Handing out: SessionSpawner.executeSpawn *)

\* A helper with what it is to do.
Made(t, h) ==
  LET r == [Add(t[h], "task", 0) EXCEPT !.sess = "waiting"]
  IN IF Ready(t, h) \/ "deps" \in Break THEN [r EXCEPT !.task = "claimed"] ELSE [r EXCEPT !.deferred = TRUE]

\* One transaction stores every task, every helper and what each is to do.
HandOut ==
  /\ Quiet /\ hand = -1 /\ ~frozen /\ hand' = 1
  /\ s' = IF "batch" \in Break THEN s ELSE [h \in Tasks |-> Made(s, h)]
  /\ UNCHANGED <<run, left, offence, flow>>

\* The loop that starts them. Without "batch" it also creates each helper when its turn comes.
Launch(h) ==
  /\ hand = h /\ ~Launching /\ ~Interrupting
  /\ IF s[h].sess = "none" /\ (s[h].task = "taken" \/ frozen)
     THEN /\ s' = RolledBack(s) /\ hand' = 0
          /\ offence' = offence \cup (IF frozen THEN {} ELSE {"batch undone"})
     ELSE /\ hand' = IF h + 1 \in Tasks THEN h + 1 ELSE 0
          /\ UNCHANGED offence
          /\ LET r == IF s[h].sess = "none" THEN Made(s, h) ELSE s[h]
             IN Give(h, IF r.queue = "none" \/ r.deferred \/ r.exec # "none" \/ r.sess # "waiting" THEN r ELSE LaunchOrQueue(s, h, r, "batch"))
  /\ UNCHANGED <<run, left, flow>>

\* drainConcurrencyQueue: when a slot is freed, after a message, on Resume, at boot and every 30 s.
Drain(h) ==
  LET r == s[h] IN
  /\ Quiet /\ r.queue # "none" /\ ~r.deferred /\ r.sess = "waiting" /\ r.exec = "none" /\ ~frozen /\ Free(s)
  /\ ~paused \/ "paused" \in Break
  /\ Give(h, IF r.queue = "resume" /\ ~r.begun THEN [r EXCEPT !.sess = "blocked", !.cut = "refused"] ELSE Begin(r, "queue"))
  /\ offence' = offence \cup (IF paused THEN {"launched while paused"} ELSE {})
  /\ UNCHANGED <<hand, run, left, flow>>

-----------------------------------------------------------------------------
(* One launch: SessionRunner.launchSession, external-runtime.ts *)

\* What a launch that throws leaves behind depends on who asked for it.
StartRefused(h) ==
  LET r == [s[h] EXCEPT !.exec = "none"]
      failed == [Touched(r) EXCEPT !.sess = "blocked", !.cut = "refused"] IN
  CASE r.sess = "stopped" -> Give(h, r) /\ UNCHANGED hand
    [] r.via = "batch" /\ (Cardinality(Tasks) = 1 \/ "rollback" \in Break)
         -> s' = RolledBack([s EXCEPT ![h] = r]) /\ hand' = 0
    [] r.via = "step" -> Give(h, Killed(r)) /\ UNCHANGED hand                      \* the same for a batch of one
    [] r.via \in {"queue", "batch"} -> Give(h, failed) /\ UNCHANGED hand                         \* handleQueuedLaunchFailure keeps the entry
    [] r.via = "retry" -> Give(h, IF r.said > 0 THEN failed ELSE Empty(failed)) /\ UNCHANGED hand   \* it had been given all that
    [] OTHER -> Give(h, Left(r, "notice")) /\ UNCHANGED hand                        \* withdraw: flushWakeups tries again; the owner gets the error

\* startExternalAdapterHandle returns, then attachExternalRuntimeExecution in the same stretch. launchRefusal is asked first.
ProgramStarts(h) ==
  LET r == s[h] IN
  /\ Quiet /\ r.exec = "starting"
  /\ IF (frozen \/ r.sess = "stopped") /\ "late" \notin Break
     THEN StartRefused(h) /\ UNCHANGED offence
     ELSE IF paused /\ "starting" \notin Break
     THEN Give(h, [r EXCEPT !.exec = "refused"]) /\ UNCHANGED <<hand, offence>>
     ELSE /\ Give(h, [Touched(IF "early" \in Break \/ r.with # r.queue THEN [r EXCEPT !.owed = @ - r.took] ELSE Left(r, "resume"))
                        EXCEPT !.exec = "running", !.sess = "running", !.abort = FALSE, !.begun = TRUE,
                        !.knows = @ \/ r.with = "task", !.mail = IF r.via = "mail" THEN FALSE ELSE @,
                        !.ended = "none", !.told = FALSE, !.cut = "none"])
          /\ offence' = offence \cup (IF frozen \/ r.sess = "stopped" THEN {"started after stop"} ELSE {})
                                \cup (IF flow.busy = h /\ flow.turn = "over" THEN {"step after its turn"} ELSE {})
                                \cup (IF r.task = "done" /\ (r.with = "task" \/ (r.with = "resume" /\ r.took = 0 /\ r.ended = "finished")) THEN {"worked after done"} ELSE {})
                                \cup (IF r.cut = "refused" /\ ~r.knows /\ r.with # "task" THEN {"restarted without assignment"} ELSE {})
          /\ UNCHANGED hand
  /\ UNCHANGED <<run, left, flow>>

\* LaunchHeld: the program that came up in a paused run is closed. What it was to do is still stored.
TurnedBack(h) ==
  /\ Quiet /\ s[h].exec = "refused"
  /\ Give(h, IF s[h].sess = "stopped" THEN [s[h] EXCEPT !.exec = "none"]
             ELSE [Touched(s[h]) EXCEPT !.exec = "none", !.sess = "waiting", !.mail = IF s[h].via = "mail" THEN FALSE ELSE @])
  /\ UNCHANGED <<hand, run, left, offence, flow>>

\* SessionRunner.handOver: what was said while it was starting. If this fails, it is the next turn.
PassOn(h) ==
  LET r == s[h] IN
  /\ Quiet /\ r.exec = "running" /\ r.said > 0 /\ ~r.abort /\ r.sess = "running"
  /\ Give(h, [Empty(r) EXCEPT !.owed = @ - r.said])
  /\ UNCHANGED <<hand, run, left, offence, flow>>

StartFails(h) ==
  /\ Quiet /\ s[h].exec = "starting" /\ left.fail > 0
  /\ left' = [left EXCEPT !.fail = @ - 1]
  /\ StartRefused(h)
  /\ UNCHANGED <<run, offence, flow>>

\* The `completed` event. The transaction reads the row again: an abort in between turns it into an interruption.
TurnFinishes(h) ==
  LET r == [s[h] EXCEPT !.exec = "closing"] IN
  /\ Quiet /\ s[h].exec = "running"
  /\ Give(h, IF r.abort \/ r.sess = "stopped"
             THEN [r EXCEPT !.abort = FALSE, !.ended = "cut", !.sess = IF @ = "stopped" THEN @ ELSE "waiting"]
             ELSE [r EXCEPT !.sess = "waiting", !.ended = "finished", !.told = "wake" \notin Break])
  /\ UNCHANGED <<hand, run, left, offence, flow>>

\* A fatal `error` event, or a stream that ends without a result.
TurnFails(h) ==
  /\ Quiet /\ s[h].exec = "running" /\ left.fail > 0
  /\ left' = [left EXCEPT !.fail = @ - 1]
  /\ Give(h, [s[h] EXCEPT !.exec = "closing", !.abort = FALSE, !.ended = "failed", !.told = TRUE,
                          !.sess = IF @ = "stopped" THEN @ ELSE "blocked"])
  /\ UNCHANGED <<hand, run, offence, flow>>

\* The execution is over: bindExecutionTokenCleanup settles the turn or tries once more.
ExecutionEnds(h) ==
  LET r == [s[h] EXCEPT !.exec = "none", !.intr = FALSE] IN
  /\ Quiet /\ s[h].exec = "closing"
  /\ IF s[h].intr \/ r.abort THEN Give(h, r) /\ UNCHANGED offence
     ELSE IF r.sess = "waiting"
     THEN Give(h, [r EXCEPT !.retries = 0, !.review = IF r.task = "claimed" /\ r.ended = "finished" THEN "valid" ELSE @]) /\ UNCHANGED offence
     ELSE \/ Give(h, r) /\ UNCHANGED offence                       \* not an error worth another try
          \/ /\ r.sess = "blocked" /\ ~frozen /\ (r.retries = 0 \/ "retry" \in Break)
             /\ LET again == Add([r EXCEPT !.retries = 1, !.sess = "waiting"], r.with, 0)
                IN Give(h, LaunchOrQueue(s, h, again, "retry"))
             /\ offence' = offence \cup (IF r.retries = 0 THEN {} ELSE {"tried again twice"})
  /\ UNCHANGED <<hand, run, left, flow>>

\* reviewChildWork has answered. The session is read again, then one transaction settles the task and unlocks the next.
ReviewEnds(h) ==
  LET r == [s[h] EXCEPT !.review = "none", !.told = @ \/ "wake" \in Break] IN
  /\ Quiet /\ s[h].review # "none"
  /\ IF s[h].review = "valid" /\ r.sess = "waiting" /\ ~r.abort /\ ~frozen /\ r.task = "claimed"
     THEN \/ s' = Unlock([s EXCEPT ![h] = [r EXCEPT !.task = "done"]], h)
          \/ Give(h, [r EXCEPT !.sess = "blocked"])                \* the host saw a failing check or no change
     ELSE Give(h, r)
  /\ UNCHANGED <<hand, run, left, offence, flow>>

-----------------------------------------------------------------------------
(* The owner: pause, resume, stop; the owner or the chief: stop one helper *)

\* pauseHarnessRun up to its first wait. The sessions to interrupt are chosen here, once.
Pause ==
  /\ Quiet /\ ~paused /\ ~frozen /\ left.pause > 0 /\ toPause = {} /\ pausing = 0
  /\ left' = [left EXCEPT !.pause = @ - 1]
  /\ paused' = TRUE
  /\ toPause' = {h \in Tasks : s[h].sess = "running"}
  /\ UNCHANGED <<s, hand, pausing, frozen, offence, flow>>

\* interruptSession after its wait, then pauseHarnessRun. A helper that was stopped in that time stays stopped.
Interrupted(r) ==
  LET back == [Touched(r) EXCEPT !.abort = r.exec = "closing", !.sess = "waiting"]
  IN IF r.sess = "stopped" /\ "revive" \notin Break THEN r
     ELSE IF "requeue" \in Break THEN back ELSE Add(back, "resume", 0)

\* One that finished or was stopped since is passed over. What it goes on with is stored before the wait.
InterruptBegins(h) ==
  /\ pausing = 0 /\ h \in toPause /\ \A x \in toPause : h <= x
  /\ toPause' = toPause \ {h}
  /\ IF s[h].sess = "stopped" \/ ("recheck" \notin Break /\ s[h].sess # "running")
     THEN UNCHANGED <<s, pausing>>
     ELSE IF s[h].exec = "none" THEN Give(h, Interrupted(s[h])) /\ UNCHANGED pausing
     ELSE LET r == [Touched(s[h]) EXCEPT !.abort = TRUE, !.intr = TRUE]
          IN Give(h, IF {"requeue", "durable"} \cap Break = {} THEN Add(r, "resume", 0) ELSE r) /\ pausing' = h
  /\ UNCHANGED <<hand, paused, frozen, left, offence, flow>>

\* The program's turn is over. The execution may still be closing when 1.5 s have passed.
InterruptEnds ==
  /\ ~Handing /\ pausing # 0 /\ s[pausing].exec # "running"
  /\ Give(pausing, Interrupted(s[pausing])) /\ pausing' = 0
  /\ UNCHANGED <<hand, paused, toPause, frozen, left, offence, flow>>

Resume ==
  /\ Quiet /\ paused /\ ~frozen
  /\ paused' = FALSE
  /\ UNCHANGED <<s, hand, toPause, pausing, frozen, left, offence, flow>>

\* stopRun: the run is frozen first, then each session in turn.
Stop ==
  /\ Quiet /\ ~frozen /\ left.stop > 0
  /\ left' = [left EXCEPT !.stop = @ - 1] /\ frozen' = TRUE
  /\ UNCHANGED <<s, hand, paused, toPause, pausing, offence, flow>>

StopReaches(h) ==
  /\ Quiet /\ frozen /\ s[h].sess \notin {"none", "stopped"}
  /\ Give(h, Killed(s[h]))
  /\ UNCHANGED <<hand, run, left, offence, flow>>

\* killSession
Kill(h) ==
  /\ Quiet /\ left.kill > 0 /\ s[h].sess \notin {"none", "stopped"}
  /\ left' = [left EXCEPT !.kill = @ - 1]
  /\ Give(h, Killed(s[h]))
  /\ UNCHANGED <<hand, run, offence, flow>>

-----------------------------------------------------------------------------
(* A workflow of the chief: WorkflowExecutor.runWorkflow in workflow.ts *)

\* assertRequestAlive. Without "turn" the workflow only hears about its tool call, which the agent may leave open.
Listens == flow.call /\ (flow.turn = "on" \/ "turn" \in Break)

\* The step before it has finished, and executeSpawn begins. It waits for the policy and the probe of the program.
StepBegins(h) ==
  /\ Quiet /\ Flow /\ flow.next = h /\ ~flow.making /\ flow.turn # "none" /\ Listens
  /\ flow.busy = 0
  /\ flow' = [flow EXCEPT !.making = TRUE]
  /\ UNCHANGED <<s, hand, run, left, offence>>

\* beforeHandOut asks once more, right before the step is stored and started.
StepMade(h) ==
  /\ Quiet /\ flow.making /\ flow.next = h
  /\ IF (Listens \/ "handing" \in Break) /\ ~frozen
     THEN /\ Give(h, LaunchOrQueue(s, h, [Add(s[h], "task", 0) EXCEPT !.sess = "waiting"], "step"))
          /\ flow' = [flow EXCEPT !.making = FALSE, !.next = h + 1, !.busy = h]
          /\ offence' = offence \cup (IF flow.turn = "over" THEN {"step after its turn"} ELSE {})
     ELSE flow' = [flow EXCEPT !.making = FALSE, !.call = FALSE] /\ UNCHANGED <<s, offence>>
  /\ UNCHANGED <<hand, run, left>>

\* The agent takes its tool call back, or stops waiting for it. The step that works goes on.
CallEnds ==
  /\ Quiet /\ flow.call /\ flow' = [flow EXCEPT !.call = FALSE]
  /\ UNCHANGED <<s, hand, run, left, offence>>

\* waitForSessionIdle has seen its execution end with an answer. A message may have started it again before that.
StepSeen(h) ==
  /\ Quiet /\ flow.busy = h /\ s[h].exec = "none" /\ s[h].ended = "finished" /\ s[h].queue = "none" /\ Listens
  /\ flow' = [flow EXCEPT !.busy = 0]
  /\ UNCHANGED <<s, hand, run, left, offence>>

\* isWorking. A step whose answer is recorded has finished.
Works(r) == \/ r.exec \in {"starting", "refused", "running"}
            \/ r.queue # "none" /\ r.sess = "waiting"
            \/ r.exec = "closing" /\ r.sess = "blocked"

\* The turn's signal aborts: interruptSession, killSession, or a turn that ends without finishing. stopSteps hears it at once.
TurnIsOver ==
  LET works == flow.busy # 0 /\ Works(s[flow.busy]) IN
  /\ Quiet /\ flow.turn = "on" /\ left.turn > 0
  /\ left' = [left EXCEPT !.turn = @ - 1] /\ flow' = [flow EXCEPT !.turn = "over", !.busy = IF works THEN @ ELSE 0]
  /\ s' = IF works /\ {"turn", "steps"} \cap Break = {} THEN [s EXCEPT ![flow.busy] = Killed(@)] ELSE s
  /\ UNCHANGED <<hand, run, offence>>

-----------------------------------------------------------------------------
(* Messages *)

Told(r, what, n) == [Add(r, what, n) EXCEPT !.owed = @ + n]
\* tellPendingHelper: it has something stored that its program was not given, so this goes behind it.
Appended(r) == IF r.deferred THEN [r EXCEPT !.said = @ + 1, !.owed = @ + 1]
               ELSE [Told(r, "notice", 1) EXCEPT !.sess = IF @ = "blocked" THEN "waiting" ELSE @]

\* postBoard to one helper: the wake-up is stored.
Message(h) ==
  /\ Quiet /\ left.message > 0 /\ ~s[h].mail /\ s[h].sess \notin {"none", "stopped"}
  /\ left' = [left EXCEPT !.message = @ - 1]
  /\ Give(h, [s[h] EXCEPT !.mail = TRUE])
  /\ UNCHANGED <<hand, run, offence, flow>>

\* MailboxRouter.deliver. While the session closes the delivery is put off, and a blocked helper is not started by it.
Deliver(h) ==
  LET r == s[h] IN
  /\ Quiet /\ r.mail /\ ~frozen /\ r.exec # "closing"
  /\ \/ r.sess = "running" /\ r.exec = "running" /\ Give(h, [r EXCEPT !.mail = FALSE]) /\ UNCHANGED offence
     \/ /\ r.sess = "waiting"
        /\ IF "busy" \in Break /\ r.exec = "starting"
           THEN Give(h, r) /\ offence' = offence \cup {"second program"}
           ELSE IF "aside" \in Break /\ r.queue # "none" /\ r.exec = "none" /\ Free(s) /\ ~paused
           THEN Give(h, [r EXCEPT !.exec = "starting", !.with = "notice", !.took = 0, !.via = "mail", !.intr = FALSE]) /\ UNCHANGED offence
           ELSE /\ UNCHANGED offence
                /\ IF r.queue # "none" THEN Give(h, [Appended(r) EXCEPT !.mail = FALSE])
                   ELSE /\ r.exec = "none"
                        /\ LET next == LaunchOrQueue(s, h, Told(r, "notice", 1), "mail")
                           IN Give(h, IF next.exec = "starting" THEN next ELSE [next EXCEPT !.mail = FALSE])
  /\ UNCHANGED <<hand, run, left, flow>>

\* steerSession, from the owner's session page or the chief.
OwnerWrites(h) ==
  LET r == s[h] IN
  /\ Quiet /\ left.write > 0 /\ ~frozen /\ r.sess \notin {"none", "stopped"}
  /\ left' = [left EXCEPT !.write = @ - 1]
  /\ CASE r.exec = "running" -> UNCHANGED s
       [] r.exec # "running" /\ "dropped" \in Break /\ r.exec = "starting" -> Give(h, [Touched(r) EXCEPT !.owed = @ + 1])
       [] r.exec # "running" /\ ~("dropped" \in Break /\ r.exec = "starting") /\ r.queue # "none" -> Give(h, Appended(r))
       [] r.queue = "none" /\ r.exec = "closing" -> Give(h, [Touched(Told(r, "notice", 1)) EXCEPT !.sess = "waiting"])
       [] r.queue = "none" /\ r.exec \in {"none", "refused"} -> Give(h, LaunchOrQueue(s, h, Told(r, "notice", 1), "write"))
       [] OTHER -> UNCHANGED s
  /\ UNCHANGED <<hand, run, offence, flow>>

-----------------------------------------------------------------------------
(* Core stops and starts again: recoverOnStartup looks at each helper and its task, the queue is read back, and
   settleFinishedTurns reviews what had been answered. *)

Recovered(r0) ==
  LET r == IF "saved" \in Break THEN Empty(r0) ELSE r0
      had == r.queue # "none"
      was == IF r.task = "step" /\ ~had /\ r.sess = "running" /\ r.ended = "none" THEN "unassigned"
             ELSE IF r.task # "claimed" \/ had THEN "none"
             ELSE IF r.sess = "blocked" THEN "failed"
             ELSE IF r.sess = "waiting" /\ r.ended = "finished" THEN "settling"
             ELSE IF r.ended = "none" THEN "working" ELSE "none"      \* lastTurn: its last turn has no recorded end
      back == [r EXCEPT !.exec = "none", !.with = "none", !.took = 0, !.via = "none", !.intr = FALSE, !.review = "none", !.retries = 0]
      again == [back EXCEPT !.abort = FALSE, !.sess = "waiting", !.cut = was]
  IN IF r.sess \in {"none", "stopped"} THEN back
     ELSE IF ~(r.begun \/ had) THEN Stopped(back)
     ELSE IF r.sess = "blocked" /\ "failed" \notin Break THEN [back EXCEPT !.abort = FALSE]
     ELSE IF was = "unassigned" /\ "idle" \notin Break THEN [again EXCEPT !.sess = "blocked"]
     ELSE IF was = "settling" /\ "settle" \notin Break THEN [again EXCEPT !.review = "valid"]
     ELSE IF was = "working" /\ "goon" \notin Break THEN Add(again, "resume", 0)
     ELSE again

Restart(before) ==
  /\ s' = [h \in Tasks |-> Recovered(before[h])]
  /\ offence' = offence \cup (IF \E h \in Tasks : before[h].queue # "none" /\ s'[h].queue = "none" THEN {"queue lost"} ELSE {})
  /\ hand' = 0 /\ toPause' = {} /\ pausing' = 0
  /\ flow' = [turn |-> "none", call |-> FALSE, next |-> 1, making |-> FALSE, busy |-> 0]     \* nothing runs it any more
  /\ UNCHANGED <<paused, frozen>>

Crash ==
  /\ hand # -1 /\ left.crash > 0 /\ left' = [left EXCEPT !.crash = @ - 1]
  /\ Restart(s)

\* shutdownActiveExecutions stops every session that is running. A program that comes up while Core closes is closed
\* again, so what a starting helper was to do is still stored.
Quit ==
  /\ Quiet /\ hand # -1 /\ left.quit > 0 /\ left' = [left EXCEPT !.quit = @ - 1]
  /\ Restart([h \in Tasks |->
       IF s[h].exec = "running" /\ s[h].sess = "running" THEN [Stopped(s[h]) EXCEPT !.exec = "none", !.ended = "cut", !.owed = 0] ELSE s[h]])

-----------------------------------------------------------------------------
Next ==
  \/ HandOut
  \/ \E h \in Tasks : Launch(h)
  \/ \E h \in Tasks : Drain(h)
  \/ \E h \in Tasks : ProgramStarts(h)
  \/ \E h \in Tasks : StartFails(h)
  \/ \E h \in Tasks : TurnedBack(h)
  \/ \E h \in Tasks : PassOn(h)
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
  \/ \E h \in Tasks : StepBegins(h) \/ StepMade(h) \/ StepSeen(h)
  \/ CallEnds \/ TurnIsOver
  \/ Crash \/ Quit

Spec == Init /\ [][Next]_vars

(* What Core and the programs do without the owner, for the one rule about an end. *)
FairSpec ==
  /\ Spec /\ WF_vars(HandOut) /\ WF_vars(InterruptEnds)
  /\ \A h \in Tasks :
       /\ WF_vars(Launch(h)) /\ SF_vars(Drain(h)) /\ WF_vars(ProgramStarts(h)) /\ WF_vars(TurnedBack(h)) /\ WF_vars(TurnFinishes(h))
       /\ WF_vars(ExecutionEnds(h)) /\ WF_vars(ReviewEnds(h)) /\ WF_vars(InterruptBegins(h)) /\ WF_vars(StopReaches(h))

-----------------------------------------------------------------------------
(* The rules *)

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
ClaimedWorkMoves == \A h \in Tasks : ~Stranded(h)

\* Without a pause that lasts. A task behind one that failed waits in sight of the owner.
EveryTaskEnds == \A h \in Tasks : <>[](SeenAsEnded(h) \/ (Waits(h) /\ SeenAsEnded(First) /\ s[First].task # "done"))

PauseHolds == paused /\ toPause = {} /\ pausing = 0 => \A h \in Tasks : s[h].exec # "running"
NoWorkAfterDone == "worked after done" \notin offence
AssignmentIsKept ==
  \A h \in Tasks : s[h].task = "claimed" /\ ~s[h].knows /\ s[h].sess # "stopped" /\ ~frozen => s[h].queue = "task"
DoneOnlyIfAssigned == \A h \in Tasks : s[h].task = "done" => s[h].knows
RestartedWithAssignment == "restarted without assignment" \notin offence
MessageIsKept == \A h \in Tasks : s[h].owed <= s[h].said
DependentStarts == \A h \in Tasks : s[h].task = "open" /\ s[h].sess = "waiting" /\ ~frozen => ~Ready(s, h)
SiblingsSurvive == Cardinality(Tasks) > 1 /\ "batch" \notin Break => \A h \in Tasks : s[h].task # "gone"
UnassignedIsVisible == \A h \in Tasks : s[h].cut = "unassigned" => s[h].sess # "waiting" \/ s[h].queue # "none" \/ s[h].exec # "none"
BatchFailsForCause == "batch undone" \notin offence
CutWorkGoesOn == \A h \in Tasks : ~(Stranded(h) /\ s[h].cut = "working")
FinishedWorkIsSettled == \A h \in Tasks : ~(Stranded(h) /\ s[h].cut = "settling")
FailureStaysVisible == \A h \in Tasks : ~(Stranded(h) /\ s[h].cut = "failed")
BatchSurvivesRestart == \A h \in Tasks : s[h].task = "open" /\ s[h].sess = "none" => hand # 0 \/ frozen
StoppedStaysStopped == \A h \in Tasks : s[h].task = "blocked" /\ s[h].sess # "none" => s[h].sess = "stopped"

\* The chief's turn was stopped or did not finish. A message to one of its helpers may still start that one.
NoStepAfterItsTurn == "step after its turn" \notin offence
StepsStopWithTheirTurn == flow.turn = "over" /\ flow.busy # 0 => s[flow.busy].sess = "stopped"

\* buildRunCockpitView: the stage reads "completed". The run is `waiting` once nothing in it works.
CalledFinished ==
  /\ hand = 0 /\ ~frozen /\ ~paused
  /\ \A h \in Tasks : s[h].task \in {"done", "blocked", "gone"} /\ s[h].sess \notin {"running", "blocked"}
                        /\ s[h].queue = "none" /\ s[h].exec = "none"
  /\ \E h \in Tasks : s[h].sess = "waiting"
  /\ "stage" \in Break \/ \A h \in Tasks : s[h].task # "blocked"
FinishedMeansDone == CalledFinished => \A h \in Tasks : s[h].task # "blocked"
=============================================================================
