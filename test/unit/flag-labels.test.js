// Every data-quality flag carries a short label for the Results table pill (the long text stays for reports).
import '../helpers/tmpdata.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { labGroups } from '../../src/stats.js';
import { lhRun } from '../helpers/factory.js';

const flagsOf = (runs) => labGroups(runs, { unstableCvPct: 10 })[0].flags;
const lcps = [2000, 2010, 1990, 2005, 1995];
const clean = () => lcps.map((lcp) => lhRun({ lcp }));

test('a busy test machine reads "Busy host", not the whole sentence', () => {
  const runs = clean(); runs[2].env.benchmarkIndex = 1200;
  const f = flagsOf(runs).find((x) => /test machine speed/.test(x.text));
  assert.equal(f.short, 'Busy host');
  assert.match(f.text, /1 run with test machine speed more than 20% from the median/, 'the long text is kept for reports and tooltips');
});

test('unstable, thin, retried and mixed-version tests each get a short label of at most three words', () => {
  const unstable = flagsOf([1000, 2000, 3000, 1500, 2500].map((lcp) => lhRun({ lcp })));
  assert.equal(unstable.find((x) => /^Unstable/.test(x.text)).short, 'Unstable');
  assert.equal(flagsOf([lhRun({ lcp: 2000 }), lhRun({ lcp: 2100 })]).find((x) => /low confidence/.test(x.text)).short, 'Low confidence');
  const retried = [...clean(), lhRun({ ok: false })];
  assert.equal(flagsOf(retried).find((x) => /retried or excluded/.test(x.text)).short, 'Retries');
  const mixed = clean(); mixed[0].env.chromeVersion = '142.0.0.0'; mixed[1].env.lighthouseVersion = '13.6.0';
  const all = flagsOf(mixed);
  assert.equal(all.find((x) => /Mixed Chrome/.test(x.text)).short, 'Mixed Chrome');
  assert.equal(all.find((x) => /Mixed Lighthouse/.test(x.text)).short, 'Mixed Lighthouse');
  for (const x of all) assert.ok(x.short && x.short.split(' ').length <= 3, x.text);
});
