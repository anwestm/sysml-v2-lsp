/**
 * The semantic rules of KerML and SysML v2 the server's name resolution and
 * validation rest on, one test each with the clause it checks, run with the
 * standard library in the model (as `omgCorpus.ts` does).
 *
 * A rule the server does not follow yet is `it.fails`: it is reported, not
 * hidden, and the test fails once the server follows the rule, so the mark
 * is removed with the fix. CONFORMANCE.md lists them.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { DocumentManager } from '../../server/src/documentManager.js';
import { initLibraryIndex } from '../../server/src/library/libraryIndex.js';
import { SemanticValidator } from '../../server/src/providers/semanticValidator.js';
import type { SysMLSymbol } from '../../server/src/symbols/sysmlElements.js';
import { ROOT } from './omgCorpus.js';

const LIBRARY = join(ROOT, 'sysml.library');
let documents: DocumentManager;
let sequence = 0;

function modelFiles(dir: string): string[] {
    return readdirSync(dir).flatMap(name => {
        const path = join(dir, name);
        return statSync(path).isDirectory() ? modelFiles(path) : /\.(sysml|kerml)$/.test(name) ? [path] : [];
    });
}

beforeAll(() => {
    initLibraryIndex(join(ROOT, 'dist', 'server'), LIBRARY);
    documents = new DocumentManager();
    for (const path of modelFiles(LIBRARY)) {
        documents.parse(TextDocument.create(pathToFileURL(path).toString(), path.endsWith('.kerml') ? 'kerml' : 'sysml', 1, readFileSync(path, 'utf8')));
    }
}, 60000);

/** A model of `text` with the standard library, and questions about it. */
function model(text: string, language: 'sysml' | 'kerml' = 'sysml') {
    const uri = `file:///rules/model-${++sequence}.${language}`;
    documents.parse(TextDocument.create(uri, language, 1, text));
    const table = documents.getWorkspaceSymbolTable();
    const indexes = table.getIndexes();
    const resolver = table.getResolver();
    const own = table.getSymbolsForUri(uri);
    const symbol = (qualifiedName: string): SysMLSymbol => {
        const found = own.find(s => s.qualifiedName === qualifiedName);
        if (!found) throw new Error(`No element ${qualifiedName}`);
        return found;
    };
    const result = {
        /** The relationships of the model whose target does not resolve, as `kind target`. */
        unresolved(): string[] {
            return indexes.registry.getRelationships()
                .filter(r => r.declarations.some(d => d.uri === uri))
                .filter(r => {
                    const resolution = r.specific ? resolver.resolveSpecific(r, indexes) : resolver.resolveTarget(r, indexes);
                    return !resolution.targetId && !(r.kind === 'typing' && r.conjugated);
                })
                .map(r => `${r.kind} ${r.target}`);
        },
        /** The qualified names of what `path`, written in `namespace`, resolves to, one per `.`-separated part. */
        path(namespace: string, path: string): (string | undefined)[] {
            return resolver.resolveFeaturePath(symbol(namespace), path, indexes).map(s => s?.qualifiedName ?? s?.name);
        },
        /** The names of the members `type` inherits. */
        inherited(type: string): string[] {
            return resolver.inheritedMembersOf(symbol(type), indexes).map(m => m.symbol.name).sort();
        },
        /** The server's semantic diagnostics of the model, as `code: message`. */
        diagnostics(): string[] {
            return new SemanticValidator(documents).validate(uri).map(d => `${String(d.code)}: ${d.message}`);
        },
        done(): void { documents.remove(uri); },
    };
    return result;
}

/** Run `check` on a model of `text`, then drop the model. */
function on<T>(text: string, check: (m: ReturnType<typeof model>) => T, language: 'sysml' | 'kerml' = 'sysml'): T {
    const m = model(text, language);
    try { return check(m); } finally { m.done(); }
}

