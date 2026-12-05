import { z } from 'zod'
import type { Capability, Clock } from '../ports.ts'
import type { Runner } from './commands.ts'
import { BpmAdapter, bpmCapabilityName } from './bpm.ts'
import { SecurityFdeAdapter, securityFdeCapabilityName } from './security-fde.ts'
import { OncallAdapter, oncallCapabilityName } from './oncall.ts'
import { ScmAdapter, scmCapabilityName } from './scm.ts'
import { codebaseSource } from './codebase-source.ts'
import type { SourceRegistration } from './personal-source.ts'

const idList = z.array(z.string().trim().min(1))
const projectStub = z.array(z.object({ project: z.string().trim().min(1) }).passthrough()).min(1)

const bpmSettingsSchema = z.object({
  selfIds: idList,
  enabled: z.boolean().optional(),
}).strict()

const securityFdeSettingsSchema = z.object({
  ownerIds: idList.optional(),
  probeMineFlag: z.boolean().optional(),
}).strict()

const oncallSettingsSchema = z.object({
  selfIds: idList.optional(),
  onCall: z.boolean().optional(),
  staleAfterDays: z.number().positive().optional(),
  enabled: z.boolean().optional(),
}).strict()

const scmSettingsSchema = z.object({
  repositories: z.array(z.string().trim().min(1)).default([]),
  selfIds: idList,
  project: z.string().trim().min(1).optional(),
  discoveryIntervalSec: z.number().int().positive().optional(),
}).strict()

export function bpmSource(runner?: Runner): SourceRegistration {
  return {
    name: bpmCapabilityName,
    version: '1',
    install(input, scope, owner, clock) {
      const config = bpmSettingsSchema.parse(input)
      projectStub.parse(scope)
      const capability = new BpmAdapter(config, clock, runner)
      return {
        capability,
        bindings: [],
        documents: [],
        accountKey: JSON.stringify([bpmCapabilityName, owner, [...config.selfIds].sort()]),
      }
    },
  }
}

export function securityFdeSource(runner?: Runner): SourceRegistration {
  return {
    name: securityFdeCapabilityName,
    version: '1',
    install(input, scope, owner, clock) {
      const config = securityFdeSettingsSchema.parse(input)
      projectStub.parse(scope)
      const capability = new SecurityFdeAdapter({
        clock,
        ...(runner ? { runner } : {}),
        ...(config.ownerIds ? { ownerIds: config.ownerIds } : {}),
        ...(config.probeMineFlag !== undefined ? { probeMineFlag: config.probeMineFlag } : {}),
      })
      return {
        capability,
        bindings: [],
        documents: [],
        accountKey: JSON.stringify([securityFdeCapabilityName, owner, [...(config.ownerIds ?? [])].sort()]),
      }
    },
  }
}

export function oncallSource(runner?: Runner): SourceRegistration {
  return {
    name: oncallCapabilityName,
    version: '1',
    install(input, scope, owner, clock) {
      const config = oncallSettingsSchema.parse(input)
      projectStub.parse(scope)
      const capability = new OncallAdapter({
        clock,
        ...(runner ? { runner } : {}),
        ...(config.selfIds ? { selfIds: config.selfIds } : {}),
        ...(config.onCall !== undefined ? { onCall: config.onCall } : {}),
        ...(config.staleAfterDays !== undefined ? { staleAfterDays: config.staleAfterDays } : {}),
        ...(config.enabled !== undefined ? { enabled: config.enabled } : {}),
      })
      return {
        capability,
        bindings: [],
        documents: [],
        accountKey: JSON.stringify([oncallCapabilityName, owner, [...(config.selfIds ?? [])].sort()]),
      }
    },
  }
}

export function scmSource(runner?: Runner): SourceRegistration {
  return {
    name: scmCapabilityName,
    version: '1',
    install(input, scope, owner, clock) {
      const config = scmSettingsSchema.parse(input)
      const projects = projectStub.parse(scope)
      const capability = new ScmAdapter(
        {
          repositories: config.repositories,
          selfIds: config.selfIds,
          project: config.project ?? projects[0]?.project,
          ...(config.discoveryIntervalSec !== undefined ? { discoveryIntervalSec: config.discoveryIntervalSec } : {}),
        },
        clock,
        runner,
      )
      return {
        capability,
        bindings: [],
        documents: [],
        accountKey: JSON.stringify([scmCapabilityName, owner, [...config.selfIds].sort(), [...config.repositories].sort()]),
      }
    },
  }
}

export interface DefaultCapabilitiesConfig {
  selfIds: readonly string[]
  bpm?: boolean
  securityFde?: boolean
  oncall?: { enabled?: boolean, onCall?: boolean, staleAfterDays?: number } | boolean
  scm?: { enabled?: boolean, repositories?: readonly string[], project?: string } | false
}

/** Instantiates enabled Wave-1 read-only SoR capabilities for `core/main.ts` or tests. */
export function createWave1Capabilities(
  config: DefaultCapabilitiesConfig,
  clock: Clock,
  runner?: Runner,
): { capabilities: Capability[], scm?: ScmAdapter } {
  const capabilities: Capability[] = []
  let scm: ScmAdapter | undefined
  if (config.bpm !== false) {
    capabilities.push(new BpmAdapter({ selfIds: config.selfIds }, clock, runner))
  }
  if (config.securityFde !== false) {
    capabilities.push(new SecurityFdeAdapter({ clock, ownerIds: config.selfIds, ...(runner ? { runner } : {}) }))
  }
  if (config.oncall !== false) {
    const oc = typeof config.oncall === 'object' ? config.oncall : {}
    if (oc.enabled !== false) {
      capabilities.push(new OncallAdapter({
        clock,
        selfIds: config.selfIds,
        onCall: oc.onCall,
        staleAfterDays: oc.staleAfterDays,
        ...(runner ? { runner } : {}),
      }))
    }
  }
  if (config.scm && config.scm.enabled !== false) {
    scm = new ScmAdapter({
      repositories: config.scm.repositories ?? [],
      selfIds: config.selfIds,
      ...(config.scm.project ? { project: config.scm.project } : {}),
    }, clock, runner)
    capabilities.push(scm)
  }
  return { capabilities, ...(scm ? { scm } : {}) }
}

export function allInstalledSources(runner?: Runner): readonly SourceRegistration[] {
  return [
    codebaseSource(),
    bpmSource(runner),
    securityFdeSource(runner),
    oncallSource(runner),
    scmSource(runner),
  ]
}
