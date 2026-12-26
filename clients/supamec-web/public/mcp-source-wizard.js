import { t } from './i18n.js'

/**
 * 3-Step "Add MCP Server as Source" Wizard & Declarative Source Controls (`F1`, `F2`, `F6`, `F7`, `B6`).
 * Secrets stay strictly in SecretVault via `POST /api/sources/mcp/register` (zero legacy `/api/mcp/servers` fallback!);
 * history backfill consent starts unchecked and fetches real `/api/sources/:id/history-budget`.
 */

const SURFACES = [
  ['builtin:table', 'Table (builtin:table)'],
  ['builtin:board', 'Board (builtin:board)'],
  ['builtin:feed', 'Review Feed (builtin:feed)'],
]

const SOURCE_ID_PATTERN = /^[a-z][a-z0-9._-]{1,63}$/

function parseSecretEnvLines(raw) {
  const out = {}
  for (const line of String(raw ?? '').split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const eq = trimmed.indexOf('=')
    if (eq > 0) out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim()
  }
  return out
}

export function normalizeMcpSourceId(rawInput) {
  const rawId = String(rawInput ?? '').trim().toLowerCase()
  const candidate = rawId.includes('.') ? rawId : `mcp.${rawId}`
  if (!SOURCE_ID_PATTERN.test(candidate)) {
    throw new Error(t('mcpsrc_invalid_id'))
  }
  return candidate
}

export function parseStaticArgsJson(rawJson) {
  const trimmed = String(rawJson ?? '').trim()
  if (!trimmed) return {}
  let parsed
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    throw new Error(t('mcpsrc_invalid_args_json'))
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(t('mcpsrc_invalid_args_json'))
  }
  return parsed
}

