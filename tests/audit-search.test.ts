// Lane A audit (Search): lib/openidea.ts search(), /api/lab/search, flow.tsx "Try again".
// No network: fetch is stubbed; muse/budget/access/usage are mocked for the route.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/access', () => ({
  hasAccess: vi.fn(async () => true),
  takeRateLimitSlot: vi.fn(async () => 10),
  clientIp: vi.fn(() => '127.0.0.1'),
}));
vi.mock('@/lib/budget', () => ({ overBudget: vi.fn(async () => false) }));
vi.mock('@/lib/muse', () => ({
  rank: vi.fn(async (_q: string, list: unknown[], n: number) => ({ ok: true, value: list.slice(0, n) })),
}));
vi.mock('@/lib/usage', () => ({
  withUsage: async <T,>(fn: () => Promise<T>) => ({ result: await fn(), usage: [] }),
}));

import { merge, retryAfterMs, search, type Resource } from '@/lib/openidea';
import { POST } from '@/app/api/lab/search/route';
import { overBudget } from '@/lib/budget';

function respond(status: number, body: unknown = {}, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers });
}
const item = (id: string, type: string, score?: number) => ({ id, type, title: id, url: `https://x/${id}`, score });
let n = 0;
// The 10-minute cache is module-level; every test uses its own query.
const q = (label: string) => `${label} ${++n} ${Math.random().toString(36).slice(2)}`;

beforeEach(() => {
  vi.stubEnv('OPENIDEA_API_KEY', 'oi_audit_fake');
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('A: per-type requests', () => {
  it('sends one request per type, never type=a,b, with per-type limit max(5, ceil(limit/n))', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      urls.push(url);
      const t = new URL(url).searchParams.get('type')!;
      return respond(200, { results: [item(`${t}-1`, t)] });
    }));
    const out = await search(q('pt'), { types: ['hardware', 'code', 'paper'], limit: 20 });
    expect(out.ok).toBe(true);
    const params = urls.map((u) => new URL(u).searchParams);
    expect(params.map((p) => p.get('type')).sort()).toEqual(['code', 'hardware', 'paper']);
    expect(params.every((p) => p.getAll('type').length === 1 && !p.get('type')!.includes(','))).toBe(true);
    expect(params.every((p) => p.get('limit') === '7')).toBe(true);
  });

  it('deduplicates repeated types', async () => {
    const f = vi.fn(async (url: string) => respond(200, { results: [item('a', new URL(url).searchParams.get('type')!)] }));
    vi.stubGlobal('fetch', f);
    await search(q('dup'), { types: ['code', 'code'] });
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('no types: one request with no type param and the full limit', async () => {
    const f = vi.fn(async () => respond(200, { results: [item('a', 'paper')] }));
    vi.stubGlobal('fetch', f);
    await search(q('none'), { limit: 20 });
    expect(f).toHaveBeenCalledTimes(1);
    const u = new URL((f.mock.calls[0] as unknown[])[0] as string);
    expect(u.searchParams.has('type')).toBe(false);
    expect(u.searchParams.get('limit')).toBe('20');
  });

  it('merges per-type lists: interleaves unscored, orders scored, drops dupes, caps at limit', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const t = new URL(url).searchParams.get('type')!;
      return respond(200, { results: [1, 2, 3, 4, 5, 6].map((i) => item(`${t}-${i}`, t)).concat(item('shared', t)) });
    }));
    const out = await search(q('merge'), { types: ['hardware', 'code'], limit: 4 });
    expect(out.ok && out.value.map((r) => r.id)).toEqual(['hardware-1', 'code-1', 'hardware-2', 'code-2']);
    const scored = merge([[{ ...item('a', 'code', 0.1) } as Resource], [{ ...item('b', 'paper', 0.9) } as Resource]]);
    expect(scored.map((r) => r.id)).toEqual(['b', 'a']);
  });

  it('one type failing still returns the other type', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const t = new URL(url).searchParams.get('type')!;
      return t === 'code' ? respond(400) : respond(200, { results: [item('hw', t)] });
    }));
    const out = await search(q('partial'), { types: ['hardware', 'code'] });
    expect(out.ok && out.value.map((r) => r.id)).toEqual(['hw']);
  });
});

