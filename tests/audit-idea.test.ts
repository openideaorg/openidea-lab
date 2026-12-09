/**
 * Lane B audit: the /idea flow's server half (search -> graph -> plan -> fix ->
 * Open in Studio) and the graph-down fallback. Every upstream call is mocked;
 * no provider keys are real and nothing leaves the machine.
 *
 * Tests marked it.skip document behaviour that is wrong today (see the comment
 * on each); they assert what the code is supposed to do.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as searchPOST } from '@/app/api/lab/search/route';
import { POST as graphPOST } from '@/app/api/lab/graph/route';
import { POST as planPOST } from '@/app/api/lab/plan/route';
import { POST as fixPOST } from '@/app/api/lab/fix/route';
import { POST as studioPOST } from '@/app/api/lab/studio/route';
import { describeGraph, expand } from '@/lib/graph';
import { resetMemoryStore } from '@/lib/budget';

const post = (body: unknown) =>
  new Request('http://lab.test/api/lab/x', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-forwarded-for': `10.0.0.${Math.floor(Math.random() * 250)}` },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const resources = [
  { id: 'r1', type: 'code', title: 'Soil probe firmware', url: 'https://example.test/r1' },
  { id: 'r2', type: 'hardware', title: 'Capacitive soil sensor', url: 'https://example.test/r2' },
];

const museReply = (content: unknown) =>
  json(200, { choices: [{ message: { content: JSON.stringify(content) } }], usage: { prompt_tokens: 10, completion_tokens: 10 } });

beforeEach(() => {
  resetMemoryStore();
  for (const k of ['OPENIDEA_API_KEY', 'META_API_KEY', 'BASETEN_API_KEY', 'LAB_PASSCODE', 'UPSTASH_REDIS_REST_URL', 'KV_REST_API_URL', 'OPENIDEA_GRAPH_URL']) {
    vi.stubEnv(k, '');
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('lane B: routes without keys answer plainly', () => {
  it('search names the missing key with 424', async () => {
    const res = await searchPOST(post({ query: 'low-cost soil moisture sensor', keep: 6 }));
    expect(res.status).toBe(424);
    expect(await res.json()).toMatchObject({ ok: false, missing: 'OPENIDEA_API_KEY' });
  });

  it('graph names the missing key with 424', async () => {
    const res = await graphPOST(post({ resources }));
    expect(res.status).toBe(424);
    expect(await res.json()).toMatchObject({ ok: false, missing: 'OPENIDEA_API_KEY' });
  });

  it('plan and fix name META_API_KEY with 424', async () => {
    const p = await planPOST(post({ kind: 'idea', idea: 'soil moisture sensor', context: [] }));
    expect(p.status).toBe(424);
    expect(await p.json()).toMatchObject({ missing: 'META_API_KEY' });
    const f = await fixPOST(post({ files: [{ path: 'a.ts', content: 'x' }], error: 'boom' }));
    expect(f.status).toBe(424);
    expect(await f.json()).toMatchObject({ missing: 'META_API_KEY' });
  });

  it('bad bodies are 400 JSON, not stack traces', async () => {
    for (const [h, b] of [
      [searchPOST, 'not json'],
      [graphPOST, { resources: [] }],
      [planPOST, { kind: 'idea', idea: 'abc', context: [] }],
      [fixPOST, { files: [], error: 'x' }],
    ] as const) {
      const res = await h(post(b));
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.ok).toBe(false);
      expect(JSON.stringify(body)).not.toMatch(/at .*\.(ts|js):\d+/);
    }
  });

  it('a passcode-protected Lab answers 401 with the /enter hint the page redirects on', async () => {
    vi.stubEnv('LAB_PASSCODE', 'audit-only-fake');
    const res = await searchPOST(post({ query: 'soil sensor' }));
    expect(res.status).toBe(401);
    // flow.tsx fail() redirects when the message matches /needs a passcode/i.
    expect((await res.json()).error).toMatch(/needs a passcode/i);
  });
});

describe('lane B: knowledge graph and its fallback', () => {
  beforeEach(() => vi.stubEnv('OPENIDEA_API_KEY', 'fake-openidea-key'));

  it('merges one-hop neighbourhoods and counts shared entities', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const id = new URL(url).searchParams.get('id');
        return json(200, {
          nodes: [{ id: 'TECH:esp32', label: 'ESP32', group: 'TECH' }],
          edges: [{ source: id, target: 'TECH:esp32', label: 'MENTIONS', score: 1 }],
        });
      }),
    );
    const res = await graphPOST(post({ resources }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.value.edges).toHaveLength(2);
    expect(body.value.nodes.find((n: { id: string }) => n.id === 'TECH:esp32').degree).toBe(2);
    expect(describeGraph(body.value)).toContain('ESP32 (2)');
  });

  it('graph down (5xx): still ok with no edges, so the flow skips the panel and carries on', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('down', { status: 503 })));
    const res = await graphPOST(post({ resources }));
    expect(res.status).toBe(200);
    const body = await res.json();
    // flow.tsx only shows the graph when g.ok && edges.length; an empty edge list means "continue".
    expect(body.value.edges).toHaveLength(0);
    expect(body.value.nodes.map((n: { id: string }) => n.id)).toEqual(['r1', 'r2']);
  });

  it('graph unreachable (fetch throws): 500 JSON; the flow treats !ok as "no graph" and carries on', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed'); }));
    const res = await graphPOST(post({ resources }));
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ ok: false, error: 'Server error: fetch failed' });
  });

  // BUG: expand() has no timeout/AbortSignal (search has a 25 s one). A graph
  // that accepts the connection and never answers holds the idea flow at
  // "searching…" until the platform's function timeout. lib/graph.ts:49.
  it.skip('graph expand is bounded by a timeout signal', async () => {
    const f = vi.fn(async () => json(200, { nodes: [], edges: [] }));
    vi.stubGlobal('fetch', f);
    await expand('r1');
    const init = (f.mock.calls[0] as unknown[])[1] as RequestInit;
    expect(init.signal).toBeDefined();
  });
});

describe('lane B: plan -> draft -> fix with Muse mocked', () => {
  beforeEach(() => vi.stubEnv('META_API_KEY', 'fake-meta-key'));

  it('plan returns plan + files for an idea', async () => {
    const replies = [
      museReply({ summary: 'An ESP32 probe.', buildable: true, exists: ['probe'], missing: [], steps: ['Search', 'Draft'] }),
      museReply({ files: [{ path: 'package.json', content: '{}' }, { path: 'src/App.tsx', content: 'export default () => null' }] }),
    ];
    vi.stubGlobal('fetch', vi.fn(async () => replies.shift()!));
    const res = await planPOST(post({ kind: 'idea', idea: 'low-cost soil moisture sensor', context: resources, graph: 'Technologies these resources share: ESP32 (2)' }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.value.plan.buildable).toBe(true);
    expect(body.value.files.map((f: { path: string }) => f.path)).toEqual(['package.json', 'src/App.tsx']);
  });

  it('fix returns patched files', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => museReply({ files: [{ path: 'src/App.tsx', content: 'fixed' }] })));
    const res = await fixPOST(post({ files: [{ path: 'src/App.tsx', content: 'broken' }], error: 'SyntaxError', attempt: 2, history: [{ fingerprint: 'a', headline: 'b' }] }));
    expect(res.status).toBe(200);
    expect((await res.json()).value).toEqual([{ path: 'src/App.tsx', content: 'fixed' }]);
  });

  it('a plan with no steps becomes a JSON 500, not a crash page (the Plan is not validated)', async () => {
    // lib/muse.ts parses the plan JSON without checking its shape; draftPrototype
    // then reads plan.steps.join and throws. safe() turns it into JSON.
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async () => museReply({ summary: 'x', buildable: true })));
    const res = await planPOST(post({ kind: 'idea', idea: 'low-cost soil moisture sensor', context: [] }));
    expect(res.status).toBe(500);
    expect((await res.json()).error).toMatch(/^Server error:/);
  });
});

describe('lane B: Open in Studio', () => {
  const studioBody = (over: Record<string, unknown> = {}) => ({
    title: 'Soil sensor',
    idea: 'low-cost soil moisture sensor',
    summary: 'An ESP32 probe.',
    buildable: true,
    exists: ['probe'],
    missing: [],
    steps: ['Search', 'Draft'],
    files: [{ path: 'src/App.tsx', content: 'x' }],
    labRunId: 'abc123',
    apiKey: 'oi_live_fake_key_for_tests',
    ...over,
  });

  const studioUpstream = () => {
    const f = vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === 'POST'
        ? json(201, { project: { id: 'p1' }, filesWritten: 1 })
        : json(200, { files: [{ path: 'src/App.tsx' }] }),
    );
    vi.stubGlobal('fetch', f);
    return f;
  };

  it('creates a project and returns its URL', async () => {
    const f = studioUpstream();
    const res = await studioPOST(post(studioBody()));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.value).toMatchObject({ projectId: 'p1', filesWritten: 1, filesVerified: true });
    expect(body.value.url).toContain('project=p1');
    const sent = JSON.parse((f.mock.calls[0][1] as RequestInit).body as string);
    expect(sent.description).toContain('Idea: low-cost soil moisture sensor');
    expect(sent.description).toContain('Lab run:');
  });

  it('a rejected API key comes back as 401 (the button then asks again)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('no', { status: 401 })));
    const res = await studioPOST(post(studioBody()));
    expect(res.status).toBe(401);
  });

  it('a too-short key is refused before any upstream call', async () => {
    const f = studioUpstream();
    const res = await studioPOST(post(studioBody({ apiKey: 'short' })));
    expect(res.status).toBe(400);
    expect(f).not.toHaveBeenCalled();
  });

  // Documents current behaviour of the bug below (passes today).
  it('CURRENT: labRunId null (History unavailable) is rejected with 400', async () => {
    studioUpstream();
    const res = await studioPOST(post(studioBody({ labRunId: null })));
    expect(res.status).toBe(400);
  });

  // BUG: studio-button.tsx sends `labRunId: runId` and runId is null whenever
  // saveRun() failed (private mode / full storage; flow.tsx:167). The route's
  // schema is z.string().optional(), which rejects null, so Open in Studio
  // always fails with "Bad request: check the title, idea and file sizes."
  // flow.tsx:217-223 promises the Studio handoff still works in that case.
  it.skip('labRunId null is accepted (handoff works without History)', async () => {
    studioUpstream();
    const res = await studioPOST(post(studioBody({ labRunId: null })));
    expect(res.status).toBe(200);
  });

  // BUG: the plan from Muse is not validated or capped (lib/muse.ts planIdea),
  // but the Studio route caps steps at 8, exists/missing at 12 x 300 chars and
  // summary at 4000. A chatty plan makes Open in Studio fail with 400.
  it.skip('a plan with more than 8 steps or long "exists" items still hands off', async () => {
    studioUpstream();
    const res = await studioPOST(post(studioBody({ steps: Array.from({ length: 9 }, (_, i) => `step ${i}`), exists: ['x'.repeat(301)] })));
    expect(res.status).toBe(200);
  });

  // BUG: studio-button.tsx sends `scaleLine`, but the route's zod schema has no
  // scaleLine and does not pass one to openInStudio(), so the scale line never
  // reaches the Studio description (lib/handoff.ts supports it).
  it.skip('scaleLine reaches the Studio description', async () => {
    const f = studioUpstream();
    await studioPOST(post(studioBody({ scaleLine: 'paper n=10k; this run n=30' })));
    const sent = JSON.parse((f.mock.calls[0][1] as RequestInit).body as string);
    expect(sent.description).toContain('Scale (this run vs paper)');
  });

  it('CURRENT: scaleLine is silently dropped', async () => {
    const f = studioUpstream();
    const res = await studioPOST(post(studioBody({ scaleLine: 'paper n=10k; this run n=30' })));
    expect(res.status).toBe(200);
    const sent = JSON.parse((f.mock.calls[0][1] as RequestInit).body as string);
    expect(sent.description).not.toContain('Scale (this run vs paper)');
  });
});
