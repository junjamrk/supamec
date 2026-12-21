// The code session app: what each worktree's foreground execution reads (runs last). Content follows
// prototype/fixture.json runtime.sessions: the turn prompt, its steps, the pending approval and the diff artifact.
// Core records an ACP tool call under its title (core/runtime/acp-adapter/protocol.ts), so each step is a tool message.
const MR17 = {
  sessionId: 'hs_mr17', worktreePath: '/srv/worktrees/backend-core/mr-17-retry', nativeSessionId: 'thr_0198cd4a92f1',
  prompt: '在独立 worktree 中预审 demo/work!17 的超时重试改动，定位边界漏洞并补一条竞态单测。',
  steps: [
    [1797444883482, '已在 devbox-01 创建 git worktree wt/mr-17-retry 并通过 wait-for-setup 探针'],
    [1797445003482, '已分析 pkg/retry/client.go 与 client_test.go（读取 312 行）'],
    [1797445123482, '定位漏洞：MaxRetries == 0 时循环无默认上限，DeadlineExceeded 未提前截断'],
    [1797445183482, '已生成补丁与 TestDoWithRetry_CapsTimeoutRetries（+14 -2）'],
  ],
}
const DIFF = [
  '@@ -82,11 +82,19 @@ func (c *Client) DoWithRetry(ctx context.Context, req *Request) (*Response, error)',
  '   backoff := c.cfg.InitialBackoff',
  '   for attempt := 0; ; attempt++ {',
  '-    if c.cfg.MaxRetries > 0 && attempt >= c.cfg.MaxRetries {',
  '+    limit := c.effectiveMaxRetries()',
  '+    if attempt >= limit {',
  '+      return nil, fmt.Errorf("retry limit %d exceeded: %w", limit, lastErr)',
  '-      return nil, lastErr',
  '     }',
  '     resp, err := c.sendOnce(ctx, req)',
  '     if err == nil { return resp, nil }',
  '+    if errors.Is(err, context.DeadlineExceeded) && attempt >= limit-1 {',
  '+      return nil, fmt.Errorf("timeout at final retry %d: %w", attempt+1, err)',
  '+    }',
  '     lastErr = err',
  '@@ -12,4 +14,18 @@ pkg/retry/client_test.go (新增边界断言)',
  '+func TestDoWithRetry_CapsTimeoutRetries(t *testing.T) {',
  '+  c := NewClient(Config{MaxRetries: 0, InitialBackoff: time.Millisecond})',
  '+  _, err := c.DoWithRetry(context.Background(), timeoutReq())',
  '+  require.ErrorContains(t, err, "retry limit 3 exceeded")',
  '+}',
].join('\n')

function transcript(sessionId, prompt, startedAt, steps) {
  const message = (seq, fields) => ({ sessionId, seq, content: '', ...fields })
  return {
    session_id: sessionId,
    transcript: [
      message(1, { role: 'user', content: prompt, createdAt: startedAt }),
      ...steps.map(([createdAt, title], i) => message(i + 2, { role: 'tool', toolCallId: 'call_' + (i + 1), toolName: title, createdAt })),
    ],
    checkpoints: [],
    workspaceCheckpoint: null,
  }
}

export function code(r) {
  const harness = r['/api/harness/runs']
  // Core runs a worktree session inside its worktree (core/harness/spawner.ts: cwd = worktreePath).
  const mr17 = harness.sessions.find(s => s.sessionId === MR17.sessionId)
  Object.assign(mr17, { cwd: MR17.worktreePath, nativeSessionId: MR17.nativeSessionId })
  const approval = r['/api/harness/approvals'].approvals.find(a => a.sessionId === MR17.sessionId)
  Object.assign(approval, {
    args: { command: 'go test ./pkg/retry/... -race -count=1', network: false },
    reason: '运行断网沙箱竞态单测以验证补丁', nativeSessionId: MR17.nativeSessionId,
  })

  const path = (id, tail) => '/api/harness/sessions/' + encodeURIComponent(id) + tail
  r[path(MR17.sessionId, '/transcript')] = transcript(MR17.sessionId, MR17.prompt, 1797444823482, MR17.steps)
  r[path(MR17.sessionId, '/diff')] = {
    sessionId: MR17.sessionId, runId: mr17.runId, worktreePath: MR17.worktreePath, branch: 'wt/mr-17-retry',
    baseSha: '5c1d0e94a7b3f0c2d8e6a1b4c9f2e7d3a0b5c8e1', headSha: 'aefefbbb2c38d4e5f6a7b8c9d0e1f2a3b4c5d6e7',
    diffIdentity: 'diff_mr17_aefefbbb',
    files: [
      { path: 'pkg/retry/client.go', status: 'modified', additions: 9, deletions: 2 },
      { path: 'pkg/retry/client_test.go', status: 'modified', additions: 5, deletions: 0 },
    ],
    unifiedDiff: DIFF, notes: [],
  }
  for (const s of harness.sessions.filter(s => s.sessionId !== MR17.sessionId)) {
    const run = harness.runs.find(run => run.runId === s.runId)
    r[path(s.sessionId, '/transcript')] = transcript(s.sessionId, run.goal, s.createdAt, [])
    // A worktree with nothing changed still answers its diff.
    if (s.worktreePath) {
      r[path(s.sessionId, '/diff')] = {
        sessionId: s.sessionId, runId: s.runId, worktreePath: s.worktreePath, ...(s.branch && { branch: s.branch }),
        baseSha: '0b7e5d2c9a14f3e8d6c1b0a9f8e7d6c5b4a3f2e1', headSha: '0b7e5d2c9a14f3e8d6c1b0a9f8e7d6c5b4a3f2e1',
        diffIdentity: 'diff_' + s.sessionId + '_empty', files: [], unifiedDiff: '', notes: [],
      }
    }
  }
  // The run a worktree's history or a dispatch opens (`/desk/runs/<id>` reads GET /api/harness/runs/<runId>).
  for (const run of harness.runs) {
    r['/api/harness/runs/' + encodeURIComponent(run.runId)] = {
      run, sessions: harness.sessions.filter(s => s.runId === run.runId), board_messages: [], shared_tasks: [], tasks: [],
    }
  }
}
