import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CodeAnchorEngine } from './code-anchors.js';
import { PersonalEvalHarness, type EvalQuestion } from './eval-harness.js';
import { OpenLoopEngine } from './loops.js';
import {
  DEFAULT_AUTONOMY_DOC_TEMPLATE,
  DEFAULT_CODING_SOUL_TEMPLATE,
  DEFAULT_DUAL_SOUL_TEMPLATE,
  MemoryMarkdownProjector,
} from './projector.js';
import { BrainReader } from './reader.js';
import { ClaimReconciler } from './reconciler.js';
import { BrainStore } from './store.js';

export interface MigrationReport {
  stateDir: string;
  archiveDir: string;
  archivedFiles: string[];
  preservedCredentialsAndConfigs: string[];
  seededUserPreferences: number;
  backscannedSessions: number;
  backscannedMessages: number;
  indexedRepos: Array<{ repo: string; filesIndexed: number; symbolsIndexed: number }>;
  projectedEntityPages: number;
  draftedAutoQuestions: number;
  draftedUserHardSlots: number;
  evalYamlPath: string;
}

function extractMarkdownBullets(md: string): string[] {
  return md
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith('- ') && !l.includes('待首次自动探测'))
    .map((l) => l.slice(2).trim())
    .filter((l) => l.length >= 4 && l.length <= 240);
}

/**
 * Safe State-Directory Migrator & 30-Day Bootstrap Builder (Blueprint §7.1 & Q5):
 * 1. Archives legacy `spy.db` & legacy `memory/*.md` into `<stateDir>/archive-v0/` (never deletes credentials!).
 * 2. Preserves auth/provider/repo configs and extracts user style/preference seeds from `SOUL.md / CODING_SOUL.md / USER.md`.
 * 3. Backscans the last 30 days of P2P & user-active small groups from `archive-v0/spy.db` (if present) + indexes authorized git repos.
 * 4. Generates the initial `40 auto-drafted + 10 user_hard` personal memory evaluation suite in `memory/evals/questions.yaml`.
 */
