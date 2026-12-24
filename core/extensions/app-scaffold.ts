import { createHash } from 'node:crypto'
import type {
  AppActionManifest,
  AppPermissionManifest,
  AppTabManifest,
  DirectoryAppManifest,
} from '../contracts/plan-to-nine.ts'
import {
  DEFAULT_DENY_PERMISSIONS,
  DIRECTORY_APP_MANIFEST_FILE,
  DIRECTORY_APP_PROTOCOL,
  normalizePermissions,
} from './directory-app-manifest.ts'

/** What a coding agent has to know to write an app. It is the agent's only description of the SDK. */
export const APP_SDK_DEVELOPER_GUIDE = `# SupaMec app guide (supamec.app.v2)

An app is one folder of plain files. There is no build step and no npm: no package.json, no node_modules, no
bundler, no CDN scripts. At most 128 files and 1 MiB in total. No hidden files and no symlinks.

## Files
- app.json: the manifest.
- ui/*.html: one page per tab, shown full size next to the conversation. Never put a chat box in the app.
- ui/*.mjs, ui/*.css: browser ES modules and styles, referenced by relative path. No external URLs.
- worker/index.mjs (optional): the background process. It exports start(sdk), onAction(actionId, args, sdk) and stop(sdk).

## app.json
{
  "protocol": "supamec.app.v2", "id": "stock-watch", "name": "Stock Watch", "version": "1.0.0",
  "author": "Owner", "description": "What it does, in one sentence.",
  "provenance": "owner_authored", "zeroNpmInstall": true,
  "tabs": [{ "id": "watch", "title": "Watchlist", "entryPath": "ui/index.html", "default": true }],
  "workerEntryPath": "worker/index.mjs",
  "sources": [],
  "actions": [{
    "id": "add_symbol", "title": "Add symbol", "description": "Adds a symbol to the watchlist.",
    "kind": "local_state", "defaultAutonomy": "auto_undo",
    "monetary": { "risk": "normal", "involvesMoney": false, "tradingMode": "none" },
    "inputJsonSchema": { "type": "object", "properties": { "symbol": { "type": "string" } }, "required": ["symbol"] },
    "exposeToChief": true
  }],
  "permissions": {
    "egressDomains": ["api.example.com"], "sourceIdsReadOnly": [],
    "agent": { "enabled": false }, "notifications": false
  }
}
Unknown keys are rejected. Tab ids and action ids are lowercase. "name", "author" and "title" are at most 120 characters.

## Page SDK: import { createAppSdk } from 'supamec/sdk'
- const sdk = createAppSdk({ appName, appVersion }); await sdk.ready() returns { appId, locale, theme, tabId }
- sdk.data.subscribe(topic, frame => frame.payload), await sdk.data.latest(topic): what the worker published
- await sdk.storage.get(key), set(key, value), list(prefix), delete(key)
- await sdk.actions.invoke(actionId, args, { structuredAmount: { currency, amount } }) returns { outcome, data, reason }
- await sdk.agent.ask(prompt), await sdk.agent.decide(rubricSpec)
- await sdk.sources.read(sourceId)
- await sdk.permissions.get(), sdk.permissions.request(permissions, reason)
- sdk.ui.selectTab(tabId), sdk.ui.requestEdit(note)
A page has no network access. Data from the internet comes from the worker.

## Worker SDK
- sdk.data.publish(topic, payload): sends live data to the pages
- await sdk.storage.get(key), set(key, value), list(prefix), delete(key): shared with the pages
- sdk.emitChange({ eventName, summary, status, ref, stateDelta }): records a change the owner's assistant can look up.
  An event listed in app.json under "alerts": [{ "eventName", "title", "description" }] also wakes the assistant and
  notifies the owner. Declare one only for something the owner would want to be interrupted for.
- await sdk.sources.read(sourceId), await sdk.agent.ask(prompt), sdk.notify(title, body)
- await sdk.fetch(url): GET and HEAD only, https, and only to permissions.egressDomains
A worker starts when the owner opens the app and is stopped a few minutes after it is closed. Keep state in sdk.storage.
Anything the owner sets to be watched or repeated must go on while the app is closed. A timer in start(sdk) does not.
Declare a source in app.json and export onPoll(sourceId, sdk) from the worker: the host wakes the app for it when it is
due. Return { items: [] } when there is nothing to list. A source looks like this, with your own ids and interval:
"sources": [{ "id": "watch", "declaration": { "id": "watch", "platform": "my-app", "name": "Watch", "version": "1.0.0",
  "origin": "app", "transport": "cron_synthetic", "itemSchema": { "idField": "id", "statusField": "status", "refField": "ref" },
  "risk": { "level": "low", "readOnly": true, "allowedDomains": [], "identityMode": "anonymous", "note": "What it checks" },
  "pollIntervalMs": 60000 } }]
Never show something as being watched unless onPoll checks it.
Start timers in start(sdk) and clear them in stop(sdk). Poll no more than the data needs.

## Actions
Everything that changes something is an action declared in app.json. The host decides whether it asks the owner first.
- "read" and "local_state" stay inside the app. They can never write to the network.
- "outbound_send" and "external_write" change something outside the app, such as posting or updating a record.
- "financial_order" places an order. Use "tradingMode": "paper_simulation" unless the owner asked for real orders.
  Paper orders never write to the network.
A state-changing request (POST, PUT, PATCH, DELETE) works only through the sdk passed to onAction, while the host runs
an approved action of kind outbound_send, external_write or a live financial_order. It works once per execution, with a
body of at most 64 KB. sdk.fetch anywhere else refuses it.
An action that moves money needs "involvesMoney": true, a "currency" and a "maxAmountPerAction". It always asks the owner.

## Permissions
Everything is denied unless app.json declares it, and the owner reads that list before the app is installed.
Ask for the least that works. Every host the worker calls must be in egressDomains.
sdk.agent needs "agent": { "enabled": true, "maxTokensPerHour": 20000, "maxCostUsdPerDay": 0.5 }.
sdk.notify needs "notifications": true. sdk.sources.read needs the id in sourceIdsReadOnly.

## Before approval
The owner first sees the pages as a preview: no worker, no network, no stored data. Every page must look right in that
state. Say what will appear there. Never show invented numbers as if they were real, and label simulated data as simulated.

## Never
API keys or passwords in files (ask the owner to enter them in the app and keep them in sdk.storage), eval, new Function,
child_process, worker_threads, node:fs, node:vm, process.env.
`

