/**
 * Audit lane C (paper flow). Every upstream call is a stubbed fetch or a
 * mocked module: no key is set and nothing leaves the machine ($0).
 *
 * Tests wrapped in `bug(...)` document behaviour that does not match the
 * handoff's "Supposed to". They are skipped by default so the file passes
 * against current code; run with AUDIT_SHOW_BUGS=1 to watch them fail.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/muse-agent', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/muse-agent')>();
  return { ...real, museVerdict: vi.fn() };
});

import proRun from '../demo/paid/pro-run.json';
import { detectPaperId, detectPaperIds, type Resource } from '@/lib/openidea';
import { checkPrototype } from '@/lib/agent/verify/prototype';
import { runTool } from '@/lib/agent/tools';
import { museVerdict } from '@/lib/muse-agent';
import { gateScale, parseVerdict, SCALE_MISSING } from '@/lib/muse';
import { runToBibtex } from '@/lib/history';
import { studioDescription } from '@/lib/handoff';
import { POST as studioPOST } from '@/app/api/lab/studio/route';
import type { LabRun } from '@/lib/agent/types';

const bug = process.env.AUDIT_SHOW_BUGS ? it : it.skip;

const ARXIV = '1812.11118';
const DOI = '10.1109/5.726791';

const belkin: Resource = { id: `arxiv:${ARXIV}`, type: 'paper', title: 'Reconciling modern ML practice and the bias-variance trade-off', url: `https://arxiv.org/abs/${ARXIV}` };
const dropout: Resource = { id: `doi:${DOI}`, type: 'paper', title: 'Dropout: {A} Simple Way', url: `https://doi.org/${DOI}` };

function paperRun(over: Partial<LabRun> = {}): LabRun {
  return {
    id: 'audit-c',
    kind: 'paper',
    input: proRun.input,
    planTier: 'pro',
    resources: [belkin, dropout],
    files: [
      { path: 'reproduce.py', content: 'print("CHECK: pass")' },
      { path: 'README.md', content: '# Double descent\nClaim: peak at n=d.\nScale: paper n=10k, d=1k; this run n=40, d=20, 50 trials, 3 s CPU. Cannot show the deep-net regime.' },
    ],
    citations: [{ title: belkin.title, url: belkin.url }, { title: dropout.title, url: dropout.url }],
    usage: [],
    status: 'running',
    turn: 5,
    messages: [],
    console: [],
    fixCount: 0,
    submitRefusals: 0,
    createdAt: 1,
    updatedAt: 1,
    sandbox: { ok: true, output: proRun.sandbox.outputExcerpt },
    verdict: { verdict: 'matches', reason: 'Peak at n=d (0.21) beats shuffled baseline (0.34).' },
    ...over,
  };
}

/** Fake openidea.world: /papers/extract and /papers/resolve answer for the ids they know. */
function fakePlatform(opts: { extractFails?: boolean } = {}) {
  const calls: { url: string; body?: unknown }[] = [];
  const known = (q: { arxiv?: string; doi?: string }) =>
    q.arxiv === ARXIV ? belkin : q.doi === DOI ? dropout : null;
  const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, body });
    if (url.includes('/papers/extract')) {
      if (opts.extractFails) return new Response('{}', { status: 503 });
      const r = known(body);
      if (!r) return new Response('{}', { status: 404 });
      return new Response(JSON.stringify({ resource: r, text: `Abstract of ${r.title}`, sections: [], source: 'abstract' }), { status: 200 });
    }
    if (url.includes('/papers/resolve')) {
      const p = new URL(url).searchParams;
      const r = known({ arxiv: p.get('arxiv') ?? undefined, doi: p.get('doi') ?? undefined });
      if (!r) return new Response('{}', { status: 404 });
      return new Response(JSON.stringify({ resource: r, pdfUrl: null }), { status: 200 });
    }
    return new Response('{}', { status: 500 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls, fetchMock };
}