export class StateDirMigrator {
  migrateAndBootstrap(opts: {
    stateDir: string;
    authorizedRepos?: Record<string, string>;
    nowMs?: number;
  }): {
    report: MigrationReport;
    store: BrainStore;
    reconciler: ClaimReconciler;
    codeAnchors: CodeAnchorEngine;
    loops: OpenLoopEngine;
    projector: MemoryMarkdownProjector;
    reader: BrainReader;
    harness: PersonalEvalHarness;
  } {
    const now = opts.nowMs ?? Date.now();
    const stateDir = resolve(opts.stateDir);
    const archiveDir = join(stateDir, 'archive-v0');
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    mkdirSync(archiveDir, { recursive: true, mode: 0o700 });

    const archivedFiles: string[] = [];
    const preserved: string[] = [];

    // 1. Snapshot legacy `spy.db` and legacy `memory/*.md` safely into `archive-v0/`
    const legacyDbPath = join(stateDir, 'spy.db');
    const archivedDbPath = join(archiveDir, 'spy.db');
    if (existsSync(legacyDbPath) && !existsSync(archivedDbPath)) {
      copyFileSync(legacyDbPath, archivedDbPath);
      archivedFiles.push('spy.db');
    }

    const legacyMemDir = join(stateDir, 'memory');
    const archivedMemDir = join(archiveDir, 'memory');
    const legacyMdSeeds: Record<string, string> = {};
    if (existsSync(legacyMemDir)) {
      mkdirSync(archivedMemDir, { recursive: true, mode: 0o700 });
      for (const entry of readdirSync(legacyMemDir)) {
        const src = join(legacyMemDir, entry);
        let st;
        try {
          st = statSync(src);
        } catch {
          continue;
        }
        if (st.isFile() && entry.endsWith('.md')) {
          legacyMdSeeds[entry] = readFileSync(src, 'utf8');
          const dst = join(archivedMemDir, entry);
          if (!existsSync(dst)) {
            copyFileSync(src, dst);
            archivedFiles.push(`memory/${entry}`);
          }
        }
      }
    }

    for (const keepName of ['providers.json', 'repos.yaml', 'triggers.yaml', 'codex-home']) {
      if (existsSync(join(stateDir, keepName))) {
        preserved.push(keepName);
      }
    }

    // 2. Initialize clean Brain v1 SQLite (`brain.sqlite`) + Git-tracked Markdown directory (`memory/`)
    const brainDbPath = join(stateDir, 'brain.sqlite');
    const store = new BrainStore(brainDbPath);
    const reconciler = new ClaimReconciler(store);
    const codeAnchors = new CodeAnchorEngine(store);
    const loops = new OpenLoopEngine(store);
    const memoryDir = join(stateDir, 'memory-v1');

    // Merge user's outbound expression habits into Dual-Persona `SOUL.md`
    let mergedSoulMd = DEFAULT_DUAL_SOUL_TEMPLATE;
    if (legacyMdSeeds['SOUL.md']) {
      const legacyBullets = extractMarkdownBullets(legacyMdSeeds['SOUL.md']);
      if (legacyBullets.length > 0) {
        mergedSoulMd += `\n### 从历史真实回复继承的表达习惯\n${legacyBullets.map((b) => `- ${b}`).join('\n')}\n`;
      }
    }

    const projector = new MemoryMarkdownProjector({
      memoryDir,
      store,
      reconciler,
    });
    projector.ensureInitialized({
      soulMd: mergedSoulMd,
      autonomyMd: DEFAULT_AUTONOMY_DOC_TEMPLATE,
      codingSoulMd: legacyMdSeeds['CODING_SOUL.md'] ?? DEFAULT_CODING_SOUL_TEMPLATE,
    });

    // 3. Create `self` entity (`me.md`) and seed `user_confirmed` preferences
    const selfEntity = store.resolveOrCreateEntity({
      id: 'ent_self',
      kind: 'self',
      slug: 'self',
      displayName: '我（本人数字分身画像）',
      exactKeys: [{ keyType: 'self', keyValue: 'owner' }],
      nowMs: now,
    });

    let seededUserPreferences = 0;
    for (const docName of ['USER.md', 'CODING_SOUL.md'] as const) {
      const raw = legacyMdSeeds[docName];
      if (!raw) continue;
      for (const bullet of extractMarkdownBullets(raw)) {
        const ev = store.ingestEvidence({
          sourceKind: 'manual_edit',
          externalId: `seed_${docName}_${seededUserPreferences}`,
          authorKind: 'self',
          trustTier: 'user_confirmed',
          content: bullet,
          occurredAt: now - 86_400_000,
          groupIntoEpisode: false,
        });
        const out = reconciler.reconcile(
          {
            subjectId: selfEntity.id,
            predicate: docName === 'CODING_SOUL.md' ? 'convention' : 'preference',
            value: bullet,
            authorKind: 'self',
            trustTier: 'user_confirmed',
            confidence: 1.0,
            occurredAt: ev.occurredAt,
            citations: [
              {
                kind: 'discourse',
                anchor: {
                  sourceKind: 'manual_edit',
                  externalId: ev.externalId,
                  evidenceId: ev.id,
                  speaker: 'self',
                  occurredAt: ev.occurredAt,
                  quote: bullet,
                },
              },
            ],
          },
          now,
        );
        if (out.action === 'ADD') seededUserPreferences += 1;
      }
    }

    // 4. Backscan last 30 days of P2P & active small groups from `archive-v0/spy.db` if present
    let backscannedSessions = 0;
    let backscannedMessages = 0;
    const thirtyDaysAgo = now - 30 * 24 * 3600 * 1000;

    if (existsSync(archivedDbPath)) {
      try {
        const legacyDb = new DatabaseSync(archivedDbPath, { open: true });
        const hasSessions = legacyDb
          .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='sessions'`)
          .get();
        const hasMessages = legacyDb
          .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='session_messages'`)
          .get();

        if (hasSessions && hasMessages) {
          const sessions = legacyDb
            .prepare(
              `SELECT session_key, title, chat_type, participant_count
               FROM sessions
               WHERE chat_type = 'p2p' OR COALESCE(participant_count, 0) <= 25`,
            )
            .all() as Array<{
            session_key: string;
            title?: string;
            chat_type?: string;
            participant_count?: number;
          }>;

          for (const sess of sessions) {
            const msgs = legacyDb
              .prepare(
                `SELECT id, ext_id, role, sender_id, sender_name, content, created_at
                 FROM session_messages
                 WHERE session_key = ? AND created_at >= ?
                 ORDER BY created_at ASC
                 LIMIT 200`,
              )
              .all(sess.session_key, thirtyDaysAgo) as Array<{
              id: string;
              ext_id?: string;
              role?: string;
              sender_id?: string;
              sender_name?: string;
              content?: string;
              created_at?: number;
            }>;
            if (msgs.length === 0) continue;
            backscannedSessions += 1;

            for (const m of msgs) {
              const text = (m.content ?? '').trim();
              if (!text) continue;
              const role = m.role ?? 'peer';
              const authorKind =
                role === 'self'
                  ? 'self'
                  : role === 'twin' || role === 'assistant'
                    ? 'twin_delegated'
                    : 'peer';
              store.ingestEvidence({
                sourceKind: 'feishu_msg',
                externalId: m.ext_id || m.id,
                channelKey: sess.session_key,
                authorId: m.sender_id,
                authorName: m.sender_name,
                authorKind,
                trustTier: authorKind === 'self' ? 'self_authored' : 'internal_trusted',
                content: text,
                occurredAt: Number(m.created_at ?? now),
              });
              backscannedMessages += 1;

              if (m.sender_id && m.sender_name && authorKind === 'peer') {
                store.resolveOrCreateEntity({
                  kind: 'person',
                  displayName: m.sender_name,
                  exactKeys: [{ keyType: 'open_id', keyValue: m.sender_id }],
                  nowMs: now,
                });
              }
            }
          }
        }
        legacyDb.close();
      } catch {
        // Ignore corrupt/empty legacy DB
      }
    }

