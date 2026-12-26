# Work handed to helpers

**Promise.** Every task handed to a helper is done once, by a helper that was given it, and only after the task it depends on. Pause and Stop hold. If a task stops moving, also because Core restarted, the owner can see that.

**Harm.** The owner waits for work that nobody is doing, reads "done" on a task its helper never saw, or pays for a helper that works in a paused run.

The question is about the order of events, so this is a TLA+ model that TLC checks for every order within the bounds below. `HandedOutWork.tla` is the model, `HandedOutWork.cfg` the code as it is, `check.mjs` every check, `view.mjs` the labels for a chart.

## Run

```sh
node formal/handed-out-work/check.mjs                        # everything, about a minute
node formal/handed-out-work/check.mjs code broken-batch     # only these checks
npm run core:test -- core/test/handed-out-work-model.test.ts          # what the model found, against the real code, about 10 seconds
```

The first run downloads the pinned checker and a Java runtime into `~/.cache/supamec-formal` (`formal/tools.sh`). There are two kinds of check:

- `code*`, `ends*`, `chart`: the code as it is. Every rule must hold.
- `broken-*`: one check or one fix taken out of the code. The rule that guards it must break.

## Rules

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
| `ClaimedWorkMoves` | A claimed task always has a helper that works, is queued or under review, or is shown as stopped, also after a restart. | Pause does not queue what it interrupts (`broken-requeue`), or only after its wait (`broken-pause-crash`) |
| `EveryTaskEnds` | Without a pause, every task ends as done or shown as stopped. | a done task does not start the next one (`broken-unlock`) |
| `PauseHolds` | Nothing works in a paused run once Pause is through. | a program that comes up is not turned back (`broken-pause-starting`) |
| `NoWorkAfterDone` | A helper is not given a task that is done, nor told to continue one. A new message may still start it. | Pause does not look again (`broken-pause-finished`), or a message goes past the assignment (`broken-message-early`) |
| `StoppedStaysStopped` | A helper that was stopped stays stopped. | Pause writes over it (`broken-revived`) |
| `AssignmentIsKept`, `DoneOnlyIfAssigned` | A claimed task is stored until its program has it, and only then can it be done. | a message replaces it (`broken-message-replaces`, `broken-message-done`) |
| `RestartedWithAssignment` | A helper that did not start gets its task at the next try. | the entry goes before the start (`broken-failed-start`) |
| `MessageIsKept` | An accepted message reaches a program or is still stored. | it is replaced (`broken-message-lost`) or passed to nobody (`broken-write-lost`) |
| `DependentStarts` | A task whose predecessor is done does not stay open. | a message starts its helper before that (`broken-dependent`) |
| `BatchFailsForCause`, `BatchSurvivesRestart` | A batch is handed out as a whole, and undone only because a start failed. | helpers are created one after the other (`broken-batch`, `broken-half-batch`) |
| `CutWorkGoesOn`, `FinishedWorkIsSettled`, `FailureStaysVisible` | After a restart, cut-off work goes on, an ended turn is reviewed, and a failure is still shown. | recovery skips one of them (`broken-cut-work`, `broken-cut-settling`, `broken-failure-hidden`) |
| `FinishedMeansDone` | A run with a stopped task does not read "completed". | the stage ignores it (`broken-called-finished`) |

## What the model found

It showed fifteen orderings in which the code broke these rules. Each was replayed against the real engine and is now a passing test of the same name in `core/test/handed-out-work-model.test.ts`. Fixed in `769ebe2f`, `907d29cf`, `32f33df9` and `b82e3a9c`.

| Finding | What went wrong | What holds now |
|---|---|---|
| `message-replaces`, `message-early`, `message-lost`, `write-lost` | A message to a queued or starting helper took the place of its task, or was lost. | `LaunchQueue` holds the assignment and then the messages. An entry leaves when the program has it. |
| `failed-start` | "Try again" started a helper without its task. | The entry outlives a failed start. |
| `dependent` | A message started a helper that waits for an earlier task, and that task then never started. | The message waits with the task. |
| `pause-starting` | A program that was starting went to work in a paused run. | `launchRefusal` is asked before the prompt is sent and once the program is up. |
| `pause-finished`, `revived` | Pause started a finished or stopped helper again. | Pause looks again before each interrupt, and an interrupt never writes over `stopped`. |
| `batch-undone`, `half-batch` | Another helper took a task of the batch, or a crash left one without a helper. | Tasks, helpers and entries are stored in one transaction. |
| `cut-work`, `cut-settling`, `failure-hidden` | Recovery turned every helper into an idle one. | Recovery looks at the task and at how the last turn ended. |
| `called-finished` | A run with a stopped task read "completed". | A stopped task makes the stage `blocked`. |

