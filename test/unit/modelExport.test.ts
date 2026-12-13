import { describe, expect, it } from 'vitest';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { DocumentManager } from '../../server/src/documentManager.js';
import { SysMLModelProvider } from '../../server/src/model/sysmlModelProvider.js';
import type { RelationshipDTO, SysMLElementDTO } from '../../server/src/model/sysmlModelTypes.js';

/**
 * What `sysml/model` reports for the constructs a diagram needs that have no
 * element of their own, or whose details the element did not carry:
 * bindings, n-ary and multiplicity-bearing connector ends, aliases, metadata
 * values, state actions, transitions' guards and effects, target and entry
 * transitions, and filter expressions as written.
 */
function model(text: string) {
    const uri = 'test://export.sysml';
    const documents = new DocumentManager();
    documents.parse(TextDocument.create(uri, 'sysml', 1, text));
    return new SysMLModelProvider(documents).getModel(uri, 1);
}

function find(elements: SysMLElementDTO[], name: string, type?: string): SysMLElementDTO | undefined {
    for (const element of elements) {
        if (element.name === name && (type === undefined || element.type === type)) return element;
        const found = find(element.children, name, type);
        if (found) return found;
    }
    return undefined;
}

function relationships(text: string, type: string): RelationshipDTO[] {
    return (model(text).relationships ?? []).filter(r => r.type === type);
}

