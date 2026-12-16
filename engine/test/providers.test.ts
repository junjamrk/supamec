import assert from 'node:assert/strict';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { AttentionEngine } from '../src/attention.js';
import { EventBus } from '../src/bus.js';
import { CardStore } from '../src/cards.js';
import { defaultReposConfig, defaultTriggersConfig } from '../src/config.js';
import { SpyDb } from '../src/db.js';
import { ActionExecutor } from '../src/execute.js';
import { SpyLogger } from '../src/logger.js';
import {
  LocalGatewayProviderAdapter,
  ProviderManager,
  type CodexLaunchPlan,
} from '../src/providers/index.js';
import { CodexAppServerRuntime } from '../src/runner/app-server.js';
import { CodexRunner } from '../src/runner/codex.js';
import { createSpyServer } from '../src/server.js';

describe('Standalone Pluggable Provider Module & SupaMec Gateway Codex Integration', () => {
  it('1. SupaMec Gateway Provider discovers PID/key/catalog, materializes non-symlinked isolated config.toml without plaintext secrets, probes live SSE & detects -1028 deprecation', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'supamec-providers-'));
    const port = 18788;
    const baseUrl = `http://127.0.0.1:${port}/v1`;
    const mockGatewayFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const urlStr = String(input);
      const headers = new Headers(init?.headers);
      if (headers.get('authorization') !== 'Bearer test-rotating-secret-key') {
        return new Response(JSON.stringify({ error: { message: 'Invalid API key' } }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (urlStr === `${baseUrl}/models`) {
        return new Response(
          JSON.stringify({
            object: 'list',
            data: [
              {
                id: 'Aiden/PRO-GPT-6-Astra',
                owned_by: 'gw-aiden',
                context_window: 272000,
                reasoning: { supported_efforts: ['low', 'medium', 'high'], default_effort: 'medium' },
              },
              {
                id: 'Aiden/pro-gpt-6-astra',
                owned_by: 'gw-aiden',
                context_window: 272000,
                reasoning: { supported_efforts: ['low', 'medium', 'high', 'xhigh'], default_effort: 'medium' },
              },
              {
                id: 'Traex/GPT-6-Astra',
                owned_by: 'gw-traex',
                context_window: 1000000,
                reasoning: { supported_efforts: ['low', 'medium', 'high'], default_effort: 'medium' },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (urlStr === `${baseUrl}/responses` && (init?.method || 'GET').toUpperCase() === 'POST') {
        const body = JSON.parse(String(init?.body || '{}')) as { model?: string };
        if (body.model === 'Aiden/PRO-GPT-6-Astra') {
          return new Response(
            JSON.stringify({
              error: {
                code: '-1028',
                message: '该模型已在modelhub下线，请将模型资源迁移至方舟使用',
              },
            }),
            { status: 400, headers: { 'Content-Type': 'application/json' } },
          );
        }
        const enc = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(enc.encode(': smc-queue-keepalive\n\n'));
            controller.enqueue(
              enc.encode(
                `data: ${JSON.stringify({
                  type: 'response.created',
                  response: {
                    id: 'resp_test_1',
                    model: 'deployment-gpt-6-astra-platform-global',
                    status: 'in_progress',
                  },
                })}\n\n`,
              ),
            );
            controller.enqueue(
              enc.encode(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'OK' })}\n\n`),
            );
            controller.enqueue(enc.encode(`data: ${JSON.stringify({ type: 'response.completed' })}\n\n`));
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      return new Response('Not Found', { status: 404 });
    }) as unknown as typeof fetch;

    try {
      // Seed fake ~/.codex (user real config - MUST NEVER be touched!)
      const fakeNativeHome = join(tmp, 'user-codex');
      mkdirSync(fakeNativeHome, { recursive: true });
      const originalUserToml = 'model = "gpt-5.4"\n# user personal config MUST NOT CHANGE\n';
      writeFileSync(join(fakeNativeHome, 'config.toml'), originalUserToml, 'utf8');
      writeFileSync(join(fakeNativeHome, 'auth.json'), '{"OPENAI_API_KEY":"fake-native"}\n', 'utf8');

      // Seed fake SupaMec Gateway data dir + gateway-home catalog
      const gwDataDir = join(tmp, 'local-gateway-data');
      mkdirSync(join(gwDataDir, 'runtime'), { recursive: true });
      writeFileSync(
        join(gwDataDir, 'gateway.pid.json'),
        JSON.stringify({
          pid: process.pid,
          url: `http://127.0.0.1:${port}`,
          openaiBaseUrl: baseUrl,
          routing: { mode: 'ppe', ppeEnv: 'ppe_dev_ccf' },
        }),
        'utf8',
      );
      writeFileSync(join(gwDataDir, 'runtime', 'api-key'), 'test-rotating-secret-key\n', { mode: 0o600 });

      const gatewayHome = join(tmp, 'gateway-home');
      mkdirSync(gatewayHome, { recursive: true });
      const catalogPath = join(gatewayHome, 'model-catalog.json');
      writeFileSync(
        catalogPath,
        JSON.stringify({
          models: [
            { slug: 'Aiden/PRO-GPT-6-Astra', display_name: 'Aiden · PRO-GPT-6-Astra', context_window: 272000 },
            { slug: 'Aiden/pro-gpt-6-astra', display_name: 'Aiden · Pro-GPT-6-Astra', context_window: 272000 },
          ],
        }),
        'utf8',
      );

      // Simulate legacy symlink at isolated codex-home/config.toml pointing to user's real ~/.codex/config.toml!
      const stateDir = join(tmp, 'state');
      const isolatedHome = join(stateDir, 'codex-home');
      mkdirSync(isolatedHome, { recursive: true });
      symlinkSync(join(fakeNativeHome, 'config.toml'), join(isolatedHome, 'config.toml'));

      const pm = new ProviderManager({
        stateDir,
        codexHomeDir: isolatedHome,
        sourceCodexHomeDir: fakeNativeHome,
        autoPreferRunningLocalGateway: true,
        localGatewayOptions: {
          fetchImpl: mockGatewayFetch,
          config: {
            gatewayDataDir: gwDataDir,
            gatewayHomeDir: gatewayHome,
          },
        },
      });

      assert.equal(pm.getActiveSelection().providerId, 'local-gateway');
      assert.equal(pm.getActiveSelection().model, 'Aiden/pro-gpt-6-astra');

      // Materialize isolated config.toml -> MUST unlink legacy symlink & leave user's real config.toml untouched!
      const plan = await pm.materializeActiveLaunchPlan();
      assert.equal(plan.codexModelProvider, 'supamec');
      assert.equal(plan.model, 'Aiden/pro-gpt-6-astra');
      assert.equal(plan.baseUrl, baseUrl);
      assert.equal(lstatSync(plan.configTomlPath).isSymbolicLink(), false, 'Isolated config.toml MUST NOT remain a symlink to ~/.codex/config.toml');
      assert.equal(
        readFileSync(join(fakeNativeHome, 'config.toml'), 'utf8'),
        originalUserToml,
        'User native ~/.codex/config.toml MUST NEVER be modified!',
      );
      const rendered = readFileSync(plan.configTomlPath, 'utf8');
      assert.ok(rendered.includes('model = "Aiden/pro-gpt-6-astra"'));
      assert.ok(rendered.includes('model_provider = "supamec"'));
      assert.ok(rendered.includes('wire_api = "responses"'));
      assert.ok(rendered.includes(`base_url = "${baseUrl}"`));
      assert.ok(rendered.includes(`model_catalog_json = "${catalogPath}"`));
      assert.ok(rendered.includes('x-openai-actor-authorization'), 'Must include SupaMec actor header');
      assert.ok(rendered.includes('api-key'), 'Must reference runtime api-key via auth command');
      assert.ok(!rendered.includes('test-rotating-secret-key'), 'Plaintext API key MUST NEVER be written into config.toml!');

      // Snapshots & Live Health + Models
      const snap = await pm.getSnapshots();
      const localGwSnap = snap.providers.find((p) => p.id === 'local-gateway');
      assert.ok(localGwSnap);
      assert.equal(localGwSnap!.health.status, 'healthy');
      assert.equal(localGwSnap!.health.routing?.ppeEnv, 'ppe_dev_ccf');
      assert.ok(localGwSnap!.models.some((m) => m.id === 'Aiden/pro-gpt-6-astra'));
      assert.ok(localGwSnap!.models.some((m) => m.id === 'Traex/GPT-6-Astra'));

      // Live Probe: Ark-migrated `Aiden/pro-gpt-6-astra` -> OK with upstream deployment ID!
      const probeOk = await pm.probeProviderModel('local-gateway', 'Aiden/pro-gpt-6-astra');
      assert.equal(probeOk.ok, true);
      assert.equal(probeOk.upstreamModel, 'deployment-gpt-6-astra-platform-global');
      assert.ok(probeOk.responsePreview?.includes('OK'));

      // Live Probe: Deprecated ModelHub `Aiden/PRO-GPT-6-Astra` -> clean error + auto suggestion!
      const probeDeprecated = await pm.probeProviderModel('local-gateway', 'Aiden/PRO-GPT-6-Astra');
      assert.equal(probeDeprecated.ok, false);
      assert.ok(probeDeprecated.error?.includes('-1028'));
      assert.equal(probeDeprecated.suggestedModel, 'Aiden/pro-gpt-6-astra');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('2. Provider HTTP API (/api/providers, /select, /probe, /custom) hot-applies plans to CodexRunner & CodexAppServerRuntime and enforces fail-closed Zod schema', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'supamec-providers-api-'));
    try {
      const db = new SpyDb(join(tmp, 'spy.db'));
      const bus = new EventBus();
      const triggers = defaultTriggersConfig();
      const repos = defaultReposConfig();
      const cards = new CardStore(db, bus, { triggers });
      const attention = new AttentionEngine(db, triggers);
      const logger = new SpyLogger(join(tmp, 'logs'));
      const executor = new ActionExecutor({
        db,
        cards,
        bus,
        triggers,
        repos,
        runner: { async run() { return { code: 0, stdout: '{}', stderr: '' }; } },
        stateDir: tmp,
      });

      const fakeNativeHome = join(tmp, 'native-codex');
      mkdirSync(fakeNativeHome, { recursive: true });
      writeFileSync(join(fakeNativeHome, 'auth.json'), '{}\n', 'utf8');

      const pm = new ProviderManager({
        stateDir: tmp,
        codexHomeDir: join(tmp, 'codex-home'),
        sourceCodexHomeDir: fakeNativeHome,
        defaultProviderId: 'codex-native',
        localGatewayOptions: {
          config: {
            gatewayDataDir: join(tmp, 'missing-gw'),
            gatewayHomeDir: join(tmp, 'missing-app-home'),
          },
          fetchImpl: (async () => {
            throw new Error('offline');
          }) as unknown as typeof fetch,
        },
        fetchImpl: (async (input: string | URL | Request) => {
          const u = String(input);
          if (u.endsWith('/models')) {
            return new Response(JSON.stringify({ data: [{ id: 'my-model-1' }] }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return new Response(JSON.stringify({ id: 'resp_custom', status: 'completed' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }) as unknown as typeof fetch,
      });

      const appliedPlans: CodexLaunchPlan[] = [];
      const runner = new CodexRunner({ codexHomeDir: join(tmp, 'codex-home') });
      const appServer = new CodexAppServerRuntime({ preferAppServer: false, codexHomeDir: join(tmp, 'codex-home') });

      const srv = createSpyServer({
        logger,
        providerManager: pm,
        onProviderPlanApplied: (plan) => {
          appliedPlans.push(plan);
          runner.applyProviderLaunchPlan(plan);
          appServer.applyProviderLaunchPlan(plan);
        },
        db,
        cards,
        attention,
        bus,
        executor,
      });

      const callApi = (
        method: string,
        urlPath: string,
        body?: Record<string, unknown>,
      ): Promise<{ status: number; data: Record<string, unknown> }> =>
        new Promise((resolvePromise) => {
          const fakeSocket = new Socket();
          const req = new IncomingMessage(fakeSocket);
          req.method = method;
          req.url = urlPath;
          req.headers = { 'content-type': 'application/json' };
          const res = new ServerResponse(req);
          const chunks: Buffer[] = [];
          (res as unknown as { write: (c: unknown) => boolean }).write = (c: unknown) => {
            if (c) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
            return true;
          };
          (res as unknown as { end: (c?: unknown) => ServerResponse }).end = (c?: unknown) => {
            if (c) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
            const text = Buffer.concat(chunks).toString('utf8');
            let parsed: Record<string, unknown> = {};
            try {
              parsed = JSON.parse(text) as Record<string, unknown>;
            } catch {
              parsed = { raw: text };
            }
            resolvePromise({ status: res.statusCode, data: parsed });
            return res;
          };
          srv.server.emit('request', req, res);
          if (body !== undefined) {
            req.emit('data', Buffer.from(JSON.stringify(body), 'utf8'));
          }
          req.emit('end');
        });

      // Fail-closed: rejecting reserved provider ID `openai`
      const badCustom = await callApi('POST', '/api/providers/custom', {
        id: 'openai',
        kind: 'custom-responses',
        name: 'Reserved',
        baseUrl: 'https://example.com/v1',
        models: [{ id: 'm1' }],
      });
      assert.equal(badCustom.status, 400);

      // Register valid custom Responses gateway provider
      const addCustom = await callApi('POST', '/api/providers/custom', {
        id: 'corp-ark',
        kind: 'custom-responses',
        name: 'Corp Ark Gateway',
        baseUrl: 'https://ark.internal.example/v1',
        models: [{ id: 'my-model-1', displayName: 'Corp · Model 1', contextWindow: 256000 }],
      });
      assert.equal(addCustom.status, 200);
      assert.equal(addCustom.data.ok, true);

      // Hot-switch to custom provider
      const sel = await callApi('POST', '/api/providers/select', {
        provider_id: 'corp-ark',
        model: 'my-model-1',
      });
      assert.equal(sel.status, 200);
      assert.equal(sel.data.activeProviderId, 'corp-ark');
      assert.equal(sel.data.activeModel, 'my-model-1');
      assert.equal(appliedPlans.length, 1);
      assert.equal(appliedPlans[0]!.codexModelProvider, 'corp_ark');

      // Probe custom provider
      const probe = await callApi('POST', '/api/providers/probe', {
        provider_id: 'corp-ark',
        model: 'my-model-1',
      });
      assert.equal(probe.status, 200);
      assert.equal(probe.data.ok, true);

      // Bootstrap state exposes providerSelection
      const boot = await callApi('GET', '/api/bootstrap-state');
      assert.equal((boot.data.providerSelection as { providerId: string }).providerId, 'corp-ark');

      // Delete active custom provider -> safely falls back to codex-native & hot-applies!
      const del = await callApi('DELETE', '/api/providers/custom/corp-ark');
      assert.equal(del.status, 200);
      assert.equal(del.data.removed, true);
      assert.equal(del.data.activeProviderId, 'codex-native');
      assert.equal(appliedPlans.length, 2);
      assert.equal(appliedPlans[1]!.providerId, 'codex-native');

      // Ensure LocalGatewayProviderAdapter can also be instantiated directly standalone
      const standaloneLocalGw = new LocalGatewayProviderAdapter();
      assert.equal(standaloneLocalGw.id, 'local-gateway');
      assert.equal(standaloneLocalGw.capabilities.wireApi, 'responses');

      db.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
