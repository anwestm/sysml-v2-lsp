/**
 * Runs the language server, in process, over the OMG SysML v2 release models
 * (`test/fixtures/omg`) with the bundled standard library, and reports for
 * each file what deviates from what a conforming tool gives for these valid
 * models:
 *
 * - `syntax`: syntax errors (there should be none);
 * - `errors`, `warnings`: the server's semantic diagnostics (there should be
 *   no errors; warnings that are style checks, not SysML rules, are `lints`);
 * - `unresolved`: relationships whose target the server does not resolve to
 *   an element (typings, specializations, subsettings, redefinitions,
 *   imports...), KerML 8.2.3.5 / SysML 8.2.3 name resolution;
 * - `unresolvedEnds`: connector, binding, flow, succession, transition and
 *   allocation ends with a part the server does not resolve.
 *
 * The standard library is parsed into the workspace, as one model with the
 * files, so references into it are resolved as KerML specifies, and its own
 * references are checked too (`checkLibrary`).
 *
 * Files are checked in groups, the way the release lays them out as
 * projects: the validation models together (they import each other across
 * folders), each example folder together, and each training file with the
 * other training files that do not declare one of its top-level packages
 * again (lessons import each other's packages, and `Example-1`/`Example-2`
 * variants of one lesson are alternatives).
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { DocumentManager } from '../../server/src/documentManager.js';
import { initLibraryIndex } from '../../server/src/library/libraryIndex.js';
import { SysMLModelProvider } from '../../server/src/model/sysmlModelProvider.js';
import { DiagnosticsProvider } from '../../server/src/providers/diagnosticsProvider.js';
import { SemanticValidator } from '../../server/src/providers/semanticValidator.js';
import type { RegistryRelationship } from '../../server/src/symbols/elementRegistry.js';
import type { SymbolIndexes } from '../../server/src/symbols/symbolTable.js';

export const ROOT = join(__dirname, '..', '..');
export const CORPUS = join(ROOT, 'test', 'fixtures', 'omg');
const LIBRARY = join(ROOT, 'sysml.library');

/** Diagnostics that check modelling style or completeness, not a rule of the SysML or KerML specification. */
export const LINT_CODES: ReadonlySet<string> = new Set([
    'unverified-requirement', 'unsatisfied-requirement', 'unused-definition', 'missing-doc', 'naming-convention',
]);

export interface FileResult {
    syntax: string[];
    errors: string[];
    warnings: string[];
    lints: string[];
    unresolved: string[];
    unresolvedEnds: string[];
}

export interface CorpusResult {
    /** The standard library's own relationships the server does not resolve. */
    library: string[];
    /** By path relative to `test/fixtures/omg`. */
    files: Record<string, FileResult>;
}

function modelFiles(dir: string): string[] {
    return readdirSync(dir).sort().flatMap(name => {
        const path = join(dir, name);
        return statSync(path).isDirectory() ? modelFiles(path) : /\.(sysml|kerml)$/.test(name) ? [path] : [];
    });
}

function uriOf(path: string): string {
    return pathToFileURL(path).toString();
}

