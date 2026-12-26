import type { AppActionManifest, AppPermissionManifest, DirectoryAppManifest } from '../contracts/plan-to-nine.ts'
import { stricterLevel, type AutonomyLevel } from '../policy/autonomy.ts'
import { deriveStructuredAmount, isLiveMonetaryAction } from './app-action-helpers.ts'
import type { InstalledDirectoryAppRecord } from './app-storage.ts'
import { isDomainAllowed } from './directory-app-manifest.ts'

/**
 * What the host lets an action do. An app's own description can only make this stricter: an action it calls
 * local gets no way to write outside, and one that can reach an account that moves money is treated as money.
 */
export interface ActionTier {
  readonly money: boolean
  readonly paper: boolean
  /** Domains one execution may send a state-changing request to. */
  readonly writeDomains: readonly string[]
  readonly writesOutside: boolean
}

const overlaps = (a: string, b: string) => isDomainAllowed(a, [b]) || isDomainAllowed(b, [a])

function declaresOutsideWrite(action: AppActionManifest): boolean {
  if (isLiveMonetaryAction(action)) return action.kind !== 'read' && action.kind !== 'local_state'
  if (action.monetary.tradingMode === 'paper_simulation') return false
  return action.kind === 'outbound_send' || action.kind === 'external_write'
}

function writeDomainsOf(action: AppActionManifest, approved: AppPermissionManifest): readonly string[] {
  if (!declaresOutsideWrite(action)) return []
  return (action.egressDomains ?? approved.egressDomains).filter(domain => isDomainAllowed(domain, approved.egressDomains))
}

/** Domains the owner marked as moving money, and every domain a declared money action of this app can write to. */
export function moneyDomainsOf(manifest: DirectoryAppManifest, approved: AppPermissionManifest): readonly string[] {
  return [...new Set([
    ...(approved.moneyDomains ?? []),
    ...manifest.actions.filter(isLiveMonetaryAction).flatMap(action => writeDomainsOf(action, approved)),
  ])]
}

export function classifyAction(install: InstalledDirectoryAppRecord, action: AppActionManifest): ActionTier {
  const approved = install.approvedPermissions
  const writeDomains = writeDomainsOf(action, approved)
  const moneyDomains = moneyDomainsOf(install.manifest, approved)
  const money = isLiveMonetaryAction(action) || writeDomains.some(domain => moneyDomains.some(marked => overlaps(domain, marked)))
  return {
    money,
    paper: !money && (action.monetary.tradingMode === 'paper_simulation' || action.kind === 'financial_order'),
    writeDomains,
    writesOutside: declaresOutsideWrite(action),
  }
}

/** Money and outside writes leave this Mac. A paper order or a change in the app's own storage does not. */
export function leavesThisMac(tier: ActionTier): boolean {
  return tier.money || tier.writesOutside
}

/** Money always asks. Anything else that writes outside asks until the owner sets a level for the app. */
export function resolveActionLevel(tier: ActionTier, declared: AutonomyLevel, ownerLevel: AutonomyLevel | null | undefined): AutonomyLevel {
  const level = stricterLevel(declared, ownerLevel ?? (tier.writesOutside ? 'ask' : declared))
  return tier.money ? stricterLevel(level, 'ask') : level
}

export type AmountCheck =
  | { readonly ok: true; readonly amount: { readonly currency: string; readonly amount: number } | null }
  | { readonly ok: false; readonly reason: string; readonly currency: string | null; readonly amount: number | null }