export interface StarterAppInput {
  readonly id?: string
  readonly name: string
  readonly description?: string
  readonly prompt: string
  readonly tabs?: readonly { readonly id: string; readonly title: string; readonly icon?: string }[]
  readonly permissions?: Partial<AppPermissionManifest>
  readonly actions?: readonly AppActionManifest[]
  readonly includeWorker?: boolean
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** The id an app gets from what it was asked for. A name without Latin letters gets a stable id of its own. */
export function appIdFor(input: { readonly id?: string; readonly name: string }): string {
  const raw = input.id ?? input.name
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 36)
    .replace(/^-+|-+$/g, '')
  if (!slug) return `app-${createHash('sha256').update(raw).digest('hex').slice(0, 8)}`
  return /^[a-z]/.test(slug) ? slug : `app-${slug}`
}

/** A small working app. A coding agent starts from it, so it always has a valid example of every part. */
export function buildStarterAppFiles(input: StarterAppInput): Record<string, string> {
  const appId = appIdFor(input)
  const tabs: AppTabManifest[] = (input.tabs && input.tabs.length > 0
    ? input.tabs
    : [{ id: 'overview', title: input.name }]
  ).map((t, idx) => {
    const id = /^[a-z][a-z0-9._-]{0,63}$/.test(t.id) ? t.id : `tab-${idx + 1}`
    return {
      id,
      title: t.title,
      entryPath: idx === 0 ? 'ui/index.html' : `ui/${id}.html`,
      ...(t.icon ? { icon: t.icon } : {}),
      ...(idx === 0 ? { default: true } : {}),
    }
  })

  const permissions = normalizePermissions(input.permissions ?? DEFAULT_DENY_PERMISSIONS)
  const actions: AppActionManifest[] = input.actions && input.actions.length > 0
    ? [...input.actions]
    : [{
        id: 'save_note',
        title: 'Save Note',
        description: 'Save a structured entry into this app storage.',
        kind: 'local_state',
        defaultAutonomy: 'auto_undo',
        monetary: { risk: 'normal', involvesMoney: false, tradingMode: 'none' },
        inputJsonSchema: { type: 'object', properties: { title: { type: 'string' }, body: { type: 'string' } }, required: ['title'] },
        exposeToChief: true,
      }]

  const includeWorker = input.includeWorker !== false
  const manifest: DirectoryAppManifest = {
    protocol: DIRECTORY_APP_PROTOCOL,
    id: appId,
    name: input.name,
    version: '1.0.0',
    author: 'Owner',
    description: (input.description ?? input.prompt).slice(0, 512),
    provenance: 'owner_authored',
    zeroNpmInstall: true,
    tabs,
    ...(includeWorker ? { workerEntryPath: 'worker/index.mjs' } : {}),
    sources: [],
    actions,
    permissions,
  }

  const safeName = escapeHtml(input.name)
  const safeDesc = escapeHtml((input.description ?? input.prompt).slice(0, 512))
  const files: Record<string, string> = {
    [DIRECTORY_APP_MANIFEST_FILE]: JSON.stringify(manifest, null, 2),
    'ui/styles.css': `
:root { color-scheme: light; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
body { margin: 0; padding: 24px; background: #FFF8F0; color: #18181B; }
header { display: flex; justify-content: space-between; align-items: center; border-bottom: 1.5px solid #18181B; padding-bottom: 12px; margin-bottom: 16px; }
h1 { margin: 0; font-size: 20px; letter-spacing: -0.02em; }
.card { background: #FFFFFF; border: 1.5px solid #18181B; border-radius: 10px; padding: 16px; margin-bottom: 14px; }
.muted { color: #52525B; font-size: 13px; }
pre { background: #F4EFE6; padding: 10px; border-radius: 6px; overflow: auto; font-size: 12px; }
`.trim(),
    'ui/app.mjs': `
import { createAppSdk } from 'supamec/sdk';

const sdk = createAppSdk({ appName: ${JSON.stringify(input.name)}, appVersion: '1.0.0' });
const liveEl = document.getElementById('live-feed');
const statusEl = document.getElementById('status');

sdk.ready().then(async (ctx) => {
  if (statusEl) statusEl.textContent = 'Connected · ' + (ctx.appId || ${JSON.stringify(appId)});
  const latest = await sdk.data.latest('updates');
  if (latest && liveEl) liveEl.textContent = JSON.stringify(latest, null, 2);
});

sdk.data.subscribe('updates', (frame) => {
  if (liveEl) liveEl.textContent = JSON.stringify(frame.payload, null, 2);
});
`.trim(),
  }

  for (const tab of tabs) {
    const safeTabTitle = escapeHtml(tab.title)
    files[tab.entryPath] = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${safeName} — ${safeTabTitle}</title>
  <link rel="stylesheet" href="./styles.css">
</head>
<body>
  <header>
    <h1>${safeName} · ${safeTabTitle}</h1>
    <span id="status" class="muted">Connecting...</span>
  </header>
  <section class="card">
    <p class="muted">${safeDesc}</p>
    <pre id="live-feed">Waiting for live data...</pre>
  </section>
  <script type="module" src="./app.mjs"></script>
</body>
</html>`
  }

  if (includeWorker) {
    files['worker/index.mjs'] = `
export async function start(sdk) {
  const existing = (await sdk.storage.get('items')) || [];
  sdk.data.publish('updates', {
    appId: sdk.appId,
    count: existing.length,
    items: existing,
    updatedAt: Date.now(),
  });
}

export async function onAction(actionId, args, sdk) {
  const items = (await sdk.storage.get('items')) || [];
  const entry = { id: String(Date.now()), actionId, ...args, createdAt: Date.now() };
  items.unshift(entry);
  await sdk.storage.set('items', items.slice(0, 100));
  sdk.data.publish('updates', { appId: sdk.appId, count: items.length, items: items.slice(0, 20), updatedAt: Date.now() });
  sdk.emitChange({
    eventName: 'action_' + actionId,
    summary: 'Executed ' + actionId + ': ' + JSON.stringify(args).slice(0, 140),
    status: 'progressed',
    stateDelta: entry,
  });
  return { ok: true, entry };
}
`.trim()
  }

  return files
}