describe('model export of diagram details', () => {
    describe('binding connectors (SysML 8.2.2.13.3 BindingConnectorAsUsage)', () => {
        const text = `package P {
    part def A { port p; }
    part sys {
        part a : A; part b : A;
        bind a.p = b.p;
        binding named bind a = b;
    }
}`;

        it('reports `bind a = b;` as a binding owned by the element declaring it', () => {
            const sys = find(model(text).elements!, 'sys')!;
            const bindings = relationships(text, 'binding');
            expect(bindings).toContainEqual({ type: 'binding', language: 'sysml', source: 'a.p', target: 'b.p', ownerId: sys.symbolId });
            expect(bindings).toContainEqual({ type: 'binding', language: 'sysml', source: 'a', target: 'b', name: 'named', ownerId: sys.symbolId });
        });

        it('lists the bindings among the owner\'s own relationships, not a nested element\'s', () => {
            const elements = model(text).elements!;
            expect(find(elements, 'sys')!.relationships.filter(r => r.type === 'binding')).toHaveLength(2);
            expect(find(elements, 'a')!.relationships.filter(r => r.type === 'binding')).toHaveLength(0);
        });
    });

    describe('connector ends (SysML 8.2.2.13.2)', () => {
        const text = `package P {
    part def A { port p; }
    part sys {
        part a : A; part b : A; part c : A;
        connection bus connect (a.p, b.p, c.p);
        connection cx connect [1] a.p to [0..*] b.p;
        connection roles connect (lead ::> a, [1] follower ::> b, c);
        connection quoted connect ('end one' ::> a, b);
    }
}`;

        it('reports every end of an n-ary connection, which has no connection relationship', () => {
            const bus = find(model(text).elements!, 'bus')!;
            expect(bus.ends).toEqual([{ path: 'a.p' }, { path: 'b.p' }, { path: 'c.p' }]);
            expect(relationships(text, 'connection').some(r => r.name === 'bus')).toBe(false);
        });

        it('reports the names ends declare (`name ::> path`), as roles of the connection', () => {
            expect(find(model(text).elements!, 'roles')!.ends).toEqual([
                { path: 'a', name: 'lead' }, { path: 'b', name: 'follower', multiplicity: '[1]' }, { path: 'c' },
            ]);
            expect(find(model(text).elements!, 'quoted')!.ends).toEqual([{ path: 'a', name: 'end one' }, { path: 'b' }]);
            expect(find(model(text).elements!, 'bus')!.ends!.some(end => 'name' in end)).toBe(false);
        });

        it('reports a binary connection whose ends declare multiplicities, with them', () => {
            expect(find(model(text).elements!, 'cx')!.ends).toEqual([
                { path: 'a.p', multiplicity: '[1]' }, { path: 'b.p', multiplicity: '[0..*]' },
            ]);
            expect(relationships(text, 'connection')).toContainEqual(expect.objectContaining({
                name: 'cx', source: 'a.p', target: 'b.p', sourceMultiplicity: '[1]', targetMultiplicity: '[0..*]',
            }));
        });
    });

    it('reports an alias\'s target (KerML 8.2.3.4.4 AliasMember)', () => {
        const alias = find(model(`package P { part def A; alias AA for P::A; }`).elements!, 'AA')!;
        expect(alias.attributes['aliasTarget']).toBe('P::A');
    });

    it('reports the metadata usages a body declares, with their values as written (SysML 8.2.2.27)', () => {
        const view = find(model(`package P {
    enum def StatusKind { Draft; }
    metadata def ProjectInfo { attribute author : ScalarValues::String; attribute status : StatusKind; }
    metadata def Safety;
    view v {
        @ProjectInfo { author = "John Doe"; :>> status = StatusKind::Draft; }
        metadata s : Safety;
        expose P::*;
    }
}`).elements!, 'v')!;
        expect(view.metadata).toEqual([
            { definition: 'ProjectInfo', values: [{ feature: 'author', value: '"John Doe"' }, { feature: 'status', value: 'StatusKind::Draft' }] },
            { name: 's', definition: 'Safety', values: [] },
        ]);
    });

    describe('states (SysML 8.2.2.18)', () => {
        const text = `package P {
    attribute def Sig;
    state def Machine {
        entry; then off;
        state off { entry action initialize; do action idle; exit action shutdown; }
        state on; accept Sig if ready do action beep then off;
        state idle { entry; if ready then sub1; state sub1; }
        transition t1 first off accept Sig if ready do action blink then on;
        transition first on accept after 5 [SI::s] then off;
        attribute ready : ScalarValues::Boolean;
    }
}`;

        it('reports a state\'s entry, do and exit actions in order, and marks their usages', () => {
            const elements = model(text).elements!;
            expect(find(elements, 'off')!.stateActions).toEqual([
                { kind: 'entry', text: 'action initialize' },
                { kind: 'do', text: 'action idle' },
                { kind: 'exit', text: 'action shutdown' },
            ]);
            expect(find(elements, 'initialize')!.attributes['stateAction']).toBe('entry');
            expect(find(elements, 'idle', 'perform action')!.attributes['stateAction']).toBe('do');
            expect(find(elements, 'shutdown')!.attributes['stateAction']).toBe('exit');
        });

        it('reports a transition usage\'s trigger, guard and effect as written', () => {
            const t1 = find(model(text).elements!, 't1')!;
            expect(t1.attributes).toMatchObject({ trigger: 'Sig', guard: 'ready', effect: 'action blink' });
            expect(relationships(text, 'transition')).toContainEqual(expect.objectContaining({
                source: 'off', target: 'on', trigger: 'Sig', guard: 'ready', effect: 'action blink', symbolId: t1.symbolId,
            }));
        });

        it('keeps the spaces of a trigger as written', () => {
            expect(relationships(text, 'transition')).toContainEqual(expect.objectContaining({
                source: 'on', target: 'off', trigger: 'after 5 [SI::s]', name: 'after 5 [SI::s]',
            }));
        });

        it('reports a transition written after a state, owned by the state\'s owner (TargetTransitionUsage)', () => {
            const machine = find(model(text).elements!, 'Machine')!;
            expect(relationships(text, 'transition')).toContainEqual({
                type: 'transition', language: 'sysml', source: 'on', target: 'off',
                name: 'Sig', trigger: 'Sig', guard: 'ready', effect: 'action beep', ownerId: machine.symbolId,
            });
        });

        it('reports entry transitions, with their guard (EntryTransitionMember)', () => {
            const elements = model(text).elements!;
            const entries = relationships(text, 'entryTransition');
            expect(entries).toContainEqual({
                type: 'entryTransition', language: 'sysml', source: 'Machine', sourceId: find(elements, 'Machine')!.symbolId, target: 'off',
            });
            expect(entries).toContainEqual({
                type: 'entryTransition', language: 'sysml', source: 'idle', sourceId: find(elements, 'idle', 'state')!.symbolId, target: 'sub1', guard: 'ready',
            });
        });
    });

    it('reports view filters as written, spaces kept', () => {
        const view = find(model(`package Q { metadata def Safety; view v { expose Q::**; filter @Safety or not (@Safety and true); } }`).elements!, 'v')!;
        expect(view.attributes['viewFilters']).toBe('@Safety or not (@Safety and true)');
    });

    it('reports a parallel state (SysML 8.2.2.18.2)', () => {
        const elements = model(`package P { state s parallel { state a; state b; } state def T parallel { state c; } state u { state d; } }`).elements!;
        expect(find(elements, 's')!.attributes['isParallel']).toBe(true);
        expect(find(elements, 'T')!.attributes['isParallel']).toBe(true);
        expect(find(elements, 'u')!.attributes['isParallel']).toBeUndefined();
    });

    describe('successions in an action body (SysML 8.2.2.17.2-3)', () => {
        const owner = (text: string, name: string) => find(model(text).elements!, name)!.symbolId;
        const succ = (source: string, target: string, ownerId: string, extra: Partial<RelationshipDTO> = {}) =>
            ({ type: 'succession', language: 'sysml', source, target, ...extra, ownerId });

        it('reports `first a then b;` and `first start;` with the shorthand `then x;` after a node', () => {
            const text = `package P { action a0 {
    action a1; action a2;
    first start then a1;
    first a1 then a2;
    first a2 then done;
} action b0 { first start; then action b1; then action b2; } }`;
            const all = relationships(text, 'succession');
            const a0 = owner(text, 'a0'); const b0 = owner(text, 'b0');
            expect(all).toEqual([
                succ('start', 'a1', a0), succ('a1', 'a2', a0), succ('a2', 'done', a0),
                succ('start', 'b1', b0), succ('b1', 'b2', b0),
            ]);
        });

        it('reports control nodes, guarded and else successions, and names unnamed nodes by keyword', () => {
            const text = `package P { action c {
    first start;
    then fork fork1;
        then a1;
        then a2;
    action a1; then join1;
    action a2; then join1;
    join join1;
    then decide;
        if g1 then a3;
        else a4;
    action a4;
    action a3; then terminate;
} }`;
            const c = owner(text, 'c');
            expect(relationships(text, 'succession')).toEqual([
                succ('start', 'fork1', c), succ('fork1', 'a1', c), succ('fork1', 'a2', c),
                succ('a1', 'join1', c), succ('a2', 'join1', c),
                succ('join1', 'decide#1', c),
                succ('decide#1', 'a3', c, { guard: 'g1' }), succ('decide#1', 'a4', c, { isElse: true }),
                succ('a3', 'terminate#1', c),
            ]);
        });

        it('reports `state a; then state b;` in a state body as a succession', () => {
            const text = `package P { state def S { state idle; then state active; then state fault; } }`;
            const s = owner(text, 'S');
            expect(relationships(text, 'succession')).toEqual([succ('idle', 'active', s), succ('active', 'fault', s)]);
        });

        it('reports `succession first a if g then b;` with its guard', () => {
            const text = `package P { action c { action a1; action a2; succession first a1 if x > 1 then a2; } }`;
            expect(relationships(text, 'succession')).toEqual([succ('a1', 'a2', owner(text, 'c'), { guard: 'x > 1' })]);
        });
    });
});

