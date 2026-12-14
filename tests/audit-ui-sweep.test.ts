import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * UI sweep (audit lane): static checks over every page in app/.
 * The live curl sweep is in the audit report; these pin what can be read from source.
 */

const ROOT = join(__dirname, '..');
const APP = join(ROOT, 'app');

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

const pages = walk(APP)
  .filter((p) => p.endsWith('/page.tsx') && !p.includes('/api/'))
  .map((p) => '/' + relative(APP, p).replace(/\/?page\.tsx$/, ''))
  .map((r) => (r === '/' ? '/' : r.replace(/\/$/, '')))
  .sort();

const src = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');
const uiFiles = walk(APP).filter((p) => p.endsWith('.tsx'));

describe('page inventory', () => {
  it('has exactly the pages the handoff names', () => {
    expect(pages).toEqual(['/', '/agent', '/demo/paid', '/enter', '/history', '/idea', '/paper', '/photo', '/usage']);
  });

  it('every internal nav link in the layout points at a real page', () => {
    const hrefs = [...src('app/layout.tsx').matchAll(/href="(\/[^"?]*)/g)].map((m) => m[1]);
    expect(hrefs.length).toBeGreaterThan(5);
    for (const h of hrefs) expect(pages, h).toContain(h);
  });

  it('every internal href on the home page resolves to a page', () => {
    const home = src('app/page.tsx');
    const hrefs = [...home.matchAll(/(?:href[:=]\s*["'`])(\/[^"'`?]*)/g)].map((m) => m[1]);
    for (const h of hrefs) expect(pages, h).toContain(h);
  });

  it('the html element declares a language', () => {
    expect(src('app/layout.tsx')).toMatch(/<html lang="en">/);
  });
});

describe('accessibility basics in source', () => {
  it('every <img> has an alt', () => {
    for (const f of uiFiles) {
      for (const m of readFileSync(f, 'utf8').matchAll(/<img\b[^>]*>/g)) {
        expect(m[0], relative(ROOT, f)).toMatch(/\balt=/);
      }
    }
  });

  it('every page (except usage error states) renders an h1', () => {
    const pageSources: Record<string, string> = {
      '/': 'app/page.tsx',
      '/agent': 'app/agent/page.tsx',
      '/demo/paid': 'app/demo/paid/page.tsx',
      '/enter': 'app/enter/page.tsx',
      '/history': 'app/history/page.tsx',
      '/idea': 'app/flow.tsx',
      '/paper': 'app/flow.tsx',
      '/photo': 'app/photo/PhotoFlow.tsx',
      '/usage': 'app/usage/page.tsx',
    };
    for (const [route, file] of Object.entries(pageSources)) expect(src(file), route).toMatch(/<h1\b/);
  });

  it('svg graph has role=img with a label', () => {
    expect(src('app/graph-view.tsx')).toMatch(/role="img" aria-label="/);
  });

  // Documents a finding: these text controls carry only a placeholder, no <label> / aria-label.
  // Placeholders vanish on input and are a weak accessible name (WCAG 1.3.1 / 3.3.2).
  it('lists the form controls with no label or aria-label (finding, kept as an inventory)', () => {
    const unlabeled: string[] = [];
    for (const f of uiFiles) {
      const s = readFileSync(f, 'utf8');
      for (const m of s.matchAll(/<(input|textarea|select)\b[\s\S]*?\/?>/g)) {
        const tag = m[0];
        const before = s.slice(0, m.index!);
        const insideLabel = before.lastIndexOf('<label') > before.lastIndexOf('</label>');
        if (!/aria-label|aria-labelledby/.test(tag) && !insideLabel) unlabeled.push(`${relative(ROOT, f)}:${m[1]}`);
      }
    }
    expect(unlabeled.sort()).toEqual([
      'app/agent/page.tsx:textarea',
      'app/demo/paid/page.tsx:textarea',
      'app/enter/page.tsx:input',
      'app/flow.tsx:textarea',
      'app/photo/PhotoFlow.tsx:input',
      'app/studio-button.tsx:input',
    ]);
  });

  // Documents a finding: file inputs wrapped in a styled <label> are display:none ("hidden"),
  // so they cannot be reached with Tab; keyboard users cannot import a run or attach a photo.
  it('file inputs hidden with display:none (finding)', () => {
    const hidden = uiFiles
      .filter((f) => /type="file"[\s\S]{0,120}className="hidden"/.test(readFileSync(f, 'utf8')))
      .map((f) => relative(ROOT, f))
      .sort();
    expect(hidden).toEqual(['app/agent/page.tsx', 'app/history/page.tsx']);
  });
});

describe('passcode gate keeps the deep link', () => {
  // Finding: middleware builds next= from pathname only, so /idea?q=... ("Build this" links)
  // and /demo/paid?step=paid lose their query after the passcode. Live: :3101 /idea?q=test -> /enter?next=%2Fidea.
  it.skip('next= carries the query string (fails today: middleware.ts:29 uses pathname only)', () => {
    expect(src('middleware.ts')).toMatch(/encodeURIComponent\(pathname \+ req\.nextUrl\.search\)/);
  });

  it('middleware exists and gates on LAB_PASSCODE', () => {
    expect(existsSync(join(ROOT, 'middleware.ts'))).toBe(true);
    expect(src('middleware.ts')).toMatch(/LAB_PASSCODE/);
  });
});