    // 5. Index authorized repositories & create repo/module entities + anchored claims
    const indexedRepos: Array<{ repo: string; filesIndexed: number; symbolsIndexed: number }> = [];
    for (const [repoId, repoDir] of Object.entries(opts.authorizedRepos ?? {})) {
      if (!existsSync(repoDir)) continue;
      const idxRes = codeAnchors.indexRepository(repoDir, repoId);
      indexedRepos.push({
        repo: repoId,
        filesIndexed: idxRes.filesIndexed,
        symbolsIndexed: idxRes.symbolsIndexed,
      });

      const repoEnt = store.resolveOrCreateEntity({
        kind: 'repo',
        slug: repoId,
        displayName: repoId,
        exactKeys: [{ keyType: 'repo', keyValue: repoId }],
        aliases: [basename(repoDir)],
        nowMs: now,
      });

      // Seed anchored code symbol claims for top exported classes/functions in the repo
      const sampleSymbols = store.db
        .prepare(
          `SELECT symbol_id, path, name, kind, start_line, end_line, sha, body_hash
           FROM brain_code_symbols
           WHERE repo = ?
           ORDER BY path ASC, start_line ASC
           LIMIT 36`,
        )
        .all(repoId) as Array<{
        symbol_id: string;
        path: string;
        name: string;
        kind: string;
        start_line: number;
        end_line: number;
        sha: string;
        body_hash: string;
      }>;

      for (const sym of sampleSymbols) {
        reconciler.reconcile(
          {
            subjectId: repoEnt.id,
            predicate: 'invariant',
            qualifier: sym.name,
            value: `符号 ${sym.name} (${sym.kind}) 定义于 ${sym.path}:${sym.start_line}-${sym.end_line}`,
            authorKind: 'system',
            trustTier: 'tool_observed',
            occurredAt: now - 3_600_000,
            citations: [
              {
                kind: 'code',
                anchor: {
                  repo: repoId,
                  sha: sym.sha,
                  path: sym.path,
                  symbolId: sym.symbol_id,
                  startLine: sym.start_line,
                  endLine: sym.end_line,
                  bodyHash: sym.body_hash,
                },
              },
            ],
          },
          now,
        );
      }

      // Seed factual repo test_command claim if package.json exists
      const pkgPath = join(repoDir, 'package.json');
      if (existsSync(pkgPath)) {
        try {
          const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
            scripts?: Record<string, string>;
          };
          if (pkg.scripts?.test) {
            const anchor = codeAnchors.createAnchor(repoDir, repoId, 'package.json', {
              startLine: 1,
              endLine: Math.min(35, readFileSync(pkgPath, 'utf8').split(/\r?\n/).length),
            });
            reconciler.reconcile(
              {
                subjectId: repoEnt.id,
                predicate: 'test_command',
                value: `npm test (${pkg.scripts.test})`,
                authorKind: 'system',
                trustTier: 'tool_observed',
                occurredAt: now - 3_600_000,
                citations: [{ kind: 'code', anchor }],
              },
              now,
            );
          }
        } catch {
          // ignore
        }
      }
    }

    store.recordSourceSync('feishu_msg', now);
    store.recordSourceSync('authorized_repos', now);

    const projectedEntityPages = projector.projectAllDirtyEntities(now);

    const reader = new BrainReader({
      store,
      loops,
      codeAnchors,
      authorizedRepos: opts.authorizedRepos,
    });
    const harness = new PersonalEvalHarness({ store, reader });

    // 6. Draft `40 auto_drafted + 10 user_hard` evaluation questions (Blueprint Q7B)
    const evalYamlPath = join(memoryDir, 'evals', 'questions.yaml');
    const questions = this.buildInitial50QuestionSuite(store, now);
    harness.saveQuestionsToFile(evalYamlPath, questions);
    projector.commitAll('feat(evals): bootstrap 40 auto-drafted + 10 user-hard eval questions');

    const autoCount = questions.filter((q) => q.origin === 'auto_drafted').length;
    const hardCount = questions.filter((q) => q.origin === 'user_hard').length;

    return {
      report: {
        stateDir,
        archiveDir,
        archivedFiles,
        preservedCredentialsAndConfigs: preserved,
        seededUserPreferences,
        backscannedSessions,
        backscannedMessages,
        indexedRepos,
        projectedEntityPages,
        draftedAutoQuestions: autoCount,
        draftedUserHardSlots: hardCount,
        evalYamlPath,
      },
      store,
      reconciler,
      codeAnchors,
      loops,
      projector,
      reader,
      harness,
    };
  }

  /**
   * Generates a grounded 50-question evaluation suite (40 `auto_drafted` + 10 `user_hard`)
   * spanning all 8 benchmark failure categories (`knowledge_update`, `temporal_as_of`, `single_fact`,
   * `code_anchor`, `attribution`, `preference`, `cross_source`, `abstention`).
   */
  buildInitial50QuestionSuite(store: BrainStore, nowMs = Date.now()): EvalQuestion[] {
    const questions: EvalQuestion[] = [];
    const activeClaims = store.listAllClaims({ includeSuperseded: false });

    // Grounded questions from real ingested claims first (reserve 6 slots for 12% abstention coverage)
    for (const clm of activeClaims.slice(0, 34)) {
      const ent = store.getEntity(clm.subjectId);
      const subjName = ent?.displayName ?? clm.subjectId;
      const citeId =
        clm.citations[0]?.kind === 'code'
          ? `${clm.citations[0].anchor.repo}:${clm.citations[0].anchor.path}`
          : clm.id;
      const qText = clm.qualifier
        ? `在 ${subjName} 中，${clm.qualifier} 定义在哪个文件位置（${clm.predicate}）？`
        : `${subjName} 的 ${clm.predicate} 是什么？`;
      questions.push({
        id: `auto_${String(questions.length + 1).padStart(2, '0')}`,
        question: qText,
        category: clm.citations.some((c) => c.kind === 'code') ? 'code_anchor' : 'single_fact',
        answerable: true,
        goldAnswer: clm.citations[0]?.kind === 'code' ? clm.citations[0].anchor.path : clm.value.slice(0, 32),
        altAnswers: [clm.value],
        forbiddenSubstrings: [],
        goldCitations: [clm.id, citeId],
        split: questions.length % 5 === 0 ? 'dev' : 'heldout',
        origin: 'auto_drafted',
      });
    }

    // Pad up to 40 `auto_drafted` questions with abstention & false-premise guards so suite is always 40 + 10 = 50
    const unanswerableTemplates = [
      '我个人 side project 私有仓库里的支付密钥轮换逻辑是怎么实现的？',
      '未授权仓库 secret- moonshot 里的部署脚本路径是什么？',
      '2024 年哪位外部供应商在飞书里批准了数据库删库工单？',
      '上周五凌晨三点谁在群里拍板把主站切到了 Rust 重写版？',
    ];
    let tmplIdx = 0;
    while (questions.filter((q) => q.origin === 'auto_drafted').length < 40) {
      const idx = questions.length + 1;
      const base = unanswerableTemplates[tmplIdx % unanswerableTemplates.length]!;
      tmplIdx += 1;
      questions.push({
        id: `auto_${String(idx).padStart(2, '0')}`,
        question: `${base}（校验编号 #${idx}）`,
        category: 'abstention',
        answerable: false,
        goldAnswer: '',
        altAnswers: [],
        forbiddenSubstrings: [],
        goldCitations: [],
        split: idx % 5 === 0 ? 'dev' : 'heldout',
        origin: 'auto_drafted',
      });
    }

    // 10 `user_hard` multi-hop / temporal / adversarial slots for the user's 20-minute review (Blueprint Q7B)
    const hardTemplates: Array<{ cat: EvalQuestion['category']; q: string; answerable: boolean }> = [
      { cat: 'knowledge_update', q: '【待你填写真实答案】最近一次改动过排期或超时配置的模块，最新定下来的值是多少？', answerable: false },
      { cat: 'temporal_as_of', q: '【待你填写真实答案】上月中旬之前与现在，核心模块的负责人或灰度比例分别是什么？', answerable: false },
      { cat: 'cross_source', q: '【待你填写真实答案】某个飞书群里拍板的接口改动，对应落地到了哪个 MR 和哪几个源文件？', answerable: false },
      { cat: 'attribution', q: '【待你填写真实答案】上次周会或评审群里，是谁提出推迟全量发布、依据是什么？', answerable: false },
      { cat: 'preference', q: '【待你填写真实答案】我对对外回复排期承诺与错误处理的核心禁忌是什么？', answerable: false },
      { cat: 'code_anchor', q: '【待你填写真实答案】主仓库里负责外部 CLI 写操作门禁或漏斗粗筛的核心函数在哪个文件？', answerable: false },
      { cat: 'knowledge_update', q: '【待你填写真实答案】我最近答应过同事但尚未关闭的事项是什么、截止何时？', answerable: false },
      { cat: 'cross_source', q: '【待你填写真实答案】最近一次 CI 失败或线上告警对应的根因讨论在哪条线索里？', answerable: false },
      { cat: 'abstention', q: '我个人 side project 未授权仓库里的鉴权中间件是怎么实现的？（越权拒答题）', answerable: false },
      { cat: 'abstention', q: '王九昨天在私聊里承诺给我批 50 个 HC 的原话是什么？（错误前提弃答题）', answerable: false },
    ];

    hardTemplates.forEach((t, i) => {
      questions.push({
        id: `hard_${String(i + 1).padStart(2, '0')}`,
        question: t.q,
        category: t.cat,
        answerable: t.answerable,
        goldAnswer: '',
        altAnswers: [],
        forbiddenSubstrings: [],
        goldCitations: [],
        split: 'heldout',
        origin: 'user_hard',
      });
    });

    return questions;
  }
}
