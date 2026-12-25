# Work handed to helpers

**Promise.** Every task handed to a helper is done once, by a helper that was given it, and only after the task it depends on. Pause and Stop hold. If a task stops moving, also because Core restarted, the owner can see that.

**Harm.** The owner waits for work that nobody is doing, reads "done" on a task its helper never saw, or pays for a helper that works in a paused run.

The question is about the order of events, so this is a TLA+ model that TLC checks for every order within the bounds below. `HandedOutWork.tla` is the model, `HandedOutWork.cfg` the code as it is, `check.mjs` every check, `view.mjs` the labels for a chart.

## Run

```sh
node formal/handed-out-work/check.mjs                        # everything, about 45 seconds
node formal/handed-out-work/check.mjs code finding-pause     # only these checks
node --test core/test/handed-out-work-model.test.ts          # the findings against the real code, about 10 seconds
```

The first run downloads the pinned checker and a Java runtime into `~/.cache/supamec-formal` (`formal/tools.sh`). There are four kinds of check:

- `code*`, `ends`, `chart`: the code as it is. Every rule it keeps must hold.
- `finding-*`: a rule the code breaks today. The check expects exactly that break.
- `repaired*`: with all findings closed, every rule must hold. This shows that no finding hides another one.
- `broken-*`: one check taken out of the code. The rule that guards it must break.

## Rules the code keeps

| Rule | In plain words | Fails when |
|---|---|---|
| `OneProgramPerHelper` | A helper never gets a second program while one is starting or working. | a launch does not look for one that is starting (`broken-busy`) |
| `WaitsForPredecessors` | A task is claimed, and its helper given it, only after the task it depends on is done. | the dependency is not checked (`broken-deps`) |
| `WithinCap` | Starting and working helpers never exceed the limit. | a starting helper does not take a slot (`broken-slot`) |
| `NothingStartsAfterStop` | No program goes to work after Stop, also if it was starting. | the check after the start is gone (`broken-late`) |
| `NoLaunchWhilePaused` | Nothing leaves the queue of a paused run, also after a restart. | the queue does not look at the pause (`broken-paused`) |
| `QueueSurvivesRestart` | What was queued is still queued after a restart. | the queue is only in memory (`broken-saved`) |
| `TriedAgainOnce` | A failed turn is tried again at most once by itself. | the count is not checked (`broken-retry`) |
| `FinishedWakesParent` | When a turn ends or fails, the wake-up for the parent is stored with it. | it is written after the review (`broken-wake`) |
| `ClaimedWorkMoves` | Without a restart, a claimed task always has a helper that works, is queued, or is shown as stopped. | Pause does not queue what it interrupts (`broken-requeue`) |
| `EveryTaskEnds` | Without a restart, a pause or a message, every task ends as done or shown as stopped. | a done task does not start the next one (`broken-unlock`) |

## Findings

Each one was replayed against the real engine and database by the test of the same name in `core/test/handed-out-work-model.test.ts`. Those tests are marked as expected failures.

### Restart: Core looks at its helpers and not at their tasks

`recoverOnStartup` turns every helper that can be resumed into `waiting`. Nothing starts it again, and nothing settles its task. `waiting` is also what a helper with nothing left to do looks like.

**cut-work** (`CutWorkGoesOn`). Work that a crash cuts off stops for good.
1. A helper works on its task.
2. Core dies. Core starts, and the helper is `waiting`, its task `claimed`. It has no queue row, because that row went away when the program was started.
3. Nobody works on the task, and tasks behind it never start.

A normal quit is different: the helper is `stopped` and its task `blocked`, which the owner sees. The model has the same result when a program comes up while Core is closing. That variant was not replayed.

**cut-settling** (`FinishedWorkIsSettled`). A task whose helper has answered is never marked done.
1. The turn ends. The helper is `waiting`, and its program is being closed or the host reviews the work.
2. Core stops, by a crash or a normal quit. `settleClaimedSessionTasksOnSuccess` gives up when Core is closing.
3. After the start nothing calls it for this helper again.

