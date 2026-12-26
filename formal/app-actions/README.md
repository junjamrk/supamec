# App actions and money

**Promise.** An action the owner approved changes the outside world at most once, with the code the owner approved, and within the daily limit. An action whose result is unclear counts as spent, is not repeated by itself, and is not forgotten.

**Harm.** A payment goes out twice or past the limit, code the owner never saw spends their money, or nobody tells them that a payment is in doubt.

The question is about the order of events, so this is a TLA+ model that TLC checks for every order within the bounds below. `AppActions.tla` is the model, `AppActions.cfg` the code as it is, `check.mjs` every check, `view.mjs` the labels for a chart.

## Run

```sh
node formal/app-actions/check.mjs                        # everything, about 80 seconds
node formal/app-actions/check.mjs code broken-pid        # only these checks
npm run core:test -- core/test/app-actions-model.test.ts          # the orders of events it found, against the real code, about 15 seconds
```

The first run downloads the pinned checker and a Java runtime into `~/.cache/supamec-formal` (`formal/tools.sh`). There are two kinds of check:

- `code`, `limit`, `paper`, `ends`, `chart`: the code as it is. Every rule must hold.
- `broken-*`: one check taken out of the code. The rule that guards it must break.

## Rules the code keeps

| Rule | In plain words | Fails when |
|---|---|---|
| `RunsAtMostOnce` | An action reaches the worker once and sends at most one request. | the write right survives its use (`broken-grant`), a row can be claimed twice (`broken-claim`) |
| `OrdersRunOnlyApproved` | Nothing that leaves this Mac runs without an approval. | an order may run by itself (`broken-ask`) |
| `NothingAfterNo` | After a rejection or a cancel nothing runs. | the undo timer does not claim its row (`broken-cancel`) |
| `NothingRunsWhileOff` | Nothing runs once the app is switched off. | the writer and the wake do not look at `enabled` (`broken-enabled`) |
| `ApprovalIsForTheFilesOnDisk` | An approval counts only if the files are still those of the request. | the snapshot check is gone (`broken-drift`) |
| `RunsNoNewerCode`, `RunsNoOlderCode` | The code that runs is the version the owner approved. | the version is not compared when the action is handed to the worker (`broken-version-newer`, `broken-version-older`), the worker imports from the app's folder and not from a copy (`broken-copy`) |
| `DeniedMeansNothingHappened` | `denied` means nothing took effect, unless the owner said so. | the app's word is trusted (`broken-observed`), the write right outlives the action (`broken-revoke`), the request is not noted before it leaves (`broken-note`) |
| `LedgerWithinLimit` | Running, unknown and executed amounts of a day stay within the limit. | the limit is not checked at approval (`broken-cap`), unknown does not count (`broken-cap-unknown`) |
| `AnswerIsKept`, `OutsideWithinLimit` | A late answer of the server is recorded, and what really was spent in a day stays within the limit. | the owner can settle an order while its answer can still come (`broken-settle`, `broken-settle-limit`) |
| `NoApprovalOverUnknown` | While one outcome is unknown, no further order can be approved. | that check is gone (`broken-unresolved`) |
| `NothingSentOverUnknown` | An order that was already approved does not leave either. | the check before sending is gone (`broken-held`) |
| `OnlySwitchingOffStopsAnOrder` | Manual worker stops, permission restarts, idle timers and new files wait for a running action. Only switching the app off stops it. | the idle timer runs during an action (`broken-idle`), a restart does not wait for it (`broken-hold`) |
| `PendingCanBeApproved` | An approval is not refused because the request has waited for long. | an expired draft is not replaced (`broken-renew`) |
| `OwnerIsTold` | The owner gets a notice for every outcome that becomes unknown. | a start settles old rows in silence (`broken-told`) |
| `ExecutingWillEnd`, `EveryExecutionEnds` | A row that says `executing` has somebody working on it, and ends. | a start does not settle old rows (`broken-recovery`), or takes any program with the old process number for the one that ran the action (`broken-pid`) |

## Findings

The model found eight orders of events that broke a rule. Each was replayed against the real gate, worker process and proxy, and is fixed. The replay is the test of the same name in `core/test/app-actions-model.test.ts`, and a `broken-*` check takes the fix out again.

| Finding | Fixed in | What went wrong | What holds now |
|---|---|---|---|
| idle-stop | `f7bf9935` | A poll that ended during an order set the idle timer to 5 seconds, and the worker was stopped in the middle of the order. | There is no idle timer while an action runs, and new files restart the worker only after it. |
| newer-code | `b5332ef2` | A worker file saved after the approval was loaded and got the order with the right to send. | The worker runs from a copy of one version, and an action is handed only to the version it was approved for. |
| older-code | `b5332ef2` | A worker file saved while the folder was invalid was forgotten, and old code ran an order for the new version. | A worker that holds another version is replaced first. |
| sent-over-unknown | `9fc4a3d4` | A second approved order left after the first had become unknown. | The check is made again just before sending, across all orders of the app that move money. |
| late-answer | `ce49e1ba` | The owner settled an order as not done while the server was still answering, and the answer was dropped. | An order can be settled by hand only once no answer can come. |
| not-told | `91fc8125` | An order whose outcome was lost in a restart became unknown without a notice. | The notice is written together with the outcome, also at the start of Core. |
| stuck | `91fc8125` | Another program had the old process number, so the order stayed `executing`. | A process counts only if it started before the order did. |
| expired | `760cb8dd` | The draft behind an order expired after 30 minutes, and approving the order that was still shown was refused. | The approval goes on with a new draft. |

