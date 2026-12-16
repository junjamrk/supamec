import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { z } from 'zod';
import type { GrantKind, ReposConfig, TriggersConfig } from './types.js';

export function expandHome(inputPath: string): string {
  if (inputPath === '~') return homedir();
  if (inputPath.startsWith('~/')) {
    return join(homedir(), inputPath.slice(2));
  }
  return inputPath;
}

export function getDefaultStateDir(): string {
  const fromEnv = process.env.SUPAMEC_HOME;
  if (fromEnv && fromEnv.trim().length > 0) {
    return expandHome(fromEnv.trim());
  }
  return join(homedir(), '.supamec');
}

const MitigationSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  kind: z.enum(['revert_pr', 'cmd']).optional(),
  cmd: z.string().optional(),
});

const ServiceMatchSchema = z.object({
  soc_rules: z.array(z.string()).optional(),
  alert_services: z.array(z.string()).optional(),
  meego_modules: z.array(z.string()).optional(),
  keywords: z.array(z.string()).optional(),
});

const ServiceConfigSchema = z.object({
  id: z.string().min(1),
  repo: z.string().min(1),
  match: ServiceMatchSchema.default({}),
  test_cmd: z.string().min(1),
  focused_test_cmd: z.string().min(1),
  lint_cmd: z.string().optional(),
  log_query: z.string().optional(),
  runbook: z.string().optional(),
  mitigations: z.array(MitigationSchema).optional(),
  skills: z.array(z.string()).optional(),
  meego: z
    .object({
      on_pr: z
        .object({
          comment: z.boolean().optional(),
          transition: z.string().optional(),
          transition_enabled: z.boolean().optional(),
        })
        .optional(),
    })
    .optional(),
});

export const ReposConfigSchema = z.object({
  version: z.number().int().positive().default(1),
  defaults: z
    .object({
      base_branch: z.string().default('main'),
      worktree_root: z.string().default('~/.supamec/worktrees'),
      // P0-05: hard maximum of 2 repair rounds per master plan reliability invariant
      max_fix_rounds: z.number().int().min(1).max(2).default(2),
      stall_timeout_s: z.number().int().positive().default(300),
      pr_create: z
        .string()
        .default('gh pr create --draft --head {{branch}} --base {{base_branch}} --title {{title}} --body-file {{body_file}}'),
      pr_ready: z.string().default('gh pr ready {{pr_id}}'),
      pr_close: z.string().default('gh pr close {{pr_id}}').optional(),
    })
    .default({}),
  services: z.array(ServiceConfigSchema).default([]),
});

const GrantKindSchema: z.ZodType<GrantKind> = z.enum([
  'feishu.simple_reply',
  'meego.comment',
  'todo.create',
  'git.draft_pr',
]);

export const TriggersConfigSchema = z.object({
  active_hours: z
    .object({
      workday: z.string().default('09:00-21:00'),
      p0_only_outside: z.boolean().default(true),
      timezone: z.string().default('Asia/Shanghai').optional(),
    })
    .default({}),
  feishu: z
    .object({
      app_profile: z.string().default('supamec'),
      self_user_id: z.string().optional(),
      poll_interval_s: z.number().positive().default(20),
      at_me_sweep_s: z.number().positive().default(120),
      vip_feed_group: z.string().default('VIP'),
      boss: z.array(z.string()).default([]),
      star_to_handoff: z.boolean().default(true),
      ignore: z
        .object({
          bots: z.boolean().default(true),
          muted: z.boolean().default(true),
          patterns: z.array(z.string()).default(['^收到$', '^好的?$', '^\\[.+\\]$']),
        })
        .default({}),
    })
    .default({}),
  soc: z
    .object({
      chats: z.array(z.string()).default([]),
      parser: z
        .object({
          rule_id: z.string().default('(?:规则|rule(?:_id)?)[*_`]*[ \\t]*[:：][*_`]*[ \\t]*([^\\s\\r\\n]+)'),
          service: z.string().default('(?:服务|service)[*_`]*[ \\t]*[:：][*_`]*[ \\t]*([^\\s\\r\\n]+)'),
          error: z.string().default('(?:错误|异常|error|errors|err)[*_`]*[ \\t]*[:：][*_`]*[ \\t]*([^\\r\\n]+)'),
          recovered: z.string().default('已恢复|恢复正常|\\bRESOLVED\\b'),
        })
        .default({}),
      fingerprint: z.array(z.string()).default(['rule_id', 'service', 'error_class', 'top_frame']),
      group_wait_s: z.number().min(0).default(45),
      cooldown_min: z.number().min(0).default(60),
      p0: z
        .object({
          rule_prefix: z.array(z.string()).default(['RC_BLOCK_']),
          rate_per_min_gte: z.number().positive().default(100),
        })
        .default({}),
    })
    .default({}),
  meego: z
    .object({
      push_sender: z.string().default('Meego'),
      url_regex: z
        .string()
        .default('https://meego\\.feishu\\.cn/\\S+/(issue|story)/detail/(\\d+)'),
      only_assigned_to_me: z.boolean().default(true),
      skip_if_human_activity: z.boolean().default(true),
      reconcile_min: z.number().positive().default(10),
      user_key: z.string().optional(),
      requester_email: z.string().optional(),
      allow_local_caller: z.boolean().optional(),
    })
    .default({}),
  meeting: z
    .object({
      preload_min: z.number().min(0).default(10),
      apps: z.array(z.string().trim().min(1)).min(1).default(['Lark', 'Feishu', 'zoom.us']),
      my_names: z.array(z.string()).default(['我']).optional(),
      grill: z
        .object({
          cadence_s: z.number().positive().default(15),
          max_per_min: z.number().int().positive().default(1),
          max_per_hour: z.number().int().positive().default(8),
          topic_cooldown_min: z.number().min(0).default(3),
          min_conf: z.number().min(0).max(1).default(0.8),
          max_latency_s: z.number().positive().default(5),
        })
        .default({}),
    })
    .default({}),
  delivery: z
    .object({
      interrupt_remote: z.enum(['feishu', 'webpush']).default('feishu'),
      mac_idle_s: z.number().positive().default(60),
      // P1-19: expire stale Mac heartbeats so Interrupt falls back to remote
      mac_heartbeat_stale_s: z.number().positive().default(20).optional(),
      interrupt_per_workday: z.number().int().min(0).default(3),
      calibrate_days: z.number().int().min(0).default(3),
      calibrate_min_samples: z.number().int().min(0).default(10),
    })
    .default({}),
  waits: z
    .object({
      reply_timeout_workhours: z.number().positive().default(4),
      nudge_once: z.boolean().default(true),
    })
    .default({}),
  grants: z
    .object({
      // P0-02: Earned Grant requires at least 5 consecutive unedited approvals
      offer_after_unedited: z.number().int().min(5).default(5),
      ttl_days: z.number().int().positive().default(30),
      daily_cap: z.number().int().positive().default(10).optional(),
      allowed: z
        .array(GrantKindSchema)
        .default(['feishu.simple_reply', 'meego.comment', 'todo.create', 'git.draft_pr']),
    })
    .default({}),
  budget: z
    .object({
      codex_runs_per_day: z.number().int().positive().default(150),
      lanes: z
        .object({
          reply: z.number().int().positive().default(2),
          fix: z.number().int().positive().default(2),
          grill: z.number().int().positive().default(1),
        })
        .default({}),
    })
    .default({}),
  server: z
    .object({
      bind: z.string().default('127.0.0.1:7788'),
      tailscale_serve: z.boolean().default(true),
      public_base_url: z.string().optional(),
    })
    .default({}),
  codex: z
    .object({
      model: z.string().optional(),
      grill_reasoning_effort: z.string().optional(),
      skills_dir: z.string().optional(),
    })
    .optional(),
});

