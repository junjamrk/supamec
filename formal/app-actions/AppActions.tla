----------------------------- MODULE AppActions -----------------------------
(* One installed app, one worker process, and ledger rows for its actions.
   Files are in core/extensions/ unless a path is given. README.md maps every
   step to its function and says what is left out.

   One step here is one stretch of code between two waits. Core is one process
   with synchronous SQL, so nothing else in Core runs inside such a stretch. *)
EXTENDS Integers, Sequences, FiniteSets

CONSTANTS
  Rows,        \* ledger rows, asked for in this order
  Kind,        \* "order": leaves this Mac and always asks. "paper": changes the app's own book, may run by itself
  Limit,       \* maxDailyAmount. Every row costs 1
  Days, Crashes, Deaths, Edits, Polls, Disables, Changes, Expiries,   \* how often each of these may happen
  Break        \* checks taken out of the code, to see a rule fail

Poll == 0       \* who waits for a wake: a row, a due source poll, or nobody
Nobody == -1

VARIABLES
  \* app_action_ledger, survives a restart
  row, day, snap, sentNote,
  draft,       \* personal_outbound_intents: the row's draft can still be approved
  \* AppActionGate and AppActionExecutor, in memory
  work,        \* "idle", "gate" (inside OutboundGate), "wake" (in the lifecycle queue), "running" (worker/action sent)
  grant,       \* the right to send one request: "none", "live", "spent", "ended"
  seen,        \* ObservedWrite: "unused", "waiting", "ok", "refused", "lost"
  \* AppProcessHost, in memory
  proc,        \* "asleep", "spawning", "running", "stopping"
  loaded,      \* the version of the code the worker was started from, 0 for none
  queue,       \* lifecycleQueue, the head is being carried out
  idle,        \* idleTimer: "off", "long" (5 min), "short" (5 s after a poll)
  poll,        \* "none", "wake", "asked"
  pollSlept,   \* `asleep` in runScheduledSourcePoll
  \* app_directory_installs and the app's folder
  enabled, installed, disk, diskValid,
  \* AppHotReloader
  reloadDue, workerTouched,
  \* outside
  server,      \* "none", "travelling", "took", "refused"
  today, left, \* left: how often each outside event may still happen
  \* what happened, only for the rules
  requests, runs, ran, approvedFor, saidNo, settledNo, told, offence

ledger  == <<row, day, snap, sentNote, draft>>
exec    == <<work, grant, seen>>
process == <<proc, loaded, queue, idle, poll, pollSlept>>
folder  == <<enabled, installed, disk, diskValid, reloadDue, workerTouched>>
past    == <<requests, runs, ran, approvedFor, saidNo, settledNo, told, offence>>
vars    == <<ledger, exec, process, folder, server, today, left, past>>

All(v) == [r \in Rows |-> v]

Init ==
  /\ row = All("none") /\ day = All(0) /\ snap = All(0) /\ sentNote = All(FALSE) /\ draft = All(FALSE)
  /\ work = All("idle") /\ grant = All("none") /\ seen = All("unused")
  /\ proc = "asleep" /\ loaded = 0 /\ queue = <<>> /\ idle = "off" /\ poll = "none" /\ pollSlept = FALSE
  /\ enabled = TRUE /\ installed = 1 /\ disk = 1 /\ diskValid = TRUE /\ reloadDue = FALSE /\ workerTouched = FALSE
  /\ server = All("none") /\ today = 1
  /\ left = [crash |-> Crashes, death |-> Deaths, edit |-> Edits, poll |-> Polls, disable |-> Disables, change |-> Changes,
             expiry |-> Expiries]
  /\ requests = All(0) /\ runs = All(0) /\ ran = All(0) /\ approvedFor = All(0)
  /\ saidNo = All(FALSE) /\ settledNo = All(FALSE) /\ told = All(FALSE) /\ offence = {}

-----------------------------------------------------------------------------
(* A lifecycle job that finds the worker already up, or has nothing to stop,
   ends in the same turn of the event loop. Nothing else runs in between.
   A restart (also one that a waking row needs, because the worker holds another version) waits for the actions the worker has not answered, unless the owner switches the app off: actionsEnded. *)
