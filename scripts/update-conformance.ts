/**
 * Records what the server does with the OMG release models
 * (test/conformance/omg-baseline.json) and writes the summary into
 * CONFORMANCE.md. Run after a change that alters it, then review the diff:
 *
 *   npm run conformance:update
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkCorpus, ROOT } from '../test/conformance/omgCorpus.js';
import { summary } from '../test/conformance/summary.js';

const started = Date.now();
const result = checkCorpus();
writeFileSync(join(ROOT, 'test', 'conformance', 'omg-baseline.json'), `${JSON.stringify(result, null, 1)}\n`);
const doc = join(ROOT, 'CONFORMANCE.md');
const text = readFileSync(doc, 'utf8');
const start = text.indexOf('<!-- summary:start -->');
const end = text.indexOf('<!-- summary:end -->');
if (start < 0 || end < start) throw new Error('CONFORMANCE.md has no summary markers');
writeFileSync(doc, `${text.slice(0, start)}<!-- summary:start -->\n${summary(result)}\n${text.slice(end)}`);
console.log(`Recorded ${Object.keys(result.files).length} files in ${Math.round((Date.now() - started) / 1000)} s.`);
