/**
 * The server over the OMG SysML v2 release models (`omgCorpus.ts`), compared
 * with what it did when the baseline was recorded
 * (`omg-baseline.json`): a regression fails here, and so does an
 * improvement, so the baseline and CONFORMANCE.md follow every change.
 * After a change that alters the result, run `npm run conformance:update`
 * and review the diff of the baseline.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { checkCorpus, type CorpusResult } from './omgCorpus.js';

const baseline = JSON.parse(readFileSync(join(__dirname, 'omg-baseline.json'), 'utf8')) as CorpusResult;
const UPDATE = 'Run `npm run conformance:update` if the change is intended, and review the baseline\'s diff.';
let result: CorpusResult;

beforeAll(() => { result = checkCorpus(); }, 900000);

describe('OMG SysML v2 release models', () => {
    it('has every file of the baseline, and no other', () => {
        expect(Object.keys(result.files), UPDATE).toEqual(Object.keys(baseline.files));
    });

    it('parses every file without a syntax error', () => {
        expect(Object.entries(result.files).filter(([, r]) => r.syntax.length).map(([path]) => path)).toEqual([]);
    });

    it.each(Object.keys(baseline.files))('%s', path => {
        expect(result.files[path], UPDATE).toEqual(baseline.files[path]);
    });

    it('resolves the standard library\'s own references as recorded', () => {
        expect(result.library, UPDATE).toEqual(baseline.library);
    });
});