Head1 == Head(queue)
Running == {r \in Rows : work[r] = "running"}
SwitchingOff == \E i \in 1..Len(queue) : queue[i].why = "disable"
Holding ==
  /\ queue # <<>> /\ Head1.op \in {"stop", "restart"} /\ proc = "running"
  /\ Head1.why \notin Break
  /\ Running # {} /\ ~SwitchingOff /\ "hold" \notin Break
Quiet == queue = <<>> \/ proc \in {"spawning", "stopping"} \/ Holding

UnknownOther(r) == \E x \in Rows \ {r} : row[x] = "unknown"       \* findUnresolvedAction, for actions that move money
Counted(pending) ==                                               \* getDailyMonetarySpend
  {"executing", "executed", "scheduled"} \cup (IF "capUnknown" \in Break THEN {} ELSE {"unknown"})
    \cup (IF pending THEN {"pending"} ELSE {})
Spent(pending, except) ==
  Cardinality({x \in Rows \ {except} : day[x] = today /\ row[x] \in Counted(pending)})
Drifted(r) == snap[r] # installed \/ disk # snap[r] \/ ~diskValid  \* hasActionSnapshotDrifted

(* settleExecution, then runExecutingDispatch writes the row. `reply` is "done", "refused" or "silent".
   Everything between the worker's reply and the row happens without a real wait. *)
Outcome(r, reply) ==
  IF seen[r] \in {"waiting", "lost"} /\ "observed" \notin Break THEN "unknown"
  ELSE IF reply = "done" THEN "executed"
  ELSE IF seen[r] = "ok" /\ "observed" \notin Break THEN "unknown"
  ELSE IF reply = "silent" /\ Kind = "paper" THEN "unknown"
  ELSE "denied"

(* Ends the executions in `ended` (a function from row to reply) in one step. *)
Settle(ended) ==
  /\ row' = [r \in Rows |-> IF r \in DOMAIN ended THEN Outcome(r, ended[r]) ELSE row[r]]
  /\ told' = [r \in Rows |-> IF r \in DOMAIN ended /\ Outcome(r, ended[r]) = "unknown" THEN TRUE ELSE told[r]]
  /\ work' = [r \in Rows |-> IF r \in DOMAIN ended THEN "idle" ELSE work[r]]
  /\ grant' = [r \in Rows |-> IF r \in DOMAIN ended /\ grant[r] = "live" /\ "revoke" \notin Break THEN "ended" ELSE grant[r]]

-----------------------------------------------------------------------------
(* The owner, the page, the chief *)

(* AppActionGate.invoke. A request that fails a check only leaves a denied row, so it is left out. *)
Request(r) ==
  /\ Quiet /\ row[r] = "none" /\ (r > 1 => row[r - 1] # "none")
  /\ enabled /\ installed = disk /\ diskValid
  /\ Spent(TRUE, r) < Limit
  /\ Kind = "order" => ~UnknownOther(r)
  /\ \E next \in IF Kind = "order" /\ "ask" \notin Break THEN {"pending"} ELSE {"scheduled", "executing"} :
       /\ row' = [row EXCEPT ![r] = next]
       /\ work' = [work EXCEPT ![r] = IF next = "executing" THEN "gate" ELSE "idle"]
  /\ day' = [day EXCEPT ![r] = today] /\ snap' = [snap EXCEPT ![r] = installed] /\ draft' = [draft EXCEPT ![r] = TRUE]
  /\ UNCHANGED <<sentNote, grant, seen, process, folder, server, today, left, past>>

(* decidePendingAction, approve. With an unknown outcome or a disabled app it throws and the row waits on. *)
Approve(r) ==
  /\ Quiet /\ enabled
  /\ row[r] = "pending" \/ ("claim" \in Break /\ row[r] \in {"executing", "unknown", "executed"} /\ work[r] = "idle")
  /\ "unresolved" \in Break \/ ~UnknownOther(r)
  /\ LET no == (Drifted(r) /\ "drift" \notin Break) \/ (Spent(FALSE, r) >= Limit /\ "cap" \notin Break)
     IN IF no
        THEN /\ row' = [row EXCEPT ![r] = "denied"]
             /\ UNCHANGED <<day, exec, approvedFor, offence>>
        ELSE /\ row' = [row EXCEPT ![r] = "executing"]
             /\ day' = [day EXCEPT ![r] = today]
             /\ work' = [work EXCEPT ![r] = "gate"]
             /\ grant' = [grant EXCEPT ![r] = "none"] /\ seen' = [seen EXCEPT ![r] = "unused"]
             /\ approvedFor' = [approvedFor EXCEPT ![r] = disk]
             /\ offence' = offence \cup (IF UnknownOther(r) THEN {"approved over unknown"} ELSE {})
  /\ UNCHANGED <<snap, sentNote, draft, process, folder, server, today, left, requests, runs, ran, saidNo, settledNo, told>>

(* decidePendingAction, reject; cancelScheduledUndo *)
SayNo(r) ==
  /\ Quiet /\ row[r] \in {"pending", "scheduled"}
  /\ row' = [row EXCEPT ![r] = "denied"] /\ saidNo' = [saidNo EXCEPT ![r] = TRUE]
  /\ UNCHANGED <<day, snap, sentNote, draft, exec, process, folder, server, today, left,
                 requests, runs, ran, approvedFor, settledNo, told, offence>>

(* UnifiedPolicyGate.expireUnattendedIntents in core/policy/gate.ts, every 5 minutes: a draft older than 30 minutes
   is denied. The ledger row is not told and waits on. It can also happen just after the owner approved. *)
DraftExpires(r) ==
  /\ Quiet /\ draft[r] /\ left.expiry > 0
  /\ row[r] = "pending" \/ (work[r] = "gate" /\ approvedFor[r] # 0)
  /\ left' = [left EXCEPT !.expiry = @ - 1]
  /\ draft' = [draft EXCEPT ![r] = FALSE]
  /\ UNCHANGED <<row, day, snap, sentNote, exec, process, folder, server, today, past>>

(* commitScheduledUndo, from its timer. A restart arms the timer again. *)
UndoWindowEnds(r) ==
  /\ Quiet /\ work[r] = "idle"
  /\ row[r] = "scheduled" \/ ("cancel" \in Break /\ saidNo[r] /\ runs[r] = 0)
  /\ day' = [day EXCEPT ![r] = today]
  /\ IF ~enabled \/ Drifted(r) \/ Spent(FALSE, r) >= Limit
     THEN row' = [row EXCEPT ![r] = "denied"] /\ UNCHANGED work
     ELSE row' = [row EXCEPT ![r] = "executing"] /\ work' = [work EXCEPT ![r] = "gate"]
  /\ UNCHANGED <<snap, sentNote, draft, grant, seen, process, folder, server, today, left, past>>

(* resolveUnknown. The owner looks at the account and says what is there now. Refused while Core still waits for the
   server (awaitsAnswer). *)
OwnerSettles(r) ==
  /\ Quiet /\ row[r] = "unknown"
  /\ seen[r] # "waiting" \/ "settle" \in Break
  /\ \E happened \in IF Kind = "order" THEN {server[r] = "took"} ELSE BOOLEAN :
       /\ row' = [row EXCEPT ![r] = IF happened THEN "executed" ELSE "denied"]
       /\ settledNo' = [settledNo EXCEPT ![r] = ~happened]
  /\ UNCHANGED <<day, snap, sentNote, draft, exec, process, folder, server, today, left,
                 requests, runs, ran, approvedFor, saidNo, told, offence>>

ChangeWorker(why) ==
  /\ Quiet /\ enabled /\ proc = "running" /\ left.change > 0
  /\ left' = [left EXCEPT !.change = @ - 1]
  /\ queue' = Append(queue, [op |-> IF why = "manual" THEN "stop" ELSE "restart", who |-> Nobody, why |-> why])
  /\ UNCHANGED <<ledger, exec, proc, loaded, idle, poll, pollSlept, folder, server, today, past>>

(* disableApp updates enabled in StopEnds. *)
SwitchOff ==
  /\ Quiet /\ enabled /\ left.disable > 0
  /\ left' = [left EXCEPT !.disable = 0]
  /\ queue' = Append(queue, [op |-> "stop", who |-> Nobody, why |-> "disable"])
  /\ UNCHANGED <<ledger, exec, proc, loaded, idle, poll, pollSlept, folder, server, today, past>>

-----------------------------------------------------------------------------
(* From the approval to the worker *)

(* The awaits of runApproveAndSubmitFlow end: a check or a pack's hook refuses, or the channel writer
   registered in ensureGateChannel runs. It reads the install again and compares the version. *)
GateRefuses(r) ==
  /\ Quiet /\ work[r] = "gate"
  /\ Settle([x \in {r} |-> "refused"])
  /\ UNCHANGED <<day, snap, sentNote, draft, seen, process, folder, server, today, left,
                 requests, runs, ran, approvedFor, saidNo, settledNo, offence>>

(* dispatchThroughGate finds the draft of an approved row expired, and goes on with a new one: renewDraft. *)
DraftIsRenewed(r) ==
  /\ Quiet /\ work[r] = "gate" /\ ~draft[r]
  /\ IF "renew" \in Break
     THEN /\ Settle([x \in {r} |-> "refused"]) /\ offence' = offence \cup {"refused as expired"} /\ UNCHANGED draft
     ELSE /\ draft' = [draft EXCEPT ![r] = TRUE] /\ UNCHANGED <<row, told, work, grant, offence>>
  /\ UNCHANGED <<day, snap, sentNote, seen, process, folder, server, today, left, requests, runs, ran, approvedFor, saidNo, settledNo>>

GatePasses(r) ==
  /\ Quiet /\ work[r] = "gate" /\ draft[r]
  /\ enabled \/ "enabled" \in Break
  /\ installed = snap[r] \/ "version" \in Break
  /\ work' = [work EXCEPT ![r] = "wake"]
  /\ queue' = Append(queue, [op |-> "wake", who |-> r, why |-> "action"])
  /\ grant' = [grant EXCEPT ![r] = IF Kind = "order" THEN "live" ELSE "none"]
  /\ UNCHANGED <<ledger, seen, proc, loaded, idle, poll, pollSlept, folder, server, today, left, past>>

CanWake == (enabled \/ "enabled" \in Break) /\ diskValid

(* invokeWorkerAction and runScheduledSourcePoll go on in the same turn in which their wake ends. *)
AfterWake(who, code) ==
  /\ idle' = "long"
  /\ poll' = IF who = Poll THEN "asked" ELSE poll
  /\ IF who \in Rows
     THEN /\ work' = [work EXCEPT ![who] = "running"]
          /\ runs' = [runs EXCEPT ![who] = @ + 1] /\ ran' = [ran EXCEPT ![who] = code]
          /\ offence' = offence \cup (IF enabled THEN {} ELSE {"ran while off"})
          /\ UNCHANGED <<row, told, grant>>
     ELSE UNCHANGED <<row, told, work, grant, runs, ran, offence>>

WakeFails(who) ==
  /\ poll' = IF who = Poll THEN "none" ELSE poll
  /\ IF who \in Rows THEN Settle([x \in {who} |-> "refused"]) ELSE UNCHANGED <<row, told, work, grant>>
  /\ UNCHANGED <<runs, ran, offence>>

LifecycleRest == UNCHANGED <<day, snap, sentNote, draft, seen, server, today, requests, approvedFor, saidNo, settledNo, pollSlept,
                             installed, disk, diskValid, reloadDue, workerTouched>>

(* wakeAppProcessUnlocked. A folder that cannot be validated or a disabled app is refused, also when the worker is up.
   A row is only for the version it was approved for: a worker with another one is replaced, and files that are
   another one are refused. The new worker gets a copy of the files as they are at this moment. *)
OtherVersion(who, code) == who \in Rows /\ "version" \notin Break /\ code # snap[who]
Wake ==
  /\ queue # <<>> /\ Head1.op = "wake" /\ proc \in {"asleep", "running"}
  /\ IF ~CanWake THEN queue' = Tail(queue) /\ WakeFails(Head1.who) /\ UNCHANGED <<proc, loaded, idle>>
     ELSE IF proc = "running" /\ ~OtherVersion(Head1.who, loaded)
     THEN queue' = Tail(queue) /\ AfterWake(Head1.who, loaded) /\ UNCHANGED <<proc, loaded>>
     ELSE IF OtherVersion(Head1.who, disk) THEN queue' = Tail(queue) /\ WakeFails(Head1.who) /\ UNCHANGED <<proc, loaded, idle>>
     ELSE /\ IF proc = "running"
             THEN queue' = <<[op |-> "restart", who |-> Head1.who, why |-> "version"]>> \o Tail(queue) /\ UNCHANGED <<proc, loaded>>
             ELSE proc' = "spawning" /\ loaded' = disk /\ UNCHANGED queue
          /\ UNCHANGED <<idle, poll, row, told, work, grant, runs, ran, offence>>
  /\ LifecycleRest /\ UNCHANGED <<enabled, left>>

(* spawnWorker: lifecycle/init has made the worker import its code. *)
WorkerReady ==
  /\ proc = "spawning"
  /\ LET code == IF "copy" \in Break THEN disk ELSE loaded
     IN proc' = "running" /\ loaded' = code /\ queue' = Tail(queue) /\ AfterWake(Head1.who, code)
  /\ LifecycleRest /\ UNCHANGED <<enabled, left>>

(* stopIdleAppProcessUnlocked: the worker is asked to stop, then killed. It can still write and answer until then. *)
StopStarts ==
  /\ queue # <<>> /\ Head1.op \in {"stop", "restart"} /\ proc = "running" /\ ~Holding
  /\ proc' = "stopping" /\ idle' = "off"
  /\ UNCHANGED <<ledger, exec, loaded, queue, poll, pollSlept, folder, server, today, left, past>>

AfterStop ==
  /\ queue' = IF Head1.op = "restart" THEN <<[op |-> "wake", who |-> Head1.who, why |-> "restart"]>> \o Tail(queue) ELSE Tail(queue)
  /\ enabled' = IF Head1.why = "disable" THEN FALSE ELSE enabled

(* Every call the worker had not answered is rejected: handleProcessExit. *)
StopEnds ==
  /\ queue # <<>> /\ Head1.op \in {"stop", "restart"} /\ proc \in {"asleep", "stopping"}
  /\ AfterStop
  /\ proc' = "asleep" /\ loaded' = 0
  /\ poll' = IF poll = "asked" THEN "none" ELSE poll
  /\ Settle([x \in Running |-> "silent"])
  /\ LifecycleRest /\ UNCHANGED <<idle, left, runs, ran, offence>>

(* The worker crashes, is killed by the heartbeat, or does not start. *)
WorkerDies ==
  /\ proc \in {"spawning", "running"} /\ Quiet /\ left.death > 0
  /\ left' = [left EXCEPT !.death = @ - 1]
  /\ proc' = "asleep" /\ loaded' = 0 /\ idle' = "off"
  /\ LET waiting == IF proc = "spawning" THEN Head1.who ELSE Nobody
     IN /\ queue' = IF proc = "spawning" THEN Tail(queue) ELSE queue
        /\ poll' = IF poll = "asked" \/ waiting = Poll THEN "none" ELSE poll
        /\ Settle([x \in Running \cup ({waiting} \cap Rows) |-> IF x = waiting THEN "refused" ELSE "silent"])
  /\ LifecycleRest /\ UNCHANGED <<enabled, runs, ran, offence>>

(* resetIdleTimer. There is no timer while an action runs, and one of 5 minutes once the last has ended. The model
   lets the timer of a poll go on after it, which only adds orders of events. A poll is given up after 15 s. *)
IdleTimerEnds ==
  /\ Quiet /\ proc = "running"
  /\ idle = "short" \/ (idle = "long" /\ Running = {} /\ poll # "asked")
  /\ Running = {} \/ "idle" \in Break
  /\ idle' = "off"
  /\ queue' = Append(queue, [op |-> "stop", who |-> Nobody, why |-> "idle"])
  /\ UNCHANGED <<ledger, exec, proc, loaded, poll, pollSlept, folder, server, today, left, past>>

(* runScheduledSourcePoll *)
PollDue ==
  /\ Quiet /\ poll = "none" /\ left.poll > 0 /\ enabled
  /\ left' = [left EXCEPT !.poll = @ - 1]
  /\ poll' = "wake" /\ pollSlept' = (proc \notin {"running", "stopping"})
  /\ queue' = Append(queue, [op |-> "wake", who |-> Poll, why |-> "poll"])
  /\ UNCHANGED <<ledger, exec, proc, loaded, idle, folder, server, today, past>>

PollAnswered ==
  /\ Quiet /\ poll = "asked" /\ proc = "running"
  /\ poll' = "none" /\ idle' = IF pollSlept THEN "short" ELSE idle
  /\ UNCHANGED <<ledger, exec, proc, loaded, queue, pollSlept, folder, server, today, left, past>>

-----------------------------------------------------------------------------
(* The worker and the server *)

(* AppOutboundWrites.redeem up to its await: the right is spent, the ledger notes the request, and it goes out.
   While another outcome is unknown the right is spent for nothing (heldBack). *)
WorkerIsHeldBack(r) ==
  /\ Quiet /\ grant[r] = "live" /\ work[r] = "running" /\ proc \in {"running", "stopping"} /\ enabled
  /\ UnknownOther(r) /\ "held" \notin Break
  /\ grant' = [grant EXCEPT ![r] = "spent"] /\ seen' = [seen EXCEPT ![r] = "refused"]
  /\ UNCHANGED <<ledger, work, process, folder, server, today, left, past>>

WorkerSends(r) ==
  /\ Quiet /\ grant[r] = "live" /\ proc \in {"running", "stopping"} /\ loaded # 0
  /\ work[r] = "running" \/ "revoke" \in Break
  /\ enabled
  /\ ~UnknownOther(r) \/ "held" \in Break
  /\ grant' = [grant EXCEPT ![r] = IF "grant" \in Break THEN "live" ELSE "spent"]
  /\ requests[r] < 2
  /\ requests' = [requests EXCEPT ![r] = @ + 1]
  /\ seen' = [seen EXCEPT ![r] = "waiting"] /\ server' = [server EXCEPT ![r] = "travelling"]
  /\ sentNote' = [sentNote EXCEPT ![r] = "note" \notin Break]
  /\ offence' = offence \cup (IF UnknownOther(r) THEN {"sent over unknown"} ELSE {})
  /\ UNCHANGED <<row, day, snap, draft, work, process, folder, today, left, runs, ran, approvedFor, saidNo, settledNo, told>>

ServerActs(r) ==
  /\ Quiet /\ server[r] = "travelling"
  /\ \E does \in {"took", "refused"} : server' = [server EXCEPT ![r] = does]
  /\ UNCHANGED <<ledger, exec, process, folder, today, left, past>>

(* The await in redeem ends, then settleLateAnswer: it changes only a row that is already unknown. *)
AnswerComes(r) ==
  /\ Quiet /\ seen[r] = "waiting" /\ server[r] \in {"took", "refused"}
  /\ seen' = [seen EXCEPT ![r] = IF server[r] = "took" THEN "ok" ELSE "refused"]
  /\ row' = [row EXCEPT ![r] = IF @ # "unknown" THEN @ ELSE IF server[r] = "took" THEN "executed" ELSE "denied"]
  /\ UNCHANGED <<day, snap, sentNote, draft, work, grant, process, folder, server, today, left, past>>

(* The connection breaks or times out, or the answer is one that does not say (5xx, 408, 409, 425, 429). *)
AnswerLost(r) ==
  /\ Quiet /\ seen[r] = "waiting"
  /\ seen' = [seen EXCEPT ![r] = "lost"]
  /\ \E does \in IF server[r] = "travelling" THEN {"took", "refused"} ELSE {server[r]} : server' = [server EXCEPT ![r] = does]
  /\ UNCHANGED <<ledger, work, grant, process, folder, today, left, past>>

(* The worker answers worker/action. What it says need not be true. *)
WorkerReplies(r) ==
  /\ Quiet /\ work[r] = "running" /\ proc \in {"running", "stopping"}
  /\ \E reply \in {"done", "refused"} : Settle([x \in {r} |-> reply])
  /\ UNCHANGED <<day, snap, sentNote, draft, seen, process, folder, server, today, left,
                 requests, runs, ran, approvedFor, saidNo, settledNo, offence>>

(* 45 s without an answer: ACTION_TIMEOUT_MS *)
ActionTimesOut(r) ==
  /\ Quiet /\ work[r] = "running"
  /\ Settle([x \in {r} |-> "silent"])
  /\ UNCHANGED <<day, snap, sentNote, draft, seen, process, folder, server, today, left,
                 requests, runs, ran, approvedFor, saidNo, settledNo, offence>>

-----------------------------------------------------------------------------
(* The app's folder and hot reload *)

(* An agent or the owner saves code the worker uses, with the rest of the folder valid or not yet. The reloader takes
   only files under worker/ for such code, and the worker may import others. *)
WorkerFileSaved ==
  /\ Quiet /\ left.edit > 0 /\ disk = 1
  /\ left' = [left EXCEPT !.edit = @ - 1]
  /\ disk' = 2 /\ diskValid' \in BOOLEAN /\ reloadDue' = TRUE /\ workerTouched' \in BOOLEAN
  /\ UNCHANGED <<ledger, exec, process, enabled, installed, server, today, past>>

OtherFileSaved ==
  /\ Quiet /\ ~diskValid
  /\ diskValid' = TRUE /\ reloadDue' = TRUE
  /\ UNCHANGED <<ledger, exec, process, enabled, installed, disk, workerTouched, server, today, left, past>>

(* AppHotReloader.reconcile, 120 ms after the last file event. The list of changed files is kept while the folder
   cannot be validated. *)
Reload ==
  /\ Quiet /\ reloadDue
  /\ reloadDue' = FALSE
  /\ workerTouched' = IF ~diskValid THEN workerTouched ELSE FALSE
  /\ IF diskValid /\ disk # installed
     THEN /\ installed' = disk
          /\ queue' = IF workerTouched /\ proc # "asleep"
                      THEN Append(queue, [op |-> "restart", who |-> Nobody, why |-> "reload"]) ELSE queue
     ELSE UNCHANGED <<installed, queue>>
  /\ UNCHANGED <<ledger, exec, proc, loaded, idle, poll, pollSlept, enabled, disk, diskValid, server, today, left, past>>

-----------------------------------------------------------------------------
Midnight ==
  /\ Quiet /\ today < Days /\ today' = today + 1
  /\ UNCHANGED <<ledger, exec, process, folder, server, left, past>>

(* Core stops at any point and starts again. The constructor of AppActionGate settles rows left `executing`
   that no live gate works on, and tells the owner about each one that becomes unknown: settleInterruptedAction.
   A process that started later than the row was written is another one, whatever its number. *)
Restart ==
  /\ left.crash > 0
  /\ left' = [left EXCEPT !.crash = @ - 1]
  /\ \E alive \in IF "pid" \in Break THEN BOOLEAN ELSE {FALSE} :
       row' = [r \in Rows |-> IF row[r] # "executing" \/ alive \/ "recovery" \in Break THEN row[r]
                              ELSE IF sentNote[r] \/ Kind = "paper" THEN "unknown" ELSE "denied"]
  /\ told' = [r \in Rows |-> told[r] \/ ("told" \notin Break /\ row'[r] = "unknown")]
  /\ work' = All("idle") /\ grant' = All("none")
  /\ seen' = [r \in Rows |-> IF seen[r] = "waiting" THEN "lost" ELSE seen[r]]
  /\ server' \in {s \in [Rows -> {"none", "took", "refused"}] :
                   \A r \in Rows : server[r] # "travelling" => s[r] = server[r]}
  /\ proc' = "asleep" /\ loaded' = 0 /\ queue' = <<>> /\ idle' = "off" /\ poll' = "none" /\ pollSlept' = FALSE
  /\ reloadDue' = FALSE /\ workerTouched' = FALSE
  /\ UNCHANGED <<day, snap, sentNote, draft, enabled, installed, disk, diskValid, today,
                 requests, runs, ran, approvedFor, saidNo, settledNo, offence>>

-----------------------------------------------------------------------------
Next ==
  \/ \E r \in Rows : Request(r)
  \/ \E r \in Rows : Approve(r)
  \/ \E r \in Rows : SayNo(r)
  \/ \E r \in Rows : UndoWindowEnds(r)
  \/ \E r \in Rows : DraftExpires(r)
  \/ \E r \in Rows : OwnerSettles(r)
  \/ SwitchOff
  \/ ChangeWorker("manual") \/ ChangeWorker("permissions")
  \/ \E r \in Rows : GateRefuses(r)
  \/ \E r \in Rows : GatePasses(r)
  \/ \E r \in Rows : DraftIsRenewed(r)
  \/ Wake \/ WorkerReady \/ StopStarts \/ StopEnds \/ WorkerDies
  \/ IdleTimerEnds \/ PollDue \/ PollAnswered
  \/ \E r \in Rows : WorkerSends(r)
  \/ \E r \in Rows : WorkerIsHeldBack(r)
  \/ \E r \in Rows : ServerActs(r)
  \/ \E r \in Rows : AnswerComes(r)
  \/ \E r \in Rows : AnswerLost(r)
  \/ \E r \in Rows : WorkerReplies(r)
  \/ \E r \in Rows : ActionTimesOut(r)
  \/ WorkerFileSaved \/ OtherFileSaved \/ Reload
  \/ Midnight \/ Restart

Spec == Init /\ [][Next]_vars

(* What Core does without anyone's help, for the one rule about an end. *)
FairSpec ==
  /\ Spec
  /\ WF_vars(Wake) /\ WF_vars(WorkerReady) /\ WF_vars(StopStarts) /\ WF_vars(StopEnds)
  /\ \A r \in Rows : WF_vars(GatePasses(r) \/ GateRefuses(r)) /\ WF_vars(ActionTimesOut(r))

-----------------------------------------------------------------------------
(* Rules the code keeps *)

RunsAtMostOnce == \A r \in Rows : requests[r] <= 1 /\ runs[r] <= 1
OrdersRunOnlyApproved == \A r \in Rows : Kind = "order" /\ runs[r] > 0 => approvedFor[r] # 0
NothingAfterNo == \A r \in Rows : saidNo[r] => requests[r] = 0 /\ runs[r] = 0
NothingRunsWhileOff == "ran while off" \notin offence
ApprovalIsForTheFilesOnDisk == \A r \in Rows : approvedFor[r] # 0 => approvedFor[r] = snap[r]
RunsNoNewerCode == \A r \in Rows : ran[r] <= snap[r]
RunsNoOlderCode == \A r \in Rows : ran[r] # 0 => ran[r] >= snap[r]
DeniedMeansNothingHappened == \A r \in Rows : row[r] = "denied" /\ ~settledNo[r] => server[r] \notin {"travelling", "took"}
LedgerWithinLimit ==
  \A d \in 1..Days : Cardinality({r \in Rows : day[r] = d /\ row[r] \in {"executing", "unknown", "executed"}}) <= Limit
AnswerIsKept == \A r \in Rows : row[r] = "denied" => seen[r] # "ok"
OutsideWithinLimit == \A d \in 1..Days : Cardinality({r \in Rows : day[r] = d /\ server[r] = "took"}) <= Limit
NoApprovalOverUnknown == "approved over unknown" \notin offence
OnlySwitchingOffStopsAnOrder == proc = "stopping" /\ Running # {} => SwitchingOff
NothingSentOverUnknown == "sent over unknown" \notin offence
PendingCanBeApproved == "refused as expired" \notin offence
OwnerIsTold == \A r \in Rows : row[r] = "unknown" => told[r]
ExecutingWillEnd == \A r \in Rows : row[r] = "executing" => work[r] # "idle"

EveryExecutionEnds == \A r \in Rows : row[r] = "executing" ~> row[r] # "executing"
=============================================================================
