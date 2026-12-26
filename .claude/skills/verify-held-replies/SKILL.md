---
name: verify-held-replies
description: "Check a held reply from task release to the last channel check and read-back. Use before and after touching a prerequisite, task ticket, timer, session authority, outbound claim, source writer, connector receipt or unresolved-send notice."
---

# Verify held replies

A colleague must not receive a stale reply or a second automatic answer. A draft lost during a restart must be recoverable and the owner must see a long wait or an uncertain outcome. Read [the model and replay map](../../../formal/held-replies/README.md) before changing a covered step.

## Coverage

Last confirmed against **`062999c8`**. Include uncommitted changes when comparing with that revision.

```sh
git diff 062999c8 -- \
  core/{reading/{task-gate,detail,work},derive/{chat-worker,chat-reading},storage/task-lines}.ts \
  core/personal/{matters,owner-closure}.ts core/proactivity/scheduler/timers.ts \
  core/sessions/{inbound,authority,reply-context,state,reading-notices,unconfirmed-sends,providers}.ts \
  core/outbound/{intents,gate,gate-auto-send,gate-send,router}.ts core/{ports,pack-ports}.ts \
  core/connectors/source-delivery.ts core/bootstrap/{timers-and-routines,connectors}.ts \
  packs/{slack,telegram}/connector.ts packs/office-sources/{session,lark-agent}.ts \
  packs/local-im/index.ts packs/feishu/{index,connectors/feishu/live,connectors/feishu-cli/connector}.ts
```

| Area | Functions and decisions |
|---|---|
| Holds | `TaskLines.barriers`, `applySourceItem`, `resolveMatter` and dependent cleanup, `reopenByOwner`, `proof`, `taskPermit`, `taskCurrent`, `cancelBlocked`, `resumeTasks`, the chat worker and the 15-second tick |
| Reader | `ReadingWork.next`, `wait`, `finishStage`, `readDetail`, `handleInbound`, follow-up eligibility and the two writes that save a draft and link its original message |
| Claim | `SessionPreferences.apply`, `currentReply`, `competingReply`, `sessionAllowed`, `submitAuto`, `runApproveAndSubmitFlow`, `claimSubmission`, `downgradeToAsk` |
| Provider | `autoWriteBlock`, `dispatchSubmitted`, `dispatchClaimed`, router `dispatch`, `SourceDelivery`, host `write` wrappers and the last `canWrite` check in each connector |
| Recovery | `recoverOnStartupFlow`, `askOpenSends`, `askOutcome`, `settleOpenSend`, `markOutcome`, each channel's `reconcile`, `readingNotices` and `unconfirmedSends` in the conversation and directory |

Look for new writers and wake-ups outside the table with `rg 'canWrite|claimSubmission|cancelBlocked|resumeTasks|dispatchSubmitted|askOutcome' core packs`. Check the other side of a shared boundary with `verify-outbound-send` for pre-claim authority and `verify-message-reading` for reader work.

## Check

```sh
node formal/held-replies/check.mjs
npm run core:test -- core/test/{task-release-lane,matters-drive,matter-obligations,outbound-send-order,outbound-sending,recovery-receipts,local-im}.test.ts
```

The four normal cases must hold, including `Progress`. Every `broken-*` case must break its named rule. Read each result with pstack `/statechart`, using `formal/held-replies/HeldReplies.tla`, `formal/held-replies/view.mjs` and the file printed by `node formal/held-replies/check.mjs --cfg <case>`. Keep diagrams outside the checkout. The `receipt` case is small enough for a full chart.

The bounds are one direct answer, one reminder on its head, three matters, one conflict edit, a close and reopen followed by a second close, one restart and a change of authority or time. The joined case has a predecessor and a competing timer. The receipt case tries source, automatic and manual channels. The service must resume and writers must honor the callback. This cannot verify remote delivery, infer business meaning, or control a request already at the provider.

## If a step changes

1. Compare each changed await, durable commit, callback and wake-up with the README table. Keep a claim, an irreversible post and a read-back separate. Include a restart between saving the draft and recording its pointer.
2. Replay the shortest failing order through the real code and the isolated fixtures. A possible order is a product finding. If the order cannot occur, locate the enabling check in the code and fix the model. Keep the original promise.
3. Update the checker, model, labels and real replay together. Add a broken variant that removes the relevant guard. In a scratch worktree confirm that disabling that guard in the implementation fails the replay too. For example, requiring a matching non-null draft pointer must break the restart case in `task-release-lane`.
4. Restore the guard. Rerun both commands and any neighboring checks. Advance the recorded revision and coverage only after the checked implementation and model agree.