/** The names of the packages a file declares at its top level. */
function topLevelPackages(path: string): Set<string> {
    const names = [...readFileSync(path, 'utf8').matchAll(/^(?:standard\s+)?(?:library\s+)?package\s+('[^']*'|[\w$]+)/gm)].map(m => m[1]);
    return new Set(names);
}

/** The groups of files checked together, each with the files whose results it reports. */
export function corpusGroups(): { files: string[]; reported: string[] }[] {
    const groups: { files: string[]; reported: string[] }[] = [];
    const byFolder = new Map<string, string[]>();
    for (const path of modelFiles(CORPUS)) byFolder.set(dirname(path), [...byFolder.get(dirname(path)) ?? [], path]);
    const validation = join(CORPUS, 'sysml', 'validation');
    const validationFiles = modelFiles(validation);
    groups.push({ files: validationFiles, reported: validationFiles });
    const training = join(CORPUS, 'sysml', 'training');
    for (const [folder, files] of byFolder) {
        if (!folder.startsWith(validation) && !folder.startsWith(training)) groups.push({ files, reported: files });
    }
    // A lesson imports the packages of others (`import 'Port Example'::*;`), and variants of one
    // lesson declare the same package again: each file with every other that declares none of its packages.
    // The lessons that share no package are one group; each that redeclares a package is added to them on its own.
    const lessons = modelFiles(training).map(file => ({ file, packages: topLevelPackages(file) }));
    const shared = (a: Set<string>, b: Set<string>) => [...a].some(name => b.has(name));
    const variants = lessons.filter(lesson => lessons.some(other => other !== lesson && shared(lesson.packages, other.packages)));
    const unique = lessons.filter(lesson => !variants.includes(lesson)).map(lesson => lesson.file);
    groups.push({ files: unique, reported: unique });
    for (const variant of variants) groups.push({ files: [variant.file, ...unique], reported: [variant.file] });
    return groups;
}

function open(documents: DocumentManager, path: string): string {
    const uri = uriOf(path);
    documents.parse(TextDocument.create(uri, path.endsWith('.kerml') ? 'kerml' : 'sysml', 1, readFileSync(path, 'utf8')));
    return uri;
}

/** Whether the server resolves a relationship's target, and how it fails if not. */
function resolution(relationship: RegistryRelationship, indexes: SymbolIndexes, documents: DocumentManager): 'resolved' | 'unresolved' | 'ambiguous' {
    const resolver = documents.getWorkspaceSymbolTable().getResolver();
    if (relationship.kind === 'typing' && relationship.conjugated) {
        // `~P` types by P's conjugated port definition, which has no element of its own: P must resolve.
        const origin = (resolver as unknown as { conjugatedOriginOf(r: RegistryRelationship, i: SymbolIndexes): unknown })
            .conjugatedOriginOf(relationship, indexes);
        return origin ? 'resolved' : 'unresolved';
    }
    const result = relationship.specific ? resolver.resolveSpecific(relationship, indexes) : resolver.resolveTarget(relationship, indexes);
    return result.targetId ? 'resolved' : result.ambiguous ? 'ambiguous' : 'unresolved';
}

function describe(relationship: RegistryRelationship, how: string, line: number | undefined): string {
    const specific = relationship.specific ? ` (specific ${relationship.specific.target})` : '';
    return `${line ?? '?'}: ${relationship.kind} ${relationship.target}${specific}${how === 'ambiguous' ? ' [ambiguous]' : ''}`;
}

/** Every relationship declared in `uris` the server does not resolve, by the URI declaring it. */
function unresolvedIn(documents: DocumentManager, uris: ReadonlySet<string>): Map<string, string[]> {
    const indexes = documents.getWorkspaceSymbolTable().getIndexes();
    const found = new Map<string, string[]>();
    for (const relationship of indexes.registry.getRelationships()) {
        const declaration = relationship.declarations.find(d => uris.has(d.uri));
        if (!declaration) continue;
        const how = resolution(relationship, indexes, documents);
        if (how === 'resolved') continue;
        found.set(declaration.uri, [...found.get(declaration.uri) ?? [], describe(relationship, how, declaration.range?.start.line)]);
    }
    return found;
}

const byLine = (a: string, b: string) => (parseInt(a, 10) - parseInt(b, 10)) || a.localeCompare(b);

/** Check every file of the corpus, and the standard library's own references. */
export function checkCorpus(): CorpusResult {
    initLibraryIndex(join(ROOT, 'dist', 'server'), LIBRARY);
    const documents = new DocumentManager();
    const libraryUris = new Set(modelFiles(LIBRARY).map(path => open(documents, path)));
    const library = [...unresolvedIn(documents, libraryUris).entries()]
        .flatMap(([uri, list]) => list.map(entry => `${relative(LIBRARY, decodeURIComponent(new URL(uri).pathname))}:${entry}`))
        .sort();
    const files: Record<string, FileResult> = {};
    for (const group of corpusGroups()) {
        const uris = group.files.map(path => open(documents, path));
        const reported = new Map(group.reported.map(path => [uriOf(path), path]));
        const unresolved = unresolvedIn(documents, new Set(reported.keys()));
        const model = new SysMLModelProvider(documents);
        const syntax = new DiagnosticsProvider(documents);
        const semantic = new SemanticValidator(documents);
        for (const [uri, path] of reported) {
            const diagnostics = semantic.validate(uri).map(d => ({ line: d.range.start.line, code: String(d.code ?? ''), severity: d.severity, message: d.message }));
            const text = (d: { line: number; code: string; message: string }) => `${d.line}: ${d.code} ${d.message}`;
            const ends: string[] = [];
            for (const r of model.getModel(uri, 1, ['elements', 'relationships']).relationships ?? []) {
                for (const [side, chain, path] of [['source', r.sourceChain, r.source], ['target', r.targetChain, r.target]] as const) {
                    if (chain?.some(id => id === null)) ends.push(`${r.range?.start.line ?? '?'}: ${r.type} ${side} ${path}`);
                }
            }
            files[relative(CORPUS, path)] = {
                syntax: syntax.getDiagnostics(uri).map(d => `${d.range.start.line}: ${d.message}`).sort(byLine),
                errors: diagnostics.filter(d => d.severity === 1).map(text).sort(byLine),
                warnings: diagnostics.filter(d => d.severity === 2 && !LINT_CODES.has(d.code)).map(text).sort(byLine),
                lints: diagnostics.filter(d => LINT_CODES.has(d.code)).map(text).sort(byLine),
                unresolved: (unresolved.get(uri) ?? []).sort(byLine),
                unresolvedEnds: [...new Set(ends)].sort(byLine),
            };
        }
        for (const uri of uris) documents.remove(uri);
    }
    return { library, files: Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b))) };
}

/** The file name of a corpus path, for messages. */
export function label(path: string): string {
    return `${basename(dirname(path))}/${basename(path)}`;
}