export function defaultReposConfig(): ReposConfig {
  return ReposConfigSchema.parse({});
}

export function defaultTriggersConfig(): TriggersConfig {
  return TriggersConfigSchema.parse({});
}

export function loadReposConfig(filePath?: string): ReposConfig {
  const resolved = expandHome(filePath ?? join(getDefaultStateDir(), 'repos.yaml'));
  if (!existsSync(resolved)) {
    return defaultReposConfig();
  }
  const raw = readFileSync(resolved, 'utf8');
  const parsed = raw.trim().length === 0 ? {} : parseYaml(raw);
  return ReposConfigSchema.parse(parsed ?? {});
}

export function loadTriggersConfig(filePath?: string): TriggersConfig {
  const resolved = expandHome(filePath ?? join(getDefaultStateDir(), 'triggers.yaml'));
  if (!existsSync(resolved)) {
    return defaultTriggersConfig();
  }
  const raw = readFileSync(resolved, 'utf8');
  const parsed = raw.trim().length === 0 ? {} : parseYaml(raw);
  return TriggersConfigSchema.parse(parsed ?? {});
}

export function saveReposConfig(config: ReposConfig, filePath?: string): void {
  const validated = ReposConfigSchema.parse(config);
  const resolved = expandHome(filePath ?? join(getDefaultStateDir(), 'repos.yaml'));
  mkdirSync(dirname(resolved), { recursive: true });
  const content = stringifyYaml(validated);
  const tmpPath = `${resolved}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, content, 'utf8');
  renameSync(tmpPath, resolved);
}

export type ServiceMatchField = 'soc_rules' | 'alert_services' | 'meego_modules' | 'keywords';

export function bindServiceMatch(
  config: ReposConfig,
  serviceId: string,
  field: ServiceMatchField,
  value: string,
  filePath?: string,
): ReposConfig {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error('Match value cannot be empty');
  }
  const next: ReposConfig = structuredClone(config);
  const service = next.services.find((s) => s.id === serviceId);
  if (!service) {
    throw new Error(`Service not found in repos.yaml: ${serviceId}`);
  }
  const existing = service.match[field] ?? [];
  if (!existing.includes(trimmed)) {
    service.match[field] = [...existing, trimmed];
  }
  if (filePath) {
    saveReposConfig(next, filePath);
  }
  return next;
}

export function unbindServiceMatch(
  config: ReposConfig,
  serviceId: string,
  field: ServiceMatchField,
  value: string,
  filePath?: string,
): ReposConfig {
  const next: ReposConfig = structuredClone(config);
  const service = next.services.find((s) => s.id === serviceId);
  if (!service) return next;
  const existing = service.match[field];
  if (existing) {
    service.match[field] = existing.filter((v) => v !== value);
  }
  if (filePath) {
    saveReposConfig(next, filePath);
  }
  return next;
}