## How the model maps to the code

Files are in `core/extensions/` unless a path is given. One step is one stretch of code between two waits that can really last. Core is one process with synchronous SQL, so nothing else in Core runs inside it.

| Step | Code |
|---|---|
| `Request` | `AppActionGate.invoke` |
| `Approve`, `SayNo` | `AppActionGate.decidePendingAction`, `cancelScheduledUndo` |
| `UndoWindowEnds` | `AppActionGate.commitScheduledUndo` |
| `OwnerSettles` | `AppActionGate.resolveUnknown` |
| `DraftExpires` | `UnifiedPolicyGate.expireUnattendedIntents` in `core/policy/gate.ts` |
| `DraftIsRenewed` | `AppActionGate.dispatchThroughGate`, `renewDraft` |
| `ChangeWorker` | `AppProcessHost.stopIdleAppProcess` and `notifyPermissionsUpdated` wait for an outstanding answer. `broken-manual` and `broken-permissions` each bypass that wait. |
| `SwitchOff`, `StopEnds` | `DirectoryAppRuntime.disableApp` |
| `GateRefuses`, `GatePasses` | `AppActionGate.dispatchThroughGate`, `runApproveAndSubmitFlow` in `core/outbound/gate-flows.ts`, the channel writer in `ensureGateChannel`, `AppActionExecutor.execute` up to its wait |
| `Wake`, `WorkerReady` | `AppProcessHost.wakeAppProcessUnlocked`, `spawnWorker`, the copy made in `buildAppWorkerSpawnSpec`, then `invokeWorkerAction` or `runScheduledSourcePoll`; `lifecycle/init` in `app-worker-bootstrap.mjs` |
| `Holding` | `AppProcessHost.actionsEnded`, in `restartAppProcess` and `wakeAppProcessUnlocked` |
| `StopStarts`, `StopEnds`, `WorkerDies` | `AppProcessHost.stopIdleAppProcessUnlocked`, `handleProcessExit` |
| `IdleTimerEnds` | `AppProcessHost.resetIdleTimer` |
| `PollDue`, `PollAnswered` | `AppProcessHost.runScheduledSourcePoll` |
| `WorkerSends`, `WorkerIsHeldBack`, `AnswerComes`, `AnswerLost` | `AppOutboundWrites.redeem`, `AppActionExecutor.settleLateAnswer`, `net.write` in `app-process-rpc.ts`, `forwardApprovedAppWrite` in `core/security/egress-broker/app-egress.ts` |
| `WorkerReplies`, `ActionTimesOut` | `settleExecution` in `app-action-settlement.ts`, then `AppActionGate.runExecutingDispatch` |
| `WorkerFileSaved`, `OtherFileSaved`, `Reload` | `AppHotReloader.watchApp`, `reconcile`, and `onWorkerChanged` in `directory-app-runtime.ts` |
| `Restart` | the constructor of `AppActionGate`, `isBeingRun` in `app-action-helpers.ts`, `AppActionGate.settle`, `AppActionLedger.settleInterruptedAction` |
| `Counted`, `Spent`, `UnknownOther`, `Drifted` | `getDailyMonetarySpend`, `findUnresolvedAction` in `app-action-ledger.ts`; `hasActionSnapshotDrifted` in `app-action-helpers.ts` |
| `queue`, `Quiet` | `AppProcessHost.enqueueLifecycle`. A job that need not wait ends in the same turn of the event loop |

## Bounds and assumptions

One app, two actions that move money, of cost 1 each, and at most one of each: restart, worker crash, poll, new version of the code, switching off, expired draft. Limit 2 on one day, and limit 1 over two days. `ends` and most `broken-*` checks use one action.

- The owner approves nothing they did not mean to, and says truthfully what the account shows at that moment.
- An answer of 4xx (except 408, 409, 425, 429) means the server did nothing. `forwardApprovedAppWrite` reports "not sent" only if no connection was made.
- An action is given up after 45 seconds and a poll after 15, so a restart waits a bounded time, and the normal 5 minute idle timer cannot end during a poll.
- The proxy stops waiting for a server that sends nothing for 30 seconds, so the wait before the owner may settle an order ends.
- A request that is out when Core stops is decided by the server before Core is back.

**Left out:** a write that does not move money (only an unknown outcome of the same action holds it back), what an amount is and in which currency, a worker that reports a higher amount than was approved, limits and permissions that change with a new version, signed packages, an open page (it keeps the worker up), uninstalling, the wait before a crashed worker starts again, two Core processes on one database, and a worker so stuck that it has to be killed with SIGKILL. The model does not count time, so it does not check that the undo window lasts 60 seconds.