describe('A: timeout and retry', () => {
  it('passes a 25 s AbortSignal.timeout to every search fetch', async () => {
    const spy = vi.spyOn(AbortSignal, 'timeout');
    const f = vi.fn(async (_u: string, init?: RequestInit) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return respond(200, { results: [] });
    });
    vi.stubGlobal('fetch', f);
    await search(q('timeout'), { types: ['code', 'paper'] });
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy.mock.calls.every((c) => c[0] === 25_000)).toBe(true);
  });

  it('a timeout is not retried and says it took too long', async () => {
    const f = vi.fn(async () => { throw new DOMException('timed out', 'TimeoutError'); });
    vi.stubGlobal('fetch', f);
    const out = await search(q('slow'));
    expect(f).toHaveBeenCalledTimes(1);
    expect(!out.ok && out.error).toMatch(/took too long/);
  });

  it('a network error is retried once, then reported plainly', async () => {
    const f = vi.fn(async () => { throw new TypeError('fetch failed'); });
    vi.stubGlobal('fetch', f);
    const out = await search(q('net'));
    expect(f).toHaveBeenCalledTimes(2);
    expect(!out.ok && out.error).toMatch(/Could not reach OpenIdea search/);
  });

  it('a 5xx is retried once and the second answer wins', async () => {
    const f = vi.fn()
      .mockResolvedValueOnce(respond(503))
      .mockResolvedValueOnce(respond(200, { results: [item('ok', 'paper')] }));
    vi.stubGlobal('fetch', f);
    const out = await search(q('5xx'));
    expect(f).toHaveBeenCalledTimes(2);
    expect(out.ok && out.value[0].id).toBe('ok');
  });

  it('a 5xx twice surfaces the status, no third call', async () => {
    const f = vi.fn(async () => respond(502));
    vi.stubGlobal('fetch', f);
    const out = await search(q('5xx2'));
    expect(f).toHaveBeenCalledTimes(2);
    expect(!out.ok && out.error).toBe('OpenIdea search failed: 502');
  });

  it('a 4xx (not 429) is not retried; 401 names the key', async () => {
    const f = vi.fn(async () => respond(401));
    vi.stubGlobal('fetch', f);
    const out = await search(q('401'));
    expect(f).toHaveBeenCalledTimes(1);
    expect(!out.ok && out.error).toMatch(/OPENIDEA_API_KEY/);
  });

  it('a 429 waits Retry-After seconds before the one retry', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const f = vi.fn()
      .mockResolvedValueOnce(respond(429, {}, { 'Retry-After': '2' }))
      .mockResolvedValueOnce(respond(200, { results: [item('late', 'paper')] }));
    vi.stubGlobal('fetch', f);
    const p = search(q('429'));
    await vi.advanceTimersByTimeAsync(1_999);
    expect(f).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    const out = await p;
    expect(f).toHaveBeenCalledTimes(2);
    expect(out.ok && out.value[0].id).toBe('late');
  });

  it('retryAfterMs: seconds, capped at 5 s, 1 s default for missing/garbage/HTTP-date', () => {
    expect(retryAfterMs('3')).toBe(3000);
    expect(retryAfterMs('120')).toBe(5000);
    expect(retryAfterMs(null)).toBe(1000);
    expect(retryAfterMs('-1')).toBe(1000);
    expect(retryAfterMs('soon')).toBe(1000);
    expect(retryAfterMs('Wed, 21 Oct 2026 07:28:00 GMT')).toBe(1000);
  });
});

describe('A: 10-minute cache', () => {
  it('serves a repeat within 10 minutes without fetching; case/space/type-order insensitive', async () => {
    const f = vi.fn(async (url: string) => respond(200, { results: [item(`r-${new URL(url).searchParams.get('type')}`, 'code')] }));
    vi.stubGlobal('fetch', f);
    const query = q('Cache Me');
    const a = await search(query, { types: ['code', 'hardware'] });
    const b = await search(`  ${query.toUpperCase()} `, { types: ['hardware', 'code'] });
    expect(f).toHaveBeenCalledTimes(2);
    expect(b).toEqual(a);
  });

  it('refetches after 10 minutes, and falls back to the stale answer if upstream is then down', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-09T10:00:00Z'));
    const f = vi.fn().mockResolvedValueOnce(respond(200, { results: [item('fresh', 'paper')] }));
    vi.stubGlobal('fetch', f);
    const query = q('ttl');
    expect((await search(query)).ok).toBe(true);
    vi.setSystemTime(new Date('2026-12-09T10:09:59Z'));
    await search(query);
    expect(f).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date('2026-12-09T10:10:01Z'));
    f.mockResolvedValue(respond(400));
    const stale = await search(query);
    expect(f).toHaveBeenCalledTimes(2);
    expect(stale.ok && stale.value[0].id).toBe('fresh');
  });

  it('does not cache failures', async () => {
    const f = vi.fn().mockResolvedValueOnce(respond(400)).mockResolvedValueOnce(respond(200, { results: [item('x', 'paper')] }));
    vi.stubGlobal('fetch', f);
    const query = q('nofailcache');
    expect((await search(query)).ok).toBe(false);
    expect((await search(query)).ok).toBe(true);
  });

  // Finding (low): a partial answer (one type failed) is cached for 10 minutes like a full one,
  // so the missing type does not come back on "Try again" until the cache expires.
  it('caches a partial (one type failed) answer for the full 10 minutes', async () => {
    let codeUp = false;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const t = new URL(url).searchParams.get('type')!;
      if (t === 'code' && !codeUp) return respond(400);
      return respond(200, { results: [item(`${t}-1`, t)] });
    }));
    const query = q('partialcache');
    await search(query, { types: ['hardware', 'code'] });
    codeUp = true;
    const again = await search(query, { types: ['hardware', 'code'] });
    expect(again.ok && again.value.map((r) => r.id)).toEqual(['hardware-1']);
  });
});