beforeEach(() => {
  vi.stubEnv('OPENIDEA_API_KEY', 'oi_audit_fake');
  vi.stubEnv('LAB_PASSCODE', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.mocked(museVerdict).mockReset();
});

// ---------------------------------------------------------------------------
describe('C1 multi-paper resolve (demo/paid/pro-run.json input)', () => {
  it('detectPaperIds finds both the arXiv id and the DOI in the demo input', () => {
    const ids = detectPaperIds(proRun.input);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toEqual({ arxiv: ARXIV });
    expect(ids[1].doi?.startsWith(DOI)).toBe(true);
  });

  // BUG: the DOI character class allows ")" and ":", so "(…, doi:10.1109/5.726791):"
  // captures "10.1109/5.726791):" and the platform is asked for a DOI that does not exist.
  bug('detectPaperIds strips trailing ")" / ":" from a DOI in prose', () => {
    expect(detectPaperIds(proRun.input)[1]).toEqual({ doi: DOI });
  });

  it('detectPaperIds dedupes repeated ids and honours the cap', () => {
    expect(detectPaperIds('arXiv:1706.03762 and arxiv.org/abs/1706.03762v2')).toEqual([{ arxiv: '1706.03762' }]);
    expect(detectPaperIds('arXiv:1111.11111 arXiv:2222.22222 arXiv:3333.33333', 2)).toHaveLength(2);
  });

  it('resolve_paper with papers:[{arxiv},{doi}] resolves both and adds both resources', async () => {
    const { calls } = fakePlatform();
    const run = paperRun({ resources: [] });
    const out = await runTool(run, { name: 'resolve_paper', args: { papers: [{ arxiv: ARXIV }, { doi: DOI }] } });
    const obs = JSON.parse(out.observation);
    expect(obs.ok).toBe(true);
    expect(obs.count).toBe(2);
    expect(run.resources.map((r) => r.id).sort()).toEqual([`arxiv:${ARXIV}`, `doi:${DOI}`].sort());
    expect(calls.filter((c) => c.url.includes('/papers/extract'))).toHaveLength(2);
  });

  it('resolve_paper falls back to metadata-only resolve when extract fails', async () => {
    fakePlatform({ extractFails: true });
    const run = paperRun({ resources: [] });
    const obs = JSON.parse((await runTool(run, { name: 'resolve_paper', args: { papers: [{ arxiv: ARXIV }, { doi: DOI }] } })).observation);
    expect(obs.ok).toBe(true);
    expect(obs.count).toBe(2);
    expect(JSON.stringify(obs)).toMatch(/metadata only/);
  });

  it('resolve_paper without a key answers a plain error, not a throw', async () => {
    vi.stubEnv('OPENIDEA_API_KEY', '');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const obs = JSON.parse((await runTool(paperRun({ resources: [] }), { name: 'resolve_paper', args: { arxiv: ARXIV } })).observation);
    expect(obs.ok).toBe(false);
    expect(JSON.stringify(obs)).toMatch(/not configured/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // BUG: with no args, resolvePaperTool fills the single-id path from detectPaperId(run.input)
  // first, so `wanted` is never empty and detectPaperIds (multi) never runs. The playbook says
  // resolve_paper "resolves every id in the pasted text"; on the demo input only the arXiv paper
  // is resolved and the dropout DOI is silently dropped.
  bug('resolve_paper with no args resolves every id in the pasted multi-paper input', async () => {
    fakePlatform();
    const run = paperRun({ resources: [] });
    const obs = JSON.parse((await runTool(run, { name: 'resolve_paper', args: {} })).observation);
    expect(obs.count).toBe(2);
  });

  // BUG: line "wanted.length === 1 && detectPaperId(run.input)" then rewrites run.input to the
  // first paper's abstract, so the comparison request ("Compare … with the dropout paper …") is lost.
  bug('resolve_paper keeps a multi-paper paste as the run input', async () => {
    fakePlatform();
    const run = paperRun({ resources: [] });
    await runTool(run, { name: 'resolve_paper', args: {} });
    expect(run.input).toBe(proRun.input);
  });

  // BUG: same overwrite for a short (<200 chars) multi-id paste even when both ids are passed explicitly.
  bug('a short multi-paper paste is not replaced by the first abstract', async () => {
    fakePlatform();
    const input = `Compare arXiv:${ARXIV} with doi:${DOI} on synthetic data`;
    const run = paperRun({ input, resources: [] });
    await runTool(run, { name: 'resolve_paper', args: { papers: [{ arxiv: ARXIV }, { doi: DOI }] } });
    expect(run.input).toBe(input);
  });

  it('single-id helper still returns the arXiv id first', () => {
    expect(detectPaperId(proRun.input)).toEqual({ arxiv: ARXIV });
  });
});

// ---------------------------------------------------------------------------
describe('C4 paper submit gate (lib/agent/verify/prototype.ts)', () => {
  it('accepts a run with CHECK, baseline, scale line, verdict and citations', () => {
    expect(checkPrototype(paperRun())).toEqual({ ok: true });
  });

  it('refuses with no sandbox run', () => {
    const r = checkPrototype(paperRun({ sandbox: undefined }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.feedback).toMatch(/run_sandbox/);
  });

  it('refuses without a CHECK: pass line', () => {
    const r = checkPrototype(paperRun({ sandbox: { ok: true, output: 'test err 0.21 vs shuffled baseline 0.34' } }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.feedback).toMatch(/CHECK: pass/);
  });

  it('refuses a CHECK: fail line', () => {
    const r = checkPrototype(paperRun({ sandbox: { ok: true, output: 'CHECK: fail no peak (vs shuffled baseline)' } }));
    expect(r.ok).toBe(false);
  });

  it('refuses without a baseline number', () => {
    const r = checkPrototype(paperRun({ sandbox: { ok: true, output: 'CHECK: pass peak at n=d (test err 0.21)' } }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.feedback).toMatch(/baseline/);
  });

  it('refuses without a scale line (README has none, run.scale unset)', () => {
    const r = checkPrototype(paperRun({ scale: undefined, files: [{ path: 'reproduce.py', content: 'x' }, { path: 'README.md', content: '# R\nClaim: x' }] }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.feedback).toMatch(/Scale:/);
  });

  it('accepts the scale from run.scale when the README lacks it', () => {
    const r = checkPrototype(paperRun({ scale: 'paper n=10k; this run n=40', files: [{ path: 'README.md', content: '# R' }] }));
    expect(r.ok).toBe(true);
  });

  it('accepts "**Scale (this run vs paper):**" markdown in the README', () => {
    const r = checkPrototype(paperRun({ files: [{ path: 'README.md', content: '**Scale (this run vs paper):** n=40 vs 10k' }] }));
    expect(r.ok).toBe(true);
  });

  it('refuses without a verdict', () => {
    const r = checkPrototype(paperRun({ verdict: undefined }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.feedback).toMatch(/judge_paper/);
  });

  it('refuses citations that were not retrieved', () => {
    const r = checkPrototype(paperRun({ citations: [{ title: 'x', url: 'https://made.up/x' }] }));
    expect(r.ok).toBe(false);
  });

  // Weak spot: the baseline test is a bare keyword search, so a line that says there
  // was NO baseline satisfies it.
  bug('a "no baseline" output does not count as a baseline', () => {
    const r = checkPrototype(paperRun({ sandbox: { ok: true, output: 'CHECK: pass 0.21 (no baseline was run)' } }));
    expect(r.ok).toBe(false);
  });

  it('submit_prototype escalates to request_human on the 3rd refusal; success awaits sign-off', async () => {
    const bad = paperRun({ verdict: undefined });
    for (let i = 0; i < 2; i++) {
      const o = await runTool(bad, { name: 'submit_prototype', args: {} });
      expect(JSON.parse(o.observation).refused).toBe(true);
      expect(o.needsHuman).toBeFalsy();
    }
    const third = await runTool(bad, { name: 'submit_prototype', args: {} });
    expect(third.needsHuman).toBe(true);
    expect(JSON.parse(third.observation).escalate).toBe('request_human');

    const good = paperRun();
    const ok = await runTool(good, { name: 'submit_prototype', args: {} });
    expect(JSON.parse(ok.observation)).toEqual({ ok: true, status: 'awaiting_signoff' });
    expect(good.status).toBe('awaiting_signoff');
    // Sign-off is enforced: finish refuses until the human signs.
    const fin = await runTool(good, { name: 'finish', args: {} });
    expect(JSON.parse(fin.observation).ok).toBe(false);
    const signed = await runTool(good, { name: 'finish', args: { signedOff: true } });
    expect(signed.terminal).toBe(true);
    expect(good.status).toBe('done');
  });
});

// ---------------------------------------------------------------------------
describe('C3 verdict wording and scale cap', () => {
  it('parseVerdict accepts matches/partial/no with a reason and drops empty "missing"', () => {
    const v = parseVerdict(JSON.stringify(proRun.verdict));
    expect(v).toEqual({ ok: true, value: { verdict: 'matches', reason: proRun.verdict.reason } });
    expect(parseVerdict('{"verdict":"yes","reason":"x"}').ok).toBe(false);
    expect(parseVerdict('{"verdict":"no","reason":"  "}').ok).toBe(false);
    expect(parseVerdict('not json').ok).toBe(false);
  });

  it('gateScale caps "matches" at partial and names the Scale line when README has none', () => {
    const v = gateScale({ verdict: 'matches', reason: 'peak 0.21 vs baseline 0.34' }, '# R\nClaim: x');
    expect(v.verdict).toBe('partial');
    expect(v.missing).toBe(SCALE_MISSING);
    expect(v.reason).toMatch(/0\.21.*0\.34/);
  });

  it('gateScale keeps "matches" when README has a Scale: line', () => {
    const v = gateScale({ verdict: 'matches', reason: 'r' }, 'Scale: paper n=10k; this run n=40');
    expect(v.verdict).toBe('matches');
  });

  it('judge_paper stores the verdict with both numbers in the reason', async () => {
    vi.mocked(museVerdict).mockResolvedValue({ ok: true, value: { verdict: 'matches', reason: 'test err 0.21 beats shuffled baseline 0.34' } });
    const run = paperRun({ verdict: undefined });
    const obs = JSON.parse((await runTool(run, { name: 'judge_paper', args: {} })).observation);
    expect(obs.ok).toBe(true);
    expect(run.verdict?.reason).toMatch(/0\.21.*0\.34/);
  });

  it('judge_paper refuses without a sandbox observation', async () => {
    const obs = JSON.parse((await runTool(paperRun({ sandbox: undefined, verdict: undefined }), { name: 'judge_paper', args: {} })).observation);
    expect(obs.ok).toBe(false);
    expect(museVerdict).not.toHaveBeenCalled();
  });

  // Inconsistency: the /paper flow's verdict() applies gateScale, the agent's judge_paper
  // (museVerdict) does not, so the agent can store "matches" with no Scale line. The submit
  // gate still refuses such a run, so this is a wording mismatch, not an export leak.
  bug('agent judge_paper caps matches at partial when the README has no Scale line', async () => {
    vi.mocked(museVerdict).mockResolvedValue({ ok: true, value: { verdict: 'matches', reason: 'r' } });
    const run = paperRun({ scale: undefined, verdict: undefined, files: [{ path: 'README.md', content: '# no scale' }] });
    await runTool(run, { name: 'judge_paper', args: {} });
    expect(run.verdict?.verdict).toBe('partial');
  });
});

// ---------------------------------------------------------------------------
describe('C5 BibTeX', () => {
  it('local fallback (runToBibtex, used by /paper Copy BibTeX) emits one @misc per resource', () => {
    const bib = runToBibtex({ kind: 'paper', claim: proRun.claim, context: [belkin, dropout] });
    expect(bib.match(/@misc\{/g)).toHaveLength(2);
    expect(bib).toContain(belkin.url);
    expect(bib).toContain(dropout.url);
    expect(bib).toMatch(/note=\{OpenIdea Lab paper run; tests: Test error peaks/);
    // Braces in titles are stripped so every entry stays balanced.
    expect(bib).toContain('title={Dropout: A Simple Way}');
    for (const entry of bib.split('\n\n')) {
      expect((entry.match(/\{/g) ?? []).length).toBe((entry.match(/\}/g) ?? []).length);
    }
  });

  it('runToBibtex returns "" when there is no context (button hidden)', () => {
    expect(runToBibtex({ kind: 'paper', context: [] })).toBe('');
  });

  it('agent cite_sources on Free returns the fence message plus a local preview', async () => {
    const obs = JSON.parse((await runTool(paperRun({ planTier: 'free', citations: [] }), { name: 'cite_sources', args: {} })).observation);
    expect(obs.ok).toBe(false);
    expect(obs.preview).toMatch(/^@/);
  });

  it('agent cite_sources on Pro falls back to local BibTeX when platform export answers 402', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('payment required', { status: 402 })));
    const obs = JSON.parse((await runTool(paperRun({ citations: [] }), { name: 'cite_sources', args: {} })).observation);
    expect(obs.ok).toBe(true);
    expect(obs.source).toBe('local_fallback');
    // Note: the agent fallback types papers as @article, unlike runToBibtex's @misc.
    expect(obs.bibtex).toMatch(/@article\{lab0/);
  });
});

// ---------------------------------------------------------------------------
describe('C5 Open in Studio description', () => {
  const base = {
    title: 'Double descent',
    idea: `Paper reproduction. ${proRun.claim}`,
    claim: proRun.claim,
    verdictLine: `matches — ${proRun.verdict.reason}`,
    signoffLine: 'approved',
    scaleLine: 'paper n=10k; this run n=40, 3 s CPU',
    files: [{ path: 'reproduce.py', content: 'print(1)' }],
  };

  it('studioDescription carries claim, scale, verdict and sign-off', () => {
    const d = studioDescription(base);
    expect(d).toContain(`Claim tested: ${proRun.claim}`);
    expect(d).toContain('Scale (this run vs paper): paper n=10k');
    expect(d).toContain('Verdict: matches');
    expect(d).toContain('Researcher sign-off: approved');
    expect(d.length).toBeLessThanOrEqual(2000);
  });

  function studioFake() {
    const sent: { description?: string }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === 'POST' && url.endsWith('/studio/projects')) {
          sent.push(JSON.parse(String(init.body)));
          return new Response(JSON.stringify({ id: 'p1', filesWritten: 1 }), { status: 200 });
        }
        return new Response(JSON.stringify({ files: [{ path: 'reproduce.py' }] }), { status: 200 });
      }),
    );
    return sent;
  }
  const post = (body: unknown) =>
    studioPOST(new Request('http://lab.test/api/lab/studio', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));

  it('POST /api/lab/studio puts claim, verdict and sign-off into the Studio description', async () => {
    const sent = studioFake();
    const res = await post({ ...base, labRunId: 'run1', apiKey: 'oi_user_key_fake' });
    expect(res.status).toBe(200);
    expect(sent[0].description).toContain('Claim tested:');
    expect(sent[0].description).toContain('Verdict: matches');
    expect(sent[0].description).toContain('Researcher sign-off: approved');
  });

  // BUG: the route's zod schema has no scaleLine, so StudioButton's scaleLine is stripped and
  // the Studio description never says what the CPU run cut down versus the paper.
  bug('POST /api/lab/studio keeps the scale line in the description', async () => {
    const sent = studioFake();
    await post({ ...base, labRunId: 'run1', apiKey: 'oi_user_key_fake' });
    expect(sent[0].description).toContain('Scale (this run vs paper)');
  });

  // BUG: flow.tsx passes runId={savedId}, which is null when History could not save
  // (private mode / full storage). StudioButton sends labRunId:null, and the schema's
  // z.string().optional() rejects null, so Open in Studio answers 400 "Bad request".
  // Confirmed live: curl POST :3100/api/lab/studio with "labRunId":null -> 400.
  bug('POST /api/lab/studio accepts labRunId:null (History unavailable)', async () => {
    studioFake();
    const res = await post({ ...base, labRunId: null, apiKey: 'oi_user_key_fake' });
    expect(res.status).toBe(200);
  });

  it('POST /api/lab/studio with labRunId:null currently answers 400 (documents the bug above)', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const res = await post({ ...base, labRunId: null, apiKey: 'oi_user_key_fake' });
    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('agent handoff_studio is refused before submit and on Free', async () => {
    const pre = JSON.parse((await runTool(paperRun(), { name: 'handoff_studio', args: {} })).observation);
    expect(pre.ok).toBe(false);
    const free = JSON.parse((await runTool(paperRun({ planTier: 'free' }), { name: 'handoff_studio', args: {} })).observation);
    expect(free.ok).toBe(false);
  });
});
