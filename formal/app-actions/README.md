# App actions and money

**Promise.** An action the owner approved changes the outside world at most once, with the code the owner approved, and within the daily limit. An action whose result is unclear counts as spent, is not repeated by itself, and is not forgotten.

**Harm.** A payment goes out twice or past the limit, code the owner never saw spends their money, or nobody tells them that a payment is in doubt.

The question is about the order of events, so this is a TLA+ model that TLC checks for every order within the bounds below. `AppActions.tla` is the model, `AppActions.cfg` the code as it is, `check.mjs` every check, `view.mjs` the labels for a chart.

## Run

```sh
node formal/app-actions/check.mjs                        # everything, about 80 seconds
node formal/app-actions/check.mjs code finding-stuck     # only these checks
node --test core/test/app-actions-model.test.ts          # the findings against the real code, about 15 seconds
```

The first run downloads the pinned checker and a Java runtime into `~/.cache/supamec-formal` (`formal/tools.sh`). There are four kinds of check:

- `code`, `limit`, `paper`, `ends`, `chart`: the code as it is. Every rule it keeps must hold.
- `finding-*`: a rule the code breaks today. The check expects exactly that break.
- `repaired*`: with all findings closed, every rule must hold. This shows that no finding hides another one.
- `broken-*`: one check taken out of the code. The rule that guards it must break.

## Rules the code keeps

| Rule | In plain words | Fails when |
|---|---|---|
| `RunsAtMostOnce` | An action reaches the worker once and sends at most one request. | the write right survives its use (`broken-grant`), a row can be claimed twice (`broken-claim`) |
| `OrdersRunOnlyApproved` | Nothing that leaves this Mac runs without an approval. | an order may run by itself (`broken-ask`) |
| `NothingAfterNo` | After a rejection or a cancel nothing runs. | the undo timer does not claim its row (`broken-cancel`) |
| `NothingRunsWhileOff` | Nothing runs once the app is switched off. | the writer and the wake do not look at `enabled` (`broken-enabled`) |
| `ApprovalIsForTheFilesOnDisk` | An approval counts only if the files are still those of the request. | the snapshot check is gone (`broken-drift`) |
| `DeniedMeansNothingHappened` | `denied` means nothing took effect, unless the owner said so. | the app's word is trusted (`broken-observed`), the write right outlives the action (`broken-revoke`), the request is not noted before it leaves (`broken-note`) |
| `LedgerWithinLimit` | Running, unknown and executed amounts of a day stay within the limit. | the limit is not checked at approval (`broken-cap`), unknown does not count (`broken-cap-unknown`) |
| `NoApprovalOverUnknown` | While one outcome is unknown, the same action cannot be approved. | that check is gone (`broken-unresolved`) |
| `ExecutingWillEnd`, `EveryExecutionEnds` | A row that says `executing` has somebody working on it, and ends. | a start does not settle old rows (`broken-recovery`) |

## Findings

Each one was replayed against the real gate, worker process and proxy by the test of the same name in `core/test/app-actions-model.test.ts`. Those tests are marked as expected failures.

**idle-stop** (`IdleStopSparesActions`). A finished poll stops the worker in the middle of an order.
1. A source poll is due and wakes the sleeping app. `runScheduledSourcePoll` remembers that it was asleep.
2. The owner approves an order. The worker starts on it, and the idle timer is set to 5 minutes.
3. The poll answers. The same timer is set to 5 seconds (`AFTER_POLL_IDLE_MS`).
4. No page is open. The timer ends, sees only that the worker is `running`, and stops it.

The order ends as `denied` if nothing had left, else as `unknown`, and the owner has to check the account.

**newer-code** (`RunsNoNewerCode`). Code changed after the approval runs the order.
1. The owner approves. The files match the snapshot of the request.
2. The app is asleep, so its worker has to start first.
3. An agent or the owner saves a new worker file.
4. The worker imports the new file and gets the order together with the right to send.

Nothing compares the snapshot again after the approval. From reading, not replayed: the same happens when a hot reload is taken while the outbound gate waits for a pack's hook. A signed package is not affected: its files are checked again when the worker starts.

**older-code** (`RunsNoOlderCode`). The worker keeps running the old code after a new version was accepted.
1. The worker is up with version 1.
2. The worker file is saved while the folder is not valid for a moment, for example without its page. `AppHotReloader.reconcile` reports an error and forgets which files had changed.
3. The page is saved. `reconcile` sees only that file, stores version 2 and does not restart the worker.
4. An order is requested and approved for version 2. Version 1 runs it.

**sent-over-unknown** (`NothingSentOverUnknown`). A second order leaves although the first is in doubt.
1. The owner approves two orders for the same action. Neither outcome is unknown yet.
2. The first request gets no clear answer, and its row becomes `unknown`.
3. The second one is still being prepared by the worker, and is sent. The unknown check runs only at the request and at the approval.

**late-answer** (`AnswerIsKept`, `OutsideWithinLimit`). A payment that went through stays recorded as not done.
1. The request is out and the worker ends. The row becomes `unknown`.
2. The owner looks at the account, sees nothing yet, and settles it as "did not happen". `resolveUnknown` accepts that while Core still waits for the server.
3. The server answers 201. `settleLateAnswer` changes only `unknown` rows, so the answer is dropped.