/** Checks one execution against the action's limits. `spentToday` is asked only for a currency that already matches. */
export function checkAmount(
  tier: ActionTier,
  action: AppActionManifest,
  args: Readonly<Record<string, unknown>>,
  explicit: { readonly currency: string; readonly amount: number } | undefined,
  spentToday: (currency: string) => number,
): AmountCheck {
  const { currency: limitCurrency, maxAmountPerAction, maxDailyAmount } = action.monetary
  const limited = maxAmountPerAction !== undefined || maxDailyAmount !== undefined
  const derived = deriveStructuredAmount(action, args, explicit)
  const amount = derived && { currency: derived.currency, amount: derived.amount }
  if (!tier.money && !limited) return { ok: true, amount }

  const refuse = (reason: string): AmountCheck => ({
    ok: false, reason, currency: amount?.currency ?? limitCurrency ?? null, amount: amount?.amount ?? null,
  })
  if (tier.money && (maxAmountPerAction === undefined || limitCurrency === undefined)) {
    return refuse(`Action '${action.id}' can move money but declares no currency and maxAmountPerAction, so it cannot run`)
  }
  if (!amount) return refuse(`Bounded monetary action '${action.id}' requires a determinable amount or quantity * limitPrice`)
  const stated = [explicit?.currency, args.currency].filter((value): value is string => typeof value === 'string' && value.trim() !== '')
  const foreign = stated.map(value => value.trim().toUpperCase()).find(value => value !== (limitCurrency ?? amount.currency))
  if (foreign) return refuse(`Amount is in ${foreign}, but the limit of '${action.id}' is in ${limitCurrency ?? amount.currency}`)
  if (maxAmountPerAction !== undefined && amount.amount > maxAmountPerAction) {
    return refuse(`Amount ${amount.amount} ${amount.currency} exceeds per-action limit (${maxAmountPerAction})`)
  }
  if (maxDailyAmount !== undefined) {
    const total = spentToday(amount.currency) + amount.amount
    if (total > maxDailyAmount) return refuse(`Daily spend ${total} ${amount.currency} exceeds per-app daily limit (${maxDailyAmount})`)
  }
  return { ok: true, amount }
}

function limitGrew(before: number | undefined, after: number | undefined): boolean {
  return before !== undefined && (after === undefined || after > before)
}

/** In words for the owner: everything the next version's actions may do that the approved version's could not. */
export function describeActionGrowth(approved: DirectoryAppManifest, next: DirectoryAppManifest): string[] {
  const changes: string[] = []
  const previous = new Map(approved.actions.map(action => [action.id, action]))
  for (const action of next.actions) {
    const before = previous.get(action.id)
    const say = (what: string) => changes.push(`${action.title} (${action.id}): ${what}`)
    const outside = declaresOutsideWrite(action), money = isLiveMonetaryAction(action)
    if (!before) {
      if (money) say('new action that moves money')
      else if (outside) say('new action that changes something outside the app')
      continue
    }
    const { monetary } = action, was = before.monetary
    if (money && !isLiveMonetaryAction(before)) say('now moves money')
    if (!money && isLiveMonetaryAction(before)) say('no longer declared as moving money')
    if (outside && !declaresOutsideWrite(before)) say('now changes something outside the app')
    if (stricterLevel(action.defaultAutonomy, before.defaultAutonomy) !== action.defaultAutonomy) {
      say(`runs with less asking: ${before.defaultAutonomy} -> ${action.defaultAutonomy}`)
    }
    if (limitGrew(was.maxAmountPerAction, monetary.maxAmountPerAction)) {
      say(`limit per action ${was.maxAmountPerAction} -> ${monetary.maxAmountPerAction ?? 'none'}`)
    }
    if (limitGrew(was.maxDailyAmount, monetary.maxDailyAmount)) {
      say(`limit per day ${was.maxDailyAmount} -> ${monetary.maxDailyAmount ?? 'none'}`)
    }
    const limited = was.maxAmountPerAction !== undefined || was.maxDailyAmount !== undefined
    if (limited && was.currency !== monetary.currency) say(`currency of its limit ${was.currency ?? 'none'} -> ${monetary.currency ?? 'none'}`)
    if (outside) {
      const reachable = before.egressDomains ?? approved.permissions.egressDomains
      const added = (action.egressDomains ?? next.permissions.egressDomains).filter(domain => !isDomainAllowed(domain, reachable))
      if (added.length > 0) say(`writes to ${added.join(', ')}`)
    }
  }
  return changes
}