describe('Inheritance (KerML 7.3.2, 8.3.3.1.10 inheritedMemberships)', () => {
    it('a usage inherits the features of its definition', () => {
        on(`package P { part def V { attribute mass; } part v : V; }`, m =>
            expect(m.inherited('P::v')).toContain('mass'));
    });

    it('private members are not inherited; protected ones are', () => {
        on(`package P { part def A { private attribute hidden; protected attribute shared; } part def B :> A; }`, m =>
            expect(m.inherited('P::B')).toEqual(['shared']));
    });

    it('a redefined feature is not inherited (KerML 8.3.3.1.10, removeRedefinedFeatures)', () => {
        on(`package P { part def A { attribute x; attribute y; } part def B :> A { attribute :>> x; } }`, m =>
            expect(m.inherited('P::B')).toEqual(['y']));
    });

    it('an end redefines the end at its position of each general (checkFeatureEndRedefinition)', () => {
        on(`package P { part def T; connection def C { end a : T; end b : T; } connection c : C { end x : T; end y : T; } }`, m =>
            expect(m.inherited('P::c')).not.toContain('a'));
    });

    it('a parameter redefines the parameter at its position (checkFeatureParameterRedefinition)', () => {
        on(`package P { action def D { in i; out o; } action d : D { in i2; out o2; } }`, m =>
            expect(m.inherited('P::d')).toEqual([]));
    });

    it('a result parameter redefines the general\'s result (checkFunctionResultParameterRedefinition)', () => {
        on(`package P { calc def F { return r; } calc f : F { return s; } }`, m =>
            expect(m.inherited('P::f')).not.toContain('r'));
    });

    it('a conjugated port definition has the features of the original (SysML 8.3.12.3)', () => {
        on(`package P { port def F { out item fuel; } part t { port p : ~F; } part s { part u :> t; bind u.p.fuel = u.p.fuel; } }`, m =>
            expect(m.path('P::s', 'u.p.fuel').every(Boolean)).toBe(true));
    });
});

describe('Implied specializations from the library (KerML 8.4.4, SysML 8.4)', () => {
    it.fails('a part definition is a Parts::Part, so it has the features of an occurrence (checkPartDefinitionSpecialization)', () => {
        on(`package P { part def V; part v : V; occurrence o :> v.timeSlices; }`, m =>
            expect(m.unresolved()).toEqual([]));
    });

    it.fails('an action has start and done (checkActionUsageSpecialization, Actions::Action)', () => {
        on(`package P { action a { action x; first start then x; then done; } }`, m =>
            expect(m.path('P::a', 'start').every(Boolean)).toBe(true));
    });

    it.fails('a class in KerML is an Occurrences::Occurrence, so it has timeSlices (checkClassSpecialization)', () => {
        on(`package P { class C { portion t :> timeSlices; } }`, m => expect(m.unresolved()).toEqual([]), 'kerml');
    });

    it.fails('a metadata definition has annotatedElement (Metaobjects::Metaobject)', () => {
        on(`package P { metadata def M { :> annotatedElement : SysML::PartUsage; } }`, m =>
            expect(m.unresolved()).toEqual([]));
    });

    it.fails('an event occurrence of a message has sourceEvent (Transfers::Transfer)', () => {
        on(`package P { part def A; occurrence def I { part a : A; part b : A; message m from a to b; event m.sourceEvent; } }`, m =>
            expect(m.unresolved()).toEqual([]));
    });
});