## How the model maps to the code

Files are in `core/harness/` unless a path is given. One step is one stretch of code between two waits that can really last. Core is one process with synchronous SQL, so nothing else in Core runs inside it.

| Step | Code |
|---|---|
| `HandOut`, `Launch` | `SessionSpawner.executeSpawn`, `launchSpawnedChildSession` in `spawner-policy.ts` |
| `Add`, `Left`, `Drain` | `LaunchQueue.add`, `handOver`, `withdraw`, `drainConcurrencyQueue` in `launch-queue.ts`; `resumeQueuedLaunches` in `facade.ts` |
| `LaunchOrQueue`, `Begin`, `Free` | `promiseAndStart`, `startQueued` in `runner/lifecycle.ts`; `markQueued`, `tryAcquireConcurrencySlot` |
| `ProgramStarts`, `StartFails` | `startProgram`; `startExternalAdapterHandle`, `attachExternalRuntimeExecution` in `runner/external-runtime.ts`; `launchRefusal` |
| `TurnedBack` | the catch of `LaunchHeld` in `startProgram` |
| `PassOn` | `SessionRunner.handOver` |
| `StartRefused`, `RolledBack` | `handleQueuedLaunchFailure`, `withdraw`; the catch in `launchSpawnedChildSession` and in `executeSpawn` |
| `TurnFinishes`, `TurnFails` | the `completed`, `aborted` and `error` events in `attachExternalRuntimeExecution`; `recordRunningSessionFailure` in `runner/shared.ts` |
| `ExecutionEnds` | `bindExecutionTokenCleanup`, `shouldAutoRetryAssistantTurn` |
| `ReviewEnds`, `Unlock` | `settleClaimedSessionTasksOnSuccess`, `wakeUnlockedDagTasks` in `task-completion.ts` |
| `Pause`, `InterruptBegins`, `InterruptEnds`, `Resume` | `pauseHarnessRun`, `resumeHarnessRun` in `run-cockpit.ts`; `interruptSession`, `waitForSessionUnwind` |
| `Stop`, `StopReaches`, `Kill` | `stopRun`, `killSession` |
| `Stopped` | the trigger `harness_dispatch_stop` in `core/storage/migrations/066-orchestration.ts` |
| `Message`, `Deliver`, `Appended` | `MailboxRouter.postBoard`, `deliver` in `mailbox.ts`; `tellPendingHelper`, `promiseLaunch` |
| `OwnerWrites` | `steerSession` |
| `Crash`, `Recovered` | `recoverOnStartup`, `wasCutOff`, `lastTurn` in `store/harness-store.ts`; `settleFinishedTurns`; `LaunchQueue.reload`; and the two calls after `api.listen` in `core/bootstrap/runtime.ts` |
| `Quit` | `shutdownActiveExecutions` |
| `CalledFinished` | `buildRunCockpitView` |

## Bounds and assumptions

Three tasks with a helper each, the third waiting for the first, and one or two slots. At most one crash or quit, one failure, one pause and one message. `code-control` has two tasks and adds Stop, one stopped helper and one text from the owner. `code-owner` has two tasks and combines a crash, a failure, a pause, a message, a stopped helper and two texts. `ends` has two failures, `ends-crash` one failure, one crash and one message.

- A program that was told to stop does stop, and `adapter.abort` returns only after that.
- The queue may be read in any order. The code reads it oldest first. No rule depends on it.
- `StopReaches`, `Kill` and `RolledBack` are one step per helper or batch, although the code waits for each program to end. No launch can happen in a stopped run in that time.
- An owner who interrupts one helper knows that it waits. `LaunchQueue.hold` keeps what it was promised until the owner writes or resumes. That button has no step here.
- A program gets its prompt right before Core stores that it has it. A crash between the two could give it the task twice.
- The events that end a turn are stored in the same stretch as the turn itself.
- When one start of a batch fails, or its helper is stopped while starting, the whole batch is taken back, as before.
- The review only waits when the host has to run a check. That is when the check leaves files behind or the helper works in the owner's own folder.

**Left out:** what the review says and why, tasks that need a separate verifier, limits on tokens, money and turns, approvals, forks and workflows, helpers that run inside Core (`runner/turn-executor.ts`), stall detection, the chief's own turn and how it reads its wake-ups, delegations by routines, which `recoverRetryableDelegationsFlow` starts again itself, and a request that is handed out twice.
