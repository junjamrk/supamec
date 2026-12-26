---
name: verify-app-actions
description: Check that an approved app action runs at most once, with the approved code, within the daily limit, and that an unknown outcome is neither repeated nor forgotten. Use before finishing any change to core/extensions/app-action-*.ts, app-outbound-writes.ts, app-process-host.ts, app-process-rpc.ts, app-hot-reloader.ts, disableApp in directory-app-runtime.ts, the approve flow in core/outbound/gate-flows.ts, or draft expiry in core/policy/gate.ts.
---

# Verify app actions and money

A TLA+ model in `formal/app-actions/` describes the steps between a request, the owner's approval, the app's worker process, the server and a restart. TLC tries every order of those steps. `formal/app-actions/README.md` has the rules, the findings (all eight fixed), the table from model step to function, and what is left out.

The model does not read the code. If you change the code and only rerun the model, a pass means nothing. Follow the steps in order.

## 1. Does the change touch verified code?

```sh
git diff 957c3b88 -- $(sed -n 's/^- `\(core[^`]*\)`.*/\1/p' .claude/skills/verify-app-actions/SKILL.md)
```

Covered code, last confirmed against the model at **sync commit `957c3b88`**:

- `core/extensions/app-action-gate.ts`: all of `AppActionGate`
- `core/extensions/app-action-executor.ts`: all of `AppActionExecutor`
- `core/extensions/app-action-settlement.ts`: `settleExecution`
- `core/extensions/app-action-ledger.ts`: `claimActionOutcome`, `updateActionOutcome`, `setOutboundIntent`, `settleInterruptedAction`, `findUnresolvedAction`, `getDailyMonetarySpend`
- `core/extensions/app-action-helpers.ts`: `hasActionSnapshotDrifted`, `makeExecutionLease`, `isBeingRun`, `isStillProcess`, `resolveDraftConfirmation`
- `core/extensions/app-action-policy.ts`: `leavesThisMac`, `resolveActionLevel`
- `core/extensions/app-outbound-writes.ts`: `issue`, `redeem`, `refusedByServer`
- `core/extensions/app-process-host.ts`: `enqueueLifecycle`, `runScheduledSourcePoll`, `wakeAppProcessUnlocked`, `spawnWorker`, `handleProcessExit`, `invokeWorkerAction`, `actionsEnded`, `restartAppProcess`, `notifyPermissionsUpdated`, `shutdownAppProcess`, `stopIdleAppProcess`, `stopIdleAppProcessUnlocked`, `resetIdleTimer`, and the timeouts at the top
- `core/extensions/app-process-rpc.ts`: the `enabled` check and `net.write`
- `core/extensions/app-process-spawn.ts`: `inspectDiskSnapshotIntegrity`, the copy of the files in `buildAppWorkerSpawnSpec`
- `core/extensions/app-worker-bootstrap.mjs`: `lifecycle/init`, `lifecycle/shutdown`, `worker/action`
- `core/extensions/app-hot-reloader.ts`: `watchApp`, `reconcile`
- `core/extensions/directory-app-runtime.ts`: `disableApp`, `onWorkerChanged`, `onUnknownOutcome`, `notify`
- `core/outbound/gate-flows.ts`: `runApproveAndSubmitFlow`
- `core/policy/gate.ts`: `expireUnattendedIntents`
- `core/security/egress-broker/app-egress.ts`: `forwardApprovedAppWrite`

Also look for new code that writes `app_action_ledger`, stops or restarts a worker, or sends for an app. If neither applies, stop here and say so.

## 2. Bring the model in line with the code

Find each changed function in the table "How the model maps to the code" in the README and read that step in `formal/app-actions/AppActions.tla` beside the new code. Ask:

- Is there a new `await` that can really wait (network, a process, a timer, a hook)? Then one step becomes two.
- Did a check move, appear or go away? Move, add or remove it in the step.
- Is something written to the ledger earlier or later relative to a send or a wait? Change the step in the same way.

Write the model from the code before you run it. Do not shape it by what passes. If nothing in the model has to change, say why.

## 3. Run

```sh
node formal/app-actions/check.mjs
npm run core:test -- core/test/app-actions-model.test.ts core/test/app-outbound-writes.test.ts
```

The first takes about 80 seconds. It must end with "All … checks ended as expected". The first run downloads the checker into a cache outside the repository and honours `HTTPS_PROXY`.

## 4. Read the result

- **`did not finish`.** TLC itself failed. Run that check again by name and read what it printed.
- **`UNEXPECTED` with a rule that breaks.** Get its path in plain words with the `/statechart` skill. Give it `formal/app-actions/AppActions.tla`, the view `formal/app-actions/view.mjs`, an output folder outside the repository, the two variables printed by `sh formal/tools.sh`, and the config printed by `node formal/app-actions/check.mjs --cfg <name>`. The view follows row 1 only; for a path with two orders leave the view out.
- **Bug or modelling error?** Go through the path one step at a time in the real code. If every step can happen, it is a bug in the change: report the path, or play it in `core/test/app-actions-model.test.ts`. If a step cannot happen, the model is wrong: fix that step and say what was wrong. Never weaken a rule to make it hold.
- **A bug you leave open.** Take its rule out of `AppActions.cfg` and add a check that names it in `fails`, so that every other rule stays checked. Add a replay marked `expectFailure` and a paragraph in the README. The fix undoes this and leaves a `broken-*` check behind.
- **`UNEXPECTED` on a `broken-*` check that holds.** The rule can no longer fail, so its pass proves nothing. Find out why before you go on.

A rule may change only if the promise changed on purpose. Name the evidence for that.

## 5. Finish

When the model describes the code at your commit and every check ends as expected, update the function names above and the README, and set the sync commit in this file (it appears twice) to the commit that holds the code you confirmed. Do not move it otherwise. In your report, say what you changed in the model, and what holds.

After changes that skipped this skill, use `/pstack:maintain-formal-verification-skill`.
