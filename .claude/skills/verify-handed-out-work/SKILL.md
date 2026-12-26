---
name: verify-handed-out-work
description: Check that every task handed to a helper is done once by a helper that was given it, that dependent tasks wait, that Pause and Stop hold, that a workflow stops with the turn that started it, and that a restart loses nothing silently. Use before finishing any change to core/harness/spawner.ts, workflow.ts, launch-queue.ts, run-cockpit.ts, task-completion.ts, mailbox.ts, runner/lifecycle.ts, runner/external-runtime.ts, recoverOnStartup in store/harness-store.ts, or the triggers on shared_tasks and sessions.
---

# Verify work handed to helpers

A TLA+ model in `formal/handed-out-work/` describes the steps between handing out a batch, the queue, the helper's program, the host's review, messages, Pause, Stop and a restart. TLC tries every order of those steps. `formal/handed-out-work/README.md` has the rules, what the model found, the table from model step to function, and what is left out.

The model does not read the code. If you change the code and only rerun the model, a pass means nothing. Follow the steps in order.

## 1. Does the change touch verified code?

```sh
git diff 4ccc4bdd -- $(sed -n 's/^- `\(core[^`]*\)`.*/\1/p' .claude/skills/verify-handed-out-work/SKILL.md)
```

Covered code, last confirmed against the model at **sync commit `4ccc4bdd`**:

- `core/harness/spawner.ts`: `executeSpawn`
- `core/harness/spawner-policy.ts`: `launchSpawnedChildSession`, `buildChildLaunchRequest`
- `core/harness/launch-queue.ts`: all of it
- `core/harness/workflow.ts`: `runWorkflow` where it waits, hands out a step or listens to its turn; `isWorking`, `stopSteps`
- `core/harness/runner/lifecycle.ts`: `turnSignal`, `abortSessionTurnSignal`, `bindExecutionTokenCleanup`, `launchSession`, `promiseAndStart`, `startQueued`, `startProgram`, `handOver`, `resumeSession`, `resumeSessionReady`, `waitForSessionUnwind`, `shutdownActiveExecutions`, `steerSession`, `interruptSession`, `killSession`, `stopRun`
- `core/harness/runner/external-runtime.ts`: `startExternalAdapterHandle`, `attachExternalRuntimeExecution`
- `core/harness/runner/shared.ts`: `recordRunningSessionFailure`
- `core/harness/task-completion.ts`: `shouldAutoRetryAssistantTurn`, `settleClaimedSessionTasksOnSuccess`, `settleFinishedTurns`, `wakeUnlockedDagTasks`
- `core/harness/verifier-evidence.ts`: `reviewChildWork`, only where it waits
- `core/harness/run-cockpit.ts`: `pauseHarnessRun`, `resumeHarnessRun`, and `stage` in `buildRunCockpitView`
- `core/harness/mailbox.ts`: `enqueueWakeup`, `schedule`, `recover`, `scheduleFlush`, `flushWakeups`, `deliver`, `postBoard`
- `core/harness/facade.ts`: `onSessionTurnSettled`, `onSessionSlotFreed`, `recoverWakeups`, `resumeQueuedLaunches`, `beginClosing`
- `core/harness/store/harness-store.ts`: `recoverOnStartup`, `wasCutOff`, `lastTurn`
- `core/harness/store/sessions-and-tasks.ts`: `claimTask`, `dispatchBlocker`, `updateSession`, `countActiveGlobalSessions`, `deleteUnclaimedTasks`
- `core/harness/store/orchestration.ts`: `reserveDispatch`, `hasPendingLaunch`, `isPaused`, `queueContinuation`
- `core/storage/migrations/066-orchestration.ts`: the triggers `harness_task_dispatch` and `harness_dispatch_stop`
- `core/runtime/warm-acp-bridge.ts`: `tryAcquireWarmAcpTurn`, where it asks `refusal`
- `core/runtime/acp-adapter.ts`: `start`, where it asks `mayBegin`
- `core/mcp/server/core-server.ts`: the signal of a tool call
- `core/bootstrap/runtime.ts`: the calls after `api.listen`, and `http_api` and `harness_and_mcp` on closing
- `core/bootstrap/timers-and-routines.ts`: the timer that calls `resumeQueuedLaunches`

Also look for new code that launches or resumes a helper, writes `sessions.state`, `shared_tasks.status` or `harness_pending_launches`, or changes the pause. If neither applies, stop here and say so.

## 2. Bring the model in line with the code

Find each changed function in the table "How the model maps to the code" in the README and read that step in `formal/handed-out-work/HandedOutWork.tla` beside the new code. Ask:

- Is there a new `await` that can really wait (a program, a process, a timer, a hook)? Then one step becomes two.
- Did a check move, appear or go away? Move, add or remove it in the step. For a check named in `Break`, make the step do what it does with that name set, and take the name away.
- Is a row written earlier or later relative to a wait? Change the step in the same way. A crash can fall between any two commits.
- Does something new launch a helper? Say in `StartRefused` what is left behind when that launch fails.

Write the model from the code before you run it. Do not shape it by what passes. If nothing in the model has to change, say why.

## 3. Run

```sh
node formal/handed-out-work/check.mjs
npm run core:test -- core/test/handed-out-work-model.test.ts core/test/harness-runs.test.ts core/test/agent-sessions.test.ts
```

The first takes about a minute. It must end with "All … checks ended as expected". The first run downloads the checker into a cache outside the repository and honours `HTTPS_PROXY`.

## 4. Read the result

- **`UNEXPECTED` with a rule that breaks.** Get its path in plain words with the `/statechart` skill. Give it `formal/handed-out-work/HandedOutWork.tla`, the view `formal/handed-out-work/view.mjs`, an output folder outside the repository, the two variables printed by `sh formal/tools.sh`, and the config printed by `node formal/handed-out-work/check.mjs --cfg <name>`. The view follows helper 1 only; for a path with several helpers leave the view out.
- **Bug or modelling error?** Go through the path one step at a time in the real code. If every step can happen, it is a bug in the change: report the path, or play it in `core/test/handed-out-work-model.test.ts`. If a step cannot happen, the model is wrong: fix that step and say what was wrong. Never weaken a rule to make it hold.
- **A bug you fixed.** Make the step do what the code now does, and add a `Break` name and a `broken-*` check that takes the fix out again.
- **`UNEXPECTED` on a `broken-*` check that holds.** The rule can no longer fail, so its pass proves nothing. Find out why before you go on.

A rule may change only if the promise changed on purpose. Name the evidence for that.

## 5. Finish

When the model describes the code at your commit and every check ends as expected, update the function names above and the README, and set the sync commit in this file (it appears twice) to the commit that holds the code you confirmed. Do not move it otherwise. In your report, say what you changed in the model, what holds, and what the model still leaves out.

After changes that skipped this skill, use `/pstack:maintain-formal-verification-skill`.
