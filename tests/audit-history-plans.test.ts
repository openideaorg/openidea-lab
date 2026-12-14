/**
 * Audit lanes E (history export/import) and F (plans and limits).
 * No network: the agent route's background work, progress store and budget
 * check are mocked; META_API_KEY is a fake string so the route reaches the meter.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/server', async (orig) => ({ ...(await orig<typeof import('next/server')>()), after: vi.fn() }));
vi.mock('@/lib/agent/progress', async (orig) => ({
  ...(await orig<typeof import('@/lib/agent/progress')>()),
  saveProgress: vi.fn(async () => {}),
}));
vi.mock('@/lib/agent/loop', async (orig) => ({
  ...(await orig<typeof import('@/lib/agent/loop')>()),
  runAgentInBackground: vi.fn(async () => {}),
}));
const overBudget = vi.fn(async (): Promise<string | null> => null);
vi.mock('@/lib/budget', async (orig) => ({ ...(await orig<typeof import('@/lib/budget')>()), overBudget: () => overBudget() }));

import { agentRunToHistory, listRuns, parseRunImport, runToBibtex, runToMarkdown, saveRun, type NewRun, type SavedRun } from '@/lib/history';
import { getLabPlan, LAB_PLANS, LAB_PRO_MAX_PRICE_USD } from '@/lib/lab-plan';
import { labRunUsage, takeLabRunSlot } from '@/lib/agent/meter';
import type { LabRun } from '@/lib/agent/types';

const ENV_KEYS = ['LAB_PLAN', 'LAB_PRO_PRICE_USD', 'META_API_KEY', 'LAB_PASSCODE', 'UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'KV_REST_API_URL', 'KV_REST_API_TOKEN', 'LAB_RATE_LIMIT_PER_HOUR', 'LAB_TRUST_PROXY', 'VERCEL'];
const savedEnv: Record<string, string | undefined> = {};

class MemStorage {
  private m = new Map<string, string>();
  getItem(k: string) { return this.m.has(k) ? this.m.get(k)! : null; }
  setItem(k: string, v: string) { this.m.set(k, String(v)); }
  removeItem(k: string) { this.m.delete(k); }
  clear() { this.m.clear(); }
}

beforeEach(() => {
  for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
  (globalThis as unknown as { localStorage: MemStorage }).localStorage = new MemStorage();
  (globalThis as unknown as { __labRunMeter?: Map<string, number> }).__labRunMeter = new Map();
  overBudget.mockReset();
  overBudget.mockResolvedValue(null);
});
afterEach(() => {
  for (const k of ENV_KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
  vi.resetModules();
});

const paperRun: NewRun = {
  kind: 'paper',
  title: 'Double descent',
  input: 'We show test error peaks at n=d.',
  claim: 'Test error peaks at n=d then falls.',
  scale: 'Scale: n=200 here vs n=50k in the paper',
  verdict: { verdict: 'matches', reason: 'peak at n=d', missing: 'more seeds' } as SavedRun['verdict'],
  signoff: { decision: 'approved', at: 1_700_000_000_000 },
  files: [{ path: 'main.py', content: 'print(1)\n' }] as SavedRun['files'],
  figures: ['data:image/png;base64,AAAA'],
  context: [{ id: 'a', type: 'paper', title: 'Reconciling modern ML {practice}', url: 'https://arxiv.org/abs/1812.11118' }] as SavedRun['context'],
};

// id and createdAt are reassigned on import, so compare everything else.
const strip = (r: SavedRun) => { const rest: Partial<SavedRun> = { ...r }; delete rest.id; delete rest.createdAt; return rest; };

describe('Lane E: history list, export and import', () => {
  it('E1 lists saved runs newest first with claim, verdict, files and figures', () => {
    const now = vi.spyOn(Date, 'now');
    now.mockReturnValue(1000);
    saveRun({ kind: 'idea', title: 'older', input: 'x' });
    now.mockReturnValue(2000);
    saveRun(paperRun);
    now.mockRestore();
    const list = listRuns();
    expect(list.map((r) => r.title)).toEqual(['Double descent', 'older']);
    expect(list[0].claim).toBe(paperRun.claim);
    expect(list[0].verdict).toEqual(paperRun.verdict);
    expect(list[0].files).toEqual(paperRun.files);
    expect(list[0].figures).toEqual(paperRun.figures);
  });

  it('E1 keeps only the newest 20 runs', () => {
    for (let i = 0; i < 25; i++) saveRun({ kind: 'idea', title: `r${i}`, input: 'x' });
    expect(listRuns()).toHaveLength(20);
  });

  it('E2 export JSON -> import round-trips unchanged except a fresh id/createdAt', () => {
    const original = saveRun(paperRun)!;
    // History "Export .json" is JSON.stringify(run, null, 2).
    const file = JSON.stringify(original, null, 2);
    (globalThis as unknown as { localStorage: MemStorage }).localStorage = new MemStorage(); // "another browser"
    const imported = saveRun(parseRunImport(file))!;
    expect(imported).not.toBeNull();
    expect(strip(imported)).toEqual(strip(original));
    expect(listRuns()).toHaveLength(1);
    expect(runToMarkdown(imported).replace(/_paper run · .*_/, '')).toBe(runToMarkdown(original).replace(/_paper run · .*_/, ''));
    expect(runToBibtex(imported)).toBe(runToBibtex(original));
  });

  it('E2 import rejects non-runs with a readable message', () => {
    expect(() => parseRunImport('{nope')).toThrow('not valid JSON');
    expect(() => parseRunImport('null')).toThrow('not a Lab run');
    expect(() => parseRunImport('{"kind":"video","title":"t","input":"i"}')).toThrow('kind must be');
    expect(() => parseRunImport('{"kind":"idea","title":"  ","input":"i"}')).toThrow('title and input');
  });

  // BUG (low): parseRunImport checks only kind/title/input. A hand-edited file
  // with `files: "x"` (or context: {}) is accepted and saved, then
  // app/history/page.tsx calls open.files?.map(...) on a string -> TypeError,
  // and the History page crashes on every visit until site data is cleared.
  it.skip('E2 import rejects malformed nested fields (files must be an array)', () => {
    expect(() => parseRunImport('{"kind":"idea","title":"t","input":"i","files":"x"}')).toThrow();
  });
  it('E2 (documents current behaviour) malformed files field is accepted by import', () => {
    const r = parseRunImport('{"kind":"idea","title":"t","input":"i","files":"x"}');
    expect(typeof (r as unknown as { files: unknown }).files).toBe('string');
  });
});

// Regression: /agent runs lived only on the server and never reached History.
describe('Lane E: /agent runs reach History', () => {
  const agentRun = (over: Partial<LabRun> = {}) => ({
    id: 'run1', kind: 'paper', input: 'Reproduce   arXiv:1812.11118 double descent', planTier: 'free',
    resources: paperRun.context, files: paperRun.files, claim: paperRun.claim, scale: paperRun.scale,
    verdict: paperRun.verdict, citations: [], usage: [], status: 'done', turn: 6, messages: [], console: [],
    fixCount: 0, submitRefusals: 0, createdAt: 1, updatedAt: 2, ...over,
  }) as LabRun;

  it('a finished run becomes a History entry that lists and exports like the others', () => {
    const entry = agentRunToHistory(agentRun());
    expect(entry).toMatchObject({ kind: 'paper', title: 'Reproduce arXiv:1812.11118 double descent', claim: paperRun.claim, verdict: paperRun.verdict });
    const saved = saveRun(entry!);
    expect(listRuns()[0].id).toBe(saved!.id);
    expect(parseRunImport(JSON.stringify(saved))).toMatchObject({ claim: paperRun.claim });
  });

  it('a run still going (or paused for input) is not saved', () => {
    expect(agentRunToHistory(agentRun({ status: 'running' }))).toBeNull();
    expect(agentRunToHistory(agentRun({ status: 'needs_input' }))).toBeNull();
    expect(agentRunToHistory(agentRun({ status: 'awaiting_signoff', stopReason: 'submitted' }))).not.toBeNull();
  });
});

describe('Lane F: plans and limits', () => {
  it('F plan table: Free 2 runs at $0, Pro 25 runs at <= $20', () => {
    expect(LAB_PLANS.free.labRunsPerMonth).toBe(2);
    expect(LAB_PLANS.free.priceUsd).toBe(0);
    expect(LAB_PLANS.pro.labRunsPerMonth).toBe(25);
    expect(LAB_PLANS.pro.priceUsd).toBeLessThanOrEqual(LAB_PRO_MAX_PRICE_USD);
    expect(getLabPlan().tier).toBe('free');
    process.env.LAB_PLAN = 'PRO';
    expect(getLabPlan().tier).toBe('pro');
  });

  it('F1 third Free run in a month gets the upgrade message, not a throw', async () => {
    expect((await takeLabRunSlot('free')).ok).toBe(true);
    expect((await takeLabRunSlot('free')).ok).toBe(true);
    const third = await takeLabRunSlot('free');
    expect(third.ok).toBe(false);
    if (!third.ok) {
      expect(third.error).toBe('Free teaser allows 2 Lab runs / month. Upgrade to Lab Pro (≤ $20/mo) for 25 runs.');
      expect(third.upgrade).toBe(true);
    }
    expect(await labRunUsage('free')).toMatchObject({ used: 2, limit: 2 });
  });

  it('F2 LAB_PRO_PRICE_USD=50 is capped to $20; bad values fall back to $20', async () => {
    const priceWith = async (v: string) => {
      vi.resetModules();
      process.env.LAB_PRO_PRICE_USD = v;
      return (await import('@/lib/lab-plan')).LAB_PLANS.pro.priceUsd;
    };
    expect(await priceWith('50')).toBe(20);
    expect(await priceWith('15')).toBe(15);
    expect(await priceWith('abc')).toBe(20);
    expect(await priceWith('-5')).toBe(20);
    // Note: '0' gives a $0 Pro SKU; the cap allows it.
    expect(await priceWith('0')).toBe(0);
  });

  it('F3 local BibTeX works with no plan or network (Copy BibTeX in /history and flow.tsx)', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const bib = runToBibtex({ kind: 'paper', claim: paperRun.claim, context: paperRun.context });
    expect(bib).toMatch(/^@misc\{lab:/);
    expect(bib).toContain('title={Reconciling modern ML practice}');
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  describe('agent route metering', () => {
    const start = async (extra: Record<string, unknown> = {}, ip = '10.0.0.1') => {
      const { POST } = await import('@/app/api/lab/agent/route');
      const res = await POST(
        new Request('http://lab.test/api/lab/agent', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
          body: JSON.stringify({ action: 'start', kind: 'idea', input: 'a solar dryer for mangoes', ...extra }),
        }),
      );
      return { status: res.status, body: (await res.json()) as { ok: boolean; error?: string; upgrade?: boolean } };
    };

    it('F1 route: third Free start answers 402 with the upgrade message', async () => {
      process.env.META_API_KEY = 'fake-not-a-key';
      expect((await start()).status).toBe(200);
      expect((await start()).status).toBe(200);
      const third = await start();
      expect(third.status).toBe(402);
      expect(third.body.error).toContain('Free teaser allows 2 Lab runs / month');
      expect(third.body.upgrade).toBe(true);
    });

    it('F route: without META_API_KEY start answers 424, meter untouched', async () => {
      const r = await start();
      expect(r.status).toBe(424);
      expect(await labRunUsage('free')).toMatchObject({ used: 0 });
    });

    // Regression (was high): planTier came from the request body (z.enum(['free','pro']))
    // and the /agent page offers it as a dropdown. Anyone can send
    // planTier:'pro' and get 25 runs + Pro features without paying.
    // app/api/lab/agent/route.ts:85.
    it('F1 route: Free visitor cannot self-select Pro to bypass the 2-run limit', async () => {
      process.env.META_API_KEY = 'fake-not-a-key';
      await start(); await start();
      expect((await start({ planTier: 'pro' })).status).toBe(402);
    });

    // Regression: the meter slot was taken before overBudget(); a run refused
    // with 429 for budget still burns one of the visitor's 2 Free runs.
    it('F1 route: a budget-blocked start does not consume a Free run', async () => {
      process.env.META_API_KEY = 'fake-not-a-key';
      overBudget.mockResolvedValue('paused');
      expect((await start()).status).toBe(429);
      expect(await labRunUsage('free')).toMatchObject({ used: 0 });
    });

    // Regression: the route never passed an ownerId, so every visitor shares
    // the 'anon' bucket: two visitors together exhaust Free for everyone on
    // that instance (and with Redis, for the whole deployment) for the month.
    it('F1 route: Free allowance is per visitor', async () => {
      process.env.META_API_KEY = 'fake-not-a-key';
      process.env.LAB_TRUST_PROXY = '1'; // as behind a proxy; without it every caller is 'local'
      await start({}, '10.0.0.1'); await start({}, '10.0.0.2');
      expect((await start({}, '10.0.0.3')).status).toBe(200);
    });
  });
});
