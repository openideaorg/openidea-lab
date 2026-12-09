/**
 * Audit lane D: Agent console (/agent) and /api/lab/agent.
 * No network: every provider call is mocked (vi.doMock / stubbed fetch). Spend is $0.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LabRun } from '@/lib/agent/types';

const savedEnv = { ...process.env };
const PROVIDER_ENV = [
  'META_API_KEY',
  'OPENIDEA_API_KEY',
  'BASETEN_API_KEY',
  'BASETEN_INFERENCE_API_KEY',
  'BASETEN_INFERENCE_FALLBACK',
  'BASETEN_SAM3_MODEL_ID',
  'LAB_PASSCODE',
  'LAB_AGENT_MAX_TURNS',
  'META_CREDIT_USD',
  'LAB_PLAN',
  'UPSTASH_REDIS_REST_URL',
  'UPSTASH_REDIS_REST_TOKEN',
  'KV_REST_API_URL',
  'KV_REST_API_TOKEN',
];

beforeEach(() => {
  for (const k of PROVIDER_ENV) delete process.env[k];
  const g = globalThis as Record<string, unknown>;
  delete g.__labRuns;
  delete g.__labRunMeter;
  vi.resetModules();
  // Any unmocked network call is a test failure, never a real request.
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: unknown) => {
      throw new Error(`unexpected network call to ${String(url)}`);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.doUnmock('next/server');
  vi.doUnmock('@/lib/muse-agent');
  vi.doUnmock('@/lib/baseten-sam3');
  vi.doUnmock('@/lib/budget');
  for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
  Object.assign(process.env, savedEnv);
  vi.resetModules();
});

function photoRun(over: Partial<LabRun> = {}): LabRun {
  return {
    id: 'auditphoto1',
    kind: 'photo',
    input: 'bench power supply',
    planTier: 'free',
    resources: [],
    files: [],
    citations: [],
    usage: [],
    status: 'running',
    turn: 1,
    messages: [],
    console: [],
    fixCount: 0,
    submitRefusals: 0,
    createdAt: 1,
    updatedAt: 1,
    photoImage: 'data:image/png;base64,AAAA',
    ...over,
  };
}

/** `after()` throws outside a Next request scope; capture the background job instead. */
function mockAfter(): (() => unknown)[] {
  const jobs: (() => unknown)[] = [];
  vi.doMock('next/server', async (orig) => ({
    ...(await orig<typeof import('next/server')>()),
    after: (fn: () => unknown) => {
      jobs.push(fn);
    },
  }));
  return jobs;
}