describe('send and accept action usages', () => {
    it('exports them with what they send or accept', () => {
        const result = model(`package P {
    item def Reply;
    action a {
        part server;
        action start;
        then send Reply() to server;
        then accept r : Reply;
    }
}`);
        const send = find(result.elements ?? [], '', 'send action');
        const accept = find(result.elements ?? [], 'r', 'accept action');
        expect(send?.attributes?.actionExpression).toBe('Reply() to server');
        expect(accept?.attributes?.actionExpression).toBe('r : Reply');
        expect(accept?.attributes?.partType, 'the payload\'s type is not the action\'s').toBeUndefined();
    });

    it('reports a state\'s entry send and do accept as its state actions', () => {
        const result = model(`package P {
    item def Reply;
    state def S {
        part server;
        entry send Reply() to server;
        do accept rr : Reply;
    }
}`);
        expect(find(result.elements ?? [], '', 'send action')?.attributes?.stateAction).toBe('entry');
        expect(find(result.elements ?? [], 'rr', 'accept action')?.attributes?.stateAction).toBe('do');
    });
});

describe('assign, if and loop action usages', () => {
    const text = `package P {
    action a {
        in attribute n : Integer;
        attribute x : Integer;
        attribute y : Integer;
        first start;
        then assign x := 1;
        then action loop1 loop {
            assign y := 2*x;
            then assign x := x + 1;
        } until x >= 10;
        then action loop2 while x < 10 {
            assign y := 2*x;
        }
        then action forLoop1 for i : Integer in 1..n {
            assign y := y + i;
        }
        then action ifThenElse if x >= 20 {
            assign y := 100;
        } else {
            assign y := 0;
        }
        then done;
    }
}`;

    it('exports each with its expression, conditions, iterator and body', () => {
        const elements = model(text).elements ?? [];
        expect(find(elements, '', 'assign action')?.attributes?.actionExpression).toBe('x := 1');
        const loop1 = find(elements, 'loop1', 'while loop action');
        expect(loop1?.attributes?.untilCondition).toBe('x >= 10');
        expect(loop1?.attributes?.body).toBe('assign y := 2*x\nthen assign x := x + 1');
        expect(find(elements, 'loop2', 'while loop action')?.attributes?.whileCondition).toBe('x < 10');
        const forLoop = find(elements, 'forLoop1', 'for loop action');
        expect(forLoop?.attributes?.forIterator).toBe('i : Integer in 1..n');
        // The iterator's type and the `in` before the range are not the loop's own type and direction.
        expect(forLoop?.attributes?.partType).toBeUndefined();
        expect(forLoop?.attributes?.direction).toBeUndefined();
        const ifThenElse = find(elements, 'ifThenElse', 'if action');
        expect(ifThenElse?.attributes?.ifCondition).toBe('x >= 20');
        expect(ifThenElse?.attributes?.body).toBe('assign y := 100');
        expect(ifThenElse?.attributes?.elseBody).toBe('assign y := 0');
    });

    it('names them in successions by their own names', () => {
        const successions = relationships(text, 'succession').map(r => `${r.source}->${r.target}`);
        expect(successions).toEqual(expect.arrayContaining([
            'start->assign#1', 'assign#1->loop1', 'loop1->loop2', 'loop2->forLoop1', 'forLoop1->ifThenElse', 'ifThenElse->done',
        ]));
    });

    it('numbers unnamed ones as actions, not after a for loop\'s variable', () => {
        const unnamed = `package P {
    action a {
        in attribute x : Integer;
        first start;
        then if x < 0 { assign x := -x; }
        then for i : Integer in 1..3 { assign x := x + i; }
        then done;
    }
}`;
        const forLoop = (model(unnamed).elements ?? []).flatMap(function all(e): typeof e[] { return [e, ...(e.children ?? []).flatMap(all)]; })
            .find(e => e.type === 'for loop action');
        expect(forLoop?.name ?? '').toBe('');
        const successions = relationships(unnamed, 'succession').map(r => `${r.source}->${r.target}`);
        expect(successions).toEqual(expect.arrayContaining(['start->action#1', 'action#1->action#2', 'action#2->done']));
    });
});