export function openMcpSourceWizard(ctx, openModal, onDone) {
  const { esc } = ctx
  const modal = openModal(t('mcpsrc_wizard_title'), '')
  const form = modal.querySelector('form')
  let step = 1
  const draft = {
    sourceId: '',
    name: '',
    transport: 'stdio',
    command: '',
    args: '',
    envSecrets: '',
    url: '',
    bearerToken: '',
    tools: [],
    toolName: '',
    staticArgs: '{}',
    itemsArrayPath: 'items',
    idField: 'id',
    statusField: 'status',
    refField: 'url',
    titleField: 'title',
    bodyField: 'body',
    surface: 'builtin:table',
    trusted: false,
    localOnly: false,
    historyConsent: false,
    historyBudget: null,
    historyBudgetFailed: false,
    dryRunResult: null,
    authDeferred: false,
  }

  function hasPendingSecrets() {
    if (draft.transport === 'stdio') return Object.keys(parseSecretEnvLines(draft.envSecrets)).length > 0
    return Boolean(draft.bearerToken && draft.bearerToken.trim().length > 0)
  }

  function render(errorMsg = '') {
    const stepHeading = t(`mcpsrc_step${step}`)
    let body = `<div class="badge badge-purple" style="align-self:flex-start">${esc(stepHeading)}</div>`

    if (step === 1) {
      const isStdio = draft.transport === 'stdio'
      body += `
        <div class="row-wrap" style="gap:10px">
          <label class="stack-sm" style="flex:1">${esc(t('mcpsrc_id_label'))}
            <input class="inline-input mono" name="sourceId" placeholder="mcp.linear" value="${esc(draft.sourceId)}" required maxlength="64">
          </label>
          <label class="stack-sm" style="flex:1">${esc(t('mcpsrc_name_label'))}
            <input class="inline-input" name="name" placeholder="Linear Issues" value="${esc(draft.name)}" required maxlength="120">
          </label>
        </div>
        <label class="stack-sm">${esc(t('mcpsrc_transport'))}
          <select class="inline-input" name="transport">
            <option value="stdio" ${isStdio ? 'selected' : ''}>${esc(t('mcpsrc_stdio'))}</option>
            <option value="streamable_http" ${!isStdio ? 'selected' : ''}>${esc(t('mcpsrc_http'))}</option>
          </select>
        </label>
        ${isStdio ? `
          <label class="stack-sm">${esc(t('mcpsrc_cmd_label'))}
            <input class="inline-input mono" name="command" placeholder="npx" value="${esc(draft.command)}" required>
          </label>
          <label class="stack-sm">${esc(t('mcpsrc_args_label'))}
            <textarea class="composer-textarea mono" rows="2" name="args" placeholder="-y&#10;@modelcontextprotocol/server-github">${esc(draft.args)}</textarea>
          </label>
          <label class="stack-sm">${esc(t('mcpsrc_env_secret'))}
            <textarea class="composer-textarea mono" rows="2" name="envSecrets" placeholder="LINEAR_API_KEY=...">${esc(draft.envSecrets)}</textarea>
          </label>` : `
          <label class="stack-sm">${esc(t('mcpsrc_url_label'))}
            <input class="inline-input mono" type="url" name="url" placeholder="https://mcp.example.com/mcp" value="${esc(draft.url)}" required>
          </label>
          <label class="stack-sm">${esc(t('mcpsrc_bearer_secret'))}
            <input class="inline-input" type="password" name="bearerToken" autocomplete="new-password" placeholder="Bearer …">
          </label>`}`
    } else if (step === 2) {
      const toolOpts = draft.tools.length
        ? draft.tools.map(name => `<option value="${esc(name)}" ${name === draft.toolName ? 'selected' : ''}>${esc(name)}</option>`).join('')
        : ''
      body += `
        ${draft.authDeferred ? `<div class="text-xs muted">${esc(t('mcpsrc_auth_defer_note'))}</div>` : ''}
        <label class="stack-sm">${esc(t('mcpsrc_tool_label'))}
          ${draft.tools.length
            ? `<select class="inline-input mono" name="toolName">${toolOpts}</select>`
            : `<input class="inline-input mono" name="toolName" value="${esc(draft.toolName)}" placeholder="list_issues" required>`}
        </label>
        <div class="row-wrap" style="gap:10px">
          <label class="stack-sm" style="flex:1">${esc(t('mcpsrc_tool_args'))}
            <input class="inline-input mono" name="staticArgs" value="${esc(draft.staticArgs)}">
          </label>
          <label class="stack-sm" style="flex:1">${esc(t('mcpsrc_items_path'))}
            <input class="inline-input mono" name="itemsArrayPath" value="${esc(draft.itemsArrayPath)}">
          </label>
        </div>
        <div class="row-wrap" style="gap:8px">
          <label class="stack-sm" style="flex:1">${esc(t('mcpsrc_map_id'))}<input class="inline-input mono" name="idField" value="${esc(draft.idField)}" required></label>
          <label class="stack-sm" style="flex:1">${esc(t('mcpsrc_map_status'))}<input class="inline-input mono" name="statusField" value="${esc(draft.statusField)}" required></label>
          <label class="stack-sm" style="flex:1">${esc(t('mcpsrc_map_ref'))}<input class="inline-input mono" name="refField" value="${esc(draft.refField)}" required></label>
        </div>
        <div class="row-wrap" style="gap:8px">
          <label class="stack-sm" style="flex:1">${esc(t('mcpsrc_map_title'))}<input class="inline-input mono" name="titleField" value="${esc(draft.titleField)}"></label>
          <label class="stack-sm" style="flex:1">${esc(t('mcpsrc_map_body'))}<input class="inline-input mono" name="bodyField" value="${esc(draft.bodyField)}"></label>
        </div>
        <label class="stack-sm">${esc(t('mcpsrc_surface_label'))}
          <select class="inline-input" name="surface">
            ${SURFACES.map(([id, label]) => `<option value="${esc(id)}" ${draft.surface === id ? 'selected' : ''}>${esc(label)}</option>`).join('')}
          </select>
        </label>
        <div class="stack-sm" style="padding:10px;border-radius:12px;background:var(--sm-surface-2,#F6EDE2)">
          <label class="row text-xs"><input type="checkbox" name="trusted" ${draft.trusted ? 'checked' : ''}> <strong>${esc(t('source_trust_toggle'))}</strong></label>
          <div class="text-xs muted">${esc(t('source_trust_note'))}</div>
          <label class="row text-xs"><input type="checkbox" name="localOnly" ${draft.localOnly ? 'checked' : ''}> <strong>${esc(t('source_local_only_toggle'))}</strong></label>
          <div class="text-xs muted">${esc(t('source_local_only_note'))}</div>
        </div>`
    } else {
      const sample = draft.dryRunResult
      const hb = draft.historyBudget
      const budgetAvailable = Boolean(hb && !draft.historyBudgetFailed)
      const canApproveHistory = Boolean(budgetAvailable && !hb.exceedsBudget)
      body += `
        <div class="panel-card" style="padding:12px;background:var(--sm-surface,#FFF8F0)">
          <strong>${esc(sample ? t('mcpsrc_dry_run_ok', { n: sample.sampleItemCount ?? 0 }) : t('mcpsrc_auth_defer_note'))}</strong>
          ${sample?.sampleItemIds?.length ? `<div class="text-xs mono muted">IDs: ${esc(sample.sampleItemIds.slice(0, 5).join(', '))}</div>` : ''}
        </div>
        <div class="panel-card" style="padding:12px">
          <strong>${esc(t('source_history_budget_title'))}</strong>
          ${budgetAvailable
            ? `<div class="text-xs muted">${esc(t('source_history_budget_desc', {
                days: hb.lookbackDays,
                items: hb.boundedItems ?? hb.estimatedTotalItems,
                cost: hb.estimatedEventCost,
              }))} (${esc(String(hb.percentOfHistoryBudget ?? 0))}% · remaining=${esc(String(hb.remainingHistoryBudget ?? 0))})</div>`
            : `<div role="alert" class="text-xs" style="color:#E04F33">${esc(t('source_budget_unavailable'))}</div>`}
          <label class="row text-xs" style="margin-top:6px">
            <input type="checkbox" name="historyConsent" ${canApproveHistory && draft.historyConsent ? 'checked' : ''} ${canApproveHistory ? '' : 'disabled'}>
            <span>${esc(t('source_history_budget_ack'))}</span>
          </label>
          <div class="text-xs muted">${esc(t('source_history_decline_opt'))}</div>
        </div>`
    }

    form.innerHTML = `${body}
      <div role="alert" class="text-xs" style="color:#E04F33">${esc(errorMsg)}</div>
      <div class="modal-foot">
        ${step > 1 ? `<button type="button" class="btn-pill" data-mcp-back>${esc(t('connect_back'))}</button>` : ''}
        <button type="submit" class="btn-ink">${esc(t(step === 1 ? 'mcpsrc_inspect_tools' : step === 2 ? 'mcpsrc_dry_run' : 'mcpsrc_enable_btn'))}</button>
      </div>`

    form.querySelector('[name="transport"]')?.addEventListener('change', e => {
      draft.sourceId = form.elements.sourceId?.value ?? draft.sourceId
      draft.name = form.elements.name?.value ?? draft.name
      draft.transport = e.target.value
      render()
    })
    form.querySelector('[data-mcp-back]')?.addEventListener('click', () => {
      step = Math.max(1, step - 1)
      render()
    })
  }

  function buildSpecs({ includeVaultRefs = true } = {}) {
    const parsedArgs = parseStaticArgsJson(draft.staticArgs)
    const serverId = draft.sourceId.replace(/[^a-zA-Z0-9_-]/gu, '-').slice(0, 64)
    const rawSecrets = draft.transport === 'stdio'
      ? parseSecretEnvLines(draft.envSecrets)
      : (draft.bearerToken ? { bearerToken: draft.bearerToken } : {})
    const secretKeys = Object.keys(rawSecrets)
    const scopedSecrets = {}
    for (const [k, v] of Object.entries(rawSecrets)) {
      scopedSecrets[`source/${draft.sourceId}/${k}`] = v
    }
    const allowedDomains = []
    if (draft.transport !== 'stdio' && draft.url.trim()) {
      try { allowedDomains.push(new URL(draft.url.trim()).hostname) } catch {}
    }
    const endpoint = draft.transport === 'stdio'
      ? {
          kind: 'stdio',
          command: draft.command.trim(),
          args: draft.args.split(/\r?\n/u).map(s => s.trim()).filter(Boolean),
          ...(includeVaultRefs && secretKeys.length
            ? { secretEnvVaultKeys: Object.fromEntries(secretKeys.map(k => [k, `source/${draft.sourceId}/${k}`])) }
            : {}),
        }
      : {
          kind: 'streamable_http',
          url: draft.url.trim(),
          ...(includeVaultRefs && draft.bearerToken
            ? { secretHeaderVaultKeys: { Authorization: `source/${draft.sourceId}/bearerToken` } }
            : {}),
        }
    const idPath = draft.idField.trim() || 'id'
    const statusPath = draft.statusField.trim() || 'status'
    const refPath = draft.refField.trim() || 'url'
    const titlePath = draft.titleField.trim() || 'title'
    const bodyPath = draft.bodyField.trim() || 'body'
    const hb = draft.historyBudget
    const declaration = {
      id: draft.sourceId,
      platform: 'mcp',
      name: draft.name,
      version: '1.0.0',
      origin: 'mcp',
      transport: 'mcp_readonly_tool',
      configFields: secretKeys.map(k => ({
        key: k,
        label: k,
        kind: 'secret',
        required: false,
        secret: true,
      })),
      itemSchema: {
        idField: idPath,
        statusField: statusPath,
        refField: refPath,
        titleField: titlePath,
        bodyField: bodyPath,
      },
      risk: {
        level: 'low',
        readOnly: true,
        allowedDomains,
        identityMode: secretKeys.length ? 'api_key' : 'owner',
        note: 'Read-only MCP tool polling source',
      },
      trusted: draft.trusted,
      localOnly: draft.localOnly,
      sessionProjection: { unit: 'per-connection', surface: draft.surface, supportsOutboundReply: false, supportedActions: [] },
      ...(hb && !draft.historyBudgetFailed ? {
        initialHistoryBudget: {
          maxLookbackDays: Math.max(1, Number(hb.lookbackDays) || 14),
          maxItems: Math.max(1, Number(hb.boundedItems ?? hb.estimatedTotalItems) || 200),
          estimatedEventQuotaCost: Math.max(0, Number(hb.estimatedEventCost) || 0),
          requiresExplicitOwnerConsent: true,
        },
      } : {}),
    }
    const mapping = {
      sourceId: draft.sourceId,
      serverId,
      endpoint,
      toolName: draft.toolName,
      readOnlyToolVerified: true,
      staticArguments: parsedArgs,
      itemsArrayPath: draft.itemsArrayPath.trim() || 'items',
      itemMapping: {
        id: { path: idPath },
        status: { path: statusPath, statusMap: { open: 'new', in_progress: 'progress', closed: 'resolved', done: 'resolved' }, defaultStatus: 'new' },
        ref: { path: refPath },
        title: { path: titlePath },
        body: { path: bodyPath },
      },
    }
    return { endpoint, allowedDomains, declaration, mapping, scopedSecrets }
  }

  form.onsubmit = async ev => {
    ev.preventDefault()
    if (form.ariaBusy === 'true') return
    form.ariaBusy = 'true'
    const controls = [...form.querySelectorAll('input,select,textarea,button')]
    try {
      if (step === 1) {
        draft.historyConsent = false
        draft.sourceId = normalizeMcpSourceId(form.elements.sourceId.value)
        draft.name = form.elements.name.value.trim()
        draft.transport = form.elements.transport.value
        if (draft.transport === 'stdio') {
          draft.command = form.elements.command.value.trim()
          draft.args = form.elements.args.value
          draft.envSecrets = form.elements.envSecrets.value
        } else {
          draft.url = form.elements.url.value.trim()
          draft.bearerToken = form.elements.bearerToken.value.trim()
        }
        const withSecrets = hasPendingSecrets()
        // Never reference unwritten SecretVault keys in Step 1 discover, and NEVER fall back to `/core/mcp/servers` (#6, #12)!
        const { endpoint, allowedDomains } = buildSpecs({ includeVaultRefs: false })
        controls.forEach(el => { el.disabled = true })
        try {
          const inspected = await ctx.apiPost('/core/sources/mcp/discover', {
            sourceId: draft.sourceId,
            endpoint,
            ...(allowedDomains.length ? { allowedDomains } : {}),
          })
          draft.tools = Array.isArray(inspected?.tools)
            ? inspected.tools.map(item => typeof item === 'string' ? item : item?.name).filter(Boolean)
            : []
          draft.toolName = draft.tools[0] ?? ''
          draft.authDeferred = false
        } catch (discErr) {
          if (!withSecrets) throw discErr
          draft.tools = []
          draft.authDeferred = true
        }
        step = 2
        render()
      } else if (step === 2) {
        draft.historyConsent = false
        draft.toolName = form.elements.toolName.value.trim()
        draft.staticArgs = form.elements.staticArgs.value.trim()
        draft.itemsArrayPath = form.elements.itemsArrayPath.value.trim()
        draft.idField = form.elements.idField.value.trim()
        draft.statusField = form.elements.statusField.value.trim()
        draft.refField = form.elements.refField.value.trim()
        draft.titleField = form.elements.titleField.value.trim()
        draft.bodyField = form.elements.bodyField.value.trim()
        draft.surface = SURFACES.some(([id]) => id === form.elements.surface.value) ? form.elements.surface.value : 'builtin:table'
        draft.trusted = form.elements.trusted.checked
        draft.localOnly = form.elements.localOnly.checked
        const withSecrets = hasPendingSecrets()
        const { mapping, allowedDomains } = buildSpecs({ includeVaultRefs: false })
        controls.forEach(el => { el.disabled = true })

        if (withSecrets) {
          // Secrets must only enter SecretVault on final registration (#12); registerSource runs full dry-run verification!
          draft.dryRunResult = null
          draft.authDeferred = true
        } else {
          const rawVerify = await ctx.apiPost('/core/sources/mcp/dry-run', {
            mapping,
            ...(allowedDomains.length ? { allowedDomains } : {}),
          })
          const verify = rawVerify?.verification ?? rawVerify
          if (!verify || verify.schemaValid === false) {
            throw new Error(verify?.failureReason || t('mcpsrc_schema_invalid'))
          }
          draft.dryRunResult = verify
        }
        const encId = encodeURIComponent(draft.sourceId)
        try {
          const preview = await ctx.apiGet(`/core/sources/${encId}/history-budget?estimatedItems=200&lookbackDays=14`)
          if (preview && Number.isFinite(preview.lookbackDays) && Number.isFinite(preview.boundedItems ?? preview.estimatedTotalItems)) {
            draft.historyBudget = preview
            draft.historyBudgetFailed = false
          } else {
            draft.historyBudget = null
            draft.historyBudgetFailed = true
          }
        } catch {
          draft.historyBudget = null
          draft.historyBudgetFailed = true
        }
        step = 3
        render()
      } else {
        const hb = draft.historyBudget
        const canApprove = Boolean(hb && !draft.historyBudgetFailed && !hb.exceedsBudget)
        draft.historyConsent = Boolean(canApprove && form.elements.historyConsent?.checked)
        const { declaration, mapping, scopedSecrets } = buildSpecs({ includeVaultRefs: true })
        const encId = encodeURIComponent(draft.sourceId)
        controls.forEach(el => { el.disabled = true })
        await ctx.apiPost('/core/sources/mcp/register', {
          declaration,
          mapping,
          ...(Object.keys(scopedSecrets).length ? { secrets: scopedSecrets } : {}),
        })
        if (draft.trusted || draft.localOnly) {
          await ctx.apiWrite('PATCH', `/core/sources/${encId}/policy`, {
            trusted: draft.trusted,
            localOnly: draft.localOnly,
          })
        }
        await ctx.apiPost(`/core/sources/${encId}/history-consent`, {
          decision: draft.historyConsent ? 'approved' : 'declined',
          ...(draft.historyConsent && hb ? {
            maxLookbackDays: hb.lookbackDays,
            maxItems: hb.boundedItems ?? hb.estimatedTotalItems,
          } : {}),
        })
        draft.bearerToken = ''
        draft.envSecrets = ''
        modal.close()
        await onDone?.()
      }
    } catch (err) {
      render(err?.message || t('source_submit_failed'))
    } finally {
      form.ariaBusy = 'false'
      controls.forEach(el => { if (el.isConnected) el.disabled = false })
    }
  }

  render()
}