function post(body: unknown) {
  return new Request('http://localhost/api/lab/agent', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-forwarded-for': `10.0.0.${Math.floor(Math.random() * 200)}` },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

describe('D1 run start answers at once, then polling', () => {
  it('start returns pending:true without waiting for the turn; GET polls the saved run', async () => {
    process.env.META_API_KEY = 'test-meta-key';
    const jobs = mockAfter();
    // A Muse turn that never resolves: the old code would hang the request here.
    const chooseTool = vi.fn(() => new Promise(() => undefined));
    vi.doMock('@/lib/muse-agent', async (orig) => ({ ...(await orig<object>()), chooseTool }));
    const route = await import('@/app/api/lab/agent/route');

    const t0 = Date.now();
    const res = await route.POST(post({ action: 'start', kind: 'idea', input: 'a soil moisture logger' }));
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.pending).toBe(true);
    expect(body.value.run.status).toBe('running');
    expect(body.meter).toMatchObject({ ok: true, used: 1 });
    expect(jobs).toHaveLength(1);
    expect(chooseTool).not.toHaveBeenCalled();

    void jobs[0](); // background turn starts after the response
    const poll = await route.GET(new Request(`http://localhost/api/lab/agent?runId=${body.value.run.id}`));
    expect(poll.status).toBe(200);
    const polled = await poll.json();
    expect(polled.value.id).toBe(body.value.run.id);
    expect(polled.value.status).toBe('running');
  });

  it('a throw in the background run lands as status failed for the poller', async () => {
    process.env.META_API_KEY = 'test-meta-key';
    const jobs = mockAfter();
    vi.doMock('@/lib/muse-agent', async (orig) => ({
      ...(await orig<object>()),
      chooseTool: async () => {
        throw new Error('upstream exploded');
      },
    }));
    const route = await import('@/app/api/lab/agent/route');
    const res = await route.POST(post({ action: 'start', kind: 'idea', input: 'a soil moisture logger' }));
    const { value } = await res.json();
    await jobs[0]();
    const polled = await (await route.GET(new Request(`http://localhost/api/lab/agent?runId=${value.run.id}`))).json();
    expect(polled.value.status).toBe('failed');
    expect(polled.value.stopReason).toMatch(/upstream exploded/);
  });
});

describe('D route answers without keys', () => {
  it('start / resume without META_API_KEY answer 424 naming the key; no stack', async () => {
    const route = await import('@/app/api/lab/agent/route');
    for (const b of [
      { action: 'start', kind: 'idea', input: 'a soil moisture logger' },
      { action: 'resume', runId: 'nope1', planApproved: true },
    ]) {
      const res = await route.POST(post(b));
      expect(res.status).toBe(424);
      const body = await res.json();
      expect(body).toMatchObject({ ok: false, missing: 'META_API_KEY' });
      expect(JSON.stringify(body)).not.toMatch(/\bat \S+ \(|node_modules/);
    }
  });

  it('bad bodies answer 400, unknown runs 404', async () => {
    const route = await import('@/app/api/lab/agent/route');
    expect((await route.POST(post('not json'))).status).toBe(400);
    expect((await route.POST(post({ action: 'start', kind: 'idea', input: 'hi' }))).status).toBe(400);
    expect((await route.POST(post({ action: 'start', kind: 'photo', input: 'bench rig', image: 'http://x/y.png' }))).status).toBe(400);
    expect((await route.POST(post({ action: 'get', runId: 'nope1' }))).status).toBe(404);
    expect((await route.GET(new Request('http://localhost/api/lab/agent?runId=nope1'))).status).toBe(404);
    expect((await route.GET(new Request('http://localhost/api/lab/agent'))).status).toBe(404);
  });

  it('with LAB_PASSCODE set, the API answers 401 without the cookie', async () => {
    process.env.LAB_PASSCODE = 'audit-only-passcode';
    const route = await import('@/app/api/lab/agent/route');
    const res = await route.GET(new Request('http://localhost/api/lab/agent?runId=abcd'));
    expect(res.status).toBe(401);
    expect((await res.json()).passcode).toBe(true);
  });

  // BUG (documented): the page enables "Start Muse agent" for a photo run once a photo is attached,
  // even with an empty description (app/agent/page.tsx: disabled={busy || (kind==='photo' ? !photo : ...)}),
  // but the route requires input.min(5), so the user gets a bare "Bad request".
  it.skip('photo run with a photo but blank description should be accepted (or the page should require text)', async () => {
    process.env.META_API_KEY = 'test-meta-key';
    mockAfter();
    const route = await import('@/app/api/lab/agent/route');
    const res = await route.POST(post({ action: 'start', kind: 'photo', input: '', image: 'data:image/png;base64,AAAA' }));
    expect(res.status).not.toBe(400);
  });

  // BUG (documented): takeLabRunSlot() consumes a monthly run before overBudget() is checked,
  // so a start refused with 429 (budget) still uses up one of Free's 2 runs.
  it.skip('a start refused by the budget stop should not consume a monthly run slot', async () => {
    process.env.META_API_KEY = 'test-meta-key';
    mockAfter();
    vi.doMock('@/lib/budget', async (orig) => ({ ...(await orig<object>()), overBudget: async () => 'credit nearly used up' }));
    const route = await import('@/app/api/lab/agent/route');
    expect((await route.POST(post({ action: 'start', kind: 'idea', input: 'a soil moisture logger', planTier: 'free' }))).status).toBe(429);
    const { labRunUsage } = await import('@/lib/agent/meter');
    expect((await labRunUsage('free')).used).toBe(0);
  });

  it('documents current behaviour: budget-refused start still counts a run', async () => {
    process.env.META_API_KEY = 'test-meta-key';
    mockAfter();
    vi.doMock('@/lib/budget', async (orig) => ({ ...(await orig<object>()), overBudget: async () => 'credit nearly used up' }));
    const route = await import('@/app/api/lab/agent/route');
    expect((await route.POST(post({ action: 'start', kind: 'idea', input: 'a soil moisture logger', planTier: 'free' }))).status).toBe(429);
    const { labRunUsage } = await import('@/lib/agent/meter');
    expect((await labRunUsage('free')).used).toBe(1);
  });
});

describe('D2/D3 tool registry', () => {
  const REQUIRED = [
    'search_open',
    'expand_graph',
    'set_plan',
    'draft_code',
    'run_sandbox',
    'fix_code',
    'judge_paper',
    'cite_sources',
    'submit_prototype',
    'request_human',
    'finish',
    'segment_photo',
  ];

  it('registers every lane-D tool with a description, and the controller prompt lists them', async () => {
    const { TOOL_NAMES, definitions } = await import('@/lib/agent/tools/index');
    const defs = definitions();
    for (const name of REQUIRED) {
      expect(TOOL_NAMES).toContain(name);
      expect(defs.find((d) => d.name === name)?.description.length).toBeGreaterThan(5);
    }
    expect(defs.map((d) => d.name).sort()).toEqual([...TOOL_NAMES].sort());
    expect(defs.find((d) => d.name === 'segment_photo')?.description).toMatch(/Photo runs only/);
  });

  it('unknown tool names return an observation listing valid tools (no throw)', async () => {
    const { runTool } = await import('@/lib/agent/tools/index');
    const out = await runTool(photoRun({ kind: 'idea' }), { name: 'rm_rf', args: {} });
    expect(out.observation).toMatch(/Unknown tool rm_rf/);
  });

  it('segment_photo on a run with no photo pauses for a photo upload', async () => {
    const { runTool } = await import('@/lib/agent/tools/index');
    const run = photoRun({ kind: 'idea', photoImage: undefined });
    const out = await runTool(run, { name: 'segment_photo', args: {} });
    expect(out.needsHuman).toBe(true);
    expect(run.stopReason).toBe('photo_upload');
  });

  it('segment_photo without Baseten keys degrades to a named missing key', async () => {
    const { runTool } = await import('@/lib/agent/tools/index');
    const out = await runTool(photoRun(), { name: 'segment_photo', args: {} });
    const obs = JSON.parse(out.observation);
    expect(obs.ok).toBe(false);
    expect(JSON.stringify(obs)).toMatch(/BASETEN/);
  });

  it('segment_photo on a cold GPU reports warming (ok:true), not an error, and keeps the run running', async () => {
    vi.doMock('@/lib/baseten-sam3', () => ({ segment: async () => ({ ok: true, value: { warming: true } }) }));
    const { runTool } = await import('@/lib/agent/tools/index');
    const run = photoRun();
    const out = await runTool(run, { name: 'segment_photo', args: {} });
    const obs = JSON.parse(out.observation);
    expect(obs).toMatchObject({ ok: true, warming: true });
    expect(obs.retry).toMatch(/30–90s/);
    expect(run.status).toBe('running');
    expect(out.needsHuman).toBeFalsy();
  });
});

describe('D LAB_AGENT_MAX_TURNS stop', () => {
  it('stops at LAB_AGENT_MAX_TURNS with status paused / turn_limit', async () => {
    process.env.LAB_AGENT_MAX_TURNS = '3';
    const chooseTool = vi.fn(async () => ({ ok: true, value: { name: 'expand_graph', args: {} } }));
    vi.doMock('@/lib/muse-agent', async (orig) => ({ ...(await orig<object>()), chooseTool }));
    const { createRun, runAgent } = await import('@/lib/agent/loop');
    const run = createRun({ kind: 'idea', input: 'a soil moisture logger', planTier: 'free' });
    const { run: out } = await runAgent(run);
    expect(chooseTool).toHaveBeenCalledTimes(3);
    expect(out.turn).toBe(3);
    expect(out.status).toBe('paused');
    expect(out.stopReason).toBe('turn_limit');
    expect(out.console.at(-1)?.text).toBe('Turn limit reached.');
    // plan / act / observe rows are recorded per turn for the live console
    expect(new Set(out.console.map((r) => r.phase))).toEqual(new Set(['plan', 'act', 'observe']));
  });

  it('defaults to 15 turns when LAB_AGENT_MAX_TURNS is unset', async () => {
    const chooseTool = vi.fn(async () => ({ ok: true, value: { name: 'expand_graph', args: {} } }));
    vi.doMock('@/lib/muse-agent', async (orig) => ({ ...(await orig<object>()), chooseTool }));
    const { createRun, runAgent } = await import('@/lib/agent/loop');
    const { run: out } = await runAgent(createRun({ kind: 'idea', input: 'a soil moisture logger' }));
    expect(out.turn).toBe(15);
    expect(out.stopReason).toBe('turn_limit');
  });

  // Risk (documented, passes): warming has no backoff. If Baseten returns 503 quickly, the controller is told to
  // "call segment_photo again" immediately, and every retry spends a Muse Wonder turn. A 30–90 s cold start
  // can burn the whole turn budget, ending the run paused/turn_limit before the GPU is up.
  it('a GPU that stays warm-starting burns every turn with segment_photo retries', async () => {
    process.env.LAB_AGENT_MAX_TURNS = '4';
    vi.doMock('@/lib/baseten-sam3', () => ({ segment: async () => ({ ok: true, value: { warming: true } }) }));
    vi.doMock('@/lib/muse-agent', async (orig) => ({
      ...(await orig<object>()),
      chooseTool: async () => ({ ok: true, value: { name: 'segment_photo', args: {} } }),
    }));
    const { createRun, runAgent } = await import('@/lib/agent/loop');
    const run = createRun({ kind: 'photo', input: 'bench rig', image: 'data:image/png;base64,AAAA' });
    const { run: out } = await runAgent(run);
    expect(out.stopReason).toBe('turn_limit');
    expect(out.console.filter((r) => r.phase === 'observe' && /warming/.test(r.text))).toHaveLength(4);
  });
});

describe('D4 usage receipt incl. Baseten fallback row', () => {
  it('summarise splits Meta tokens, Baseten Spark Open fallback tokens and SAM GPU time with warm-ups', async () => {
    const { summarise } = await import('@/lib/usage-types');
    const s = summarise([
      { kind: 'tokens', provider: 'meta', model: 'w', label: 'agent_choose', promptTokens: 10, completionTokens: 5, totalTokens: 15 },
      { kind: 'tokens', provider: 'baseten', model: 'spark-open', label: 'agent_fix', promptTokens: 7, completionTokens: 3, totalTokens: 10 },
      { kind: 'gpu', provider: 'baseten', model: 'sam3', label: 'segment', seconds: 40, warming: true },
      { kind: 'gpu', provider: 'baseten', model: 'sam3', label: 'segment', seconds: 2, warming: false },
    ]);
    expect(s.meta).toMatchObject({ calls: 1, promptTokens: 10 });
    expect(s.basetenLlm).toMatchObject({ calls: 1, promptTokens: 7, completionTokens: 3 });
    expect(s.baseten).toMatchObject({ calls: 2, seconds: 42, warmups: 1 });
    expect(s.costUsd).toBeUndefined(); // unpriced → no fake total
  });

  it('a Meta 503 on fix falls back to Spark Open and records a baseten token entry (the fallback row)', async () => {
    process.env.META_API_KEY = 'test-meta-key';
    process.env.BASETEN_INFERENCE_API_KEY = 'test-baseten-key';
    process.env.BASETEN_INFERENCE_FALLBACK = '1';
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        calls.push(String(url));
        if (String(url).includes('baseten')) {
          return new Response(
            JSON.stringify({
              choices: [{ message: { content: JSON.stringify({ files: [{ path: 'main.py', content: 'print(1)' }] }) } }],
              usage: { prompt_tokens: 11, completion_tokens: 4 },
            }),
            { status: 200 },
          );
        }
        return new Response('busy', { status: 503 });
      }),
    );
    const { withUsage } = await import('@/lib/usage');
    const { museFix } = await import('@/lib/muse-agent');
    const { usage } = await withUsage(() => museFix([{ path: 'main.py', content: 'print(' }], 'SyntaxError'));
    expect(calls).toHaveLength(2);
    expect(usage.some((u) => u.kind === 'tokens' && u.provider === 'baseten')).toBe(true);
  });

  it('the controller (choose) never falls back: a Meta 503 fails the turn loudly', async () => {
    process.env.META_API_KEY = 'test-meta-key';
    process.env.BASETEN_INFERENCE_API_KEY = 'test-baseten-key';
    process.env.BASETEN_INFERENCE_FALLBACK = '1';
    vi.stubGlobal('fetch', vi.fn(async () => new Response('busy', { status: 503 })));
    const { chooseTool } = await import('@/lib/muse-agent');
    const r = await chooseTool('playbook', '{}', []);
    expect(r.ok).toBe(false);
  });

  it('the agent page renders UsagePanel from run.usage and the panel has a fallback row', async () => {
    const { readFileSync } = await import('node:fs');
    const page = readFileSync('app/agent/page.tsx', 'utf8');
    const panel = readFileSync('app/usage-panel.tsx', 'utf8');
    expect(page).toMatch(/<UsagePanel entries=\{run\.usage\}/);
    expect(panel).toMatch(/Spark Open \(fallback\)/);
    expect(panel).toMatch(/warm-up/);
  });
});