describe('Name resolution (KerML 8.2.3.5, SysML 7.5)', () => {
    it('a membership import makes the element visible; a namespace import its members (7.5.3)', () => {
        on(`package P { package Q { part def A; part def B; } package R { private import Q::A; part a : A; }
            package S { private import Q::*; part b : B; } }`, m => expect(m.unresolved()).toEqual([]));
    });

    it('a recursive import makes nested members visible (7.5.3, ::**)', () => {
        on(`package P { package Q { package N { part def A; } } package R { private import Q::**; part a : A; } }`, m =>
            expect(m.unresolved()).toEqual([]));
    });

    it('a private import is not re-exported; a public one is (7.5.3)', () => {
        on(`package P { package Q { part def A; } package Priv { private import Q::*; } package Pub { public import Q::*; }
            package Use { part ok : Pub::A; part no : Priv::A; } }`, m =>
            expect(m.unresolved()).toEqual(['typing Priv::A']));
    });

    it('an owned member hides an imported one of the same name (KerML 7.2.5.4)', () => {
        on(`package P { package Q { part def A; } package R { private import Q::*; part def A { attribute own; } part a : A; } }`, m =>
            expect(m.inherited('P::R::a')).toEqual(['own']));
    });

    it('an alias names its element (7.5.3)', () => {
        on(`package P { part def Engine; alias E for Engine; part e : E; }`, m => expect(m.unresolved()).toEqual([]));
    });

    it('a short name names its element (7.2.2)', () => {
        on(`package P { part def <EN> Engine; part e : EN; }`, m => expect(m.unresolved()).toEqual([]));
    });

    it('a global name starts at the root namespace (KerML 7.2.5.1, $::)', () => {
        on(`package P { part def A; package Q { part def A; part x : $::P::A; } }`, m => expect(m.unresolved()).toEqual([]));
    });

    it('a feature chain goes through the types of its features (KerML 7.3.4.6)', () => {
        on(`package P { part def W { attribute m; } part def C { part w : W; } part c : C { attribute total = w.m; } }`, m =>
            expect(m.path('P::c', 'w.m').every(Boolean)).toBe(true));
    });

    it('a redefined feature is found in the generals of the redefining feature\'s owner (KerML 8.2.3.5.1)', () => {
        on(`package P { part def A { attribute x; } part def B :> A { attribute x2 :>> x; } }`, m =>
            expect(m.unresolved()).toEqual([]));
    });

    it('an enumeration literal is named through its enumeration definition (7.8.3)', () => {
        on(`package P { enum def Color { enum red; enum green; } attribute c : Color = Color::red; part p { attribute c2 : Color = Color::green; } }`, m =>
            expect(m.unresolved()).toEqual([]));
    });

    it('a subject redefines the subject of the general requirement (SysML checkRequirementUsageSubjectRedefinition)', () => {
        on(`package P { part def V; requirement def R { subject v : V; } requirement r : R { subject w : V; } }`, m =>
            expect(m.inherited('P::r')).not.toContain('v'));
    });
});

describe('Validation of valid models (no false diagnostics)', () => {
    it('redefining an inherited feature of the same name is not an ambiguous name', () => {
        on(`package P { part def A { ref attribute position; } part a : A { :>> position = 1; } }`, m =>
            expect(m.diagnostics().filter(d => d.startsWith('ambiguous-namespace-name'))).toEqual([]));
    });

    it('features of the same name in sibling snapshots are not ambiguous (KerML 8.3.2.4.3 distinguishability is per namespace)', () => {
        on(`package P { individual part def V { attribute t; } individual part v : V {
                snapshot s0 { :>> t = 0; }
                snapshot s1 { :>> t = 1; } } }`, m =>
            expect(m.diagnostics().filter(d => d.startsWith('ambiguous-namespace-name'))).toEqual([]));
    });

    it('a snapshot or time slice redefines the features of the occurrence it is a portion of (SysML 7.9.4)', () => {
        on(`package P { part def W; individual part def V { attribute t; part w : W; } individual part v : V {
                snapshot s0 { :>> t = 0; }
                timeslice part s1 { snapshot w0 :>> w; } } }`, m =>
            expect(m.unresolved()).toEqual([]));
    });

    it('a feature chain in a constraint through typed features is resolved', () => {
        on(`package P { part def W { attribute m; } part def C { part w : W; assert constraint { w.m > 0 } } }`, m =>
            expect(m.diagnostics().filter(d => d.startsWith('unresolved-constraint-reference'))).toEqual([]));
    });

    it('a word in a comment is not a type', () => {
        on(`package P { /* Note: Value properties are constants. */ attribute speed = 3; }`, m =>
            expect(m.diagnostics().filter(d => d.startsWith('unresolved-type'))).toEqual([]));
    });

    it('a constraint with only documentation, and no expression, is valid (SysML 7.19.2: the expression is optional)', () => {
        on(`package P { requirement r { assume constraint { doc /* the vehicle is at its start */ } } }`, m =>
            expect(m.diagnostics().filter(d => d.startsWith('invalid-constraint-body'))).toEqual([]));
    });

    it('a constraint body with documentation is valid (SysML 7.19.2)', () => {
        on(`package P { attribute x = 1; constraint def C { doc /* x is small */ x < 10 } }`, m =>
            expect(m.diagnostics().filter(d => d.startsWith('invalid-constraint-body'))).toEqual([]));
    });
});
