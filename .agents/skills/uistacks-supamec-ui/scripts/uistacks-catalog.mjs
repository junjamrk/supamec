#!/usr/bin/env node
/**
 * uistacks-catalog.mjs — Search the 705-component UIStacks catalog, map SupaMec surfaces,
 * and fetch live Free component implementations from https://uistacks.dev/r/<slug>.json.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const CATALOG_PATH = join(HERE, '../references/catalog-705.json')

const SURFACE_MAP = {
  dock: ['sidebar-agents', 'sidebar-ai-chat', 'agent-dock', 'dock', 'expanding-search', 'kbd', 'tree-view', 'usage-meter', 'status-icon'],
  chief: ['agent-inbox', 'attention-queue', 'away-digest', 'plan-card', 'prompt-input', 'connectors-strip', 'segmented-control', 'rolling-number'],
  session: ['conversation-list', 'message', 'email-draft', 'tone-rewrite', 'inline-ask', 'chat-mode-toggle', 'citation-row', 'contact-card', 'effort-slider'],
  outbound: ['undo-window', 'policy-block', 'guardrail-hits', 'hold-to-confirm', 'alert-banner', 'countdown-timer', 'checkbox'],
  worktree: ['subagent-tree', 'approval-request', 'diff-block', 'restore-points', 'trace-waterfall', 'agent-terminal', 'checks-list', 'branch-switcher', 'code-block'],
  canvas: ['inbox-triage', 'workflow-canvas', 'action-bar', 'filter-chips', 'snooze-menu', 'claim-check', 'side-sheet'],
  brain: ['memory-list', 'agent-skills', 'document-qa', 'chunk-preview', 'tabs', 'file-intake', 'eval-scorecard', 'citations-panel', 'version-history'],
  reading: ['token-budget', 'spend-breakdown', 'source-funnel', 'step-slider', 'receipt', 'ring-stats', 'compare-bars'],
  settings: ['connect-apps', 'mcp-servers', 'permission-matrix', 'computer-use', 'form-wizard', 'api-key-row', 'install-tabs', 'theme-toggle'],
  mobile: ['bottom-tab-bar', 'bottom-sheet', 'swipe-confirm', 'attention-queue', 'approval-request', 'live-pill'],
}

function loadCatalog() {
  return JSON.parse(readFileSync(CATALOG_PATH, 'utf8'))
}

const [cmd = 'stats', ...rest] = process.argv.slice(2)
const catalog = loadCatalog()
const flat = catalog.categories.flatMap((c) => c.items.map((it) => ({ ...it, category: c.name })))

if (cmd === 'stats') {
  const freeCount = flat.filter((x) => x.free).length
  console.log(JSON.stringify({
    source: catalog.source,
    totalCategories: catalog.categories.length,
    totalComponents: flat.length,
    freeComponents: freeCount,
    proComponents: flat.length - freeCount,
    surfaces: Object.keys(SURFACE_MAP),
  }, null, 2))
} else if (cmd === 'search') {
  const q = rest.join(' ').trim().toLowerCase()
  const hits = flat.filter((x) =>
    x.slug.toLowerCase().includes(q) ||
    x.title.toLowerCase().includes(q) ||
    x.category.toLowerCase().includes(q)
  )
  for (const h of hits) {
    console.log(`${h.free ? '[Free]' : '[Pro] '} ${h.slug.padEnd(26)} | ${h.title.padEnd(26)} | ${h.category}`)
  }
  console.error(`Matched ${hits.length} / ${flat.length} components.`)
} else if (cmd === 'surface') {
  const key = (rest[0] || '').toLowerCase()
  const slugs = SURFACE_MAP[key]
  if (!slugs) {
    console.error(`Unknown surface "${key}". Valid: ${Object.keys(SURFACE_MAP).join(', ')}`)
    process.exit(1)
  }
  const bySlug = new Map(flat.map((x) => [x.slug, x]))
  for (const s of slugs) {
    const item = bySlug.get(s)
    if (item) {
      console.log(`${item.free ? '[Free]' : '[Pro] '} ${item.slug.padEnd(26)} | ${item.title.padEnd(26)} | ${item.category} | https://uistacks.dev/components/${item.slug}`)
    }
  }
} else if (cmd === 'fetch') {
  const slug = (rest[0] || '').trim().toLowerCase()
  const item = flat.find((x) => x.slug === slug)
  if (!item) {
    console.error(`Unknown slug "${slug}". Run "search <keyword>" first.`)
    process.exit(1)
  }
  if (!item.free && !process.env.UISTACKS_LICENSE_KEY) {
    console.error(`"${slug}" is a Pro component. Inspect https://uistacks.dev/components/${slug} or references/adaptation-recipes.md, or set UISTACKS_LICENSE_KEY.`)
    process.exit(2)
  }
  const url = item.free
    ? `https://uistacks.dev/r/${slug}.json`
    : `https://uistacks.dev/r/pro/${slug}.json`
  const headers = process.env.UISTACKS_LICENSE_KEY
    ? { Authorization: `Bearer ${process.env.UISTACKS_LICENSE_KEY}` }
    : {}
  const res = await fetch(url, { headers })
  if (!res.ok) {
    console.error(`HTTP ${res.status} fetching ${url}`)
    process.exit(1)
  }
  const data = await res.json()
  console.log(JSON.stringify({
    name: data.name,
    title: data.title,
    description: data.description,
    dependencies: data.dependencies,
    cssVars: data.cssVars,
    files: (data.files || []).map((f) => ({ path: f.path, lines: (f.content || '').split('\n').length, content: f.content })),
  }, null, 2))
} else {
  console.log('Usage: node uistacks-catalog.mjs <stats | search <query> | surface <name> | fetch <slug>>')
}
