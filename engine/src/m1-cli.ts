import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { StateDirMigrator } from './brain/migrator.js';
import { getDefaultStateDir } from './config.js';
import { LanguageModelHub, RoleRouter } from './providers/index.js';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const targetStateDir = dryRun
    ? mkdtempSync(join(tmpdir(), 'supamec-m1-verify-'))
    : getDefaultStateDir();

  try {
    console.log(`\n=== SupaMec M1 Foundation Verification (${dryRun ? 'sandboxed dry-run' : targetStateDir}) ===`);

    // 1. Probe Three-Layer Provider Plane & RoleRouter
    const hub = new LanguageModelHub();
    const router = new RoleRouter({ hub });
    const gwHealth = await hub.getLocalGatewayAdapter().checkHealth();
    const fastChain = await router.resolveRouteChain('fast');
    const deepChain = await router.resolveRouteChain('deep');

    console.log(`[Providers] Registered SDK drivers: ${hub.listRegisteredProviderIds().join(', ')}`);
    console.log(`[Providers] SupaMec Gateway status: ${gwHealth.status} (${gwHealth.detail})`);
    console.log(`[RoleRouter] L1 fast route: ${fastChain.map((t) => `${t.providerId}:${t.model}`).join(' -> ')}`);
    console.log(`[RoleRouter] L2 deep route: ${deepChain.map((t) => `${t.providerId}:${t.model}`).join(' -> ')}`);

    // 2. Run Migrator & 30-day / Repo Bootstrap
    const migrator = new StateDirMigrator();
    const { report, store, harness } = migrator.migrateAndBootstrap({
      stateDir: targetStateDir,
      authorizedRepos: {
        'supamec': resolve(process.cwd()),
      },
    });

    console.log(`[Brain] Indexed repos: ${report.indexedRepos.map((r) => `${r.repo} (${r.filesIndexed} files, ${r.symbolsIndexed} symbols)`).join(', ')}`);
    console.log(`[Brain] Entity pages projected: ${report.projectedEntityPages}`);
    console.log(`[Eval] Suite generated: ${report.draftedAutoQuestions} auto_drafted + ${report.draftedUserHardSlots} user_hard -> ${report.evalYamlPath}`);

    const questions = harness.loadQuestionsFromFile(report.evalYamlPath);
    const bench = await harness.runComparativeBenchmark(questions);
    console.log(
      `[Eval Benchmark] no_memory=${(bench.noMemory.citedAccuracy * 100).toFixed(1)}% | raw_grep=${(
        bench.rawGrep.citedAccuracy * 100
      ).toFixed(1)}% | brain_v1=${(bench.brainV1.citedAccuracy * 100).toFixed(1)}% (90% gate=${bench.meets90PercentGate})`,
    );

    store.close();
  } finally {
    if (dryRun) {
      rmSync(targetStateDir, { recursive: true, force: true });
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