The amount no longer counts. In `finding-late-answer-limit` a second order then takes the real spending past the limit.

**not-told** (`OwnerIsTold`). Nobody tells the owner about an order lost in a restart.
1. The request has left, and Core stops.
2. Core starts, and `failInterruptedExecutingActions` sets the row to `unknown`.
3. `onUnknownOutcome` is called only by a live execution, so there is no notice. The row shows only on the app's own page, and it blocks the same action.

**stuck** (`ExecutingWillEnd` with `PidReuse`). An order stays `executing` for good.
1. Core stops while an order runs. The row holds the old process number.
2. After a reboot another program has that number.
3. Core starts, `isPidAlive` says yes, and the row is skipped. Approving it again gives 409, settling it gives 409, and nobody is told. Its amount counts as spent.

**expired** (`PendingCanBeApproved`). An order is shown as waiting but can no longer be approved.
1. An app asks for an order, which also creates an outbound draft.
2. After 30 minutes `expireUnattendedIntents` denies the draft. The ledger row stays `pending_owner_approval` and keeps its share of the limit for new requests.
3. The owner approves. The row turns to `denied` with "no longer pending".

## How the model maps to the code

Files are in `core/extensions/` unless a path is given. One step is one stretch of code between two waits that can really last. Core is one process with synchronous SQL, so nothing else in Core runs inside it.

| Step | Code |
|---|---|
| `Request` | `AppActionGate.invoke` |
| `Approve`, `SayNo` | `AppActionGate.decidePendingAction`, `cancelScheduledUndo` |
| `UndoWindowEnds` | `AppActionGate.commitScheduledUndo` |
| `OwnerSettles` | `AppActionGate.resolveUnknown` |
| `DraftExpires` | `UnifiedPolicyGate.expireUnattendedIntents` in `core/policy/gate.ts` |
| `SwitchOff`, `StopEnds` | `DirectoryAppRuntime.disableApp` |
| `GateRefuses`, `GatePasses` | `AppActionGate.dispatchThroughGate`, `runApproveAndSubmitFlow` in `core/outbound/gate-flows.ts`, the channel writer in `ensureGateChannel`, `AppActionExecutor.execute` up to its wait |
| `Wake`, `WorkerReady` | `AppProcessHost.wakeAppProcessUnlocked`, `spawnWorker`, then `invokeWorkerAction` or `runScheduledSourcePoll`; `lifecycle/init` in `app-worker-bootstrap.mjs` |
| `StopStarts`, `StopEnds`, `WorkerDies` | `AppProcessHost.stopIdleAppProcessUnlocked`, `handleProcessExit` |
| `IdleTimerEnds` | `AppProcessHost.resetIdleTimer` |
| `PollDue`, `PollAnswered` | `AppProcessHost.runScheduledSourcePoll` |
| `WorkerSends`, `AnswerComes`, `AnswerLost` | `AppOutboundWrites.redeem`, `AppActionExecutor.settleLateAnswer`, `net.write` in `app-process-rpc.ts`, `forwardApprovedAppWrite` in `core/security/egress-broker/app-egress.ts` |
| `WorkerReplies`, `ActionTimesOut` | `settleExecution` in `app-action-settlement.ts`, then `AppActionGate.runExecutingDispatch` |
| `WorkerFileSaved`, `OtherFileSaved`, `Reload` | `AppHotReloader.watchApp`, `reconcile`, and `onWorkerChanged` in `directory-app-runtime.ts` |
| `Restart` | the constructor of `AppActionGate`, `AppActionLedger.failInterruptedExecutingActions` |
| `Counted`, `Spent`, `UnknownOther`, `Drifted` | `getDailyMonetarySpend`, `findUnresolvedAction` in `app-action-ledger.ts`; `hasActionSnapshotDrifted` in `app-action-helpers.ts` |
| `queue`, `Quiet` | `AppProcessHost.enqueueLifecycle`. A job that need not wait ends in the same turn of the event loop |

## Bounds and assumptions

One app, two actions of cost 1, and at most one of each: restart, worker crash, poll, new version of the code, switching off, expired draft. Limit 2 on one day, and limit 1 over two days. `ends` and most single findings use one action.

- The owner approves nothing they did not mean to, and says truthfully what the account shows at that moment.
- An answer of 4xx (except 408, 409, 425, 429) means the server did nothing. `forwardApprovedAppWrite` reports "not sent" only if no connection was made.
- An action is given up after 45 seconds and a poll after 15, so the normal 5 minute idle timer cannot end during either.
- A request that is out when Core stops is decided by the server before Core is back.

**Left out:** what an amount is and in which currency, a worker that reports a higher amount than was approved, limits and permissions that change with a new version, signed packages, an open page (it keeps the worker up), uninstalling, restarts after a permission change, the wait before a crashed worker starts again, two Core processes on one database, and a worker so stuck that it has to be killed with SIGKILL. The model does not count time, so it does not check that the undo window lasts 60 seconds.
