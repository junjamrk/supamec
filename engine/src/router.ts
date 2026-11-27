import type { ServiceMatchField } from './config.js';
import type {
  CardButton,
  CardChannel,
  CardDetail,
  JobScenario,
  ReposConfig,
  ServiceConfig,
} from './types.js';

export interface RouteQuery {
  soc_rule?: string;
  alert_service?: string;
  meego_module?: string;
  text?: string;
  keywords?: string[];
}

export interface RouteMatch {
  service: ServiceConfig;
  matchedBy: ServiceMatchField;
  matchedValue: string;
  score: number;
}

export interface ChooseRepoCardPayload {
  thread_key: string;
  job_id: string | null;
  type: 'choose';
  channel: CardChannel;
  lines: string[];
  buttons: CardButton[];
  links: Record<string, string>;
  detail: CardDetail;
}

export function globMatch(pattern: string, value: string): boolean {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i').test(value);
}

export class RepoRouter {
  constructor(private config: ReposConfig) {}

  getConfig(): ReposConfig {
    return this.config;
  }

  updateConfig(config: ReposConfig): void {
    this.config = config;
  }

  route(query: RouteQuery): RouteMatch | null {
    const all = this.routeAll(query);
    return all[0] ?? null;
  }

  routeAll(query: RouteQuery): RouteMatch[] {
    const matches: RouteMatch[] = [];
    const textLower = [query.text ?? '', ...(query.keywords ?? [])].join(' ').toLowerCase();

    for (const service of this.config.services) {
      const m = service.match;

      // 1. SOC rules (glob `*`)
      if (query.soc_rule && m.soc_rules?.length) {
        const hit = m.soc_rules.find((rule) => globMatch(rule, query.soc_rule!));
        if (hit) {
          matches.push({ service, matchedBy: 'soc_rules', matchedValue: hit, score: 100 });
          continue;
        }
      }

      // 2. Alert service names
      if (query.alert_service && m.alert_services?.length) {
        const hit = m.alert_services.find((svc) => globMatch(svc, query.alert_service!));
        if (hit) {
          matches.push({ service, matchedBy: 'alert_services', matchedValue: hit, score: 90 });
          continue;
        }
      }

      // 3. Meego modules
      if (query.meego_module && m.meego_modules?.length) {
        const modLower = query.meego_module.toLowerCase();
        const hit = m.meego_modules.find(
          (mod) =>
            mod.toLowerCase() === modLower ||
            modLower.includes(mod.toLowerCase()) ||
            mod.toLowerCase().includes(modLower),
        );
        if (hit) {
          matches.push({ service, matchedBy: 'meego_modules', matchedValue: hit, score: 80 });
          continue;
        }
      }

      // 4. Keywords
      if (textLower.trim().length > 0 && m.keywords?.length) {
        const hits = m.keywords.filter((kw) => kw.trim().length > 0 && textLower.includes(kw.toLowerCase()));
        if (hits.length > 0 && hits[0]) {
          matches.push({
            service,
            matchedBy: 'keywords',
            matchedValue: hits[0],
            score: 10 * hits.length,
          });
        }
      }
    }

    matches.sort((a, b) => b.score - a.score);
    return matches;
  }

  buildChooseRepoCard(opts: {
    threadKey: string;
    jobId?: string | null;
    scenario: JobScenario;
    title: string;
    matchField: ServiceMatchField;
    matchValue: string;
    reason: string;
    channel?: CardChannel;
  }): ChooseRepoCardPayload {
    const candidates = this.config.services.slice(0, 2);
    const buttons: CardButton[] = candidates.map((svc, idx) => ({
      id: `bind:${svc.id}`,
      label: svc.id,
      primary: idx === 0,
      style: idx === 0 ? 'primary' : 'default',
      action: 'execute',
      ops: [
        {
          op: 'config.bind_repo',
          target: svc.id,
          params: {
            service_id: svc.id,
            field: opts.matchField,
            value: opts.matchValue,
          },
        },
      ],
    }));

    buttons.push({
      id: 'ignore_rule',
      label: '忽略此规则',
      style: 'default',
      action: 'dismiss',
      ops: [
        {
          op: 'policy.demote',
          params: { key: `${opts.matchField}:${opts.matchValue}`, step: 3 },
        },
        {
          op: 'card.dismiss',
          params: { reason: '已忽略未映射规则' },
        },
      ],
    });

    const lines = [
      `【路由·${opts.title}】未匹配到仓库，请选择归属`,
      `匹配键：${opts.matchField} = ${opts.matchValue}`,
      '已做：检索 repos.yaml 全部规则未命中',
      '选择后自动写回 repos.yaml 并记住映射',
      `因为：${opts.reason}`,
    ];

    return {
      thread_key: opts.threadKey,
      job_id: opts.jobId ?? null,
      type: 'choose',
      channel: opts.channel ?? 'decide',
      lines,
      buttons: buttons.slice(0, 3),
      links: {},
      detail: {
        scenario: opts.scenario,
        policy_key: `${opts.matchField}:${opts.matchValue}`,
      },
    };
  }
}