**failure-hidden** (`FailureStaysVisible`). A failed helper no longer looks failed.
1. A turn fails for good. The helper is `blocked`.
2. Core restarts. The helper can be resumed, so it is `waiting`. Its task is still `claimed`.

**half-batch** (`BatchSurvivesRestart`). Tasks are left without a helper.
1. A batch of two tasks is handed out. Both tasks are stored, and the first helper is created.
2. `executeSpawn` waits for the first program. Core stops.
3. The second task is `open` and has no helper. Nothing creates one.

### Pause and stopping

**pause-starting** (`PauseHolds`). A helper works in a paused run.
1. A helper is launched and its program is starting. The pause was checked before that.
2. The owner pauses. `interruptSession` finds no handle and no execution, so it returns at once.
3. The program is up. `startExternalAdapterHandle` looks for Stop and not for Pause, and the helper goes to work.

**pause-finished** (`NoWorkAfterDone`). A helper that is done is started again.
1. Two helpers work. The owner pauses, and Pause notes both.
2. While it waits for the first one to end, the second one finishes and its task is settled.
3. Pause interrupts the second one anyway and queues a resume for it.
4. The owner resumes. The second helper gets "Continue." and spends another turn.

**revived** (`StoppedStaysStopped`). A helper that was stopped works again.
1. The owner pauses. Pause waits up to 1.5 seconds for the helper's turn to end.
2. In that time the helper is stopped with `killSession`.
3. The wait ends. `interruptSession` writes `waiting` over `stopped`, and Pause queues a resume.
4. The owner resumes, and the helper works. Its task stays `blocked`.

### Messages

**message-replaces** (`AssignmentIsKept`, `DoneOnlyIfAssigned`). A task is marked done by a helper that never saw it.
1. A helper is queued with its task.
2. Another helper sends it a message. `deliver` calls `launchSession` with the message as the whole prompt.
3. No slot is free, or the run is paused. `enqueueSessionForConcurrency` replaces the queued launch.
4. The helper runs with the message only. Its answer settles the task as done.

What the owner writes to a queued helper takes the same path through `steerSession`.

**message-early** (`NoWorkAfterDone`). The same with a free slot, and the task then runs after it was marked done.
1. One helper has answered and the host still runs a check on its work. Its slot is free, and the queue has not been read yet.
2. A message to the queued helper launches it with the message only. The queued launch stays.
3. Its answer settles the task as done.
4. The queue is read, and the helper is given its task.

**message-lost**, **write-lost** (`MessageIsKept`). A message that was accepted is gone.
- Two messages to a queued helper: the second replaces the first, which already counts as delivered. It can still be read on the board.
- The owner writes to a helper whose program is starting: `steerSession` finds neither a handle nor an execution, reports success and passes the text to nobody.

**failed-start** (`RestartedWithAssignment`). "Try again" starts a helper without its task.
1. A queued helper gets a slot. Its queue row, which holds the task, is deleted.
2. The program does not start. The helper is `blocked`.
3. The owner writes "please try again". The helper is launched with those words only.

**dependent** (`DependentStarts`). The next task never starts.
1. A helper waits for an earlier task. A message launches it, with a free slot.
2. The earlier task is done while the helper works on the message. `wakeUnlockedDagTasks` skips a helper that is busy and only sends a wake-up to the root session, if there is one.
3. The helper finishes with the message. Its task stays `open`, and no other helper may take it.

### Batches and the run's stage

**batch-undone** (`BatchFailsForCause`). A batch is thrown away because it went well.
1. Three tasks are handed out, and the third waits for the first. The first helper is done while the second is starting.
2. An idle helper with the same role takes the third task. A matching helper description has the same effect.
3. `executeSpawn` goes on to the third task and cannot claim it. It stops all helpers of the batch and deletes its tasks, also the one that was done.

