/**
 * Audit lanes G (paid demo + pay judge) and H (gates and safety).
 * No network: fetch is stubbed and every test asserts it was never called, so spend is $0.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextRequest } from 'next/server';
import { DEMO_STEPS, STEP_NARRATION, bibtexFrom, fixtureRun } from '@/lib/demo/paid-transformer-fixture';
import { PAY_JUDGE_CRITERIA, simulatePayJudge } from '@/lib/pay-judge';
import { overBudget, persistSpend, resetMemoryStore, stopPct } from '@/lib/budget';
import type { UsageEntry } from '@/lib/usage-types';

const saved = { ...process.env };
const fetchSpy = vi.fn(async () => {
  throw new Error('network is not allowed in this audit');
});

const CLEAR = [
  'UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'KV_REST_API_URL', 'KV_REST_API_TOKEN',
  'META_API_KEY', 'OPENIDEA_API_KEY', 'BASETEN_API_KEY', 'FIREWORKS_API_KEY', 'BASETEN_INFERENCE_API_KEY',
  'LAB_PASSCODE', 'LAB_ADMIN_KEY', 'META_CREDIT_USD', 'LAB_BUDGET_STOP_PCT', 'LAB_RATE_LIMIT_PER_HOUR', 'LAB_TRUST_PROXY', 'VERCEL',
];

beforeEach(() => {
  resetMemoryStore();
  for (const k of CLEAR) delete process.env[k];
  fetchSpy.mockClear();
  vi.stubGlobal('fetch', fetchSpy);
  vi.resetModules();
});
afterEach(() => {
  vi.unstubAllGlobals();
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
});

const json = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  new Request(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

const meta = (cost: number): UsageEntry => ({
  kind: 'tokens', provider: 'meta', model: 'm', label: 'plan', promptTokens: 1, completionTokens: 1, totalTokens: 2, costUsd: cost,
});

// ------------------------------------------------------------------ Lane G

describe('G: /demo/paid fixture renders every step without keys', () => {
  it('has a run for each of the six steps, ending in a signed-off Pro run', () => {
    expect(DEMO_STEPS.map((s) => s.id)).toEqual(['paste', 'console', 'approve', 'sandbox', 'bibtex', 'paid']);
    for (const { id } of DEMO_STEPS) {
      const run = fixtureRun(id);
      expect(run.id).toBe('demo-attn-pro-001');
      expect(STEP_NARRATION[id]).toBeTruthy();
    }
    const paid = fixtureRun('paid');
    expect(paid.status).toBe('done');
    expect(paid.planTier).toBe('pro');
    expect(paid.citations.length).toBeGreaterThan(0);
    expect(paid.verdict).toBeDefined();
    expect(paid.sandbox?.ok).toBe(true);
    expect(paid.files.length).toBeGreaterThan(0);
    expect(paid.console.length).toBeGreaterThan(0);
    // The page hard-codes "~$0.41"; it must agree with the fixture's usage rows.
    expect(paid.usage.reduce((s, u) => s + (u.costUsd ?? 0), 0)).toBeCloseTo(0.41, 6);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('builds BibTeX @misc entries from the fixture citations', () => {
    const bib = bibtexFrom(fixtureRun('bibtex').citations);
    expect(bib).toMatch(/^@misc\{lab0,/);
    expect(bib).not.toMatch(/title=\{[^}]*\{/); // braces stripped from titles
  });

  it('pay judge (simulated) works with no META_API_KEY', () => {
    expect(PAY_JUDGE_CRITERIA.length).toBeGreaterThanOrEqual(5);
    const r = simulatePayJudge({ iteration: 1, productSummary: 'x', buyerGets: [], mediaPaths: [] });
    expect(r.mode).toBe('simulated');
    expect(r.verdict).toBe('NO');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

// ------------------------------------------------------------------ Lane H

describe('H1: passcode gate (middleware + /api/lab/enter)', () => {
  it('middleware redirects pages to /enter with ?next, lets /enter, /usage and /api through', async () => {
    process.env.LAB_PASSCODE = 'audit-pass-1';
    const { middleware } = await import('@/middleware');
    const r1 = await middleware(new NextRequest('http://lab.test/idea'));
    expect(r1.status).toBe(307);
    expect(r1.headers.get('location')).toBe('http://lab.test/enter?next=%2Fidea');
    const r2 = await middleware(new NextRequest('http://lab.test/'));
    expect(r2.headers.get('location')).toBe('http://lab.test/enter');
    for (const p of ['/enter', '/usage', '/api/lab/plan']) {
      expect((await middleware(new NextRequest(`http://lab.test${p}`))).headers.get('location')).toBeNull();
    }
  });

  it('enter: wrong passcode -> "That passcode is not right.", correct -> httpOnly cookie that opens pages and APIs', async () => {
    process.env.LAB_PASSCODE = 'audit-pass-1';
    const { POST } = await import('@/app/api/lab/enter/route');
    const bad = await POST(json('http://lab.test/api/lab/enter', { passcode: 'nope' }, { 'x-forwarded-for': '1.1.1.1' }));
    expect(bad.status).toBe(401);
    expect((await bad.json()).error).toBe('That passcode is not right.');

    const good = await POST(json('http://lab.test/api/lab/enter', { passcode: ' audit-pass-1 ' }, { 'x-forwarded-for': '1.1.1.1' }));
    expect(good.status).toBe(200);
    const setCookie = good.headers.get('set-cookie') ?? '';
    expect(setCookie).toMatch(/lab_pass=/);
    expect(setCookie.toLowerCase()).toContain('httponly');
    const value = /lab_pass=([^;]+)/.exec(setCookie)![1];

    const { middleware } = await import('@/middleware');
    const page = await middleware(new NextRequest('http://lab.test/idea', { headers: { cookie: `lab_pass=${value}` } }));
    expect(page.headers.get('location')).toBeNull();

    const { safe } = await import('@/lib/route');
    const handler = safe(async () => new Response('ok'));
    expect((await handler(new Request('http://lab.test/api/x'))).status).toBe(401);
    expect((await handler(new Request('http://lab.test/api/x', { headers: { cookie: `lab_pass=${value}` } }))).status).toBe(200);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('enter: repeated wrong attempts end in "Too many attempts" (429)', async () => {
    process.env.LAB_PASSCODE = 'audit-pass-1';
    process.env.LAB_RATE_LIMIT_PER_HOUR = '5';
    const { POST } = await import('@/app/api/lab/enter/route');
    const statuses: number[] = [];
    let last: { error?: string } = {};
    for (let i = 0; i < 7; i++) {
      const r = await POST(json('http://lab.test/api/lab/enter', { passcode: 'nope' }, { 'x-forwarded-for': '2.2.2.2' }));
      statuses.push(r.status);
      last = await r.json();
    }
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429, 429]);
    expect(last.error).toMatch(/^Too many attempts/);
  });

  // Regression: the limit used to be keyed on the client-supplied X-Forwarded-For,
  // so a guesser who rotated that header never hit it (lib/access.ts clientIp).
  it('rotating X-Forwarded-For does not reset the passcode attempt limit', async () => {
    process.env.LAB_PASSCODE = 'audit-pass-1';
    process.env.LAB_RATE_LIMIT_PER_HOUR = '2';
    const { POST } = await import('@/app/api/lab/enter/route');
    for (let i = 0; i < 3; i++) await POST(json('http://lab.test/api/lab/enter', { passcode: 'nope' }, { 'x-forwarded-for': `3.3.3.${i}` }));
    const rotated = await POST(json('http://lab.test/api/lab/enter', { passcode: 'nope' }, { 'x-forwarded-for': '3.3.3.9' }));
    expect(rotated.status).toBe(429);
  });

  it('behind a trusted proxy, a value the client prepends is ignored (last entry wins)', async () => {
    process.env.LAB_PASSCODE = 'audit-pass-1';
    process.env.LAB_RATE_LIMIT_PER_HOUR = '2';
    process.env.LAB_TRUST_PROXY = '1';
    const { POST } = await import('@/app/api/lab/enter/route');
    for (let i = 0; i < 3; i++) await POST(json('http://lab.test/api/lab/enter', { passcode: 'nope' }, { 'x-forwarded-for': `9.9.9.${i}, 3.3.3.3` }));
    expect((await POST(json('http://lab.test/api/lab/enter', { passcode: 'nope' }, { 'x-forwarded-for': '1.1.1.1, 3.3.3.3' }))).status).toBe(429);
    // A different real visitor (as the proxy saw it) still has their own allowance.
    expect((await POST(json('http://lab.test/api/lab/enter', { passcode: 'nope' }, { 'x-forwarded-for': '3.3.3.4' }))).status).toBe(401);
  });

  it('on Vercel the platform-set x-real-ip is used, not X-Forwarded-For', async () => {
    process.env.VERCEL = '1';
    const { clientIp } = await import('@/lib/access');
    const req = new Request('http://lab.test/', { headers: { 'x-real-ip': '5.5.5.5', 'x-forwarded-for': '6.6.6.6' } });
    expect(clientIp(req)).toBe('5.5.5.5');
  });
});

describe('H2: /usage admin key', () => {
  const render = async (key?: string) => {
    // app/usage/page.tsx is compiled with the classic JSX runtime under vitest; give it React.
    vi.stubGlobal('React', React);
    const { default: UsagePage } = await import('@/app/usage/page');
    const el = await UsagePage({ searchParams: Promise.resolve(key === undefined ? {} : { key }) });
    return renderToStaticMarkup(el);
  };

  it('without or with the wrong key: "Not authorised", no spend shown', async () => {
    process.env.LAB_ADMIN_KEY = 'audit-admin-1';
    await persistSpend([meta(1.23)]);
    for (const k of [undefined, '', 'wrong']) {
      const html = await render(k);
      expect(html).toContain('Not authorised');
      expect(html).not.toContain('Credit usage');
      expect(html).not.toContain('1.23');
    }
  });

  it('with the right key: dashboard with spend', async () => {
    process.env.LAB_ADMIN_KEY = 'audit-admin-1';
    await persistSpend([meta(1.23)]);
    const html = await render('audit-admin-1');
    expect(html).toContain('Credit usage');
    expect(html).toContain('$1.23');
  });

  it('production with no LAB_ADMIN_KEY: tells the operator to set it, shows no spend', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    await persistSpend([meta(4.56)]);
    const html = await render();
    expect(html).toContain('Set LAB_ADMIN_KEY');
    expect(html).not.toContain('4.56');
    vi.unstubAllEnvs();
  });
});

describe('H3: missing META_API_KEY answers with what is missing, not a stack', () => {
  it('plan and verdict routes return 424 { missing: META_API_KEY }', async () => {
    const plan = (await import('@/app/api/lab/plan/route')).POST;
    const r = await plan(json('http://lab.test/api/lab/plan', { kind: 'idea', idea: 'low-cost soil moisture sensor', context: [] }, { 'x-forwarded-for': '4.4.4.4' }));
    expect(r.status).toBe(424);
    const body = await r.json();
    expect(body).toMatchObject({ ok: false, missing: 'META_API_KEY' });
    expect(JSON.stringify(body)).not.toMatch(/\bat .+\(.+:\d+:\d+\)/);

    const verdict = (await import('@/app/api/lab/verdict/route')).POST;
    const v = await verdict(json('http://lab.test/api/lab/verdict', { claim: 'attention beats recurrence', output: 'CHECK: pass' }, { 'x-forwarded-for': '4.4.4.4' }));
    expect(v.status).toBe(424);
    expect((await v.json()).missing).toBe('META_API_KEY');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('a thrown handler becomes JSON 500 with the message only (no stack)', async () => {
    const { safe } = await import('@/lib/route');
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const r = await safe(async () => {
      throw new Error('boom');
    })(new Request('http://lab.test/api/x', { headers: { 'x-forwarded-for': '4.4.4.5' } }));
    err.mockRestore();
    expect(r.status).toBe(500);
    const body = await r.json();
    expect(body).toEqual({ ok: false, error: 'Server error: boom' });
  });
});

describe('H4: budget stop (LAB_BUDGET_STOP_PCT) -> 429 before any model call', () => {
  it('stopPct defaults to 90 and is clamped to 1..100', () => {
    expect(stopPct()).toBe(90);
    process.env.LAB_BUDGET_STOP_PCT = '0';
    expect(stopPct()).toBe(1);
    process.env.LAB_BUDGET_STOP_PCT = '500';
    expect(stopPct()).toBe(100);
    process.env.LAB_BUDGET_STOP_PCT = 'abc';
    expect(stopPct()).toBe(90);
  });

  it('default 90%: 0.89 of $1 allowed, 0.90 refused', async () => {
    process.env.META_CREDIT_USD = '1';
    await persistSpend([meta(0.89)]);
    expect(await overBudget('meta')).toBeNull();
    await persistSpend([meta(0.01)]);
    expect(await overBudget('meta')).toMatch(/Meta · Muse credit is nearly used up \(about \$0\.90 of \$1\.00\)/);
  });

  it('plan and verdict routes answer 429 { budget: true } and never reach the provider', async () => {
    process.env.META_API_KEY = 'fake-key-for-test';
    process.env.META_CREDIT_USD = '2';
    process.env.LAB_BUDGET_STOP_PCT = '50';
    await persistSpend([meta(1)]);
    const plan = (await import('@/app/api/lab/plan/route')).POST;
    const r = await plan(json('http://lab.test/api/lab/plan', { kind: 'idea', idea: 'low-cost soil moisture sensor', context: [] }, { 'x-forwarded-for': '5.5.5.5' }));
    expect(r.status).toBe(429);
    const body = await r.json();
    expect(body).toMatchObject({ ok: false, budget: true });
    expect(body.error).toMatch(/credit is nearly used up/);

    const verdict = (await import('@/app/api/lab/verdict/route')).POST;
    const v = await verdict(json('http://lab.test/api/lab/verdict', { claim: 'attention beats recurrence', output: 'CHECK: pass' }, { 'x-forwarded-for': '5.5.5.5' }));
    expect(v.status).toBe(429);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('a store failure lets requests through (documented choice, fails open)', async () => {
    process.env.META_CREDIT_USD = '1';
    process.env.UPSTASH_REDIS_REST_URL = 'https://redis.invalid';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'x';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await overBudget('meta')).toBeNull();
    warn.mockRestore();
  });
});