describe('A: errors surfaced', () => {
  it('no key: notConfigured with missing OPENIDEA_API_KEY, no fetch', async () => {
    vi.stubEnv('OPENIDEA_API_KEY', '');
    const f = vi.fn();
    vi.stubGlobal('fetch', f);
    const out = await search(q('nokey'));
    expect(out).toEqual({ ok: false, error: 'openidea is not configured', missing: 'OPENIDEA_API_KEY' });
    expect(f).not.toHaveBeenCalled();
  });

  it('all types failing returns the first error, not an empty list', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => respond(400)));
    const out = await search(q('allfail'), { types: ['code', 'paper'] });
    expect(out).toEqual({ ok: false, error: 'OpenIdea search failed: 400' });
  });
});

describe('A: /api/lab/search route', () => {
  const call = (body: unknown) =>
    POST(new Request('http://lab.test/api/lab/search', { method: 'POST', headers: { 'content-type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) }));

  it('no key: 424 with missing OPENIDEA_API_KEY', async () => {
    vi.stubEnv('OPENIDEA_API_KEY', '');
    const res = await call({ query: 'soil moisture sensor' });
    expect(res.status).toBe(424);
    expect(await res.json()).toMatchObject({ ok: false, missing: 'OPENIDEA_API_KEY' });
  });

  it('bad JSON, short query and comma-joined type are 400', async () => {
    expect((await call('nope')).status).toBe(400);
    expect((await call({ query: 'a' })).status).toBe(400);
    expect((await call({ query: 'abc', types: ['paper,code'] })).status).toBe(400);
  });

  it('upstream failure is 502 with the plain error', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => respond(429, {}, { 'Retry-After': '0' })));
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const p = call({ query: q('route busy') });
    await vi.advanceTimersByTimeAsync(1_000);
    const res = await p;
    expect(res.status).toBe(502);
    expect((await res.json()).error).toMatch(/busy/);
  });

  it('success keeps `keep` results; over Meta budget keeps platform order', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => respond(200, { results: [1, 2, 3, 4].map((i) => item(`r${i}`, 'paper')) })));
    const res = await call({ query: q('route ok'), keep: 2 });
    expect(res.status).toBe(200);
    expect((await res.json()).value.map((r: Resource) => r.id)).toEqual(['r1', 'r2']);
    vi.mocked(overBudget).mockResolvedValueOnce('meta credit over the stop line');
    const res2 = await call({ query: q('route budget'), keep: 3 });
    expect((await res2.json()).usage).toEqual([]);
  });
});

describe('A: flow.tsx Try again wiring (static; no DOM in this suite)', () => {
  const src = readFileSync(path.resolve(__dirname, '../app/flow.tsx'), 'utf8');

  it('renders "Try again" only on step failed with an error, wired to start()', () => {
    const at = src.indexOf('{error && (');
    const block = src.slice(at, src.indexOf('Try again', at) + 40);
    expect(block).toMatch(/step === 'failed'/);
    expect(block).toMatch(/onClick=\{start\}/);
  });

  it('a search failure calls fail(), which sets step to failed (so the spinner ends)', () => {
    expect(src).toMatch(/if \(!found\.ok\) return fail\(found\.error, found\.missing\)/);
    expect(src).toMatch(/function fail[\s\S]*?setStep\('failed'\)/);
  });

  // Regression (was medium): post() did not catch a rejected fetch (server unreachable / dropped connection).
  // start() then throws out of the click handler, step stays 'searching' and the button reads
  // "searching..." forever with no error and no Try again.
  it('post() catches a network rejection so the flow reaches failed', () => {
    const post = src.slice(src.indexOf('async function post'), src.indexOf('export function FlowPage'));
    expect(post).toMatch(/catch/); // currently only JSON.parse is in a try
    expect(post).toMatch(/try\s*\{\s*(const|let)?\s*\w*\s*=?\s*await fetch/);
  });
});