describe('connection end multiplicities', () => {
    it('reports the multiplicity written after end as the end\'s multiplicity', () => {
        const elements = model(`package P {
    part def A;
    part def B;
    connection def C {
        end [0..1] part end1 : A;
        end [1..*] part end2 : B;
        end part end3 : B;
    }
}`).elements ?? [];
        expect(find(elements, 'end1', 'part')?.attributes?.multiplicity).toBe('0..1');
        expect(find(elements, 'end2', 'part')?.attributes?.multiplicity).toBe('1..*');
        expect(find(elements, 'end3', 'part')?.attributes?.multiplicity).toBeUndefined();
    });
});

describe('annotations, dependencies, imports and interface ends', () => {
    const exported = model(`package P {
    private import Q::*;
    public import Q::R;
    part def A {
        /* owned comment */
        doc /* the documentation */
    }
    part def B;
    comment c1 about A, B locale "en" /* about both */
    rep r1 language "naturalLanguage" /* text */
    dependency d1 from A to B;
    dependency d2 from A, B to Q;
    port def PA;
    interface def I {
        end e1 : PA;
        end e2 : PA;
    }
    part ctx {
        port pa : PA;
        port pb : PA;
        interface i1 : I connect pa to pb;
    }
}
package Q { part def R; }`);
    const elements = exported.elements ?? [];
    const relationships = exported.relationships ?? [];

    it('reports comments as elements with their body, about and locale', () => {
        const c1 = find(elements, 'c1', 'comment');
        expect(c1?.attributes?.body).toBe('about both');
        expect(c1?.attributes?.about).toBe('A,B');
        expect(c1?.attributes?.locale).toBe('en');
        const a = find(elements, 'A', 'part def');
        expect(a?.attributes?.documentation).toBe('the documentation');
        expect(a?.children?.some(child => child.type === 'comment' && child.attributes?.body === 'owned comment')).toBe(true);
    });

    it('reports a textual representation\'s language and body', () => {
        const r1 = find(elements, 'r1', 'rep');
        expect(r1?.attributes?.language).toBe('naturalLanguage');
        expect(r1?.attributes?.body).toBe('text');
    });

    it('reports dependencies with their clients and suppliers', () => {
        expect(find(elements, 'd1', 'dependency')?.attributes?.clients).toBe('A');
        expect(find(elements, 'd2', 'dependency')?.attributes?.clients).toBe('A,B');
        expect(relationships.some(r => r.type === 'dependency' && r.source === 'A' && r.target === 'B' && r.name === 'd1')).toBe(true);
        expect(relationships.some(r => r.type === 'dependency' && r.name === 'd2')).toBe(false);
    });

    it('reports imports with their kind and visibility', () => {
        const imports = relationships.filter(r => r.type === 'import' && r.source === 'P');
        expect(imports.map(r => [r.target, r.importKind, r.visibility])).toEqual([
            ['Q', 'namespace-shallow', 'private'], ['Q::R', 'membership', 'public'],
        ]);
    });

    it('reports an interface definition\'s ends and an interface usage\'s connection', () => {
        expect(find(elements, 'e1', 'port')).toBeDefined();
        expect(relationships.some(r => r.type === 'connection' && r.name === 'i1' && r.source === 'pa' && r.target === 'pb')).toBe(true);
    });
});