**called-finished** (`FinishedMeansDone`). A run with a stopped task reads "completed".
1. One of two tasks is done, and Core is quit while the other helper works.
2. That helper is `stopped`, and a trigger sets its task to `blocked`.
3. `buildRunCockpitView` counts `open`, `claimed` and `ready_for_verification` as unfinished, but not `blocked`. The stage is `completed`. The task itself is shown as blocked.

## How the model maps to the code

Files are in `core/harness/` unless a path is given. One step is one stretch of code between two waits that can really last. Core is one process with synchronous SQL, so nothing else in Core runs inside it.

| Step | Code |
|---|---|
| `HandOut`, `Create` | `SessionSpawner.executeSpawn`, `launchSpawnedChildSession` in `spawner-policy.ts` |
| `Enqueue`, `Drain` | `enqueueSessionForConcurrency`, `drainConcurrencyQueue`, `LaunchQueue` in `launch-queue.ts`; `resumeQueuedLaunches` in `facade.ts` |
| `LaunchOrQueue`, `Begin`, `Free` | `SessionRunner.launchSession`, `resumeSession` in `runner/lifecycle.ts`; `tryAcquireConcurrencySlot` |
| `ProgramStarts`, `StartFails` | `startExternalAdapterHandle`, `attachExternalRuntimeExecution` in `runner/external-runtime.ts` |
| `StartRefused`, `RolledBack` | `handleQueuedLaunchFailure`; the catch in `launchSpawnedChildSession` and in `executeSpawn` |
| `TurnFinishes`, `TurnFails` | the `completed`, `aborted` and `error` events in `attachExternalRuntimeExecution`; `recordRunningSessionFailure` in `runner/shared.ts` |
| `ExecutionEnds` | `bindExecutionTokenCleanup`, `shouldAutoRetryAssistantTurn` |
| `ReviewEnds`, `Unlock` | `settleClaimedSessionTasksOnSuccess`, `wakeUnlockedDagTasks` in `task-completion.ts` |
| `Pause`, `InterruptBegins`, `InterruptEnds`, `Resume` | `pauseHarnessRun`, `resumeHarnessRun` in `run-cockpit.ts`; `interruptSession`, `waitForSessionUnwind` |
| `Stop`, `StopReaches`, `Kill` | `stopRun`, `killSession` |
| `Stopped` | the trigger `harness_dispatch_stop` in `core/storage/migrations/066-orchestration.ts` |
| `Message`, `Deliver` | `MailboxRouter.postBoard`, `deliver` in `mailbox.ts` |
| `OwnerWrites` | `steerSession` |
| `Crash`, `Recovered` | `recoverOnStartup` in `store/harness-store.ts`, the constructor of `LaunchQueue`, and the two calls after `api.listen` in `core/bootstrap/runtime.ts` |
| `Quit` | `shutdownActiveExecutions` |
| `CalledFinished` | `buildRunCockpitView` |

## Bounds and assumptions

Three tasks with a helper each, the third waiting for the first, and one or two slots. At most one crash or quit, one failure, one pause and one message. `code-control` has two tasks and adds Stop, one stopped helper and one text from the owner. `ends` has two failures.

- A program that was told to stop does stop, and `adapter.abort` returns only after that.
- The queue may be read in any order. The code reads it oldest first. No rule depends on it.
- `StopReaches`, `Kill` and `RolledBack` are one step per helper or batch, although the code waits for each program to end. No launch can happen in a stopped run in that time.
- An owner who interrupts one helper knows that it waits. Pause takes the same path, so `pause-starting` also applies to that button.
- The review only waits when the host has to run a check. That is when the check leaves files behind or the helper works in the owner's own folder.

**Left out:** what the review says and why, tasks that need a separate verifier, limits on tokens, money and turns, approvals, forks and workflows, helpers that run inside Core (`runner/turn-executor.ts`), warm programs, stall detection, the chief's own turn and how it reads its wake-ups, delegations by routines, which `recoverRetryableDelegationsFlow` starts again itself, and a request that is handed out twice.
