import type { CorpusResult, FileResult } from './omgCorpus.js';

const CHECKS: [keyof FileResult, string][] = [
    ['syntax', 'Syntax errors'],
    ['errors', 'Semantic errors'],
    ['warnings', 'Semantic warnings'],
    ['unresolved', 'Unresolved relationship targets'],
    ['unresolvedEnds', 'Unresolved connector, flow and succession ends'],
    ['lints', 'Style hints (not SysML rules)'],
];

/** The kind of an entry: the diagnostic code, or the relationship kind. */
function kindOf(check: keyof FileResult, entry: string): string {
    const rest = entry.replace(/^\S+: /, '');
    if (check === 'syntax') return 'syntax error';
    const kind = rest.split(' ')[0];
    return check === 'unresolved' && rest.includes('[ambiguous]') ? `${kind} (ambiguous)` : kind;
}

/** The summary table of a corpus result, as Markdown. */
export function summary(result: CorpusResult): string {
    const files = Object.entries(result.files);
    const folders = ['sysml/examples', 'sysml/training', 'sysml/validation', 'kerml/examples'];
    const lines = [
        `${files.length} files. Files without syntax errors, semantic errors or unresolved references: `
        + `${files.filter(([, r]) => !r.syntax.length && !r.errors.length && !r.unresolved.length && !r.unresolvedEnds.length).length}.`,
        '',
        `| Check | ${folders.join(' | ')} | Files | Total |`,
        `|---|${folders.map(() => '---:').join('|')}|---:|---:|`,
    ];
    for (const [check, title] of CHECKS) {
        const per = folders.map(folder => files.filter(([path]) => path.startsWith(folder)).reduce((n, [, r]) => n + r[check].length, 0));
        lines.push(`| ${title} | ${per.join(' | ')} | ${files.filter(([, r]) => r[check].length).length} | ${per.reduce((a, b) => a + b, 0)} |`);
    }
    lines.push('', `Standard library, its own unresolved relationship targets: ${result.library.length}.`, '', '| Kind | Count |', '|---|---:|');
    const kinds = new Map<string, number>();
    for (const [, r] of files) {
        for (const check of ['errors', 'warnings', 'unresolved', 'unresolvedEnds'] as const) {
            for (const entry of r[check]) kinds.set(`${check === 'errors' ? 'error' : check === 'warnings' ? 'warning' : check === 'unresolved' ? 'unresolved' : 'unresolved end'}: ${kindOf(check, entry)}`, (kinds.get(`${check === 'errors' ? 'error' : check === 'warnings' ? 'warning' : check === 'unresolved' ? 'unresolved' : 'unresolved end'}: ${kindOf(check, entry)}`) ?? 0) + 1);
        }
    }
    for (const [kind, count] of [...kinds].sort((a, b) => b[1] - a[1])) lines.push(`| ${kind} | ${count} |`);
    return lines.join('\n');
}
