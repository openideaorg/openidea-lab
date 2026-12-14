import { NextResponse, after } from 'next/server';
import { z } from 'zod';
import { safe } from '@/lib/route';
import { clientIp, sha256 } from '@/lib/access';
import { overBudget } from '@/lib/budget';
import { getLabPlan, LAB_PLANS, LAB_PRO_MAX_PRICE_USD } from '@/lib/lab-plan';
import { applyResume, createRun, getRun, runAgentInBackground } from '@/lib/agent/loop';
import { saveProgress } from '@/lib/agent/progress';
import { takeLabRunSlot } from '@/lib/agent/meter';
import { MAX_PHOTO_CHARS } from '@/lib/agent/tools';
import { keyFor } from '@/lib/env';
import { museRoutingTable, museTaskModelMap } from '@/lib/muse-models';

export const maxDuration = 120;

const Start = z.object({
  action: z.literal('start'),
  kind: z.enum(['idea', 'paper', 'photo']),
  input: z.string().min(5).max(60_000),
  /**
   * Ignored: the plan comes from the server (LAB_PLAN). Older pages still send
   * it, so it stays accepted; trusting it let any visitor pick Pro for free.
   */
  planTier: z.enum(['free', 'pro']).optional(),
  /** data:image/... URL for photo runs; held on the run for segment_photo. */
  image: z.string().startsWith('data:image/').max(MAX_PHOTO_CHARS).optional(),
});

const Resume = z.object({
  action: z.literal('resume'),
  runId: z.string().min(4),
  planApproved: z.boolean().optional(),
  signedOff: z.boolean().optional(),
  humanNote: z.string().max(4000).optional(),
  /** Attach (or replace) the run photo, e.g. after a photo_upload pause. */
  image: z.string().startsWith('data:image/').max(MAX_PHOTO_CHARS).optional(),
  sandbox: z
    .object({
      ok: z.boolean(),
      output: z.string().max(50_000).optional(),
      error: z.string().max(20_000).optional(),
      previewUrl: z.string().max(2000).optional(),
    })
    .optional(),
});

const Get = z.object({
  action: z.literal('get'),
  runId: z.string().min(4),
});

const Body = z.discriminatedUnion('action', [Start, Resume, Get]);

/**
 * Muse-only Lab agent API.
 *
 * `start` and `resume` answer as soon as the run is saved and finish the turns
 * after the response (`after`); the page polls GET until the run settles. A
 * turn can take a minute, and holding one request that long got the
 * connection cut at 60s in front of the dev server ("Failed to fetch").
 *
 * Requires META_API_KEY (Meta Model API / Muse Spark). Operators obtain the
 * key from Cursor / Claude Code Muse configuration ("Configure Claude Code" /
 * Cursor-configured Muse API keys) and set it as META_API_KEY — Lab never
 * invents keys.
 */
export const POST = safe(async (req: Request) => {
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ ok: false, error: 'Bad request' }, { status: 400 });
  const body = parsed.data;

  if (body.action === 'get') {
    const run = await getRun(body.runId);
    if (!run) return NextResponse.json({ ok: false, error: 'Unknown run' }, { status: 404 });
    return NextResponse.json({ ok: true, value: run, plans: LAB_PLANS, maxPriceUsd: LAB_PRO_MAX_PRICE_USD });
  }

  if (!keyFor('meta')) {
    return NextResponse.json(
      {
        ok: false,
        error: 'Muse is not configured. Set META_API_KEY from your Cursor / Claude Code Muse API key.',
        missing: 'META_API_KEY',
      },
      { status: 424 },
    );
  }

  if (body.action === 'start') {
    // Budget first: a start the budget stop refuses must not use up a monthly run.
    const blocked = await overBudget('meta');
    if (blocked) return NextResponse.json({ ok: false, error: blocked, budget: true }, { status: 429 });

    const tier = getLabPlan().tier;
    // One allowance per visitor, not one shared 'anon' bucket that two
    // visitors could use up for everyone. Hashed so raw IPs never become store keys.
    const ownerId = (await sha256(`lab-owner:${clientIp(req)}`)).slice(0, 24);
    const meter = await takeLabRunSlot(tier, ownerId);
    if (!meter.ok) {
      return NextResponse.json({ ok: false, error: meter.error, meter, upgrade: meter.upgrade, plans: LAB_PLANS }, { status: 402 });
    }

    const run = createRun({ kind: body.kind, input: body.input, planTier: tier, image: body.image });
    await saveProgress(run);
    after(() => runAgentInBackground(run));
    return NextResponse.json({
      ok: true,
      value: { run },
      pending: true,
      meter,
      plans: LAB_PLANS,
      maxPriceUsd: LAB_PRO_MAX_PRICE_USD,
      models: museTaskModelMap(),
      routing: museRoutingTable(),
    });
  }

  let run;
  try {
    run = await applyResume(body.runId, {
      planApproved: body.planApproved,
      signedOff: body.signedOff,
      humanNote: body.humanNote,
      image: body.image,
      sandbox: body.sandbox,
    });
  } catch (e) {
    return NextResponse.json({ ok: false, error: e instanceof Error ? e.message : String(e) }, { status: 404 });
  }
  after(() => runAgentInBackground(run));
  return NextResponse.json({ ok: true, value: { run }, pending: true, plans: LAB_PLANS, maxPriceUsd: LAB_PRO_MAX_PRICE_USD });
});

/** Poll a run. Reads cost nothing, so this skips the hourly rate limit the page would otherwise burn while waiting. */
export const GET = safe(
  async (req: Request) => {
    const runId = new URL(req.url).searchParams.get('runId') ?? '';
    const run = runId.length >= 4 ? await getRun(runId) : null;
    if (!run) return NextResponse.json({ ok: false, error: 'Unknown run' }, { status: 404 });
    return NextResponse.json({ ok: true, value: run });
  },
  { spends: false },
);
