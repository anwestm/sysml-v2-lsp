import { KerMLParser } from '../generated/KerMLParser.js';
import { SysMLv2Parser } from '../generated/SysMLv2Parser.js';
import { KerMLLexer } from '../generated/KerMLLexer.js';
import { SysMLv2Lexer } from '../generated/SysMLv2Lexer.js';
import { ErrorNode, ParserRuleContext, ParseTree, TerminalNode, Token } from 'antlr4ng';
import { Range } from 'vscode-languageserver/node';
import { RuleSet, TokenSet } from '../language/grammarBinding.js';
import { type LanguageDefinition } from '../language/languages.js';
import { ParseResult } from '../parser/parseDocument.js';
import { contextToRange, tokenToRange } from '../parser/positionUtils.js';
import { escapedName, joinQualifiedName, joinReference, quoteName, scanQualifiedNames, splitQualifiedName, unquoteName as decodeName } from '../utils/identUtils.js';
import { ElementRegistry, type RegistryElement } from './elementRegistry.js';
import { buildSymbolIndexes, NamespaceResolver, type SymbolIndexes } from './namespaceResolver.js';
import { FilterExpr, ImportTarget, OwnedSpecialization, ReferenceChain, KerMLElementKind, SysMLSymbol, displayName, isAnonymous, isDefinition, isFlow, isUsage as isUsageKind, memberNamesOf, SysMLElementKind, isKerMLClassifier, isKerMLFeature, isType, kindLanguage } from './sysmlElements.js';

// ── ruleIndex-based lookup tables ───────────────────────────────────
// These replace the toLowerCase() + string-comparison chains with O(1)
// numeric lookups, eliminating hundreds of thousands of short-lived
// string allocations during multi-file symbol table construction.

/** Rules that are an element's body (`...Body`), where its declaration ends */
const BODY_RULES = RuleSet.matching(ruleName => ruleName.endsWith('Body'));

/**
 * The items of a namespace's body that can be an import or a package's filter:
 * KerML's namespace and type body elements (KerML 8.2.3.4.1, 8.2.4.1.1), and
 * SysML's package body elements and definition body items (SysML 8.2.2.5.1, 8.2.2.6.2).
 */
const NAMESPACE_BODY_ITEM_RULES = new RuleSet({
    kerml: [
        KerMLParser.RULE_namespaceBodyElement,                                      // 35
        KerMLParser.RULE_typeBodyElement,                                           // 63
    ],
    sysml: [
        SysMLv2Parser.RULE_packageBodyElement,                                      // 178
        SysMLv2Parser.RULE_definitionBodyItem,                                      // 188
    ],
});

/**
 * The declaration rules through which a usage's own `ValuePart` is reached
 * from its element rule (SysML v2 8.2.2.6.2 `UsageCompletion`, 8.2.2.14.2
 * `InterfaceUsageDeclaration`, 8.2.2.16 `FlowDeclaration`/`MessageDeclaration`,
 * 8.2.2.17.2 `ActionUsageDeclaration`/`PerformActionUsageDeclaration`, 8.2.2.20
 * `ConstraintUsageDeclaration`). Any other rule owns its own elements or values.
 */
const VALUE_DECLARATION_RULES = new RuleSet({
    kerml: [
        KerMLParser.RULE_flowDeclaration,                 // 156
    ],
    sysml: [
        SysMLv2Parser.RULE_usage,                         // 201
        SysMLv2Parser.RULE_usageCompletion,               // 203
        SysMLv2Parser.RULE_actionUsageDeclaration,        // 288
        SysMLv2Parser.RULE_performActionUsageDeclaration, // 290
        SysMLv2Parser.RULE_constraintUsageDeclaration,    // 374
        SysMLv2Parser.RULE_interfaceUsageDeclaration,     // 260
        SysMLv2Parser.RULE_messageDeclaration,            // 271
    ],
});

/**
 * A flow's payload and ends, and a message's events: they declare names and
 * types of their own, never the flow's.
 */
const FLOW_PART_RULES = new RuleSet({
    kerml: [
        KerMLParser.RULE_payloadFeatureMember,       // 157
        KerMLParser.RULE_flowEndMember,              // 160
    ],
    sysml: [
        SysMLv2Parser.RULE_flowPayloadFeatureMember, // 276
        SysMLv2Parser.RULE_messageEventMember,       // 272
    ],
});

/**
 * The declaration rules through which an element's own `FeatureSpecialization`s
 * and `SubclassificationPart` are reached from its element rule (SysML v2
 * 8.2.2.6.1 `DefinitionDeclaration`, 8.2.2.6.2 `UsageDeclaration`, and the
 * kind-specific declarations wrapping it; a flow's declaration parses as a
 * KerML `FeatureDeclaration`). Any other rule owns its own elements.
 */
const SPECIALIZATION_DECLARATION_RULES = new RuleSet({
    kerml: [
        // A KerML type's and classifier's own specializations (KerML 8.2.4.1.1
        // `TypeDeclaration`, 8.2.4.2 `ClassifierDeclaration`).
        KerMLParser.RULE_typeDeclaration,           // 54
        KerMLParser.RULE_classifierDeclaration,     // 79
        KerMLParser.RULE_featureDeclaration,        // 90
        KerMLParser.RULE_featureSpecializationPart, // 96
        // The declarations wrapping a connector's, binding's and succession's
        // FeatureDeclaration (KerML 8.2.5.5 `ConnectorDeclaration`,
        // `BindingConnectorDeclaration`, `SuccessionDeclaration`).
        KerMLParser.RULE_connectorDeclaration,        // 127
        KerMLParser.RULE_binaryConnectorDeclaration,  // 128
        KerMLParser.RULE_naryConnectorDeclaration,    // 129
        KerMLParser.RULE_bindingConnectorDeclaration, // 135
        KerMLParser.RULE_successionDeclaration,       // 137
        KerMLParser.RULE_flowDeclaration,           // 156
    ],
    sysml: [
        SysMLv2Parser.RULE_definition,                    // 185
        SysMLv2Parser.RULE_definitionDeclaration,         // 186
        SysMLv2Parser.RULE_usage,                         // 201
        SysMLv2Parser.RULE_usageDeclaration,              // 202
        SysMLv2Parser.RULE_actionUsageDeclaration,        // 288
        SysMLv2Parser.RULE_performActionUsageDeclaration, // 290
        SysMLv2Parser.RULE_constraintUsageDeclaration,    // 374
        SysMLv2Parser.RULE_interfaceUsageDeclaration,     // 260
        SysMLv2Parser.RULE_allocationUsageDeclaration,    // 268
        SysMLv2Parser.RULE_messageDeclaration,            // 271
    ],
});

/**
 * The rules whose own `OwnedReferenceSubsetting` is the reference subsetting of
 * the usage they declare: the shorthands `perform a`, `exhibit s`, `include uc`,
 * `frame c`, `variant v`, `event a.b`, `render r` (SysML v2 8.2.2.6.3 `VariantReference`,
 * 8.2.2.9.2 `EventOccurrenceUsage`, 8.2.2.17.2 `PerformActionUsageDeclaration`,
 * 8.2.2.18.2 `ExhibitStateUsage`, 8.2.2.21.1 `FramedConcernUsage`, 8.2.2.25
 * `IncludeUseCaseUsage`, 8.2.2.26 `ViewRenderingUsage`).
 */
const REFERENCE_SHORTHAND_RULES = new RuleSet({
    sysml: [
        SysMLv2Parser.RULE_variantReference,              // 207
        SysMLv2Parser.RULE_eventOccurrenceUsage,          // 230
        SysMLv2Parser.RULE_performActionUsageDeclaration, // 290
        SysMLv2Parser.RULE_exhibitStateUsage,             // 350
        SysMLv2Parser.RULE_framedConcernUsage,            // 384
        SysMLv2Parser.RULE_includeUseCaseUsage,           // 411
        SysMLv2Parser.RULE_viewRenderingUsage,            // 416
    ],
});

/** A flow usage's declaration: a flow's, or a message's (8.2.2.16 `MessageDeclaration`). */
const FLOW_DECLARATION_RULES = new RuleSet({
    kerml: [KerMLParser.RULE_flowDeclaration],
    sysml: [SysMLv2Parser.RULE_messageDeclaration],
});

/**
 * Usages named after the element they refer to when they declare no name of
 * their own (`perform a;`, `exhibit s;`, `include uc;`, 8.3.17.14).
 */
const PERFORMING_USAGE_KINDS: ReadonlySet<SysMLElementKind | KerMLElementKind> = new Set([
    SysMLElementKind.PerformActionUsage,
    SysMLElementKind.ExhibitStateUsage,
    SysMLElementKind.IncludeUseCaseUsage,
]);

/** A usage's effective name and short name, those of the feature it is named after. */
interface EffectiveName {
    readonly name: string;
    readonly shortName?: string;
}

/**
 * Why a usage named after a feature it references (`namingReference`) has no
 * settled effective name (`SymbolTable.getNamingIssues`).
 */
export type NamingIssue =
    /** Its naming feature is, through usages named after features they reference, named after it; it keeps the names it has. */
    | { readonly reason: 'cycle'; readonly symbol: SysMLSymbol; readonly cycle: readonly SysMLSymbol[] }
    /** Its names change again to ones it already had, without ever settling. */
    | { readonly reason: 'unstable'; readonly symbol: SysMLSymbol }
    /** Its names still changed after the budget of rounds (`refreshNamingFeatures`) ran out. */
    | { readonly reason: 'limit'; readonly symbol: SysMLSymbol; readonly rounds: number };

/** The diagnostic code and message reporting `issue`. */
export function describeNamingIssue(issue: NamingIssue): { code: string; message: string } {
    const name = `'${displayName(issue.symbol)}'`;
    switch (issue.reason) {
        case 'cycle':
            return {
                code: 'circular-naming',
                message: `Circular naming: ${name} is named after itself through ${issue.cycle.map(s => `'${s.qualifiedName ?? displayName(s)}'`).join(' -> ')}.`,
            };
        case 'unstable':
            return { code: 'circular-naming', message: `Circular naming: the names of ${name} keep changing without settling.` };
        case 'limit':
            return {
                code: 'naming-resolution-limit',
                message: `The names of ${name} did not settle within ${issue.rounds} rounds of name resolution; it is named '${displayName(issue.symbol)}' for now.`,
            };
    }
}

/** By document, its effective names keyed by `rangeKey`. */
type EffectiveNamesByUri = Map<string, Map<string, EffectiveName>>;

/** A declaration's key within its document: where its range starts. */
/** The unnamed nodes of one body: how many of each keyword so far, and where each numbered one (`decide#1`) is declared. */
interface UnnamedNodes {
    counts: Map<string, number>;
    ranges: Map<string, Range>;
}

/** A body's succession, with where an unnamed node at either end is declared (`SysMLSymbol.ownedSuccessions`). */
function withNodeRanges<S extends { source: string; target: string }>(
    succession: S, ranges: ReadonlyMap<string, Range>,
): S & { sourceNode?: Range; targetNode?: Range } {
    const sourceNode = ranges.get(succession.source);
    const targetNode = ranges.get(succession.target);
    return { ...succession, ...(sourceNode ? { sourceNode } : {}), ...(targetNode ? { targetNode } : {}) };
}

function rangeKey(range: Range): string {
    return `${range.start.line}:${range.start.character}`;
}

/** The effective names of all documents as one string, the same for the same names. */
function effectiveNamesState(effectiveNames: ReadonlyMap<string, ReadonlyMap<string, EffectiveName>>): string {
    const entries = [...effectiveNames]
        .flatMap(([uri, names]) => [...names].map(([key, { name, shortName }]) => [uri, key, name, shortName ?? null]))
        .sort((a, b) => `${a[0]}\0${a[1]}`.localeCompare(`${b[0]}\0${b[1]}`));
    return JSON.stringify(entries);
}

/** Whether two documents' effective names, either missing when it has none, are the same. */
function sameEffectiveNames(a: ReadonlyMap<string, EffectiveName> | undefined, b: ReadonlyMap<string, EffectiveName> | undefined): boolean {
    if ((a?.size ?? 0) !== (b?.size ?? 0)) return false;
    for (const [key, names] of a ?? []) {
        const other = b?.get(key);
        if (other?.name !== names.name || other.shortName !== names.shortName) return false;
    }
    return true;
}

/** The name of the last segment of a reference: the name of the feature it ends at. */
function lastSegmentName(reference: string): string | undefined {
    return [...scanQualifiedNames(reference)].at(-1)?.segments.at(-1)?.name;
}

/**
 * `symbol`'s effective names, named after `feature`: those of `feature`, or
 * undefined when they are the reference as written or `feature` is anonymous.
 */
function namedAfter(symbol: SysMLSymbol, feature: SysMLSymbol): EffectiveName | undefined {
    if (isAnonymous(feature)) return undefined;
    if (feature.name === lastSegmentName(symbol.namingReference!) && feature.shortName === undefined) return undefined;
    return { name: feature.name, shortName: feature.shortName };
}

/**
 * Each usage on a cycle of usages named after one another, with that cycle
 * starting at it; `features` maps each usage to its naming feature.
 */
function namingCycles(features: ReadonlyMap<SysMLSymbol, SysMLSymbol>): Map<SysMLSymbol, SysMLSymbol[]> {
    const cycles = new Map<SysMLSymbol, SysMLSymbol[]>();
    const visited = new Set<SysMLSymbol>();
    for (const start of features.keys()) {
        const path: SysMLSymbol[] = [];
        let symbol: SysMLSymbol | undefined = start;
        while (symbol && !visited.has(symbol)) {
            visited.add(symbol);
            path.push(symbol);
            symbol = features.get(symbol);
        }
        const at = symbol ? path.indexOf(symbol) : -1;
        if (at < 0) continue;
        const cycle = path.slice(at);
        cycle.forEach((member, i) => cycles.set(member, [...cycle.slice(i), ...cycle.slice(0, i)]));
    }
    return cycles;
}

/** Rules whose children contain a name (identification, name, qualifiedName) */
const NAME_RULES = new RuleSet({
    kerml: [
        KerMLParser.RULE_identification,          // 20
        KerMLParser.RULE_name,                    // 19
        KerMLParser.RULE_qualifiedName,           // 42
    ],
});

/** Rules that are prefix/extension contexts — should be skipped in name extraction */
const PREFIX_EXTENSION_RULES = new RuleSet({
    kerml: [
        KerMLParser.RULE_prefixMetadataAnnotation, // 175
        KerMLParser.RULE_prefixMetadataMember,     // 176
        KerMLParser.RULE_prefixMetadataFeature,    // 177
        KerMLParser.RULE_typePrefix,               // 53
        KerMLParser.RULE_featurePrefix,            // 86
        KerMLParser.RULE_basicFeaturePrefix,       // 85
        KerMLParser.RULE_endFeaturePrefix,         // 84
    ],
    sysml: [
        // EndUsagePrefix owns the cross feature, not the end's identification
        // or specialization (SysML 8.2.2.6.2, 7.13.2).
        SysMLv2Parser.RULE_endUsagePrefix,
        SysMLv2Parser.RULE_prefixMetadataUsage,        // 428
        SysMLv2Parser.RULE_definitionExtensionKeyword, // 183
        SysMLv2Parser.RULE_usageExtensionKeyword,      // 198
        SysMLv2Parser.RULE_occurrenceDefinitionPrefix, // 221
        SysMLv2Parser.RULE_occurrenceUsagePrefix,      // 225
        SysMLv2Parser.RULE_definitionPrefix,           // 184
        SysMLv2Parser.RULE_basicDefinitionPrefix,      // 182
    ],
});

/**
 * Keywords of an element's own prefix and multiplicity part (SysML 8.2.2.6.1
 * `BasicDefinitionPrefix`, 8.2.2.6.2 `RefPrefix`/`BasicUsagePrefix`/`EndUsagePrefix`,
 * 8.2.2.6.3 `ReferenceUsage`, 8.2.2.6.6 `MultiplicityPart`, 8.2.2.9 `isIndividual`;
 * KerML 8.2.4.1.1 `TypePrefix`, 8.2.4.3.1 `BasicFeaturePrefix`/`EndFeaturePrefix`).
 */
/** SysML's `snapshot` and `timeslice` (8.2.2.9.2 PortionKind); KerML has no such rule. */
const PORTION_KIND_RULE = new RuleSet({ sysml: [SysMLv2Parser.RULE_portionKind] });

const PREFIX_KEYWORD_TOKENS = new TokenSet({
    kerml: [
        KerMLLexer.IN,
        KerMLLexer.OUT,
        KerMLLexer.INOUT,
        KerMLLexer.ABSTRACT,
        KerMLLexer.DERIVED,
        KerMLLexer.END,
        KerMLLexer.COMPOSITE, KerMLLexer.PORTION,
        KerMLLexer.VAR, KerMLLexer.CONST,
        KerMLLexer.ORDERED, KerMLLexer.NONUNIQUE,
    ],
    sysml: [
        SysMLv2Lexer.VARIATION,
        SysMLv2Lexer.INDIVIDUAL,
        SysMLv2Lexer.CONSTANT,
        SysMLv2Lexer.REF,
    ],
});

/**
 * The rules entered from an element's own rule to read its prefix keywords:
 * its prefix, declaration and multiplicity productions. Names, references,
 * values, bodies and owned members are never among them, and none of these
 * rules has a `PREFIX_KEYWORD_TOKENS` token in a role other than a prefix keyword.
 * An end feature's `OwnedCrossFeature`, which has a prefix of its own (KerML
 * 8.2.4.3.1), and prefix metadata are not entered.
 */
const PREFIX_PATH_RULES = new RuleSet({
    kerml: [
        KerMLParser.RULE_typePrefix,                   // 53
        KerMLParser.RULE_endFeaturePrefix,             // 84
        KerMLParser.RULE_basicFeaturePrefix,           // 85
        KerMLParser.RULE_featurePrefix,                // 86
        KerMLParser.RULE_featureDirection,             // 89
        KerMLParser.RULE_featureDeclaration,           // 90
        KerMLParser.RULE_featureSpecializationPart,    // 96
        KerMLParser.RULE_multiplicityPart,             // 97
        // A connector's, binding's and succession's own `FeatureDeclaration`
        // (KerML 8.2.5.5.1 to 8.2.5.5.3) sits under its declaration rule; its
        // `connectorEndMember`s are not entered.
        KerMLParser.RULE_connectorDeclaration,         // 127
        KerMLParser.RULE_binaryConnectorDeclaration,   // 128
        KerMLParser.RULE_naryConnectorDeclaration,     // 129
        KerMLParser.RULE_bindingConnectorDeclaration,  // 135
        KerMLParser.RULE_successionDeclaration,        // 137
        KerMLParser.RULE_flowDeclaration,              // 156
    ],
    sysml: [
        SysMLv2Parser.RULE_usagePrefix,                // 200
        SysMLv2Parser.RULE_unextendedUsagePrefix,      // 199
        SysMLv2Parser.RULE_basicUsagePrefix,           // 196
        SysMLv2Parser.RULE_endUsagePrefix,             // 197
        SysMLv2Parser.RULE_refPrefix,                  // 195
        SysMLv2Parser.RULE_occurrenceUsagePrefix,      // 225
        SysMLv2Parser.RULE_controlNodePrefix,          // 295
        SysMLv2Parser.RULE_definitionPrefix,           // 184
        SysMLv2Parser.RULE_basicDefinitionPrefix,      // 182
        SysMLv2Parser.RULE_occurrenceDefinitionPrefix, // 221
        SysMLv2Parser.RULE_usage,                      // 201
        SysMLv2Parser.RULE_usageDeclaration,           // 202
        SysMLv2Parser.RULE_actionUsageDeclaration,     // 288
        SysMLv2Parser.RULE_performActionUsageDeclaration, // 290
        SysMLv2Parser.RULE_constraintUsageDeclaration, // 374
        SysMLv2Parser.RULE_interfaceUsageDeclaration,  // 260
        SysMLv2Parser.RULE_allocationUsageDeclaration, // 268
        SysMLv2Parser.RULE_messageDeclaration,         // 271
    ],
});

/** The alternatives through which an occurrence usage element selects its usage. */
const OCCURRENCE_USAGE_ELEMENT_RULES = new RuleSet({
    sysml: [
        SysMLv2Parser.RULE_occurrenceUsageElement, // 209
        SysMLv2Parser.RULE_structureUsageElement,  // 210
        SysMLv2Parser.RULE_behaviorUsageElement,   // 211
    ],
});

/**
 * The rules a `usageElement` (SysML 8.2.2.5.2, 8.2.2.6.4) resolves through to the usage it
 * declares: each is a choice between alternatives, owning no element itself.
 */
const USAGE_ELEMENT_RULES = new RuleSet({
    kerml: [
        ...OCCURRENCE_USAGE_ELEMENT_RULES.kerml,
    ],
    sysml: [
        SysMLv2Parser.RULE_usageElement,              // 181
        SysMLv2Parser.RULE_nonOccurrenceUsageElement, // 208
        ...OCCURRENCE_USAGE_ELEMENT_RULES.sysml,
    ],
});

/** Rules that represent :> subsetting / specializes / subclassification */
const TYPE_SPECIALIZATION_RULES = new RuleSet({
    kerml: [
        KerMLParser.RULE_specialization,          // 64
        KerMLParser.RULE_ownedSpecialization,     // 65
        KerMLParser.RULE_subclassification,       // 81
        KerMLParser.RULE_ownedSubclassification,  // 82
        KerMLParser.RULE_subsetting,              // 109
        KerMLParser.RULE_ownedSubsetting,         // 110
        KerMLParser.RULE_specializationPart,      // 55
    ],
});

/**
 * Rules that represent : typing (feature typing).
 *
 * NOTE: `conjugation` and `disjoining` (KerML rules 68-71) are not strictly typing
 * relationships in SysML semantics — they are kept in the typing bucket by
 * exclusion (i.e. "everything name-bearing that is not a specialization")
 * so that existing `extractTypeNames` / `typeNames` behaviour is preserved
 * via the combined `TYPE_EXTRACTION_RULES` set.
 */
const TYPE_TYPING_RULES = new RuleSet({
    kerml: [
        KerMLParser.RULE_typings,                 // 99
        KerMLParser.RULE_featureTyping,           // 107
        KerMLParser.RULE_ownedFeatureTyping,      // 108
        KerMLParser.RULE_conjugation,             // 68  (see NOTE above)
        KerMLParser.RULE_ownedConjugation,        // 69  (see NOTE above)
        KerMLParser.RULE_disjoining,              // 70  (see NOTE above)
        KerMLParser.RULE_ownedDisjoining,         // 71  (see NOTE above)
    ],
});

/** Combined set — all rules containing typing / specialization info */
const TYPE_EXTRACTION_RULES = new RuleSet({
    kerml: [
        ...TYPE_SPECIALIZATION_RULES.kerml,
        ...TYPE_TYPING_RULES.kerml,
    ],
    sysml: [
        ...TYPE_SPECIALIZATION_RULES.sysml,
        ...TYPE_TYPING_RULES.sysml,
    ],
});

/** Rules to recurse into when looking for type names */
const TYPE_RECURSE_RULES = new RuleSet({
    kerml: [
        KerMLParser.RULE_featureSpecialization,            // 98
        KerMLParser.RULE_featureSpecializationPart,        // 96
        KerMLParser.RULE_featureDeclaration,               // 90
        KerMLParser.RULE_payloadFeatureSpecializationPart, // 159
        KerMLParser.RULE_superclassingPart,                // 80
    ],
    sysml: [
        SysMLv2Parser.RULE_usageCompletion,       // 203
        SysMLv2Parser.RULE_definition,            // 185
        SysMLv2Parser.RULE_usage,                 // 201
    ],
});

/** Rules containing documentation */
const DOC_RULES = new RuleSet({
    kerml: [
        KerMLParser.RULE_documentation,           // 29
    ],
});

/** Rules for prefix metadata in collectPrefixMetadata() */
const PREFIX_METADATA_RULES = new RuleSet({
    kerml: [
        KerMLParser.RULE_prefixMetadataMember,     // 176
        KerMLParser.RULE_prefixMetadataAnnotation, // 175
    ],
});

/** Rules to recurse into for prefix metadata collection */
const PREFIX_METADATA_RECURSE_RULES = new RuleSet({
    kerml: [
        KerMLParser.RULE_prefixMetadataFeature,        // 177
        // A KerML type's and feature's PrefixMetadataMembers (KerML 8.2.4.1.1
        // `TypePrefix`, 8.2.4.3 `FeaturePrefix`). An end feature's
        // `ownedCrossFeatureMember` is a feature of its own, not entered.
        KerMLParser.RULE_typePrefix,                   // 53
        KerMLParser.RULE_featurePrefix,                // 86
    ],
    sysml: [
        SysMLv2Parser.RULE_prefixMetadataUsage,        // 428
        SysMLv2Parser.RULE_definitionExtensionKeyword, // 183
        SysMLv2Parser.RULE_usageExtensionKeyword,      // 198
        SysMLv2Parser.RULE_definitionPrefix,           // 184
        SysMLv2Parser.RULE_basicDefinitionPrefix,      // 182
        SysMLv2Parser.RULE_definition,                 // 185
        SysMLv2Parser.RULE_usage,                      // 201
        SysMLv2Parser.RULE_occurrenceDefinitionPrefix, // 221
        SysMLv2Parser.RULE_occurrenceUsagePrefix,      // 225
        SysMLv2Parser.RULE_usagePrefix,                // 200
        SysMLv2Parser.RULE_unextendedUsagePrefix,      // 199
        SysMLv2Parser.RULE_basicUsagePrefix,           // 196
    ],
});

// Pre-compiled regex patterns for extractTypeNames() — compiled once at import time
// Negative lookbehind (?<![A-Za-z_]) ensures keywords don't match mid-identifier
// (e.g. "connect" should not match inside "InterconnectionView")
const RE_KEYWORD_TRUNCATE = /(?<![A-Za-z_])(redefines|subsets|references|connect|bind|first|then|flow|allocate|assign|accept|send|decide|merge|join|fork|via|default)\b.*/i;
// Variant used by the specialization regex fallback: keeps `subsets` so that
// it can be matched as a specialization keyword (it is otherwise stripped by
// RE_KEYWORD_TRUNCATE because the typing regex must not greedily absorb it).
const RE_KEYWORD_TRUNCATE_SPEC = /(?<![A-Za-z_])(redefines|references|connect|bind|first|then|flow|allocate|assign|accept|send|decide|merge|join|fork|via|default)\b.*/i;
const RE_SPEC = /(?:specializes|:>|:>>)\s*('[^']+'|[A-Za-z_]\w*(?:::\w+)*)(?:\s*,\s*(?:'[^']+'|[A-Za-z_]\w*(?:::\w+)*))*/;
// Specialization fallback regex extended to cover the `subsets` keyword used
// by feature subsetting relationships.
const RE_SPEC_WITH_SUBSETS = /(?:specializes|subsets|:>|:>>)\s*('[^']+'|[A-Za-z_]\w*(?:::\w+)*)(?:\s*,\s*(?:'[^']+'|[A-Za-z_]\w*(?:::\w+)*))*/;
const RE_DEFINED_BY = /definedby\s*([A-Za-z_]\w*(?:::\w+)*(?:\s*,\s*[A-Za-z_]\w*(?:::\w+)*)*)/;

/**
 * Recursion-depth cap for `findOwnBodyRule`/`findRule`'s parse-tree search --
 * a safety net against an unexpectedly deep parse tree, consistent with the
 * same "don't go too deep" cap already used elsewhere in this file.
 */
const MAX_RULE_SEARCH_DEPTH = 6;

const RE_TYPING = /:(?![:>])\s*('[^']+'|[A-Za-z_]\w*(?:::\w+)*)/;
/**
 * A masked quoted name (`'0'`) ending the qualified name a part of a masked
 * declaration starts with (`'0'`, `SI::'0'`, `$::SI::'0'`), so a quoted name
 * in a feature value (`referenceUnit = '0'`) is never taken for a type. The
 * other segments are basic names (KerML 8.2.2.3): any other name is quoted,
 * so masked as well.
 */
const RE_QUOTED_NAME = /^\s*(?:\$::)?(?:(?:[A-Za-z_]\w*|'\d+')::)*'(\d+)'/;
const RE_IDENT_START = /^([A-Za-z_]\w*(?:::\w+)*)/;

/**
 * Builds a symbol table from a parsed SysML document.
 *
 * Walks the ANTLR parse tree to extract declarations, and builds the element
 * registry of the workspace (`ElementRegistry`) from them.
 */
/** Send, accept, assign, if and loop action usages (SysML 8.2.2.17.3). */
const ACTION_NODE_KINDS: ReadonlySet<SysMLElementKind | KerMLElementKind> = new Set<SysMLElementKind | KerMLElementKind>([
    SysMLElementKind.AcceptActionUsage, SysMLElementKind.SendActionUsage, SysMLElementKind.AssignmentActionUsage,
    SysMLElementKind.IfActionUsage, SysMLElementKind.WhileLoopActionUsage, SysMLElementKind.ForLoopActionUsage,
]);

export class SymbolTable {
    /** Each symbol's owner, as declared in the parse tree; `parentId` is derived from it */
    private owners = new WeakMap<SysMLSymbol, SysMLSymbol>();
    /** The model of the workspace by ID, built from the same declarations, and where their symbol IDs come from */
    private registry = new ElementRegistry(symbol => this.owners.get(symbol), true);
    /** The indexes of `getAllSymbols()`'s current result, shared until the table changes (`getIndexes`) */
    private sharedIndexes: { symbols: SysMLSymbol[]; indexes: SymbolIndexes } | undefined;
    /** One resolver for every consumer, so they share its member tables for the same indexes */
    private readonly resolver = new NamespaceResolver();
    /** All symbols indexed by URI for cross-file lookup */
    private symbolsByUri = new Map<string, SysMLSymbol[]>();
    /** The satisfy statements a document's root namespace declares itself (`satisfy r by p;` outside any package). */
    private rootSatisfactionsByUri = new Map<string, NonNullable<SysMLSymbol['ownedSatisfactions']>>();
    /** All symbols indexed by simple name for O(1) lookup */
    private symbolsByName = new Map<string, SysMLSymbol[]>();
    /** Symbols sorted by (line, character) per URI for O(log n) positional lookup */
    private symbolsByPosition = new Map<string, SysMLSymbol[]>();
    /** Reverse index: type name → symbols that reference it in typeNames */
    private typeNameRefs = new Map<string, SysMLSymbol[]>();
    /**
     * One symbol per element of the registry, and by qualified name, built from
     * the registry when read after a change (`getAllSymbols`, `getSymbol`)
     */
    private allSymbolsCache: { all: SysMLSymbol[]; byQualifiedName: Map<string, SysMLSymbol> } | undefined;
    /** Each package declared more than once's view of all its declarations, while they don't change (`viewOf`) */
    private mergedPackages = new WeakMap<RegistryElement, { declarations: readonly SysMLSymbol[]; merged: SysMLSymbol }>();
    /** Each document's parse tree, to build it again with other effective names (`refreshNamingFeatures`) */
    private trees = new Map<string, ParserRuleContext>();
    /** Each document's language, whose grammar built its tree. */
    private languages = new Map<string, LanguageDefinition>();
    /** The language of the document being walked (`collect`). */
    private currentLanguage: LanguageDefinition | undefined;
    /** Each document's effective names it was last built with (`resolveNamingFeatures`) */
    private effectiveNamesByUri = new Map<string, Map<string, EffectiveName>>();
    /** While a document is built: its effective names */
    private effectiveNames: Map<string, EffectiveName> | undefined;
    /** The usages whose effective names did not settle when last refreshed (`refreshNamingFeatures`) */
    private namingIssues: NamingIssue[] = [];
    /** Each view's filters, rendering and expose targets as declared, before inheritance (`inheritViewProperties`) */
    private ownViewProperties = new WeakMap<SysMLSymbol, ViewProperties>();

    /**
     * @param namingRounds the budget of rounds of `refreshNamingFeatures`,
     * instead of the one it derives from the usages it names
     */
    constructor(private readonly namingRounds?: number) {}

    /**
     * Build the symbol table from a parse result.
     */
    build(uri: string, parseResult: ParseResult): void {
        this.buildDocument(uri, parseResult);
        this.refresh();
    }

    /** Build the symbol table from the parse results of several documents. */
    buildAll(documents: Iterable<[uri: string, parseResult: ParseResult]>): void {
        for (const [uri, parseResult] of documents) this.buildDocument(uri, parseResult);
        this.refresh();
    }

    /** Derive what depends on every document: effective names, then what views inherit. */
    private refresh(): void {
        this.refreshNamingFeatures();
        this.inheritViewProperties();
    }

    /** The language of the document being walked; its tree is only read while it is set. */
    private get language(): LanguageDefinition {
        if (!this.currentLanguage) throw new Error('No document language: a parse tree is read outside collect');
        return this.currentLanguage;
    }

    /** Build `uri`'s symbols, each named as written (`refreshNamingFeatures`). */
    private buildDocument(uri: string, parseResult: ParseResult): void {
        // Clear previous entries for this URI
        this.clearUri(uri);
        this.trees.delete(uri);
        this.languages.delete(uri);
        this.effectiveNamesByUri.delete(uri);

        if (!parseResult.tree) {
            return;
        }

        this.trees.set(uri, parseResult.tree);
        this.languages.set(uri, parseResult.language);
        this.collect(uri, parseResult.tree);
    }

    /** The `satisfy` statements of `uri`'s root namespace, outside any element (SysML 8.2.2.21.3). */
    getRootSatisfactions(uri: string): NonNullable<SysMLSymbol['ownedSatisfactions']> {
        return this.rootSatisfactionsByUri.get(uri) ?? [];
    }

    /** Walk `tree` for `uri`'s symbols, and give them their symbol IDs. */
    private collect(uri: string, tree: ParserRuleContext): void {
        const previousLanguage = this.currentLanguage;
        this.currentLanguage = this.languages.get(uri);
        try {
            this.collectWithLanguage(uri, tree);
        } finally {
            this.currentLanguage = previousLanguage;
        }
    }

    /** `collect`, with the document's language set. */
    private collectWithLanguage(uri: string, tree: ParserRuleContext): void {
        this.effectiveNames = this.effectiveNamesByUri.get(uri);
        try {
            this.walkTree(tree, uri, undefined);
        } finally {
            this.effectiveNames = undefined;
        }

        const declarations = this.symbolsByUri.get(uri) ?? [];
        for (const symbol of declarations) {
            if (isView(symbol)) this.ownViewProperties.set(symbol, viewPropertiesOf(symbol));
        }
        // SysML 7.5.5: a document's body is its root namespace's, its imports among them.
        this.registry.setDocument(uri, declarations, this.extractImportsFromBody(tree));
        const rootSatisfactions = this.extractOwnBodyMembers(tree, KerMLElementKind.Package).ownedSatisfactions;
        if (rootSatisfactions) this.rootSatisfactionsByUri.set(uri, rootSatisfactions);
        // The symbols by element follow the registry, which only now has this document.
        this.allSymbolsCache = undefined;
    }

    /**
     * Build again each document whose usages named after a feature they
     * reference (`namingReference`) now have other effective names
     * (`resolveNamingFeatures`), until none does: a document's names may
     * depend on another's. A round settles at least one more usage of an
     * acyclic chain of such usages, so the budget is a round per such usage,
     * and one more. It stops early when the names come back to ones it
     * already built with; either way, it records the usages left unsettled
     * (`getNamingIssues`).
     */
    private refreshNamingFeatures(): void {
        const budget = this.namingRounds
            ?? this.getAllSymbolsIncludingDuplicates().filter(s => s.namingReference !== undefined).length + 1;
        const built = new Set([effectiveNamesState(this.effectiveNamesByUri)]);
        for (let rounds = 0; ; rounds++) {
            const { effectiveNames, cycles } = this.resolveNamingFeatures();
            const state = effectiveNamesState(effectiveNames);
            const settled = state === effectiveNamesState(this.effectiveNamesByUri);
            if (settled || built.has(state) || rounds === budget) {
                const unsettled = settled ? [] : this.unsettledNamingUsages(effectiveNames);
                this.namingIssues = [
                    ...cycles,
                    ...unsettled.map((symbol): NamingIssue => built.has(state)
                        ? { reason: 'unstable', symbol }
                        : { reason: 'limit', symbol, rounds }),
                ];
                return;
            }
            built.add(state);
            for (const [uri, tree] of this.trees) {
                const names = effectiveNames.get(uri);
                if (sameEffectiveNames(names, this.effectiveNamesByUri.get(uri))) continue;
                this.clearUri(uri);
                if (names) this.effectiveNamesByUri.set(uri, names);
                else this.effectiveNamesByUri.delete(uri);
                this.collect(uri, tree);
            }
        }
    }

    /** The usages whose effective names in `effectiveNames` differ from the ones they were built with. */
    private unsettledNamingUsages(effectiveNames: EffectiveNamesByUri): SysMLSymbol[] {
        return [...this.trees.keys()].flatMap(uri => {
            const names = effectiveNames.get(uri);
            const builtNames = this.effectiveNamesByUri.get(uri);
            return this.getSymbolsForUri(uri).filter(symbol => {
                if (symbol.namingReference === undefined) return false;
                const key = rangeKey(symbol.range);
                const [a, b] = [names?.get(key), builtNames?.get(key)];
                return a?.name !== b?.name || a?.shortName !== b?.shortName;
            });
        });
    }

    /**
     * By document, the effective name and short name of each usage named after
     * a feature it references (`namingReference`) whose names differ from the
     * reference as written: those of that feature (7.6.5, 8.3.6.4, 8.3.17.14),
     * whichever of its names the reference uses. Keyed by `rangeKey`. A
     * reference to no feature in this table keeps its names as written; a
     * usage on a cycle of usages named after one another keeps the names it
     * was built with, and is reported in `cycles`.
     */
    private resolveNamingFeatures(): { effectiveNames: EffectiveNamesByUri; cycles: NamingIssue[] } {
        const effectiveNames: EffectiveNamesByUri = new Map();
        const named = this.getAllSymbolsIncludingDuplicates().filter(s => s.namingReference !== undefined);
        if (named.length === 0) return { effectiveNames, cycles: [] };
        const indexes = this.getIndexes();
        const resolver = this.resolver;
        const features = new Map<SysMLSymbol, SysMLSymbol>();
        for (const symbol of named) {
            const feature = resolver.resolveNamingFeature(symbol, indexes);
            if (feature) features.set(symbol, feature);
        }
        const cycles = namingCycles(features);
        for (const [symbol, feature] of features) {
            const key = rangeKey(symbol.range);
            const effectiveName = cycles.has(symbol)
                ? this.effectiveNamesByUri.get(symbol.uri)?.get(key)
                : namedAfter(symbol, feature);
            if (!effectiveName) continue;
            const names = effectiveNames.get(symbol.uri) ?? new Map<string, EffectiveName>();
            names.set(key, effectiveName);
            effectiveNames.set(symbol.uri, names);
        }
        return {
            effectiveNames,
            cycles: [...cycles].map(([symbol, cycle]): NamingIssue => ({ reason: 'cycle', symbol, cycle })),
        };
    }

    /** The usages of `uri` whose effective names did not settle when last built, and why. */
    getNamingIssues(uri: string): NamingIssue[] {
        return this.namingIssues.filter(issue => issue.symbol.uri === uri);
    }

    /**
     * Get a symbol by its qualified name.
     */
    getSymbol(qualifiedName: string): SysMLSymbol | undefined {
        return this.views().byQualifiedName.get(qualifiedName);
    }

    /** Get a symbol by its `symbolId`; for a package, its merged view across documents. */
    /**
     * The indexes of the current symbols, with this table's registry, built once
     * and shared by every consumer until the table changes. Name resolution
     * caches its member tables per indexes, so consumers sharing them, with
     * `getResolver`, resolve each namespace's members once.
     */
    getIndexes(): SymbolIndexes {
        const symbols = this.getAllSymbols();
        if (this.sharedIndexes?.symbols !== symbols) this.sharedIndexes = { symbols, indexes: buildSymbolIndexes(symbols, this.registry) };
        return this.sharedIndexes.indexes;
    }

    /** The name resolver every consumer of `getIndexes` shares. */
    getResolver(): NamespaceResolver {
        return this.resolver;
    }

    /** The model of the workspace by ID (`ElementRegistry`), from the same declarations as this table. */
    getElementRegistry(): ElementRegistry {
        return this.registry;
    }

    /**
     * The declaration `symbol` is written in, in its document: its owner in the
     * parse tree, not a package's merged view; none for a top-level declaration.
     */
    getDeclaringOwner(symbol: SysMLSymbol): SysMLSymbol | undefined {
        return this.owners.get(symbol);
    }

    getSymbolById(id: string): SysMLSymbol | undefined {
        const element = this.registry.getElement(id);
        return element && this.viewOf(element);
    }

    /** Get `symbol`'s owner, by its `parentId`. */
    getOwner(symbol: SysMLSymbol): SysMLSymbol | undefined {
        return symbol.parentId ? this.getSymbolById(symbol.parentId) : undefined;
    }

    /**
     * Find a symbol by name (simple name, not qualified).
     */
    findByName(name: string): SysMLSymbol[] {
        const exact = this.symbolsByName.get(name);
        if (exact) return exact;
        const segments = splitQualifiedName(name);
        if (segments.length === 1) return this.symbolsByName.get(segments[0]) ?? [];
        const qualified = this.getSymbol(joinQualifiedName(segments));
        return qualified ? [qualified] : [];
    }

    /**
     * Find all symbols in a given URI.
     */
    getSymbolsForUri(uri: string): SysMLSymbol[] {
        return this.symbolsByUri.get(uri) ?? [];
    }

    /**
     * Get all symbols in the table.
     * Returns a cached array — invalidated on symbol add/remove.
     */
    getAllSymbols(): SysMLSymbol[] {
        return this.views().all;
    }

    /**
     * One symbol per element of the registry (`viewOf`), in the order the
     * documents were built, then by position, those with a qualified name
     * first; and by qualified name, the last of several elements sharing one.
     */
    private views(): { all: SysMLSymbol[]; byQualifiedName: Map<string, SysMLSymbol> } {
        if (!this.allSymbolsCache) {
            const seen = new Set<RegistryElement>();
            const qualified: SysMLSymbol[] = [];
            const unqualified: SysMLSymbol[] = [];
            const byQualifiedName = new Map<string, SysMLSymbol>();
            for (const declarations of this.symbolsByUri.values()) {
                for (const declaration of declarations) {
                    const element = this.registry.elementOf(declaration);
                    if (!element || seen.has(element)) continue;
                    seen.add(element);
                    const view = this.viewOf(element);
                    if (view.qualifiedName === undefined) unqualified.push(view);
                    else {
                        qualified.push(view);
                        byQualifiedName.set(view.qualifiedName, view);
                    }
                }
            }
            this.allSymbolsCache = { all: [...qualified, ...unqualified], byQualifiedName };
        }
        return this.allSymbolsCache;
    }

    /**
     * The symbol standing for `element`: its declaration, or, for a package
     * declared more than once, one view of all its declarations, its imports,
     * filters, metadata and view filters theirs together and its documentation
     * the first one's, the same object while its declarations don't change.
     */
    private viewOf(element: RegistryElement): SysMLSymbol {
        const declarations = this.registry.symbolsOf(element);
        if (declarations.length === 1 || element.kind !== KerMLElementKind.Package) return declarations[0];
        const cached = this.mergedPackages.get(element);
        if (cached && cached.declarations === declarations && cached.merged.symbolId === element.symbolId) return cached.merged;
        const collect = <T>(field: (d: SysMLSymbol) => readonly T[] | undefined): T[] | undefined => {
            const all = declarations.flatMap(d => field(d) ?? []);
            return all.length > 0 ? all : undefined;
        };
        const merged: SysMLSymbol = {
            ...declarations[declarations.length - 1],
            importTargets: collect(d => d.importTargets),
            filterConditions: collect(d => d.filterConditions),
            metadataAnnotations: collect(d => d.metadataAnnotations),
            viewFilters: collect(d => d.viewFilters),
            documentation: declarations.find(d => d.documentation)?.documentation,
        };
        this.mergedPackages.set(element, { declarations, merged });
        return merged;
    }

    /**
     * Get every registered symbol, one entry per declaration site — unlike
     * `getAllSymbols()`, two symbols sharing a `qualifiedName` (e.g. the same
     * name declared in two different files) both appear here. Backed by
     * `symbolsByUri`, which is never collapsed by qualified name.
     */
    getAllSymbolsIncludingDuplicates(): SysMLSymbol[] {
        return Array.from(this.symbolsByUri.values()).flat();
    }

    /**
     * Find the symbol at a given position in a document.
     * Uses a position-sorted index with binary search for O(log n) lookup.
     */
    findSymbolAtPosition(uri: string, line: number, character: number): SysMLSymbol | undefined {
        const sorted = this.symbolsByPosition.get(uri);
        if (!sorted || sorted.length === 0) return undefined;

        // Binary search: find the rightmost symbol whose start is <= (line, character)
        let lo = 0;
        let hi = sorted.length - 1;
        while (lo < hi) {
            const mid = (lo + hi + 1) >>> 1;
            const r = sorted[mid].selectionRange.start;
            if (r.line < line || (r.line === line && r.character <= character)) {
                lo = mid;
            } else {
                hi = mid - 1;
            }
        }

        // Scan backwards from lo to find the best (smallest) containing symbol.
        // Symbols are sorted by start position; we only need to check symbols
        // whose start line is <= our target line.
        let best: SysMLSymbol | undefined;
        let bestSize = Infinity;

        for (let i = lo; i >= 0; i--) {
            const sym = sorted[i];
            const r = sym.selectionRange;
            // Early exit: if symbol starts on a line well before target,
            // no earlier symbol can contain the position (single-line selections).
            if (r.start.line < line - 1 && r.end.line < line) break;
            if (r.start.line < line && r.end.line < line) continue;

            if (
                line >= r.start.line &&
                line <= r.end.line &&
                (line > r.start.line || character >= r.start.character) &&
                (line < r.end.line || character <= r.end.character)
            ) {
                const size =
                    (r.end.line - r.start.line) * 10000 +
                    (r.end.character - r.start.character);
                if (size < bestSize) {
                    best = sym;
                    bestSize = size;
                }
            }
        }
        return best;
    }

    /**
     * Find all references to a symbol name across all documents.
     * Matches symbols whose name equals the target OR whose typeNames include it.
     * Uses a reverse index for O(1) typeName lookup.
     */
    findReferences(name: string): SysMLSymbol[] {
        const results: SysMLSymbol[] = [];
        // Start with symbols that share the name (O(1) lookup)
        const byName = this.symbolsByName.get(name);
        if (byName) results.push(...byName);
        // Also find symbols whose typeNames reference this name (O(1) lookup)
        const refs = this.typeNameRefs.get(name);
        if (refs) {
            for (const sym of refs) {
                if (!memberNamesOf(sym).includes(name)) {
                    results.push(sym);
                }
            }
        }
        return results;
    }

    /**
     * Count references to a symbol name without allocating a result array.
     */
    countReferences(name: string): number {
        let count = 0;
        const byName = this.symbolsByName.get(name);
        if (byName) count += byName.length;
        const refs = this.typeNameRefs.get(name);
        if (refs) {
            for (const sym of refs) {
                if (!memberNamesOf(sym).includes(name)) count++;
            }
        }
        return count;
    }

    // --------------------------------------------------------------------------
    // Private tree-walking
    // --------------------------------------------------------------------------

    /**
     * Remove all symbols for a given URI (public API for document close/eviction).
     */
    removeUri(uri: string): void {
        this.clearUri(uri);
        this.symbolsByUri.delete(uri);
        this.trees.delete(uri);
        this.languages.delete(uri);
        this.effectiveNamesByUri.delete(uri);
        this.refresh();
    }

    private clearUri(uri: string): void {
        this.registry.removeDocument(uri);
        this.rootSatisfactionsByUri.delete(uri);
        this.allSymbolsCache = undefined;
        const existing = this.symbolsByUri.get(uri);
        if (existing && existing.length > 0) {
            // Collect names and type names that need index updates
            const affectedNames = new Set<string>();
            const affectedTypeNames = new Set<string>();
            for (const sym of existing) {
                for (const name of memberNamesOf(sym)) affectedNames.add(name);
                for (const tn of sym.typeNames) {
                    affectedTypeNames.add(tn);
                }
            }
            // Rebuild affected name index entries by filtering out symbols from this URI
            for (const name of affectedNames) {
                const list = this.symbolsByName.get(name);
                if (list) {
                    const filtered = list.filter(s => s.uri !== uri);
                    if (filtered.length === 0) this.symbolsByName.delete(name);
                    else this.symbolsByName.set(name, filtered);
                }
            }
            // Rebuild affected type-name reference entries
            for (const tn of affectedTypeNames) {
                const list = this.typeNameRefs.get(tn);
                if (list) {
                    const filtered = list.filter(s => s.uri !== uri);
                    if (filtered.length === 0) this.typeNameRefs.delete(tn);
                    else this.typeNameRefs.set(tn, filtered);
                }
            }
            // Invalidate cached array
            this.allSymbolsCache = undefined;
        }
        this.symbolsByUri.set(uri, []);
        this.symbolsByPosition.set(uri, []);
    }

    /**
     * Give every view of the workspace what it inherits from the view
     * definitions it specializes, transitively (SysML 7.26.2): their filter
     * conditions after its own, their rendering unless it declares one, and
     * their expose targets unless it has its own, the nearest one first.
     * Derived from each view's own declaration and those of the definitions
     * it reaches, so neither document nor declaration order matters, and
     * every definition on a specialization cycle (KerML 8.2.3.5.1) has all of
     * the cycle's.
     */
    private inheritViewProperties(): void {
        const views = this.getAllSymbolsIncludingDuplicates().filter(isView);
        if (views.length === 0) return;
        const indexes = this.getIndexes();
        const viewDefGenerals = new Map<SysMLSymbol, SysMLSymbol[]>();
        const generalsOf = (view: SysMLSymbol): SysMLSymbol[] => {
            let generals = viewDefGenerals.get(view);
            if (!generals) {
                generals = this.resolver.generalsOf(view, indexes).filter(general => general.kind === SysMLElementKind.ViewDef);
                viewDefGenerals.set(view, generals);
            }
            return generals;
        };
        const effective = (view: SysMLSymbol): ViewProperties => {
            const own = this.ownViewProperties.get(view) ?? {};
            const result: ViewProperties = { ...own, viewFilters: own.viewFilters && [...own.viewFilters] };
            // Each view definition `view` reaches, once, depth-first in the order of its specializations.
            const reached = new Set<SysMLSymbol>([view]);
            const pending = [...generalsOf(view)].reverse();
            for (let general = pending.pop(); general; general = pending.pop()) {
                if (reached.has(general)) continue;
                reached.add(general);
                const parent = this.ownViewProperties.get(general) ?? {};
                for (const filter of parent.viewFilters ?? []) {
                    result.viewFilters ??= [];
                    if (!result.viewFilters.includes(filter)) result.viewFilters.push(filter);
                }
                result.viewRendering ??= parent.viewRendering;
                if (!result.exposeTargets?.length && parent.exposeTargets?.length) result.exposeTargets = [...parent.exposeTargets];
                pending.push(...[...generalsOf(general)].reverse());
            }
            return result;
        };
        for (const view of views) Object.assign(view, effective(view));
    }

    /**
     * Recursively walk the parse tree, extracting SysML element declarations.
     *
     * This is a generic tree walker that inspects rule names to identify
     * SysML elements. It works by pattern-matching on the ANTLR rule
     * context class names from the generated parser.
     */
    private walkTree(
        ctx: ParserRuleContext,
        uri: string,
        owner: SysMLSymbol | undefined,
    ): void {
        const ruleName = this.getRuleName(ctx);

        // Try to extract a symbol from this context
        const symbol = this.tryExtractSymbol(ctx, uri, ruleName, owner);

        if (symbol) {
            if (owner) {
                this.owners.set(symbol, owner);
            }
            this.registerSymbol(symbol, uri);
        }

        // Walk children
        for (let i = 0; i < ctx.getChildCount(); i++) {
            const child = ctx.getChild(i);
            if (child instanceof ParserRuleContext) {
                this.walkTree(child, uri, symbol ?? owner);
            }
        }
    }

    private registerSymbol(symbol: SysMLSymbol, uri: string): void {
        this.indexSymbol(symbol, uri);
    }

    /** Add a symbol to the per-URI, name, position and type-name indexes. */
    private indexSymbol(symbol: SysMLSymbol, uri: string): void {
        // Invalidate cached array
        this.allSymbolsCache = undefined;
        const uriSymbols = this.symbolsByUri.get(uri) ?? [];
        uriSymbols.push(symbol);
        this.symbolsByUri.set(uri, uriSymbols);
        // Maintain name index -- an anonymous element's declaration is not a name to look up
        if (!isAnonymous(symbol)) {
            for (const name of memberNamesOf(symbol)) {
                const nameList = this.symbolsByName.get(name) ?? [];
                nameList.push(symbol);
                this.symbolsByName.set(name, nameList);
            }
        }
        // Maintain position-sorted index (insertion sort — symbols arrive
        // in document order so this is nearly always an append → O(1) amortized)
        const posList = this.symbolsByPosition.get(uri) ?? [];
        const startLine = symbol.selectionRange.start.line;
        const startChar = symbol.selectionRange.start.character;
        // Fast path: append if new symbol is after the last one
        if (
            posList.length === 0 ||
            startLine > posList[posList.length - 1].selectionRange.start.line ||
            (startLine === posList[posList.length - 1].selectionRange.start.line &&
                startChar >= posList[posList.length - 1].selectionRange.start.character)
        ) {
            posList.push(symbol);
        } else {
            // Binary search for insertion point
            let lo = 0, hi = posList.length;
            while (lo < hi) {
                const mid = (lo + hi) >>> 1;
                const mr = posList[mid].selectionRange.start;
                if (mr.line < startLine || (mr.line === startLine && mr.character < startChar)) {
                    lo = mid + 1;
                } else {
                    hi = mid;
                }
            }
            posList.splice(lo, 0, symbol);
        }
        this.symbolsByPosition.set(uri, posList);
        // Maintain reverse type-name reference index
        for (const tn of symbol.typeNames) {
            const refList = this.typeNameRefs.get(tn) ?? [];
            refList.push(symbol);
            this.typeNameRefs.set(tn, refList);
        }
    }


    /**
     * Get the parser rule name from a context (e.g., "packageDeclaration").
     */
    private getRuleName(ctx: ParserRuleContext): string {
        const idx = ctx.ruleIndex;
        if (idx >= 0 && idx < this.language.grammar.ruleNames.length) {
            return this.language.grammar.ruleNames[idx];
        }
        // Fallback (should never happen)
        const ctorName = ctx.constructor.name;
        if (ctorName.endsWith('Context')) {
            return ctorName.slice(0, -'Context'.length);
        }
        return ctorName;
    }
    /**
     * Try to extract a SysMLSymbol from a parse tree context. Returns undefined
     * if it isn't a declaration, or is an anonymous one with no declaration to identify it by.
     */
    private tryExtractSymbol(
        ctx: ParserRuleContext,
        uri: string,
        ruleName: string,
        owner: SysMLSymbol | undefined,
    ): SysMLSymbol | undefined {
        // Map rule names to SysML element kinds
        const kind = this.inferKind(ruleName, ctx);
        if (kind === undefined) {
            return undefined;
        }
        // `verify r;` outside a requirement body: the parser drops `verify` and
        // reads `r;` as a usage without a kind keyword, which was never declared.
        if (ctx.ruleIndex === this.language.grammar.sysmlRule(SysMLv2Parser.RULE_defaultReferenceUsage) && this.followsSkippedTokens(ctx)) {
            return undefined;
        }

        const range = contextToRange(ctx);
        const transition = kind === SysMLElementKind.TransitionUsage
            ? this.extractTransitionDetails(ctx)
            : undefined;
        const flowDetails = isFlow(kind)
            ? this.extractFlowDetails(ctx)
            : undefined;
        const actionExpression = kind === SysMLElementKind.AcceptActionUsage || kind === SysMLElementKind.SendActionUsage
            || kind === SysMLElementKind.AssignmentActionUsage
            ? this.actionExpressionOf(ctx)
            : undefined;
        const structured = kind === SysMLElementKind.IfActionUsage || kind === SysMLElementKind.WhileLoopActionUsage
            || kind === SysMLElementKind.ForLoopActionUsage
            ? this.structuredActionOf(ctx)
            : undefined;

        const effectiveName = this.effectiveNames?.get(rangeKey(range));
        const declaredName = effectiveName ? effectiveName.name
            : transition ? transition.declaredName : this.extractName(ctx);
        // The short name of the element's own declaration only: never one of a member,
        // a body element, or an inline-owned payload, end or parameter.
        const shortName = effectiveName ? effectiveName.shortName
            : transition ? transition.shortName
                : kind === KerMLElementKind.Alias ? this.aliasIdentification(ctx).shortName
                    : this.ownIdentification(ctx)?.shortName;
        // KerML 8.3.2.1.2: an element with a name or a short name is named (`escapedName()`).
        const identifier = declaredName || shortName;
        // An anonymous transition, flow, connection, interface or allocation usage still gets a
        // symbol, with an empty name and its declaration (`anonymousDeclaration`); without a
        // name or short name, only an element with a declaration to identify it by gets one.
        const declaration = identifier ? undefined : this.anonymousDeclaration(ctx, kind, transition);
        // The rendering usage of a view's `render` member written as a reference is labelled by its
        // declaration: the specialization part holds only what follows the reference.
        const namesReference = ctx.ruleIndex === this.language.grammar.sysmlRule(SysMLv2Parser.RULE_viewRenderingUsage)
            && this.childRule(ctx, this.language.grammar.kermlRule(KerMLParser.RULE_ownedReferenceSubsetting)) !== undefined;
        const specializationPart = declaration === undefined || namesReference ? undefined
            // The specialization part of its own production: a feature's, a SysML definition's, a
            // KerML classifier's or a KerML type's (KerML 8.2.4.3, 8.2.4.2, 8.2.4.1.1).
            : this.findOwnHeaderRule(ctx, this.language.grammar.kermlRule(KerMLParser.RULE_featureSpecializationPart))
                ?? this.findOwnHeaderRule(ctx, this.language.grammar.sysmlRule(SysMLv2Parser.RULE_subclassificationPart))
                ?? this.findOwnHeaderRule(ctx, this.language.grammar.kermlRule(KerMLParser.RULE_superclassingPart))
                ?? this.findOwnHeaderRule(ctx, this.language.grammar.kermlRule(KerMLParser.RULE_specializationPart));
        if (!identifier && declaration === undefined) {
            return undefined;
        }
        const anonymous = !identifier;
        const name = declaredName ?? '';

        // KerML: only an element that is named, like all its owners, has a qualified name.
        const qualifiedName = anonymous || (owner && owner.qualifiedName === undefined)
            ? undefined
            : owner ? `${owner.qualifiedName}::${joinQualifiedName([identifier])}` : joinQualifiedName([identifier]);

        // An anonymous element has no name to select: its first token (`connect`, `transition`, ...)
        // stands for it, never a name in its declaration that refers to another element.
        const selectionRange = anonymous
            ? (ctx.start ? tokenToRange(ctx.start) : range)
            : this.eventNamingRange(ctx, kind) ?? this.extractNameRange(ctx) ?? range;
        // Only a short name the declaration writes; an effective one (`effectiveNames`) has no range here.
        const shortNameContext = effectiveName ? undefined : this.ownShortNameContext(ctx, kind);
        const shortNameRange = shortNameContext && contextToRange(shortNameContext);
        // A textual representation's production is its identification, language and body
        // (SysML 8.2.2.4.3, KerML 8.2.3.3.3): it declares no types, specializations, value,
        // multiplicity or prefix, and its body is text in another language, never notation.
        // The extractors below would otherwise read that text: in a SysML document, the
        // fallback of `extractTypeNames` matches typings in the declaration's text, body included.
        // Of the declarations holding a body (comments, documentation, textual representations),
        // only a textual representation is a symbol whose declaration is read, so this suffices.
        const declaresFeatures = kind !== KerMLElementKind.TextualRepresentation;
        // A send, accept, assign, if or loop action declares no type or direction of its own: a
        // `: T` or `in` in its declaration belongs to its payload, iterator or range (8.2.2.17.3).
        const actionNode = ACTION_NODE_KINDS.has(kind);
        // A comment, documentation or dependency has no type, specialization or redefinition
        // (KerML 8.2.3.3.2, 8.2.3.3.1): a `: T` or `:>` read from its text is a word of the comment.
        const declaresTypes = declaresFeatures && kind !== KerMLElementKind.Comment
            && kind !== KerMLElementKind.Doc && kind !== KerMLElementKind.Dependency;
        // Extract type names for both usages (typing) and definitions (specialization)
        const typeNames = !declaresTypes || actionNode ? []
            : isFlow(kind)
                ? this.extractFlowTypeNames(ctx)
                : transition
                    ? this.extractTransitionTypeNames(ctx)
                    : this.extractTypeNames(ctx);
        const specializationNames = declaresTypes ? this.extractSpecializationNames(ctx) : [];
        const redefinitions = declaresTypes ? this.findRedefinitions(ctx) : [];
        const naming = anonymous || !declaresFeatures ? undefined : this.namingReference(ctx, kind);
        const namingReference = naming?.reference.getText();
        const typeName = typeNames[0];
        const documentation = declaresFeatures ? this.extractDocumentation(ctx) : undefined;
        const visibility = this.extractVisibility(ctx);
        const featureValue = declaresFeatures ? this.extractFeatureValue(ctx) : undefined;
        const prefixKeywords = declaresFeatures && !actionNode ? this.extractPrefixKeywords(ctx) : [];
        const ownedSpecializations = declaresFeatures ? this.extractOwnedSpecializations(ctx) : [];
        // Only extract multiplicity for usages
        const { multiplicity, multiplicityRange } = isUsageKind(kind) || isKerMLFeature(kind) ? this.extractMultiplicity(ctx) : {};
        // Extract prefix metadata annotations (#name)
        const metadataAnnotations = declaresFeatures ? this.extractPrefixMetadataAnnotations(ctx) : [];
        // Extract expose targets, filters, and rendering for view usages/definitions
        const isView = kind === SysMLElementKind.ViewUsage || kind === SysMLElementKind.ViewDef;
        const isPackage = kind === KerMLElementKind.Package;
        const isAction = kind === SysMLElementKind.ActionDef || kind === SysMLElementKind.ActionUsage;
        const exposeTargets = isView ? this.extractExposeTargets(ctx) : undefined;
        const viewFilters = (isView || isPackage) ? this.extractViewFilters(ctx) : undefined;
        const viewRendering = isView ? this.extractViewRendering(ctx) : undefined;
        const controlFlows = isAction ? this.extractControlFlows(ctx) : undefined;
        // §7.5.1: definitions and usages are namespaces too, as are KerML's
        // namespaces and types, so their own body can contain `import`
        // statements, not just a package's -- `filter` (§7.5.4), by contrast,
        // is grammar-restricted to package bodies only.
        const importTargets = (isPackage || kind === KerMLElementKind.Namespace || isType(kind)) ? this.extractImportTargets(ctx, kind) : undefined;
        const filterConditions = isPackage ? this.extractPackageFilterConditions(ctx) : undefined;

        return {
            name,
            declaration,
            specialization: declaration === undefined ? undefined : this.anonymousSpecialization(ctx, specializationPart),
            ...this.extractConnectorEndDetails(ctx, kind),
            aliasTarget: kind === KerMLElementKind.Alias ? this.extractAliasTarget(ctx) : undefined,
            annotationBody: this.extractAnnotationBody(ctx, kind),
            dependencyEnds: kind === KerMLElementKind.Dependency ? this.extractDependencyEnds(ctx) : undefined,
            stateActionKind: this.stateActionKindOf(ctx),
            isParallel: this.isParallelState(ctx) || undefined,
            ...this.extractOwnBodyMembers(ctx, kind),
            // A placeholder: the document's symbol IDs are assigned at the end of `build` (`ElementRegistry`).
            symbolId: '',
            shortName,
            kind,
            language: kindLanguage(kind),
            isLibraryPackage: ctx.ruleIndex === this.language.grammar.kermlRule(KerMLParser.RULE_libraryPackage) || undefined,
            qualifiedName,
            range,
            selectionRange,
            shortNameRange,
            uri,
            typeName,
            typeNames,
            specializationNames,
            redefinedFeatureTargets: redefinitions.length > 0 ? redefinitions.map(target => target.getText()) : undefined,
            redefinedFeatureTargetRanges: redefinitions.length > 0 ? redefinitions.map(contextToRange) : undefined,
            namingReference,
            namedByRedefinition: naming?.byRedefinition || undefined,
            documentation,
            visibility,
            featureValue,
            prefixKeywords: prefixKeywords.length > 0 ? prefixKeywords : undefined,
            portionKind: declaresTypes && !actionNode ? this.portionKindOf(ctx) : undefined,
            isReturn: this.isReturnParameter(ctx) || undefined,
            ownedSpecializations: ownedSpecializations.length > 0 ? ownedSpecializations : undefined,
            source: transition?.source,
            target: transition?.target,
            flowDetails,
            ...(actionExpression ? { actionExpression } : {}),
            ...(structured ? { structured } : {}),
            transitionTrigger: transition?.trigger,
            transitionGuard: transition?.guard,
            transitionEffect: transition?.effect,
            controlFlows: controlFlows && controlFlows.length > 0 ? controlFlows : undefined,
            children: [],
            multiplicity,
            multiplicityRange,
            metadataAnnotations: metadataAnnotations.length > 0 ? metadataAnnotations : undefined,
            exposeTargets: exposeTargets && exposeTargets.length > 0 ? exposeTargets : undefined,
            viewFilters: viewFilters && viewFilters.length > 0 ? viewFilters : undefined,
            viewRendering,
            importTargets: importTargets && importTargets.length > 0 ? importTargets : undefined,
            filterConditions: filterConditions && filterConditions.length > 0 ? filterConditions : undefined,
        };
    }

    /**
     * Whether the token right before `ctx` was skipped by the parser to
     * recover from a syntax error (an error node), so that `ctx` is the rest
     * of an invalid statement rather than a declaration of its own.
     */
    private followsSkippedTokens(ctx: ParserRuleContext): boolean {
        for (let node: ParserRuleContext = ctx; node.parent; node = node.parent) {
            const siblings = node.parent.children;
            for (let i = siblings.indexOf(node) - 1; i >= 0; i--) {
                const last = this.lastLeaf(siblings[i]);
                if (last) return last instanceof ErrorNode;
            }
        }
        return false;
    }

    /** The last token node of `tree`, if it has any. */
    private lastLeaf(tree: ParseTree): TerminalNode | undefined {
        if (tree instanceof TerminalNode) return tree;
        if (!(tree instanceof ParserRuleContext)) return undefined;
        for (let i = tree.children.length - 1; i >= 0; i--) {
            const leaf = this.lastLeaf(tree.children[i]);
            if (leaf) return leaf;
        }
        return undefined;
    }

    /**
     * Infer the SysML element kind from the ANTLR rule index.
     * Uses a pre-built Map for O(1) lookup — no string allocation.
     */
    private inferKind(
        _ruleName: string,
        ctx: ParserRuleContext,
    ): SysMLElementKind | KerMLElementKind | undefined {
        return this.language.kindOf(ctx.ruleIndex);
    }

    /** Extract a transition's declared name and short name, source, target, and accepter. */
    private extractTransitionDetails(ctx: ParserRuleContext): {
        declaredName?: string;
        shortName?: string;
        source?: string;
        target?: string;
        trigger?: string;
        guard?: string;
        effect?: string;
    } {
        let declaredName: string | undefined;
        let shortName: string | undefined;
        let source: string | undefined;
        let target: string | undefined;
        let trigger: string | undefined;
        let guard: string | undefined;
        let effect: string | undefined;

        for (let i = 0; i < ctx.getChildCount(); i++) {
            const child = ctx.getChild(i);
            if (!(child instanceof ParserRuleContext)) continue;

            if (child.ruleIndex === this.language.grammar.sysmlRule(SysMLv2Parser.RULE_usageDeclaration)) {
                // SysML 8.2.2.18.3: `'transition' ( UsageDeclaration 'first' )?`, named like any usage.
                const identification = this.childRule(child, this.language.grammar.kermlRule(KerMLParser.RULE_identification));
                ({ name: declaredName, shortName } = identification ? this.parseIdentification(identification) : {});
            } else if (child.ruleIndex === this.language.grammar.kermlRule(KerMLParser.RULE_featureChainMember)) {
                source = this.cleanTransitionText(child.getText());
            } else if (child.ruleIndex === this.language.grammar.sysmlRule(SysMLv2Parser.RULE_transitionSuccessionMember)) {
                target = this.findRuleText(
                    child,
                    this.language.grammar.kermlRule(KerMLParser.RULE_ownedReferenceSubsetting),
                );
            } else if (child.ruleIndex === this.language.grammar.sysmlRule(SysMLv2Parser.RULE_triggerActionMember)) {
                trigger = this.triggerText(child);
            } else if (child.ruleIndex === this.language.grammar.sysmlRule(SysMLv2Parser.RULE_guardExpressionMember)) {
                guard = this.guardText(child);
            } else if (child.ruleIndex === this.language.grammar.sysmlRule(SysMLv2Parser.RULE_effectBehaviorMember)) {
                effect = this.effectText(child);
            }
        }

        return { declaredName, shortName, source, target, trigger, guard, effect };
    }

    /**
     * `ctx` as written: its tokens, each exactly as in the source, with one space
     * wherever the source has whitespace or a comment between two of them.
     */
    private writtenText(ctx: ParserRuleContext | undefined): string | undefined {
        return ctx ? this.tokensText(this.subtreeTokens(ctx)) : undefined;
    }

    /** A trigger action member's payload as written (`Sig`, `after 5 [SI::s]`; SysML 8.2.2.18.3). */
    private triggerText(member: ParserRuleContext): string | undefined {
        const payload: ParserRuleContext[] = [];
        this.collectDescendantRules(member, this.language.grammar.sysmlRule(SysMLv2Parser.RULE_payloadParameterMember), payload);
        return this.writtenText(payload[0]);
    }

    /** A guard expression member's expression as written, without `if` (SysML 8.2.2.18.3). */
    private guardText(member: ParserRuleContext): string | undefined {
        return this.writtenText(this.childRule(member, this.language.grammar.kermlRule(KerMLParser.RULE_ownedExpression)));
    }

    /** An effect behavior member's action as written, without `do` (SysML 8.2.2.18.3). */
    private effectText(member: ParserRuleContext): string | undefined {
        return this.writtenText(this.childRule(member, this.language.grammar.sysmlRule(SysMLv2Parser.RULE_effectBehaviorUsage)));
    }

    /**
     * A `satisfy` (SysML 8.2.2.21.3 `SatisfyRequirementUsage`) or `verify`
     * (8.2.2.24 `RequirementVerificationMember`) statement: the requirement it
     * references, or the one it declares by its name, and for `satisfy … by s`
     * the satisfying feature, as written.
     */
    private satisfactionOf(ctx: ParserRuleContext): NonNullable<SysMLSymbol['ownedSatisfactions']>[number] | undefined {
        const g = this.language.grammar;
        const isVerify = ctx.ruleIndex === g.sysmlRule(SysMLv2Parser.RULE_requirementVerificationMember);
        const usage = isVerify ? this.childRule(ctx, g.sysmlRule(SysMLv2Parser.RULE_requirementVerificationUsage)) : ctx;
        if (!usage) return undefined;
        const reference = this.childRule(usage, g.kermlRule(KerMLParser.RULE_ownedReferenceSubsetting));
        const requirement = reference ? this.cleanTransitionText(reference.getText()) : this.ownIdentification(usage)?.name;
        if (!requirement) return undefined;
        const subject = isVerify ? undefined : this.childRule(usage, g.sysmlRule(SysMLv2Parser.RULE_satisfactionSubjectMember));
        const by = subject && this.cleanTransitionText(subject.getText());
        const isNegated = !isVerify && this.hasToken(usage, 'not');
        return { kind: isVerify ? 'verify' : 'satisfy', requirement, ...(by ? { by } : {}), ...(isNegated ? { isNegated } : {}), range: contextToRange(ctx) };
    }

    /** Whether `ctx` has the keyword `text` among its own tokens. */
    private hasToken(ctx: ParserRuleContext, text: string): boolean {
        for (let i = 0; i < ctx.getChildCount(); i++) {
            const child = ctx.getChild(i);
            if (child instanceof TerminalNode && child.getText() === text) return true;
        }
        return false;
    }

    /** The first reference of `ctx`, as `extractConnectorEnds` reads one. */
    private firstReference(ctx: ParserRuleContext): string | undefined {
        const references: ParserRuleContext[] = [];
        this.collectDescendantRules(ctx, this.language.grammar.kermlRule(KerMLParser.RULE_ownedReferenceSubsetting), references);
        return references[0] ? this.cleanTransitionText(references[0].getText()) : undefined;
    }

    /** An alias member's target as written (KerML 8.2.3.4.4 `AliasMember`: `alias A for P::B;`). */
    private extractAliasTarget(ctx: ParserRuleContext): string | undefined {
        if (ctx.ruleIndex !== this.language.grammar.kermlRule(KerMLParser.RULE_aliasMember)) return undefined;
        return this.writtenText(this.childRule(ctx, this.language.grammar.kermlRule(KerMLParser.RULE_qualifiedName)));
    }

    /**
     * A comment's, documentation's or textual representation's body, the elements a
     * comment is `about`, its locale and a representation's language (KerML 8.2.3.3).
     */
    private extractAnnotationBody(ctx: ParserRuleContext, kind: SysMLElementKind | KerMLElementKind): SysMLSymbol['annotationBody'] {
        if (kind !== KerMLElementKind.Comment && kind !== KerMLElementKind.Doc
            && kind !== KerMLElementKind.TextualRepresentation) return undefined;
        const g = this.language.grammar;
        const about: string[] = [];
        let body = '';
        let locale: string | undefined;
        let language: string | undefined;
        let previous = '';
        for (let i = 0; i < ctx.getChildCount(); i++) {
            const child = ctx.getChild(i);
            if (child instanceof ParserRuleContext) {
                if (child.ruleIndex === g.kermlRule(KerMLParser.RULE_annotation)) about.push(this.writtenText(child) ?? child.getText());
                continue;
            }
            const text = child?.getText() ?? '';
            if (text.startsWith('/*')) body = this.cleanDocumentationText(text);
            else if (text.startsWith('"') && previous === 'locale') locale = text.slice(1, -1);
            else if (text.startsWith('"') && previous === 'language') language = text.slice(1, -1);
            previous = text;
        }
        return {
            body,
            ...(about.length ? { about } : {}),
            ...(locale !== undefined ? { locale } : {}),
            ...(language !== undefined ? { language } : {}),
        };
    }

    /** A dependency's clients and suppliers, as written (KerML 8.2.3.2, SysML 8.2.2.3). */
    private extractDependencyEnds(ctx: ParserRuleContext): SysMLSymbol['dependencyEnds'] {
        const g = this.language.grammar;
        const declaration = this.language.id === 'sysml'
            ? this.childRule(ctx, g.sysmlRule(SysMLv2Parser.RULE_dependencyDeclaration)) ?? ctx
            : ctx;
        const clients: string[] = [];
        const suppliers: string[] = [];
        let afterTo = false;
        for (let i = 0; i < declaration.getChildCount(); i++) {
            const child = declaration.getChild(i);
            if (child instanceof ParserRuleContext) {
                if (child.ruleIndex !== g.kermlRule(KerMLParser.RULE_qualifiedName)) continue;
                (afterTo ? suppliers : clients).push(this.writtenText(child) ?? child.getText());
            } else if (child?.getText() === 'to') {
                afterTo = true;
            }
        }
        return clients.length && suppliers.length ? { clients, suppliers } : undefined;
    }

    /** For a state's `entry`, `do` or `exit` perform action usage: which one (SysML 8.2.2.18.2). */
    /** `state s parallel { … }`: PARALLEL in the state's own body (SysML 8.2.2.18.2 `StateDefBody`, `StateUsageBody`). */
    private isParallelState(ctx: ParserRuleContext): boolean {
        const g = this.language.grammar;
        if (this.language.id !== 'sysml') return false;
        const body = this.childRule(ctx, g.sysmlRule(SysMLv2Parser.RULE_stateDefBody))
            ?? this.childRule(ctx, g.sysmlRule(SysMLv2Parser.RULE_stateUsageBody));
        return !!body && body.getChildCount() > 0 && body.getChild(0)?.getText() === 'parallel';
    }

    private stateActionKindOf(ctx: ParserRuleContext): SysMLSymbol['stateActionKind'] {
        const g = this.language.grammar;
        const stateActionRules = [
            SysMLv2Parser.RULE_statePerformActionUsage, SysMLv2Parser.RULE_stateAcceptActionUsage, SysMLv2Parser.RULE_stateSendActionUsage,
            SysMLv2Parser.RULE_stateAssignmentActionUsage,
        ];
        if (this.language.id !== 'sysml' || !stateActionRules.some(rule => ctx.ruleIndex === g.sysmlRule(rule))) return undefined;
        const member = ctx.parent?.parent;
        if (!member) return undefined;
        return member.ruleIndex === g.sysmlRule(SysMLv2Parser.RULE_entryActionMember) ? 'entry'
            : member.ruleIndex === g.sysmlRule(SysMLv2Parser.RULE_doActionMember) ? 'do'
                : member.ruleIndex === g.sysmlRule(SysMLv2Parser.RULE_exitActionMember) ? 'exit'
                    : undefined;
    }

    /**
     * What an element's own body declares that has no symbol of its own: its
     * binding connectors, metadata usages, state actions, entry transitions and
     * target transitions (see `SysMLSymbol`). Never what a nested element's body declares.
     */
    private extractOwnBodyMembers(ctx: ParserRuleContext, kind: SysMLElementKind | KerMLElementKind): Pick<SysMLSymbol,
        'ownedBindings' | 'ownedMetadata' | 'stateActions' | 'entryTransitions' | 'targetTransitions' | 'ownedSuccessions' | 'ownedSatisfactions'> {
        if (this.language.id !== 'sysml' || kind === KerMLElementKind.Comment || kind === KerMLElementKind.Doc
            || kind === KerMLElementKind.TextualRepresentation) return {};
        const g = this.language.grammar;
        const ownedBindings: NonNullable<SysMLSymbol['ownedBindings']> = [];
        const ownedMetadata: NonNullable<SysMLSymbol['ownedMetadata']> = [];
        const stateActions: NonNullable<SysMLSymbol['stateActions']> = [];
        const entryTransitions: NonNullable<SysMLSymbol['entryTransitions']> = [];
        const targetTransitions: NonNullable<SysMLSymbol['targetTransitions']> = [];
        const ownedSuccessions: NonNullable<SysMLSymbol['ownedSuccessions']> = [];
        const ownedSatisfactions: NonNullable<SysMLSymbol['ownedSatisfactions']> = [];
        const unnamedNodes: UnnamedNodes = { counts: new Map(), ranges: new Map() };
        let previous: string | undefined;
        let previousState: string | undefined;
        const actionKinds = new Map<number, 'entry' | 'do' | 'exit'>([
            [g.sysmlRule(SysMLv2Parser.RULE_entryActionMember), 'entry'],
            [g.sysmlRule(SysMLv2Parser.RULE_doActionMember), 'do'],
            [g.sysmlRule(SysMLv2Parser.RULE_exitActionMember), 'exit'],
        ]);

        const visit = (node: ParserRuleContext): void => {
            for (let i = 0; i < node.getChildCount(); i++) {
                const child = node.getChild(i);
                if (!(child instanceof ParserRuleContext) || this.language.declaresElement(child.ruleIndex)) continue;
                const rule = child.ruleIndex;
                if (rule === g.sysmlRule(SysMLv2Parser.RULE_bindingConnectorAsUsage)) {
                    const binding = this.bindingOf(child);
                    if (binding) ownedBindings.push(binding);
                    continue;
                }
                if ((rule === g.sysmlRule(SysMLv2Parser.RULE_satisfyRequirementUsage)
                    || rule === g.sysmlRule(SysMLv2Parser.RULE_requirementVerificationMember)) && !this.hasErrorNode(child)) {
                    const satisfaction = this.satisfactionOf(child);
                    if (satisfaction) ownedSatisfactions.push(satisfaction);
                    continue;
                }
                if (rule === g.kermlRule(KerMLParser.RULE_metadataFeature)) {
                    const metadata = this.metadataOf(child);
                    if (metadata) ownedMetadata.push(metadata);
                    continue;
                }
                const actionKind = actionKinds.get(rule);
                if (actionKind) {
                    const usage = this.childRule(child, g.sysmlRule(SysMLv2Parser.RULE_stateActionUsage));
                    stateActions.push({ kind: actionKind, text: (this.writtenText(usage) ?? '').replace(/\s*;$/, '') });
                    continue;
                }
                if (rule === g.sysmlRule(SysMLv2Parser.RULE_entryTransitionMember)) {
                    const target = this.firstReference(child);
                    const guardMember: ParserRuleContext[] = [];
                    this.collectDescendantRules(child, g.sysmlRule(SysMLv2Parser.RULE_guardExpressionMember), guardMember);
                    const guard = guardMember[0] && this.guardText(guardMember[0]);
                    if (target) entryTransitions.push({ target, ...(guard ? { guard } : {}) });
                    continue;
                }
                if (rule === g.sysmlRule(SysMLv2Parser.RULE_stateBodyItem)) {
                    targetTransitions.push(...this.targetTransitionsOf(child));
                    previousState = this.stateBodySuccession(child, previousState, unnamedNodes, ownedSuccessions);
                }
                if (rule === g.sysmlRule(SysMLv2Parser.RULE_actionBodyItem)) {
                    previous = this.actionBodySuccessions(child, previous, unnamedNodes, ownedSuccessions);
                }
                if (rule === g.sysmlRule(SysMLv2Parser.RULE_successionAsUsage) && !this.hasErrorNode(child)) {
                    const ends = g.children(child, g.kermlRule(KerMLParser.RULE_connectorEndMember)).map(end => this.firstReference(end));
                    if (ends.length === 2 && ends[0] && ends[1]) ownedSuccessions.push({ source: ends[0], target: ends[1] });
                    continue;
                }
                if (rule === g.sysmlRule(SysMLv2Parser.RULE_guardedSuccession) && !this.hasErrorNode(child)) {
                    const source = this.cleanTransitionText(this.childRule(child, g.kermlRule(KerMLParser.RULE_featureChainMember))?.getText() ?? '');
                    const succession = this.childRule(child, g.sysmlRule(SysMLv2Parser.RULE_transitionSuccessionMember));
                    const target = succession && this.firstReference(succession);
                    const guardMember = this.childRule(child, g.sysmlRule(SysMLv2Parser.RULE_guardExpressionMember));
                    const guard = guardMember && this.guardText(guardMember);
                    if (source && target) ownedSuccessions.push({ source, target, ...(guard ? { guard } : {}) });
                    continue;
                }
                visit(child);
            }
        };
        visit(ctx);
        return {
            ownedBindings: ownedBindings.length > 0 ? ownedBindings : undefined,
            ownedMetadata: ownedMetadata.length > 0 ? ownedMetadata : undefined,
            stateActions: stateActions.length > 0 ? stateActions : undefined,
            entryTransitions: entryTransitions.length > 0 ? entryTransitions : undefined,
            targetTransitions: targetTransitions.length > 0 ? targetTransitions : undefined,
            ownedSuccessions: ownedSuccessions.length > 0
                ? ownedSuccessions.map(succession => withNodeRanges(succession, unnamedNodes.ranges))
                : undefined,
            ownedSatisfactions: ownedSatisfactions.length > 0 ? ownedSatisfactions : undefined,
        };
    }

    /**
     * The successions an action body item gives (SysML 8.2.2.17.2 `ActionBodyItem`):
     * `first x;` makes `x` the previous node; a node member preceded by `then`
     * succeeds the previous node and becomes it; each `then y;`, `if g then y;`
     * and `else y;` after an item goes from that item's node. Returns the
     * previous node after the item.
     */
    private actionBodySuccessions(
        item: ParserRuleContext,
        previous: string | undefined,
        unnamedNodes: UnnamedNodes,
        out: NonNullable<SysMLSymbol['ownedSuccessions']>,
    ): string | undefined {
        if (this.hasErrorNode(item)) return previous;
        const g = this.language.grammar;
        let node: string | undefined;
        const initial = this.childRule(item, g.sysmlRule(SysMLv2Parser.RULE_initialNodeMember));
        const behavior = this.childRule(item, g.sysmlRule(SysMLv2Parser.RULE_actionBehaviorMember));
        if (initial) {
            node = this.cleanTransitionText(this.childRule(initial, g.kermlRule(KerMLParser.RULE_qualifiedName))?.getText() ?? '');
        } else if (behavior) {
            node = this.behaviorNodeName(behavior, unnamedNodes);
            if (node && previous && this.childRule(item, g.sysmlRule(SysMLv2Parser.RULE_sourceSuccessionMember))) {
                out.push({ source: previous, target: node });
            }
        } else {
            return previous;
        }
        if (!node) return previous;
        for (const member of g.children(item, g.sysmlRule(SysMLv2Parser.RULE_actionTargetSuccessionMember))) {
            const succession = this.childRule(member, g.sysmlRule(SysMLv2Parser.RULE_actionTargetSuccession));
            if (!succession) continue;
            const plain = this.childRule(succession, g.sysmlRule(SysMLv2Parser.RULE_targetSuccession));
            const guarded = this.childRule(succession, g.sysmlRule(SysMLv2Parser.RULE_guardedTargetSuccession));
            const otherwise = this.childRule(succession, g.sysmlRule(SysMLv2Parser.RULE_defaultTargetSuccession));
            if (plain) {
                const end = this.childRule(plain, g.kermlRule(KerMLParser.RULE_connectorEndMember));
                const target = end && this.firstReference(end);
                if (target) out.push({ source: node, target });
            } else if (guarded) {
                const target = this.firstReference(guarded);
                const guardMember = this.childRule(guarded, g.sysmlRule(SysMLv2Parser.RULE_guardExpressionMember));
                const guard = guardMember && this.guardText(guardMember);
                if (target) out.push({ source: node, target, ...(guard ? { guard } : {}) });
            } else if (otherwise) {
                const target = this.firstReference(otherwise);
                if (target) out.push({ source: node, target, isElse: true });
            }
        }
        return node;
    }

    /**
     * `state a; then state b;` in a state body (SysML 8.2.2.18.2 `StateBodyItem`:
     * `SourceSuccessionMember? BehaviorUsageMember`): a succession from the
     * lexically previous state usage. Returns the previous state after the item.
     */
    private stateBodySuccession(
        item: ParserRuleContext,
        previous: string | undefined,
        unnamedNodes: UnnamedNodes,
        out: NonNullable<SysMLSymbol['ownedSuccessions']>,
    ): string | undefined {
        const g = this.language.grammar;
        if (this.hasErrorNode(item)) return previous;
        const behavior = this.childRule(item, g.sysmlRule(SysMLv2Parser.RULE_behaviorUsageMember));
        if (!behavior) return previous;
        const node = this.behaviorNodeName(behavior, unnamedNodes);
        if (node && previous && this.childRule(item, g.sysmlRule(SysMLv2Parser.RULE_sourceSuccessionMember))) {
            out.push({ source: previous, target: node });
        }
        return node ?? previous;
    }

    /** The name a body's node goes by: its own, the one it performs, else its keyword and number (`decide#1`). */
    private behaviorNodeName(member: ParserRuleContext, unnamedNodes: UnnamedNodes): string | undefined {
        const g = this.language.grammar;
        const keywords: [number, string][] = [
            [g.sysmlRule(SysMLv2Parser.RULE_forkNode), 'fork'],
            [g.sysmlRule(SysMLv2Parser.RULE_joinNode), 'join'],
            [g.sysmlRule(SysMLv2Parser.RULE_decisionNode), 'decide'],
            [g.sysmlRule(SysMLv2Parser.RULE_mergeNode), 'merge'],
            [g.sysmlRule(SysMLv2Parser.RULE_terminateNode), 'terminate'],
            [g.sysmlRule(SysMLv2Parser.RULE_acceptNode), 'accept'],
            [g.sysmlRule(SysMLv2Parser.RULE_sendNode), 'send'],
            [g.sysmlRule(SysMLv2Parser.RULE_assignmentNode), 'assign'],
        ];
        const nodeRules = new Map(keywords);
        let usage: ParserRuleContext | undefined;
        const find = (ctx: ParserRuleContext): void => {
            for (let i = 0; i < ctx.getChildCount() && !usage; i++) {
                const child = ctx.getChild(i);
                if (!(child instanceof ParserRuleContext)) continue;
                if (this.language.declaresElement(child.ruleIndex) || nodeRules.has(child.ruleIndex)) usage = child;
                else find(child);
            }
        };
        find(member);
        if (!usage) return undefined;
        const identification = this.ownIdentification(usage);
        const name = identification?.name ?? identification?.shortName;
        if (name) return joinQualifiedName([name]);
        const reference = this.findOwnHeaderRule(usage, g.kermlRule(KerMLParser.RULE_ownedReferenceSubsetting));
        const referenced = reference && this.cleanTransitionText(reference.getText());
        if (referenced) return referenced;
        const keyword = nodeRules.get(usage.ruleIndex) ?? 'action';
        const count = (unnamedNodes.counts.get(keyword) ?? 0) + 1;
        unnamedNodes.counts.set(keyword, count);
        const numbered = `${keyword}#${count}`;
        unnamedNodes.ranges.set(numbered, contextToRange(usage));
        return numbered;
    }

    /** A `bind a = b;` or `binding n bind a = b;` member's ends and name (SysML 8.2.2.13.3). */
    private bindingOf(ctx: ParserRuleContext): { name?: string; ends: [string, string] } | undefined {
        if (this.hasErrorNode(ctx)) return undefined;
        const g = this.language.grammar;
        const ends = g.children(ctx, g.kermlRule(KerMLParser.RULE_connectorEndMember)).map(end => this.firstReference(end));
        if (ends.length !== 2 || !ends[0] || !ends[1]) return undefined;
        const declaration = this.childRule(ctx, g.sysmlRule(SysMLv2Parser.RULE_usageDeclaration));
        const identification = declaration && this.childRule(declaration, g.kermlRule(KerMLParser.RULE_identification));
        const name = identification ? this.parseIdentification(identification).name : undefined;
        return { ...(name ? { name } : {}), ends: [ends[0], ends[1]] };
    }

    /**
     * A metadata usage written in a body (`@M { a = 1; }`, `metadata m : M about x;`;
     * SysML 8.2.2.27): its definition and the values its body gives its features.
     */
    private metadataOf(ctx: ParserRuleContext): NonNullable<SysMLSymbol['ownedMetadata']>[number] | undefined {
        if (this.hasErrorNode(ctx)) return undefined;
        const g = this.language.grammar;
        const declaration = this.childRule(ctx, g.kermlRule(KerMLParser.RULE_metadataFeatureDeclaration));
        const typing = declaration && this.childRule(declaration, g.kermlRule(KerMLParser.RULE_ownedFeatureTyping));
        const definition = this.cleanTransitionText(typing?.getText() ?? '');
        if (!definition) return undefined;
        const identification = declaration && this.childRule(declaration, g.kermlRule(KerMLParser.RULE_identification));
        const name = identification ? this.parseIdentification(identification).name : undefined;
        const values: { feature: string; value: string }[] = [];
        const body = this.childRule(ctx, g.kermlRule(KerMLParser.RULE_metadataBody));
        for (const member of g.children(body, g.sysmlRule(SysMLv2Parser.RULE_metadataBodyUsageMember))) {
            const usage = this.childRule(member, g.sysmlRule(SysMLv2Parser.RULE_metadataBodyUsage));
            const feature = usage && this.cleanTransitionText(this.childRule(usage, g.kermlRule(KerMLParser.RULE_ownedRedefinition))?.getText() ?? '');
            const valuePart = usage && this.childRule(usage, g.kermlRule(KerMLParser.RULE_valuePart));
            const value = this.writtenText(valuePart)?.replace(/^(default\s*)?:?=\s*/, '');
            if (feature && value) values.push({ feature, value });
        }
        return { ...(name ? { name } : {}), definition, values };
    }

    /**
     * The transitions a state body item writes after its behavior usage
     * (`state s; accept T if g do a then t;`, SysML 8.2.2.18.2 `TargetTransitionUsage`),
     * from that usage to each target.
     */
    private targetTransitionsOf(item: ParserRuleContext): NonNullable<SysMLSymbol['targetTransitions']> {
        const g = this.language.grammar;
        const members = g.children(item, g.sysmlRule(SysMLv2Parser.RULE_targetTransitionUsageMember));
        if (members.length === 0) return [];
        const behavior = this.childRule(item, g.sysmlRule(SysMLv2Parser.RULE_behaviorUsageMember));
        const usage = behavior && this.firstDeclaringDescendant(behavior);
        const identification = usage && this.ownIdentification(usage);
        const source = identification?.name ?? identification?.shortName;
        if (!source) return [];
        const transitions: NonNullable<SysMLSymbol['targetTransitions']> = [];
        for (const member of members) {
            const transition = this.childRule(member, g.sysmlRule(SysMLv2Parser.RULE_targetTransitionUsage));
            if (!transition || this.hasErrorNode(transition)) continue;
            const succession = this.childRule(transition, g.sysmlRule(SysMLv2Parser.RULE_transitionSuccessionMember));
            const target = succession && this.firstReference(succession);
            if (!target) continue;
            const trigger = this.childRule(transition, g.sysmlRule(SysMLv2Parser.RULE_triggerActionMember));
            const guard = this.childRule(transition, g.sysmlRule(SysMLv2Parser.RULE_guardExpressionMember));
            const effect = this.childRule(transition, g.sysmlRule(SysMLv2Parser.RULE_effectBehaviorMember));
            const triggerText = trigger && this.triggerText(trigger);
            const guardText = guard && this.guardText(guard);
            const effectText = effect && this.effectText(effect);
            transitions.push({
                source: joinQualifiedName([source]), target,
                ...(triggerText ? { trigger: triggerText } : {}),
                ...(guardText ? { guard: guardText } : {}),
                ...(effectText ? { effect: effectText } : {}),
            });
        }
        return transitions;
    }

    /** The first context below `ctx` that declares an element. */
    private firstDeclaringDescendant(ctx: ParserRuleContext): ParserRuleContext | undefined {
        for (let i = 0; i < ctx.getChildCount(); i++) {
            const child = ctx.getChild(i);
            if (!(child instanceof ParserRuleContext)) continue;
            if (this.language.declaresElement(child.ruleIndex)) return child;
            const found = this.firstDeclaringDescendant(child);
            if (found) return found;
        }
        return undefined;
    }

    /**
     * A send or accept action usage's text after its keyword, as written: the accept
     * parameter part, or the send payload with its sender and receiver (SysML 8.2.2.17.3).
     */
    private actionExpressionOf(ctx: ParserRuleContext): string | undefined {
        const g = this.language.grammar;
        const accept = this.findOwnHeaderRule(ctx, g.sysmlRule(SysMLv2Parser.RULE_acceptParameterPart));
        if (accept) return this.writtenText(accept);
        // An assignment: everything after `assign` (`x := 1`, `a.b := c`).
        const assignment = this.childRule(ctx, g.sysmlRule(SysMLv2Parser.RULE_assignmentNodeDeclaration));
        if (assignment) {
            const tokens = this.subtreeTokens(assignment);
            const at = tokens.findIndex(token => token.type === SysMLv2Parser.ASSIGN);
            return at >= 0 ? this.tokensText(tokens.slice(at + 1)) : undefined;
        }
        const parts: ParserRuleContext[] = [];
        const holder = this.childRule(ctx, g.sysmlRule(SysMLv2Parser.RULE_sendNodeDeclaration)) ?? ctx;
        for (let i = 0; i < holder.getChildCount(); i++) {
            const child = holder.getChild(i);
            if (!(child instanceof ParserRuleContext)) continue;
            if (child.ruleIndex === g.sysmlRule(SysMLv2Parser.RULE_nodeParameterMember)
                || child.ruleIndex === g.sysmlRule(SysMLv2Parser.RULE_senderReceiverPart)) parts.push(child);
        }
        const text = parts.map(part => this.writtenText(part)).filter(Boolean).join(' ');
        return text || undefined;
    }

    /**
     * An if, while or for action usage's condition, iterator and body statements, as
     * written (SysML 8.2.2.17.3 IfNode, WhileLoopNode, ForLoopNode).
     */
    private structuredActionOf(ctx: ParserRuleContext): SysMLSymbol['structured'] {
        const g = this.language.grammar;
        const rule = (index: number): number => g.sysmlRule(index);
        let keywordBefore: number | undefined;
        const ordered: { ctx: ParserRuleContext; after?: number }[] = [];
        for (let i = 0; i < ctx.getChildCount(); i++) {
            const child = ctx.getChild(i);
            if (child instanceof TerminalNode) keywordBefore = child.symbol.type;
            else if (child instanceof ParserRuleContext) {
                ordered.push({ ctx: child, after: keywordBefore });
            }
        }
        const text = (part: ParserRuleContext | undefined): string | undefined => part ? this.writtenText(part)?.trim() : undefined;
        const statements = (body: ParserRuleContext | undefined): string[] | undefined => {
            const parameter = body && this.childRule(body, rule(SysMLv2Parser.RULE_actionBodyParameter));
            if (!parameter) return undefined;
            return g.children(parameter, rule(SysMLv2Parser.RULE_actionBodyItem))
                .map(item => (this.writtenText(item) ?? '').replace(/\s*;$/, '').trim())
                .filter(Boolean);
        };
        const result: NonNullable<SysMLSymbol['structured']> = {};
        const bodies = ordered.filter(part => part.ctx.ruleIndex === rule(SysMLv2Parser.RULE_actionBodyParameterMember));
        for (const part of ordered) {
            if (part.ctx.ruleIndex === rule(SysMLv2Parser.RULE_expressionParameterMember)) {
                const value = text(part.ctx);
                if (part.after === SysMLv2Parser.IF) result.ifCondition = value;
                else if (part.after === SysMLv2Parser.WHILE) result.whileCondition = value;
                else if (part.after === SysMLv2Parser.UNTIL) result.untilCondition = value;
            } else if (part.ctx.ruleIndex === rule(SysMLv2Parser.RULE_forVariableDeclarationMember)) {
                const range = ordered.find(other => other.after === SysMLv2Parser.IN && other.ctx.ruleIndex === rule(SysMLv2Parser.RULE_nodeParameterMember));
                result.forIterator = [text(part.ctx), 'in', text(range?.ctx)].filter(Boolean).join(' ');
            } else if (part.ctx.ruleIndex === rule(SysMLv2Parser.RULE_ifNodeParameterMember)) {
                // `else if …`: the nested if action as written.
                const nested = text(part.ctx);
                if (nested) result.elseBody = [nested];
            }
        }
        if (bodies[0]) result.body = statements(bodies[0].ctx);
        if (bodies[1]) result.elseBody = statements(bodies[1].ctx);
        return result;
    }

    /** Extract the payload type and both endpoint paths from a flow declaration. */
    private extractFlowDetails(ctx: ParserRuleContext): SysMLSymbol['flowDetails'] {
        const declaration = this.flowDeclarationOf(ctx);
        if (!declaration) return undefined;

        // A flow's ends, or a message's source and target events.
        const flowEnds: ParserRuleContext[] = [];
        this.collectDescendantRules(declaration, this.language.grammar.kermlRule(KerMLParser.RULE_flowEndMember), flowEnds);
        this.collectDescendantRules(declaration, this.language.grammar.sysmlRule(SysMLv2Parser.RULE_messageEventMember), flowEnds);
        const endpoints = flowEnds.map((end) => {
            const flowEnd = this.findOwnHeaderRule(end, this.language.grammar.kermlRule(KerMLParser.RULE_flowEnd))
                ?? this.findOwnHeaderRule(end, this.language.grammar.sysmlRule(SysMLv2Parser.RULE_messageEvent));
            return flowEnd ? this.cleanTransitionText(flowEnd.getText()) : undefined;
        });

        const payload = this.findOwnHeaderRule(declaration, this.language.grammar.kermlRule(KerMLParser.RULE_payloadFeatureMember))
            ?? this.findOwnHeaderRule(declaration, this.language.grammar.sysmlRule(SysMLv2Parser.RULE_flowPayloadFeatureMember));
        const payloadTypes = payload ? this.extractPayloadTypeNames(payload) : [];
        const identification = payload
            ? this.findRuleContext(payload, this.language.grammar.kermlRule(KerMLParser.RULE_identification))
            : undefined;
        const qualifiedName = payload
            ? this.findRuleContext(payload, this.language.grammar.kermlRule(KerMLParser.RULE_qualifiedName))
            : undefined;
        const itemType = payloadTypes[0]
            ?? (!identification && qualifiedName ? this.cleanTransitionText(qualifiedName.getText()) : undefined);

        return {
            itemType,
            payloadDeclared: payload !== undefined,
            source: endpoints[0],
            target: endpoints[1],
            // A message is a flow usage declared by the `Message` production (SysML 8.2.2.16),
            // told apart by the rule it was parsed from, not by its text.
            ...(ctx.ruleIndex === this.language.grammar.sysmlRule(SysMLv2Parser.RULE_message) ? { isMessage: true } : {}),
        };
    }

    /**
     * A flow payload's own types (8.2.2.16 `PayloadFeature`), as written: its typings only, never a
     * feature it subsets or redefines.
     */
    private extractPayloadTypeNames(payload: ParserRuleContext): string[] {
        const typings: ParserRuleContext[] = [];
        this.collectDescendantRules(payload, this.language.grammar.kermlRule(KerMLParser.RULE_ownedFeatureTyping), typings);
        const names: string[] = [];
        for (const typing of typings) this.collectQualifiedTypeNames(typing, names);
        return names;
    }

    /** A flow usage's own declaration: a flow's `flowDeclaration` or a message's `messageDeclaration`. */
    private flowDeclarationOf(ctx: ParserRuleContext): ParserRuleContext | undefined {
        for (const ruleIndex of FLOW_DECLARATION_RULES.in(this.language.grammar)) {
            const declaration = this.findOwnHeaderRule(ctx, ruleIndex);
            if (declaration) return declaration;
        }
        return undefined;
    }

    /** Extract the flow feature's own declared type without including its payload type. */
    private extractFlowTypeNames(ctx: ParserRuleContext): string[] {
        const declaration = this.flowDeclarationOf(ctx);
        const typeDeclaration = declaration && (
            this.findOwnHeaderRule(declaration, this.language.grammar.kermlRule(KerMLParser.RULE_featureDeclaration))
            ?? this.findOwnHeaderRule(declaration, this.language.grammar.sysmlRule(SysMLv2Parser.RULE_usageDeclaration))
        );
        return typeDeclaration ? this.extractTypeNames(typeDeclaration) : [];
    }

    /**
     * A transition's own typing, then the types of the payload its trigger
     * accepts (`accept cmd : Command`, `accept Command`; TriggerAction ->
     * AcceptParameterPart -> PayloadParameter). Read from the parse tree only:
     * the regex fallback of `extractTypeNames` runs on whitespace-free text, where
     * the payload type runs into the guard, effect or target that follows it
     * (`Commandifcmd`, `Commandthenbusy`).
     */
    private extractTransitionTypeNames(ctx: ParserRuleContext): string[] {
        const names: string[] = [];
        this.collectTypeNamesFromTree(ctx, names, 0);
        const trigger = this.findOwnHeaderRule(ctx, this.language.grammar.sysmlRule(SysMLv2Parser.RULE_triggerActionMember));
        const parameter = trigger && this.findRuleContext(trigger, this.language.grammar.sysmlRule(SysMLv2Parser.RULE_payloadParameter));
        if (parameter) {
            const payload = this.findRuleContext(parameter, this.language.grammar.kermlRule(KerMLParser.RULE_payloadFeature)) ?? parameter;
            this.collectTypeNamesFromTree(payload, names, 0);
        }
        return names;
    }

    /** Find the first descendant of `ctx` with rule `ruleIndex`, in source order. */
    private findRuleContext(ctx: ParserRuleContext, ruleIndex: number): ParserRuleContext | undefined {
        const matches: ParserRuleContext[] = [];
        this.collectDescendantRules(ctx, ruleIndex, matches);
        return matches[0];
    }

    /** `ctx`'s first direct child of rule `ruleIndex`, if any. */
    private childRule(ctx: ParserRuleContext, ruleIndex: number): ParserRuleContext | undefined {
        for (let i = 0; i < ctx.getChildCount(); i++) {
            const child = ctx.getChild(i);
            if (child instanceof ParserRuleContext && child.ruleIndex === ruleIndex) return child;
        }
        return undefined;
    }

    /** `ctx`'s last direct child of rule `ruleIndex`, if any. */
    private lastChildRule(ctx: ParserRuleContext, ruleIndex: number): ParserRuleContext | undefined {
        for (let i = ctx.getChildCount() - 1; i >= 0; i--) {
            const child = ctx.getChild(i);
            if (child instanceof ParserRuleContext && child.ruleIndex === ruleIndex) return child;
        }
        return undefined;
    }

    /**
     * For an event occurrence usage without an identification, named after the feature it
     * redefines (KerML 8.3.3.3.4): the range of that name, the last `name` of its first owned
     * redefinition (`sent` in `event a.b :>> P::sent;`), never of the event it references (7.9.5).
     */
    private eventNamingRange(ctx: ParserRuleContext, kind: SysMLElementKind | KerMLElementKind): Range | undefined {
        if (kind !== SysMLElementKind.EventOccurrenceUsage) return undefined;
        const naming = this.namingReference(ctx, kind);
        const qualifiedName = naming && this.lastChildRule(naming.reference, this.language.grammar.kermlRule(KerMLParser.RULE_qualifiedName));
        const name = qualifiedName && this.lastChildRule(qualifiedName, this.language.grammar.kermlRule(KerMLParser.RULE_name));
        return name && contextToRange(name);
    }

    /** Find and clean the text of the first descendant with a given rule. */
    private findRuleText(ctx: ParserRuleContext, ruleIndex: number): string | undefined {
        if (ctx.ruleIndex === ruleIndex) {
            return this.cleanTransitionText(ctx.getText());
        }
        for (let i = 0; i < ctx.getChildCount(); i++) {
            const child = ctx.getChild(i);
            if (child instanceof ParserRuleContext) {
                const text = this.findRuleText(child, ruleIndex);
                if (text) return text;
            }
        }
        return undefined;
    }

    /**
     * Remove SysML quoting while retaining qualified and dotted references; a
     * name with a dot in it keeps its quotes (`'state1.1'`), or it would read
     * as a feature chain.
     */
    private cleanTransitionText(text: string): string | undefined {
        const cleaned = text.replace(/'(?:\\.|[^'\\])*'/g, name => {
            const decoded = decodeName(name);
            return decoded.includes('.') ? quoteName(decoded) : joinQualifiedName([decoded]);
        }).trim();
        return cleaned || undefined;
    }

    /** Extract explicit first/then successions owned by an action body. */
    private extractControlFlows(
        ctx: ParserRuleContext,
    ): { source: string; target: string; guard?: string }[] {
        const flows: { source: string; target: string; guard?: string }[] = [];
        const seen = new Set<string>();

        const addFlow = (source?: string, target?: string, guard?: string): void => {
            if (!source || !target || source === target) return;
            const key = `${source}->${target}:${guard ?? ''}`;
            if (seen.has(key)) return;
            seen.add(key);
            flows.push({ source, target, ...(guard ? { guard } : {}) });
        };

        const visit = (node: ParserRuleContext, isRoot = false): void => {
            // A nested action owns its own successions.
            if (!isRoot && (
                node.ruleIndex === this.language.grammar.sysmlRule(SysMLv2Parser.RULE_actionDefinition) ||
                node.ruleIndex === this.language.grammar.sysmlRule(SysMLv2Parser.RULE_actionUsage)
            )) return;

            if (node.ruleIndex === this.language.grammar.sysmlRule(SysMLv2Parser.RULE_successionAsUsage)) {
                const endpoints: string[] = [];
                this.collectRuleTexts(
                    node,
                    this.language.grammar.kermlRule(KerMLParser.RULE_ownedReferenceSubsetting),
                    endpoints,
                );
                addFlow(endpoints[0], endpoints[1]);
                return;
            }

            if (node.ruleIndex === this.language.grammar.sysmlRule(SysMLv2Parser.RULE_guardedSuccession)) {
                const source = this.findRuleText(node, this.language.grammar.kermlRule(KerMLParser.RULE_featureChainMember));
                const target = this.findRuleText(
                    node,
                    this.language.grammar.kermlRule(KerMLParser.RULE_ownedReferenceSubsetting),
                );
                const guard = this.findRuleText(node, this.language.grammar.sysmlRule(SysMLv2Parser.RULE_guardExpressionMember));
                addFlow(source, target, guard?.replace(/^if/, ''));
                return;
            }

            for (let i = 0; i < node.getChildCount(); i++) {
                const child = node.getChild(i);
                if (child instanceof ParserRuleContext) visit(child);
            }
        };

        visit(ctx, true);
        return flows;
    }

    /** Collect cleaned text from every descendant matching a grammar rule. */
    private collectRuleTexts(
        ctx: ParserRuleContext,
        ruleIndex: number,
        result: string[],
    ): void {
        if (ctx.ruleIndex === ruleIndex) {
            const text = this.cleanTransitionText(ctx.getText());
            if (text) result.push(text);
            return;
        }
        for (let i = 0; i < ctx.getChildCount(); i++) {
            const child = ctx.getChild(i);
            if (child instanceof ParserRuleContext) {
                this.collectRuleTexts(child, ruleIndex, result);
            }
        }
    }

    /**
     * Extract the declared name from a parse tree context.
     * Looks for an IDENT token or a name/identification sub-rule.
     */
    private extractName(ctx: ParserRuleContext): string | undefined {
        // A definition or usage may be anonymous (`part : P;`, `connect a.p to
        // b.p;`), where the first identifier below it names its type, a feature
        // it subsets or an end, not the element itself. Its name comes from its
        // own declaration only; without one, it is anonymous, and the symbol
        // builder keeps its declaration instead (`anonymousDeclaration`).
        const kind = this.language.kindOf(ctx.ruleIndex);
        if (kind !== undefined && (isDefinition(kind) || isUsageKind(kind) || isKerMLFeature(kind))) {
            return this.extractOwnName(ctx, kind);
        }
        if (kind === KerMLElementKind.Alias) return this.aliasIdentification(ctx).name;
        // A package's or any other KerML declaration's name is in its own
        // declaration's identification (KerML 8.2.3.1), never in its body.
        if (kind !== undefined && kindLanguage(kind) === 'kerml') return this.ownIdentification(ctx)?.name;

        // Walk children looking for a name-producing rule or IDENT token
        for (let i = 0; i < ctx.getChildCount(); i++) {
            const child = ctx.getChild(i);

            // Direct terminal (identifier token or quoted name)
            if (child instanceof TerminalNode) {
                const token = child.symbol;
                // Skip keywords — we want identifier tokens only
                if (this.isNameTerminal(child)) {
                    return this.unquoteName(token.text ?? '');
                }
            }

            // Check child rules named 'identification', 'declarationUsageName', etc.
            if (child instanceof ParserRuleContext) {
                if (child.ruleIndex === this.language.grammar.kermlRule(KerMLParser.RULE_identification)) {
                    // `identification: LT name GT name | LT name GT | name`: the
                    // declared name, if any; never the short name.
                    return this.parseIdentification(child).name;
                } else if (NAME_RULES.has(this.language.grammar, child.ruleIndex)) {
                    const name = this.extractTextFromSubtree(child);
                    if (name) return name;
                }
            }
        }

        return undefined;
    }

    /**
     * The declaration (`SysMLSymbol.declaration`) of a definition or usage
     * without a declared name, as written; its name is empty and it is
     * identified by its `symbolId`. Undefined, so no symbol, for any other
     * element and for an untyped transition without a source and target
     * state. A reference usage's may be empty, `{ ... }` or a lone `;`
     * (8.2.2.2, 8.2.2.6.2-8.2.2.6.3), and still gives it a symbol.
     */
    private anonymousDeclaration(
        ctx: ParserRuleContext,
        kind: SysMLElementKind | KerMLElementKind,
        transition: { source?: string; target?: string } | undefined,
    ): string | undefined {
        // An unnamed comment, documentation, textual representation or dependency is identified by its keyword.
        if (kind === KerMLElementKind.Comment) return 'comment';
        if (kind === KerMLElementKind.Dependency) return 'dependency';
        if (!isDefinition(kind) && !isUsageKind(kind) && !this.isKerMLDeclaration(kind)) return undefined;
        if (transition && !(transition.source && transition.target) && this.extractTransitionTypeNames(ctx).length === 0) return undefined;
        // A send or accept action usage without a name is identified by what it sends or accepts.
        if (kind === SysMLElementKind.AcceptActionUsage || kind === SysMLElementKind.SendActionUsage || kind === SysMLElementKind.AssignmentActionUsage) {
            return this.declarationText(ctx) ?? this.actionExpressionOf(ctx);
        }
        const declaration = this.declarationText(ctx);
        return kind === SysMLElementKind.RefUsage ? declaration ?? '' : declaration;
    }

    /**
     * An anonymous element's specialization part as written (`SysMLSymbol.specialization`).
     * For an event occurrence usage declared by the event it references (`event a.b[*];`,
     * 8.2.2.9.2 EventOccurrenceUsage), that reference before it (`a.b[*]`), since it has no
     * name (7.9.5) and the reference is what identifies it; never its value.
     */
    private anonymousSpecialization(ctx: ParserRuleContext, specializationPart: ParserRuleContext | undefined): string | undefined {
        const grammar = this.language.grammar;
        const reference = ctx.ruleIndex === grammar.sysmlRule(SysMLv2Parser.RULE_eventOccurrenceUsage)
            ? this.childRule(ctx, grammar.kermlRule(KerMLParser.RULE_ownedReferenceSubsetting))
            : undefined;
        const parts = [reference, specializationPart].filter((part): part is ParserRuleContext => part !== undefined);
        return this.tokensText(parts.flatMap(part => this.declarationTokens(part)));
    }

    /**
     * Whether a KerML element of `kind` may be anonymous and is identified by its
     * declaration: a type (KerML 8.2.4.1.1), a classifier, a feature (KerML
     * 8.3.3.2, 8.3.3.3), a relationship declared on its own (KerML 8.2.4) or a
     * textual representation (KerML 8.2.3.3.3, SysML 8.2.2.4), whose
     * identification is optional.
     */
    private isKerMLDeclaration(kind: SysMLElementKind | KerMLElementKind): boolean {
        return isKerMLClassifier(kind) || isKerMLFeature(kind) || kind.role === 'relationship'
            || kind === KerMLElementKind.Type || kind === KerMLElementKind.TextualRepresentation;
    }

    /**
     * A definition's or usage's name: the one it declares itself; without a
     * declared name or short name, the name of its naming feature (KerML
     * 8.3.3.3.4 `effectiveName()`, SysML 7.6.5) -- the element it performs,
     * exhibits or includes (8.3.17.14), the usage a variant reference names
     * (8.3.6.4), or the feature it redefines.
     */
    private extractOwnName(ctx: ParserRuleContext, kind: SysMLElementKind | KerMLElementKind): string | undefined {
        const identification = this.ownIdentification(ctx);
        if (identification) return identification.name;

        const naming = this.namingReference(ctx, kind);
        return naming ? this.lastNameSegment(naming.reference) : undefined;
    }

    /**
     * The declared short name and name of a definition or usage, from its own
     * declaration's identification; undefined when it declares neither.
     */
    private ownIdentification(ctx: ParserRuleContext): { shortName?: string; name?: string } | undefined {
        // A flow in the feature form (`flow f : F of ...`) names itself in a featureIdentification.
        const identification = this.findOwnHeaderRule(ctx, this.language.grammar.kermlRule(KerMLParser.RULE_identification))
            ?? this.findOwnHeaderRule(ctx, this.language.grammar.kermlRule(KerMLParser.RULE_featureIdentification));
        const declared = identification && this.parseIdentification(identification);
        return declared && (declared.name || declared.shortName) ? declared : undefined;
    }

    /**
     * The reference a usage or KerML feature without a declared name or short
     * name is named after (KerML 8.3.3.3.4 `namingFeature()`): for a usage, the
     * element it performs, exhibits or includes (8.3.17.14), or the usage a variant
     * reference names (8.3.6.4); else the feature its first owned redefinition
     * redefines (`byRedefinition`).
     */
    private namingReference(ctx: ParserRuleContext, kind: SysMLElementKind | KerMLElementKind): { reference: ParserRuleContext; byRedefinition: boolean } | undefined {
        if (!(isUsageKind(kind) || isKerMLFeature(kind)) || this.ownIdentification(ctx)) return undefined;
        if (isUsageKind(kind) && (PERFORMING_USAGE_KINDS.has(kind) || ctx.ruleIndex === this.language.grammar.sysmlRule(SysMLv2Parser.RULE_variantReference))) {
            const reference = this.findOwnHeaderRule(ctx, this.language.grammar.kermlRule(KerMLParser.RULE_ownedReferenceSubsetting));
            return reference && { reference, byRedefinition: false };
        }
        const redefinition = this.findOwnHeaderRule(ctx, this.language.grammar.kermlRule(KerMLParser.RULE_ownedRedefinition));
        return redefinition && { reference: redefinition, byRedefinition: true };
    }

    /**
     * An alias's own short name and name (`ALIAS ( LT name GT )? ( name )? FOR
     * qualifiedName`, SysML 8.2.2.5.1 `AliasMember`): a `name` between `<` and
     * `>` is the short name, the one after it the name; never its target.
     */
    private aliasIdentification(ctx: ParserRuleContext): { shortName?: string; name?: string } {
        const { shortName, name } = this.aliasNameContexts(ctx);
        return {
            ...(shortName && { shortName: this.extractTextFromSubtree(shortName) }),
            ...(name && { name: this.extractTextFromSubtree(name) }),
        };
    }

    /** The `name` nodes of an alias's own short name and name (SysML 8.2.2.5.1 `AliasMember`). */
    private aliasNameContexts(ctx: ParserRuleContext): { shortName?: ParserRuleContext; name?: ParserRuleContext } {
        const contexts: { shortName?: ParserRuleContext; name?: ParserRuleContext } = {};
        let inShortName = false;
        for (let i = 0; i < ctx.getChildCount(); i++) {
            const child = ctx.getChild(i);
            if (child instanceof TerminalNode) {
                if (child.symbol.type === this.language.grammar.kermlToken(KerMLLexer.LT)) inShortName = true;
                else if (child.symbol.type === this.language.grammar.kermlToken(KerMLLexer.GT)) inShortName = false;
                else if (child.symbol.type === this.language.grammar.kermlToken(KerMLLexer.FOR)) break;
            } else if (child instanceof ParserRuleContext && child.ruleIndex === this.language.grammar.kermlRule(KerMLParser.RULE_name)) {
                if (inShortName) contexts.shortName = child;
                else contexts.name = child;
            }
        }
        return contexts;
    }

    /**
     * The first node of rule `ruleIndex` in `ctx`'s own declaration: never
     * inside a nested element, its body, its value, a flow's payload or ends,
     * a connector end's own multiplicity (`connect [2] a to b`), or a prefix
     * such as `#metadata`.
     */
    private findOwnHeaderRule(ctx: ParserRuleContext, ruleIndex: number): ParserRuleContext | undefined {
        const matches: ParserRuleContext[] = [];
        this.findOwnHeaderRules(ctx, ruleIndex, matches, true);
        return matches[0];
    }

    private findOwnHeaderRules(
        ctx: ParserRuleContext,
        ruleIndex: number,
        matches: ParserRuleContext[],
        firstOnly = false,
    ): void {
        for (let i = 0; i < ctx.getChildCount(); i++) {
            const child = ctx.getChild(i);
            if (!(child instanceof ParserRuleContext)) continue;
            if (child.ruleIndex === ruleIndex) {
                matches.push(child);
                if (firstOnly) return;
                continue;
            }
            if (this.language.declaresElement(child.ruleIndex) || BODY_RULES.has(this.language.grammar, child.ruleIndex)
                || child.ruleIndex === this.language.grammar.kermlRule(KerMLParser.RULE_valuePart) || FLOW_PART_RULES.has(this.language.grammar, child.ruleIndex)
                || child.ruleIndex === this.language.grammar.kermlRule(KerMLParser.RULE_ownedCrossMultiplicityMember)
                // A for loop's variable (`for i : Integer in 1..n`) is not the loop's own declaration.
                || child.ruleIndex === this.language.grammar.sysmlRule(SysMLv2Parser.RULE_forVariableDeclarationMember)
                || this.isPrefixOrExtensionContext(child)) continue;
            this.findOwnHeaderRules(child, ruleIndex, matches, firstOnly);
            if (firstOnly && matches.length > 0) return;
        }
    }

    private findRedefinitions(ctx: ParserRuleContext): ParserRuleContext[] {
        const targets: ParserRuleContext[] = [];
        this.findOwnHeaderRules(ctx, this.language.grammar.kermlRule(KerMLParser.RULE_ownedRedefinition), targets);
        return targets;
    }

    /**
     * A connection, interface or allocation usage's, or a KerML connector's,
     * binding connector's or succession's end reference paths, in declaration
     * order, read from its own end part. Undefined for any other element, one
     * without ends, or one with an end member that has a syntax error or lacks
     * its reference.
     */
    private extractConnectorEndDetails(ctx: ParserRuleContext, kind: SysMLElementKind | KerMLElementKind): Pick<SysMLSymbol, 'ends' | 'endMultiplicities' | 'endNames'> {
        const ends = this.extractConnectorEnds(ctx, kind);
        if (!ends) return {};
        const multiplicities = ends.multiplicities.some(m => m !== undefined) ? ends.multiplicities : undefined;
        const names = ends.names.some(n => n !== undefined) ? ends.names : undefined;
        return { ends: ends.paths, ...(multiplicities ? { endMultiplicities: multiplicities } : {}), ...(names ? { endNames: names } : {}) };
    }

    private extractConnectorEnds(
        ctx: ParserRuleContext, kind: SysMLElementKind | KerMLElementKind,
    ): { paths: string[]; multiplicities: (string | undefined)[]; names: (string | undefined)[] } | undefined {
        const g = this.language.grammar;
        const endPartRule = kind === SysMLElementKind.ConnectionUsage || kind === SysMLElementKind.AllocationUsage
            ? g.sysmlRule(SysMLv2Parser.RULE_connectorPart)
            : kind === SysMLElementKind.InterfaceUsage
                ? g.sysmlRule(SysMLv2Parser.RULE_interfacePart)
                // KerML 8.2.5.5.1 `ConnectorDeclaration`, 8.2.5.5.2 `BindingConnectorDeclaration`,
                // 8.2.5.5.3 `SuccessionDeclaration`.
                : kind === KerMLElementKind.Connector
                    ? g.kermlRule(KerMLParser.RULE_connectorDeclaration)
                    : kind === KerMLElementKind.BindingConnector
                        ? g.kermlRule(KerMLParser.RULE_bindingConnectorDeclaration)
                        : kind === KerMLElementKind.Succession
                            ? g.kermlRule(KerMLParser.RULE_successionDeclaration)
                            : undefined;
        const endPart = endPartRule === undefined ? undefined : this.findOwnHeaderRule(ctx, endPartRule);
        if (!endPart) return undefined;
        // Each end member's own reference, never one of the feature declaration a
        // KerML declaration starts with, which can hold a reference subsetting of its own.
        const members: ParserRuleContext[] = [];
        this.collectDescendantRules(endPart, g.kermlRule(KerMLParser.RULE_connectorEndMember), members);
        this.collectDescendantRules(endPart, g.sysmlRule(SysMLv2Parser.RULE_interfaceEndMember), members);
        // An end member with a syntax error, or without its reference, leaves the
        // element without ends, so no end takes the place of one written wrongly.
        const ends: string[] = [];
        const multiplicities: (string | undefined)[] = [];
        const names: (string | undefined)[] = [];
        const nameRule = g.kermlRule(KerMLParser.RULE_name);
        for (const member of members) {
            const references: ParserRuleContext[] = [];
            this.collectDescendantRules(member, g.kermlRule(KerMLParser.RULE_ownedReferenceSubsetting), references);
            if (references.length === 0 || this.hasErrorNode(member)) return undefined;
            ends.push(references[0].getText());
            const multiplicity: ParserRuleContext[] = [];
            this.collectDescendantRules(member, g.kermlRule(KerMLParser.RULE_ownedCrossMultiplicityMember), multiplicity);
            multiplicities.push(this.writtenText(multiplicity[0]));
            // `ConnectorEnd`: `name ::>` before the reference declares the end's own name (its role).
            const end = member.getChild(0);
            let name: string | undefined;
            if (end instanceof ParserRuleContext) {
                for (let i = 0; i < end.getChildCount(); i++) {
                    const child = end.getChild(i);
                    if (child instanceof ParserRuleContext && child.ruleIndex === nameRule) name = this.unquoteName(child.getText());
                }
            }
            names.push(name);
        }
        return ends.length > 0 ? { paths: ends, multiplicities, names } : undefined;
    }

    /** Whether the parser's error recovery left an error node anywhere below `ctx`. */
    private hasErrorNode(ctx: ParserRuleContext): boolean {
        for (let i = 0; i < ctx.getChildCount(); i++) {
            const child = ctx.getChild(i);
            if (child instanceof ErrorNode) return true;
            if (child instanceof ParserRuleContext && this.hasErrorNode(child)) return true;
        }
        return false;
    }

    /** Every outermost node of rule `ruleIndex` below `ctx`, in source order, into `out`. */
    private collectDescendantRules(ctx: ParserRuleContext, ruleIndex: number, out: ParserRuleContext[]): void {
        for (let i = 0; i < ctx.getChildCount(); i++) {
            const child = ctx.getChild(i);
            if (!(child instanceof ParserRuleContext)) continue;
            if (child.ruleIndex === ruleIndex) out.push(child);
            else this.collectDescendantRules(child, ruleIndex, out);
        }
    }

    /** The name of the feature a reference such as `a.b` or `P::a` ends at (`b`, `a`). */
    private lastNameSegment(reference: ParserRuleContext): string | undefined {
        return lastSegmentName(reference.getText());
    }

    private declarationTokens(ctx: ParserRuleContext, skipPrefixes = false): Token[] {
        const tokens: Token[] = [];
        // A textual representation's body, its production's last part (KerML 8.2.3.3.3,
        // SysML 8.2.2.4.3), is text in another language: the declaration ends before it.
        const textualRepresentation = this.language.grammar.kermlRule(KerMLParser.RULE_textualRepresentation);
        const visit = (node: ParserRuleContext): boolean => {
            for (let i = 0; i < node.getChildCount(); i++) {
                const child = node.getChild(i);
                if (child instanceof TerminalNode) {
                    if (child.symbol.type === this.language.grammar.kermlToken(KerMLLexer.SEMI)) return true;
                    if (node.ruleIndex === textualRepresentation && child.symbol.type === this.language.grammar.kermlToken(KerMLLexer.REGULAR_COMMENT)) return true;
                    tokens.push(child.symbol);
                } else if (child instanceof ParserRuleContext) {
                    if (skipPrefixes && this.isPrefixOrExtensionContext(child)) continue;
                    if (BODY_RULES.has(this.language.grammar, child.ruleIndex) || visit(child)) return true;
                }
            }
            return false;
        };
        visit(ctx);
        return tokens;
    }

    /**
     * An element's declaration as written, without its body: its tokens up to
     * its body or closing `;`, each exactly as written (a quoted name keeps its
     * spaces), with one space wherever the source has whitespace or a comment
     * between two of them (`connect a.p to b.p`, `connection : Conn`).
     */
    private declarationText(ctx: ParserRuleContext): string | undefined {
        return this.tokensText(this.declarationTokens(ctx));
    }

    /** Every token of `ctx`, in source order: a whole expression, bodies and `;` included. */
    private subtreeTokens(ctx: ParserRuleContext, tokens: Token[] = []): Token[] {
        for (let i = 0; i < ctx.getChildCount(); i++) {
            const child = ctx.getChild(i);
            if (child instanceof TerminalNode) {
                if (child.symbol.tokenIndex >= 0) tokens.push(child.symbol);
            } else if (child instanceof ParserRuleContext) this.subtreeTokens(child, tokens);
        }
        return tokens;
    }

    /**
     * Tokens joined as written, with one space wherever the source has
     * whitespace or a comment between two of them.
     */
    private tokensText(tokens: Token[]): string | undefined {
        let text = '';
        tokens.forEach((token, i) => {
            if (i > 0 && token.start > tokens[i - 1].stop + 1) text += ' ';
            text += token.text ?? '';
        });
        return text || undefined;
    }

    /**
     * Splits an `identification` node (`LT name GT name | LT name GT | name`)
     * into its optional `<shortName>` alias and its primary declared name.
     * Without angle brackets the single `name` is the declared name; with
     * them, the first `name` is the declared short name and the second, if
     * any, the declared name (KerML 8.2.3.1, 8.3.2.1.2).
     */
    private parseIdentification(ctx: ParserRuleContext): { shortName?: string; name?: string } {
        const { shortName, name } = this.identificationContexts(ctx);
        return {
            ...(shortName && { shortName: this.extractTextFromSubtree(shortName) }),
            ...(name && { name: this.extractTextFromSubtree(name) }),
        };
    }

    /** The `name` nodes of an `identification` or `featureIdentification`'s short name and name (`parseIdentification`). */
    private identificationContexts(ctx: ParserRuleContext): { shortName?: ParserRuleContext; name?: ParserRuleContext } {
        let hasAngleBrackets = false;
        const nameCtxs: ParserRuleContext[] = [];
        for (let i = 0; i < ctx.getChildCount(); i++) {
            const child = ctx.getChild(i);
            if (child instanceof TerminalNode && child.symbol.type === this.language.grammar.kermlToken(KerMLLexer.LT)) {
                hasAngleBrackets = true;
            } else if (child instanceof ParserRuleContext && child.ruleIndex === this.language.grammar.kermlRule(KerMLParser.RULE_name)) {
                nameCtxs.push(child);
            }
        }
        if (!hasAngleBrackets) return { name: nameCtxs[0] };
        return { shortName: nameCtxs[0], name: nameCtxs[1] };
    }

    /**
     * The `name` node of the short name an element's own declaration writes
     * (`identification`, `featureIdentification`, SysML 8.2.2.5.1
     * `AliasMember`, a transition's `UsageDeclaration`); never one of a
     * member, a body element or an inline-owned feature.
     */
    private ownShortNameContext(ctx: ParserRuleContext, kind: SysMLElementKind | KerMLElementKind): ParserRuleContext | undefined {
        if (kind === KerMLElementKind.Alias) return this.aliasNameContexts(ctx).shortName;
        const identification = kind === SysMLElementKind.TransitionUsage
            ? this.transitionIdentification(ctx)
            : this.findOwnHeaderRule(ctx, this.language.grammar.kermlRule(KerMLParser.RULE_identification))
                ?? this.findOwnHeaderRule(ctx, this.language.grammar.kermlRule(KerMLParser.RULE_featureIdentification));
        return identification && this.identificationContexts(identification).shortName;
    }

    /** A transition's own `identification` (SysML 8.2.2.18.3: `'transition' ( UsageDeclaration 'first' )?`). */
    private transitionIdentification(ctx: ParserRuleContext): ParserRuleContext | undefined {
        const declaration = this.childRule(ctx, this.language.grammar.sysmlRule(SysMLv2Parser.RULE_usageDeclaration));
        return declaration && this.childRule(declaration, this.language.grammar.kermlRule(KerMLParser.RULE_identification));
    }

    /**
     * Extract visibility from the nearest owning membership's MemberPrefix.
     * Visibility is a property of the membership surrounding an element, not
     * a word that may occur anywhere in the element body or documentation.
     */
    private extractVisibility(
        ctx: ParserRuleContext,
    ): 'public' | 'private' | 'protected' | undefined {
        let current: ParserRuleContext | undefined = ctx;

        while (current instanceof ParserRuleContext) {
            for (let i = 0; i < current.getChildCount(); i++) {
                const child = current.getChild(i);
                if (!(child instanceof ParserRuleContext) ||
                    child.ruleIndex !== this.language.grammar.kermlRule(KerMLParser.RULE_memberPrefix)) {
                    continue;
                }

                const visibility = child.getText();
                if (visibility === 'public' ||
                    visibility === 'private' ||
                    visibility === 'protected') {
                    return visibility;
                }
                return undefined;
            }
            current = current.parent instanceof ParserRuleContext
                ? current.parent
                : undefined;
        }

        return undefined;
    }

    /**
     * `ctx`'s own feature value (SysML 7.13.4, 8.2.2.6.2 `ValuePart`, `FeatureValue`):
     * its expression as written, and whether it is a default (`default`) and an
     * initial (`:=`) value. Never a nested element's value; a cross subsetting
     * (`=> x`) is not a value. The expression is the whole `OwnedExpression`,
     * expression bodies included, with whitespace and comments as one space.
     */
    private extractFeatureValue(ctx: ParserRuleContext): SysMLSymbol['featureValue'] {
        const g = this.language.grammar;
        const featureValueCtx = g.child(this.findOwnValuePart(ctx), g.kermlRule(KerMLParser.RULE_featureValue));
        const expression = g.child(featureValueCtx, g.kermlRule(KerMLParser.RULE_ownedExpression));
        const text = expression && this.tokensText(this.subtreeTokens(expression));
        if (!featureValueCtx || !text) return undefined;
        return {
            expression: text,
            isDefault: g.token(featureValueCtx, g.kermlToken(KerMLLexer.DEFAULT)) !== null,
            isInitial: g.token(featureValueCtx, g.kermlToken(KerMLLexer.COLON_EQ)) !== null,
        };
    }

    /**
     * `ctx`'s own `ValuePart`: a direct child of its element rule, or of one of
     * its declaration rules (`VALUE_DECLARATION_RULES`). Never one of an
     * inline-owned element, e.g. a transition's accept payload or effect action.
     */
    private findOwnValuePart(ctx: ParserRuleContext): ParserRuleContext | undefined {
        for (let i = 0; i < ctx.getChildCount(); i++) {
            const child = ctx.getChild(i);
            if (!(child instanceof ParserRuleContext)) continue;
            if (child.ruleIndex === this.language.grammar.kermlRule(KerMLParser.RULE_valuePart)) return child;
            if (!VALUE_DECLARATION_RULES.has(this.language.grammar, child.ruleIndex)) continue;
            const valuePart = this.findOwnValuePart(child);
            if (valuePart) return valuePart;
        }
        return undefined;
    }

    /**
     * The specializations of `ctx`'s own declaration, one per target in written
     * order, read only from its `FeatureSpecialization`s (SysML v2 8.2.2.6.2),
     * `SubclassificationPart` (8.2.2.6.1) and a shorthand's reference
     * (`perform a`, `REFERENCE_SHORTHAND_RULES`), reached through
     * `SPECIALIZATION_DECLARATION_RULES`.
     */
    private extractOwnedSpecializations(ctx: ParserRuleContext): OwnedSpecialization[] {
        const standalone = this.standaloneSpecialization(ctx);
        if (standalone) return [standalone];
        const specializations: OwnedSpecialization[] = [];
        // A rule's accessors return null for a part missing after a syntax error.
        const add = (kind: OwnedSpecialization['kind'], targets: (ParserRuleContext | null | undefined)[], notation?: TerminalNode | null): void => {
            for (const targetCtx of targets) {
                const parsed = targetCtx && this.specializationTarget(targetCtx);
                if (!parsed) continue;
                const { target, chain, conjugated } = parsed;
                const range = contextToRange(targetCtx!);
                specializations.push(notation
                    ? { kind, target, notation: notation.getText(), range, chain, conjugated: conjugated || undefined }
                    : { kind, target, range, chain, conjugated: conjugated || undefined });
            }
        };
        const g = this.language.grammar;
        const visit = (node: ParserRuleContext): void => {
            for (let i = 0; i < node.getChildCount(); i++) {
                const child = node.getChild(i);
                if (g.is(child, g.kermlRule(KerMLParser.RULE_featureSpecialization))) {
                    const typings = g.child(child, g.kermlRule(KerMLParser.RULE_typings));
                    const subsettings = g.child(child, g.kermlRule(KerMLParser.RULE_subsettings));
                    const references = g.child(child, g.kermlRule(KerMLParser.RULE_references));
                    const crosses = g.child(child, g.kermlRule(KerMLParser.RULE_crosses));
                    const redefinitions = g.child(child, g.kermlRule(KerMLParser.RULE_redefinitions));
                    if (typings) {
                        // A typing target is an OwnedFeatureTyping (KerML 8.2.4.3 `TypedBy`,
                        // `Typings`); SysML's FeatureTyping wraps it or a ConjugatedPortTyping
                        // (SysML 8.2.2.6.5).
                        const typedBy = g.child(typings, g.kermlRule(KerMLParser.RULE_typedBy));
                        const featureTyping = g.kermlRule(KerMLParser.RULE_featureTyping);
                        const ownedFeatureTyping = g.kermlRule(KerMLParser.RULE_ownedFeatureTyping);
                        const typingNodes = (node: ParserRuleContext | null) =>
                            node ? node.children.filter((c): c is ParserRuleContext => g.is(c, featureTyping) || g.is(c, ownedFeatureTyping)) : [];
                        add('typing', [typedBy ? typingNodes(typedBy)[0] : undefined, ...typingNodes(typings)]
                            .map(typing => typing && (g.is(typing, ownedFeatureTyping) ? typing
                                : g.child(typing, ownedFeatureTyping) ?? g.child(typing, g.sysmlRule(SysMLv2Parser.RULE_conjugatedPortTyping)))));
                    } else if (subsettings) {
                        const subsets = g.child(subsettings, g.kermlRule(KerMLParser.RULE_subsets));
                        add('subsetting', [subsets ? g.child(subsets, g.kermlRule(KerMLParser.RULE_ownedSubsetting)) : undefined, ...g.children(subsettings, g.kermlRule(KerMLParser.RULE_ownedSubsetting))], subsets && (g.token(subsets, g.kermlToken(KerMLLexer.COLON_GT)) ?? g.token(subsets, g.kermlToken(KerMLLexer.SUBSETS))));
                    } else if (references) {
                        add('referenceSubsetting', [g.child(references, g.kermlRule(KerMLParser.RULE_ownedReferenceSubsetting))], g.token(references, g.kermlToken(KerMLLexer.COLON_COLON_GT)) ?? g.token(references, g.kermlToken(KerMLLexer.REFERENCES)));
                    } else if (crosses) {
                        add('crossSubsetting', [g.child(crosses, g.kermlRule(KerMLParser.RULE_ownedCrossSubsetting))], g.token(crosses, g.kermlToken(KerMLLexer.FAT_ARROW)) ?? g.token(crosses, g.kermlToken(KerMLLexer.CROSSES)));
                    } else if (redefinitions) {
                        const redefines = g.child(redefinitions, g.kermlRule(KerMLParser.RULE_redefines));
                        add('redefinition', [redefines ? g.child(redefines, g.kermlRule(KerMLParser.RULE_ownedRedefinition)) : undefined, ...g.children(redefinitions, g.kermlRule(KerMLParser.RULE_ownedRedefinition))], redefines && (g.token(redefines, g.kermlToken(KerMLLexer.COLON_GT_GT)) ?? g.token(redefines, g.kermlToken(KerMLLexer.REDEFINES))));
                    }
                } else if (g.is(child, g.kermlRule(KerMLParser.RULE_ownedReferenceSubsetting)) && REFERENCE_SHORTHAND_RULES.has(g, node.ruleIndex)) {
                    add('referenceSubsetting', [child]);
                } else if (g.is(child, g.sysmlRule(SysMLv2Parser.RULE_subclassificationPart)) || g.is(child, g.kermlRule(KerMLParser.RULE_superclassingPart))) {
                    // A SysML definition's SubclassificationPart (SysML 8.2.2.6.1), a KerML
                    // classifier's SuperclassingPart (KerML 8.2.4.2).
                    add('specializes', g.children(child, g.kermlRule(KerMLParser.RULE_ownedSubclassification)), g.token(child, g.kermlToken(KerMLLexer.COLON_GT)) ?? g.token(child, g.kermlToken(KerMLLexer.SPECIALIZES)));
                } else if (g.is(child, g.kermlRule(KerMLParser.RULE_specializationPart))) {
                    // A KerML type's SpecializationPart (KerML 8.2.4.1.1).
                    add('specializes', g.children(child, g.kermlRule(KerMLParser.RULE_ownedSpecialization)), g.token(child, g.kermlToken(KerMLLexer.COLON_GT)) ?? g.token(child, g.kermlToken(KerMLLexer.SPECIALIZES)));
                } else if (child instanceof ParserRuleContext && SPECIALIZATION_DECLARATION_RULES.has(this.language.grammar, child.ruleIndex)) {
                    visit(child);
                }
            }
        };
        visit(ctx);
        return specializations;
    }

    /**
     * The specialization a relationship declared on its own declares: its
     * specific and general, read from its own production (KerML 8.2.4.1.2
     * `Specialization`: `specificType`, `generalType`; 8.2.4.2.2
     * `Subclassification`: its two qualified names; 8.2.4.3 `FeatureTyping`,
     * `Subsetting`, `Redefinition`). Undefined for any other rule, and for one
     * missing an end after a syntax error.
     */
    private standaloneSpecialization(ctx: ParserRuleContext): OwnedSpecialization | undefined {
        const g = this.language.grammar;
        const kinds: [number, OwnedSpecialization['kind'], number[]][] = [
            [KerMLParser.RULE_specialization, 'specializes', [KerMLLexer.COLON_GT, KerMLLexer.SPECIALIZES]],
            [KerMLParser.RULE_subclassification, 'specializes', [KerMLLexer.COLON_GT, KerMLLexer.SPECIALIZES]],
            // A typing has no notation, as in a declaration (`OwnedSpecialization.notation`).
            [KerMLParser.RULE_featureTyping, 'typing', []],
            [KerMLParser.RULE_subsetting, 'subsetting', [KerMLLexer.COLON_GT, KerMLLexer.SUBSETS]],
            [KerMLParser.RULE_redefinition, 'redefinition', [KerMLLexer.COLON_GT_GT, KerMLLexer.REDEFINES]],
        ];
        const match = kinds.find(([rule]) => g.is(ctx, g.kermlRule(rule)));
        // Only an element of this language's kinds: SysML's FeatureTyping production is part of a declaration.
        if (!match || this.language.kindOf(ctx.ruleIndex) === undefined) return undefined;
        const [rule, kind, notationTokens] = match;
        const qualifiedNames = g.children(ctx, g.kermlRule(KerMLParser.RULE_qualifiedName));
        // Subclassification and FeatureTyping write their specific as a qualified name, the others as a SpecificType.
        const specificCtx = rule === KerMLParser.RULE_specialization || rule === KerMLParser.RULE_subsetting || rule === KerMLParser.RULE_redefinition
            ? g.child(ctx, g.kermlRule(KerMLParser.RULE_specificType))
            : qualifiedNames[0];
        const generalCtx = rule === KerMLParser.RULE_subclassification ? qualifiedNames[1] : g.child(ctx, g.kermlRule(KerMLParser.RULE_generalType));
        const specific = specificCtx && this.specializationTarget(specificCtx);
        const general = generalCtx && this.specializationTarget(generalCtx);
        if (!specific || !general) return undefined;
        const notation = notationTokens.map(type => g.token(ctx, g.kermlToken(type))).find(token => token !== null);
        return {
            kind,
            target: general.target,
            ...(notation ? { notation: notation.getText() } : {}),
            range: contextToRange(generalCtx!),
            chain: general.chain,
            specific: { target: specific.target, chain: specific.chain },
        };
    }

    /**
     * The general type or feature a specialization's target rule names: its
     * qualified name, or its feature chain (`v.engine`), with a global `$::`
     * (KerML 7.2.5.1) and a conjugated port typing's `~` (`~P`, SysML 8.3.12.3).
     * Its names are written as in the textual notation (`joinReference`).
     * Undefined for a target missing after a syntax error.
     */
    private specializationTarget(ctx: ParserRuleContext): { target: string; chain: ReferenceChain; conjugated: boolean } | undefined {
        const g = this.language.grammar;
        // In the KerML grammar a target is a GeneralType: its qualified name, or a
        // feature chain of them (KerML 8.2.4.2 `GeneralType`, 8.2.4.3).
        const target = g.child(ctx, g.kermlRule(KerMLParser.RULE_generalType)) ?? ctx;
        // A relationship declared on its own may write an end as a single qualified name (KerML 8.2.4.2.2).
        const qualifiedNames = g.is(target, g.kermlRule(KerMLParser.RULE_qualifiedName))
            ? [target] : g.children(target, g.kermlRule(KerMLParser.RULE_qualifiedName));
        const written = qualifiedNames.map(qualifiedName => ({
            global: g.token(qualifiedName, g.kermlToken(KerMLLexer.DOLLAR)) !== null,
            names: g.children(qualifiedName, g.kermlRule(KerMLParser.RULE_name)).map(name => name.getText()),
        }));
        // A name missing after a syntax error has no text; an empty name is written `''`.
        if (written.length === 0 || written.some(({ names }) => names.length === 0 || names.some(name => !name))) return undefined;
        const chain = written.map(({ global, names }) => ({ global, names: names.map(decodeName) }));
        const conjugated = g.is(ctx, g.sysmlRule(SysMLv2Parser.RULE_conjugatedPortTyping));
        return { target: joinReference(chain, conjugated, this.language.reservedKeywords), chain, conjugated };
    }

    /**
     * The keywords of `ctx`'s own prefix and multiplicity part, in written
     * order (`in`, `abstract`, `constant`, `ref`, `end`, `ordered`, ...),
     * read only from the rules in `PREFIX_PATH_RULES`.
     */
    /**
     * The `snapshot` or `timeslice` keyword of an occurrence usage's own
     * declaration (SysML 8.2.2.9.2 PortionKind), as in `snapshot s;` or
     * `timeslice part t;`, read only from the rules in `PREFIX_PATH_RULES`.
     */
    private portionKindOf(ctx: ParserRuleContext): 'snapshot' | 'timeslice' | undefined {
        const visit = (node: ParserRuleContext): 'snapshot' | 'timeslice' | undefined => {
            for (let i = 0; i < node.getChildCount(); i++) {
                const child = node.getChild(i);
                if (!(child instanceof ParserRuleContext)) continue;
                if (PORTION_KIND_RULE.has(this.language.grammar, child.ruleIndex)) return child.getText() === 'snapshot' ? 'snapshot' : 'timeslice';
                if (PREFIX_PATH_RULES.has(this.language.grammar, child.ruleIndex)) {
                    const kind = visit(child);
                    if (kind) return kind;
                }
            }
            return undefined;
        };
        return visit(ctx);
    }

    private extractPrefixKeywords(ctx: ParserRuleContext): string[] {
        const keywords: string[] = [];
        const visit = (node: ParserRuleContext): void => {
            for (let i = 0; i < node.getChildCount(); i++) {
                const child = node.getChild(i);
                if (child instanceof TerminalNode) {
                    if (PREFIX_KEYWORD_TOKENS.in(this.language.grammar).has(child.symbol.type)) keywords.push(child.getText());
                    continue;
                }
                if (child instanceof ParserRuleContext && PREFIX_PATH_RULES.has(this.language.grammar, child.ruleIndex)) visit(child);
            }
        };
        visit(ctx);
        return keywords;
    }

    /**
     * Whether `ctx` is the usage a `ReturnParameterMember` owns (`return : R;`,
     * SysML 8.2.2.19; in a case body as in the examples of 7.23.2 and 7.24.2):
     * the rule its `usageElement` resolves to, reached only through that rule's
     * alternatives, never a member of its body.
     */
    private isReturnParameter(ctx: ParserRuleContext): boolean {
        let current = ctx.parent;
        while (current instanceof ParserRuleContext && USAGE_ELEMENT_RULES.has(this.language.grammar, current.ruleIndex)) {
            current = current.parent;
        }
        return current !== ctx.parent && this.language.grammar.is(current, this.language.grammar.sysmlRule(SysMLv2Parser.RULE_returnParameterMember));
    }

    /**
     * Extract the range of just the name token.
     */
    private extractNameRange(ctx: ParserRuleContext): Range | undefined {
        // An alias has no `identification`: its name, else its short name (SysML 8.2.2.5.1).
        if (ctx.ruleIndex === this.language.grammar.kermlRule(KerMLParser.RULE_aliasMember)) {
            const { shortName, name } = this.aliasNameContexts(ctx);
            const selected = name ?? shortName;
            return selected && contextToRange(selected);
        }
        if (ctx.ruleIndex === this.language.grammar.kermlRule(KerMLParser.RULE_identification) ||
            ctx.ruleIndex === this.language.grammar.kermlRule(KerMLParser.RULE_featureIdentification)) {
            let name: ParserRuleContext | undefined;
            for (let i = 0; i < ctx.getChildCount(); i++) {
                const child = ctx.getChild(i);
                if (child instanceof ParserRuleContext && child.ruleIndex === this.language.grammar.kermlRule(KerMLParser.RULE_name)) {
                    name = child;
                }
            }
            if (name) return contextToRange(name);
        }
        for (let i = 0; i < ctx.getChildCount(); i++) {
            const child = ctx.getChild(i);
            if (child instanceof TerminalNode && this.isNameTerminal(child)) {
                return tokenToRange(child.symbol);
            }
            if (child instanceof ParserRuleContext) {
                // Skip prefix/extension contexts that contain annotation
                // identifiers rather than the element's own name.
                if (this.isPrefixOrExtensionContext(child)) continue;
                const result = this.extractNameRange(child);
                if (result) return result;
            }
        }
        return undefined;
    }

    /**
     * Extract a type name from specialization syntax (": TypeName" or ":> TypeName").
     */
    /**
     * Extract all type names from a context.
     * Handles both usage typing (`:` / `defined by`) and definition
     * specialization (`specializes` / `:>`).
     *
     * Examples:
     *   part x : A, B          → ['A', 'B']
     *   part x defined by A, B → ['A', 'B']
     *   part def X specializes A, B → ['A', 'B']
     *   part def X :> A, B     → ['A', 'B']
     */
    private extractTypeNames(ctx: ParserRuleContext): string[] {
        const names: string[] = [];

        // Try structured extraction from the parse tree first.
        // Walk children (recursing into declaration wrappers) looking for
        // specialization / typing rules whose names typically contain
        // "specialization", "typing", "conjugation", "subclassification", etc.
        this.collectTypeNamesFromTree(ctx, names, 0);

        // The fallback below reads SysML's textual notation; a KerML
        // declaration's types come from its parse tree only, and so do a view's
        // rendering usage's (the text would read a qualified reference as its last
        // name, losing its qualifier).
        if (names.length > 0 || this.language.id === 'kerml'
            || ctx.ruleIndex === this.language.grammar.sysmlRule(SysMLv2Parser.RULE_viewRenderingUsage)) return names;

        // Fallback: regex on the declaration portion only (before '{').
        // This avoids matching types from nested body content.
        const { text: declarationText, quotedName } = this.maskedDeclaration(ctx);
        let text = declarationText;

        // Truncate at SysML keywords that follow a usage declaration but appear
        // concatenated (getText() strips whitespace).  This prevents the regex
        // from greedily matching into connect/bind/first/then/flow/… clauses.
        // e.g. ":BrakeCableconnectfrontLever…" should stop at "connect".
        // Also truncate at redefines/subsets/references which follow a typing
        // and would otherwise be concatenated (e.g. "FuelCmdredefinespwrCmd").
        text = text.replace(RE_KEYWORD_TRUNCATE, '');

        // 1. "specializes A, B" or ":> A, B" (including quoted names)
        const specMatch = text.match(RE_SPEC);
        if (specMatch) {
            const specStr = text.substring(text.indexOf(specMatch[0]) + specMatch[0].indexOf(specMatch[1]));
            for (const part of specStr.split(',')) {
                const quoted = quotedName(part);
                if (quoted !== undefined) { names.push(joinQualifiedName([quoted])); continue; }
                const m = part.trim().match(RE_IDENT_START);
                if (m) names.push(m[1]);
            }
            return names;
        }

        // 2. "definedby A, B" — note getText() strips spaces
        const defByMatch = text.match(RE_DEFINED_BY);
        if (defByMatch) {
            for (const part of defByMatch[1].split(',')) {
                const m = part.trim().match(RE_IDENT_START);
                if (m) names.push(m[1]);
            }
            return names;
        }

        // 3. ": A, B" (typing shorthand, including quoted names)
        const typingMatch = text.match(RE_TYPING);
        if (typingMatch) {
            // Extract from after the colon
            const fullMatchIdx = text.indexOf(typingMatch[0]);
            const afterColon = text.substring(fullMatchIdx + 1).trim();
            for (const part of afterColon.split(',')) {
                const quoted = quotedName(part);
                if (quoted !== undefined) { names.push(joinQualifiedName([quoted])); continue; }
                const m = part.trim().match(RE_IDENT_START);
                if (m) names.push(m[1]);
            }
            return names;
        }

        return names;
    }

    /**
     * The declaration tokens after prefixes and before the value or body, with each lexer STRING token
     * replaced by a numbered placeholder (`'0'`, `'1'`, ...), and
     * `quotedName`, which turns a placeholder in a part of that text back into
     * the name, when it ends the qualified name the part starts with. SysML
     * 2.0 section 7.2.2 permits punctuation in unrestricted names (the STRING
     * lexer production), so fallback regexes must never see their `:`, `:>`,
     * `{` or keywords. Documentation is not a name token.
     */
    private maskedDeclaration(ctx: ParserRuleContext): { text: string; quotedName: (part: string) => string | undefined } {
        const quoted: string[] = [];
        // ValuePart follows FeatureSpecializationPart; its expressions are not type names.
        const valueStart = this.findOwnHeaderRule(ctx, this.language.grammar.kermlRule(KerMLParser.RULE_valuePart))?.start?.tokenIndex;
        const masked = this.declarationTokens(ctx, true)
            .filter(token => valueStart === undefined || token.tokenIndex < valueStart)
            .map(token => {
                const text = token.text ?? '';
                return token.type === this.language.grammar.kermlToken(KerMLLexer.STRING) ? `'${quoted.push(decodeName(text)) - 1}'` : text;
            }).join('');
        return {
            text: masked,
            quotedName: (part) => {
                const qm = part.match(RE_QUOTED_NAME);
                return qm ? quoted[Number(qm[1])] : undefined;
            },
        };
    }

    /**
     * Extract only the specialization names (:> / specializes / subsets) from a context.
     * Uses the same tree-walk as extractTypeNames but restricted to
     * TYPE_SPECIALIZATION_RULES so that : typing names are excluded.
     * Falls back to a regex path that covers :> / :>> / specializes / subsets.
     */
    private extractSpecializationNames(ctx: ParserRuleContext): string[] {
        const names: string[] = [];
        this.collectNamesFromTree(ctx, names, 0, TYPE_SPECIALIZATION_RULES);
        if (names.length > 0) return names;

        // Regex fallback: look for :> / specializes / :>> / subsets.
        // Use the spec-aware truncate variant so that `subsets <name>` is not
        // stripped before we have a chance to match it.
        const { text: declarationText, quotedName } = this.maskedDeclaration(ctx);
        const text = declarationText.replace(RE_KEYWORD_TRUNCATE_SPEC, '');

        const specMatch = text.match(RE_SPEC_WITH_SUBSETS);
        if (specMatch) {
            const specStr = text.substring(text.indexOf(specMatch[0]) + specMatch[0].indexOf(specMatch[1]));
            for (const part of specStr.split(',')) {
                const quoted = quotedName(part);
                if (quoted !== undefined) { names.push(joinQualifiedName([quoted])); continue; }
                const m = part.trim().match(RE_IDENT_START);
                if (m) names.push(m[1]);
            }
        }
        return names;
    }

    /**
     * Recursively walk the parse tree to find typing / specialization rules.
     * Recurses into declaration wrappers (up to maxDepth) so that
     * `interfaceUsage → interfaceUsageDeclaration → usageDeclaration →
     *  featureSpecializationPart → featureSpecialization → typings` is found.
     */
    private collectTypeNamesFromTree(
        ctx: ParserRuleContext,
        names: string[],
        depth: number,
    ): void {
        this.collectNamesFromTree(ctx, names, depth, TYPE_EXTRACTION_RULES);
    }

    /**
     * Core recursive tree walker used by both collectTypeNamesFromTree and
     * extractSpecializationNames — parameterised on which extraction rule set to use.
     */
    private collectNamesFromTree(
        ctx: ParserRuleContext,
        names: string[],
        depth: number,
        extractionRules: RuleSet,
    ): void {
        if (depth > 6) return; // don't go too deep
        for (let i = 0; i < ctx.getChildCount(); i++) {
            const child = ctx.getChild(i);
            if (!(child instanceof ParserRuleContext)) continue;
            const ri = child.ruleIndex;
            if (extractionRules.has(this.language.grammar, ri)) {
                this.collectQualifiedTypeNames(child, names);
            } else if (
                // Recurse into declaration / part / body wrappers that may
                // contain nested typing rules (but NOT into body rules that
                // contain children — to avoid collecting types from members).
                TYPE_RECURSE_RULES.has(this.language.grammar, ri) ||
                // Also recurse into any rule whose name contains 'declaration'
                // (covers e.g. interfaceUsageDeclaration, usageDeclaration, etc.)
                this.language.grammar.ruleNames[ri]?.includes('eclaration')
            ) {
                this.collectNamesFromTree(child, names, depth + 1, extractionRules);
            }
        }
    }

    private collectQualifiedTypeNames(ctx: ParserRuleContext, names: string[]): void {
        if (ctx.ruleIndex === this.language.grammar.kermlRule(KerMLParser.RULE_qualifiedName)) {
            const name = this.extractTextFromSubtree(ctx);
            if (name) names.push(name);
            return;
        }
        for (let i = 0; i < ctx.getChildCount(); i++) {
            const child = ctx.getChild(i);
            if (child instanceof ParserRuleContext) this.collectQualifiedTypeNames(child, names);
        }
    }

    /**
     * Extract documentation owned by this element.
     *
     * Descend through structural wrappers, but stop at nested SysML elements
     * so their documentation cannot be attributed to an ancestor.
     */
    private extractDocumentation(ctx: ParserRuleContext): string | undefined {
        for (let i = 0; i < ctx.getChildCount(); i++) {
            const child = ctx.getChild(i);
            if (child instanceof ParserRuleContext) {
                if (DOC_RULES.has(this.language.grammar, child.ruleIndex)) {
                    const raw = child.getText();
                    return raw ? this.cleanDocumentationText(raw) : undefined;
                }

                // A mapped child starts a contained element with independent
                // documentation ownership. Do not cross that boundary.
                if (this.language.declaresElement(child.ruleIndex)) continue;

                const nested = this.extractDocumentation(child);
                if (nested) return nested;
            }
        }
        return undefined;
    }

    /** Apply the REGULAR_COMMENT processing rules from KerML 8.2.3.3.2. */
    private cleanDocumentationText(raw: string): string {
        const commentStart = raw.indexOf('/*');
        const commentEnd = raw.lastIndexOf('*/');
        if (commentStart < 0 || commentEnd < commentStart + 2) {
            return raw.replace(/^(?:doc|comment)\s*/, '').replace(/^\/\/\s?/, '').trim();
        }

        const body = raw.substring(commentStart + 2, commentEnd);
        const lines = body.split(/\r?\n/);

        // Strip whitespace immediately following the opening delimiter.
        if (lines.length > 0) {
            lines[0] = lines[0].replace(/^\s+/, '');
        }

        // On each subsequent line: strip indentation, then one optional '*',
        // then one optional space, exactly as prescribed by the specification.
        for (let i = 1; i < lines.length; i++) {
            lines[i] = lines[i].replace(/^[^\S\r\n]*/, '');
            if (lines[i].startsWith('*')) lines[i] = lines[i].slice(1);
            if (lines[i].startsWith(' ')) lines[i] = lines[i].slice(1);
        }

        return lines.join('\n').trim();
    }

    /**
     * Extract multiplicity from a context's own declaration, never from a
     * nested element or its body.
     * Returns { multiplicity: "1..5", multiplicityRange: { lower: 1, upper: 5 } }
     */
    /**
     * The multiplicity an end feature declares after `end` (`end [0..1] part
     * end1 : Part1;`, SysML 8.2.2.6.1 EndUsagePrefix with an owned cross
     * feature): the multiplicity of the connection at that end.
     */
    private endCrossMultiplicity(ctx: ParserRuleContext): ParserRuleContext | undefined {
        const g = this.language.grammar;
        // The end prefix is in the usage's own prefix (OccurrenceUsagePrefix, UsagePrefix), never in its body.
        const prefixes: ParserRuleContext[] = [];
        for (let i = 0; i < ctx.getChildCount(); i++) {
            const child = ctx.getChild(i);
            if (child instanceof ParserRuleContext && this.isPrefixOrExtensionContext(child)) {
                this.collectDescendantRules(child, g.sysmlRule(SysMLv2Parser.RULE_endUsagePrefix), prefixes);
            }
        }
        const prefix = prefixes[0];
        // Only a cross feature that is nothing but a multiplicity (`end [0..1] part e`):
        // a named or typed one (`end cross : C [0..1]`) is a feature of its own.
        if (!prefix || !/^end\[/.test(prefix.getText())) return undefined;
        for (const rule of [KerMLParser.RULE_multiplicityBounds, KerMLParser.RULE_multiplicityRange]) {
            const found: ParserRuleContext[] = [];
            this.collectDescendantRules(prefix, g.kermlRule(rule), found);
            if (found.length) return found[0];
        }
        return undefined;
    }

    private extractMultiplicity(ctx: ParserRuleContext): { multiplicity?: string; multiplicityRange?: { lower: number; upper: number | '*' } } {
        // SysML's MultiplicityRange is the bracketed expressions (8.2.2.6.6);
        // KerML's named MultiplicityRange wraps MultiplicityBounds (8.2.5.11).
        const multCtx = this.findOwnHeaderRule(ctx, this.language.grammar.kermlRule(KerMLParser.RULE_multiplicityBounds))
            ?? this.findOwnHeaderRule(ctx, this.language.grammar.kermlRule(KerMLParser.RULE_multiplicityRange))
            ?? this.endCrossMultiplicity(ctx);
        if (!multCtx) {
            return {};
        }

        const members = this.language.grammar.children(multCtx, this.language.grammar.kermlRule(KerMLParser.RULE_multiplicityExpressionMember));
        if (!members || members.length === 0) {
            return {};
        }

        // Extract values from the expression members
        // Note: We use getText() directly since multiplicity values are numeric literals,
        // not identifiers, so extractTextFromSubtree won't work here.
        const values: string[] = [];
        for (const member of members) {
            // Get raw text and clean it (remove whitespace)
            const rawText = member.getText()?.trim();
            if (rawText) {
                values.push(rawText);
            }
        }

        if (values.length === 0) {
            return {};
        }

        let lower: number;
        let upper: number | '*';
        let multiplicity: string;

        if (values.length === 1) {
            // Single value like [1] or [*]
            multiplicity = values[0];
            if (values[0] === '*') {
                lower = 0;
                upper = '*';
            } else {
                const num = parseInt(values[0], 10);
                if (isNaN(num)) {
                    return { multiplicity };
                }
                lower = num;
                upper = num;
            }
        } else {
            // Range like [1..*] or [2..5]
            multiplicity = `${values[0]}..${values[1]}`;
            lower = parseInt(values[0], 10);
            if (isNaN(lower)) {
                return { multiplicity };
            }
            if (values[1] === '*') {
                upper = '*';
            } else {
                upper = parseInt(values[1], 10);
                if (isNaN(upper)) {
                    return { multiplicity };
                }
            }
        }

        return {
            multiplicity,
            multiplicityRange: { lower, upper },
        };
    }

    /**
     * Whether a context is a prefix metadata or definition/usage prefix rule.
     * These contain annotation identifiers (e.g. from `#product`) that should
     * not be mistaken for the element's own declared name.
     */
    private isPrefixOrExtensionContext(ctx: ParserRuleContext): boolean {
        return PREFIX_EXTENSION_RULES.has(this.language.grammar, ctx.ruleIndex);
    }

    /**
     * Extract prefix metadata annotation names from a context.
     * Looks for `#name` patterns in prefixMetadataMember / prefixMetadataAnnotation children.
     */
    private extractPrefixMetadataAnnotations(ctx: ParserRuleContext): string[] {
        const annotations: string[] = [];
        this.collectPrefixMetadata(ctx, annotations, 0);
        return annotations;
    }

    private collectPrefixMetadata(ctx: ParserRuleContext, annotations: string[], depth: number): void {
        if (depth > 4) return;
        for (let i = 0; i < ctx.getChildCount(); i++) {
            const child = ctx.getChild(i);
            if (!(child instanceof ParserRuleContext)) continue;
            const ri = child.ruleIndex;
            if (PREFIX_METADATA_RULES.has(this.language.grammar, ri)) {
                const name = this.extractTextFromSubtree(child);
                if (name) annotations.push(name);
            } else if (PREFIX_METADATA_RECURSE_RULES.has(this.language.grammar, ri)) {
                // Recurse into prefix/wrapper rules that may contain nested annotations
                this.collectPrefixMetadata(child, annotations, depth + 1);
            }
            // Stop recursing once we hit body/declaration rules
        }
    }

    /**
     * Check if a token is an identifier (not a keyword or punctuation).
     * Also accepts SysML quoted names ('single quoted strings').
     */
    private isIdentifierToken(token: Token): boolean {
        const text = token.text;
        if (!text) return false;
        // SysML quoted names: 'Activate rocket booster'
        if (this.isQuotedName(text)) return true;
        // Identifiers start with a letter or underscore
        return /^[a-zA-Z_]/.test(text) && !this.isKeyword(text);
    }

    /**
     * Whether a terminal is (part of) a name: an identifier, a quoted name, or
     * a KerML keyword such as `step` or `function` that the grammar parsed as a
     * name (`name : IDENTIFIER | STRING | unreservedKeyword`).
     */
    private isNameTerminal(node: TerminalNode): boolean {
        return this.isIdentifierToken(node.symbol)
            || (node.parent as ParserRuleContext | null)?.ruleIndex === this.language.grammar.sysmlRule(SysMLv2Parser.RULE_unreservedKeyword);
    }

    /**
     * Check if text is a SysML quoted name (single-quoted string).
     */
    private isQuotedName(text: string): boolean {
        return text.length >= 3 && text.startsWith("'") && text.endsWith("'");
    }

    /**
     * Strip quotes from a SysML quoted name, returning the inner text.
     * Returns the text unchanged if not quoted.
     */
    private unquoteName(text: string): string {
        return decodeName(text);
    }

    /** Whether a text is a keyword of the document's language, from its grammar's lexer. */
    private isKeyword(text: string): boolean {
        return this.language.keywordSet.has(text);
    }

    /**
     * Extract `import` statements owned directly by a namespace's body --
     * a package's `packageBody`, or a definition/usage's `definitionBody`
     * (usages reuse the same rule via `usageBody: definitionBody;`). Per
     * §7.5.1, "all kinds of SysML definitions and usages are also
     * namespaces... all rules discussed generically for namespaces...
     * apply generically to packages, definitions and usages" -- an
     * `import` inside e.g. `part def Vehicle { import Lib::Engine; ... }`
     * is a real import of that definition's own namespace, not a no-op.
     *
     * Only searches the ONE body rule that matches `ownKind` (never tries
     * `packageBody` for a definition/usage or vice versa), and the search
     * itself never crosses into a nested named declaration's own body
     * (`findOwnBodyRule`, not the unbounded `findRule`) -- without both of
     * those, a definition containing a nested `package Sub { import ...; }`
     * would have that nested package's *own* `packageBody` found first by
     * an unbounded search (reachable via `definitionBody` →
     * `definitionBodyItem` → ... → `package` → `packageBody`), wrongly
     * attributing `Sub`'s own imports to the outer definition in place of
     * the definition's own (the search stops at the first match).
     */
    private extractImportTargets(ctx: ParserRuleContext, ownKind: SysMLElementKind | KerMLElementKind): ImportTarget[] {
        const g = this.language.grammar;
        const bodyRule = ownKind === KerMLElementKind.Package ? g.kermlRule(KerMLParser.RULE_packageBody)
            : ownKind === KerMLElementKind.Namespace ? g.kermlRule(KerMLParser.RULE_namespaceBody)
            : isDefinition(ownKind) || isUsageKind(ownKind) ? g.sysmlRule(SysMLv2Parser.RULE_definitionBody)
            : g.kermlRule(KerMLParser.RULE_typeBody);
        const body = this.findOwnBodyRule(ctx, bodyRule);
        return body ? this.extractImportsFromBody(body) : [];
    }

    /**
     * As `findRule`, but never descends into a child that starts its own
     * named declaration (any rule mapped in `RULE_INDEX_TO_KIND`, e.g. a
     * nested `package`/definition/usage) -- the same boundary
     * `extractDocumentation` already enforces for the same reason ("a
     * mapped child starts a contained element with independent [...]
     * ownership"). Used to find a body rule that belongs to `ctx` itself,
     * never one nested inside it.
     */
    private findOwnBodyRule(ctx: ParserRuleContext, ruleIndex: number, depth = 0): ParserRuleContext | undefined {
        if (ctx.ruleIndex === ruleIndex) return ctx;
        if (depth > MAX_RULE_SEARCH_DEPTH) return undefined;
        for (let i = 0; i < ctx.getChildCount(); i++) {
            const child = ctx.getChild(i);
            if (!(child instanceof ParserRuleContext)) continue;
            if (child.ruleIndex === ruleIndex) return child;
            if (this.language.declaresElement(child.ruleIndex)) continue;
            const found = this.findOwnBodyRule(child, ruleIndex, depth + 1);
            if (found) return found;
        }
        return undefined;
    }

    /** Scan a body rule's direct body items (`NAMESPACE_BODY_ITEM_RULES`) for an `importRule`, per `extractImportTargets`. */
    private extractImportsFromBody(body: ParserRuleContext): ImportTarget[] {
        const results: ImportTarget[] = [];
        for (let j = 0; j < body.getChildCount(); j++) {
            const bodyItem = body.getChild(j);
            if (!(bodyItem instanceof ParserRuleContext) || !NAMESPACE_BODY_ITEM_RULES.has(this.language.grammar, bodyItem.ruleIndex)) continue;
            for (let k = 0; k < bodyItem.getChildCount(); k++) {
                const maybeImportRule = bodyItem.getChild(k);
                if (maybeImportRule instanceof ParserRuleContext && maybeImportRule.ruleIndex === this.language.grammar.kermlRule(KerMLParser.RULE_importRule)) {
                    const parsed = this.parseImportRule(maybeImportRule);
                    if (parsed) results.push({ ...parsed, range: contextToRange(maybeImportRule) });
                }
            }
        }
        return results;
    }

    /**
     * Parse a single importRule context into an ImportTarget, distinguishing
     * membership vs. namespace imports and shallow vs. `::**` deep imports.
     */
    private parseImportRule(importRuleCtx: ParserRuleContext): ImportTarget | undefined {
        let declarationCtx: ParserRuleContext | undefined;
        for (let i = 0; i < importRuleCtx.getChildCount(); i++) {
            const child = importRuleCtx.getChild(i);
            if (child instanceof ParserRuleContext && child.ruleIndex === this.language.grammar.kermlRule(KerMLParser.RULE_importDeclaration)) {
                declarationCtx = child;
                break;
            }
        }
        if (!declarationCtx) return undefined;

        const visibility = this.extractImportVisibility(importRuleCtx);

        // Filtered import: `import Owner::Target[filterExpr];` (§7.5.4) -- namespaceImport's
        // filterPackage alternative. Handled separately so its qualifiedName target and its
        // [filterExpr] brackets aren't squashed together by generic text extraction below.
        const filterPackageCtx = this.findRule(declarationCtx, this.language.grammar.kermlRule(KerMLParser.RULE_filterPackage));
        if (filterPackageCtx) return this.parseFilteredImport(filterPackageCtx, visibility);

        const isNamespaceImport = this.containsRule(declarationCtx, this.language.grammar.kermlRule(KerMLParser.RULE_namespaceImport));
        let text = this.extractFullExposeText(declarationCtx);
        if (!text) return undefined;

        const deep = text.endsWith('::**');
        if (deep) text = text.slice(0, -'::**'.length);

        if (isNamespaceImport) {
            // namespaceImport text is "Owner::*" (shallow) before the optional "::**" suffix.
            const owner = text.endsWith('::*') ? text.slice(0, -'::*'.length) : text;
            return { kind: deep ? 'namespace-deep' : 'namespace-shallow', target: owner, visibility };
        }
        return { kind: deep ? 'membership-deep' : 'membership', target: text, visibility };
    }

    /**
     * Visibility keyword on an importRule (`public`/`private`/`protected import ...`).
     * Defaults to 'private', the standard's default for imports (§7.5.3) -- unlike
     * plain member declarations, which default to 'public'.
     */
    private extractImportVisibility(importRuleCtx: ParserRuleContext): 'public' | 'private' | 'protected' {
        for (let i = 0; i < importRuleCtx.getChildCount(); i++) {
            const child = importRuleCtx.getChild(i);
            if (child instanceof ParserRuleContext && child.ruleIndex === this.language.grammar.kermlRule(KerMLParser.RULE_visibilityIndicator)) {
                const text = child.getText();
                if (text === 'public' || text === 'private' || text === 'protected') return text;
            }
        }
        return 'private';
    }

    /**
     * Whether `ctx` or any descendant (depth-limited) is of the given rule index.
     */
    private containsRule(ctx: ParserRuleContext, ruleIndex: number, depth = 0): boolean {
        return this.findRule(ctx, ruleIndex, depth) !== undefined;
    }

    /**
     * First descendant of `ctx` (or `ctx` itself) of the given rule index, depth-limited.
     */
    private findRule(ctx: ParserRuleContext, ruleIndex: number, depth = 0): ParserRuleContext | undefined {
        if (ctx.ruleIndex === ruleIndex) return ctx;
        if (depth > MAX_RULE_SEARCH_DEPTH) return undefined;
        for (let i = 0; i < ctx.getChildCount(); i++) {
            const child = ctx.getChild(i);
            if (child instanceof ParserRuleContext) {
                const found = this.findRule(child, ruleIndex, depth + 1);
                if (found) return found;
            }
        }
        return undefined;
    }

    /**
     * Parse a filtered import (§7.5.4: `import Owner::Target[filterExpr];`),
     * the grammar's `filterPackage` alternative of `namespaceImport`. Its
     * target/kind come from the same membership/namespace-shallow logic as a
     * plain import; one or more `[filterExpr]` brackets are AND'd together
     * into a single `ImportTarget.filter`.
     */
    private parseFilteredImport(
        filterPackageCtx: ParserRuleContext,
        visibility: 'public' | 'private' | 'protected',
    ): ImportTarget | undefined {
        let importDeclCtx: ParserRuleContext | undefined;
        const filterExprs: FilterExpr[] = [];
        for (let i = 0; i < filterPackageCtx.getChildCount(); i++) {
            const child = filterPackageCtx.getChild(i);
            if (!(child instanceof ParserRuleContext)) continue;
            if (child.ruleIndex === this.language.grammar.kermlRule(KerMLParser.RULE_filterPackageImportDeclaration)) {
                importDeclCtx = child;
            } else if (child.ruleIndex === this.language.grammar.kermlRule(KerMLParser.RULE_filterPackageMember)) {
                const exprCtx = this.findRule(child, this.language.grammar.kermlRule(KerMLParser.RULE_ownedExpression));
                if (exprCtx) filterExprs.push(this.parseFilterExpression(exprCtx));
            }
        }
        if (!importDeclCtx) return undefined;

        const isNamespaceImport = this.containsRule(importDeclCtx, this.language.grammar.kermlRule(KerMLParser.RULE_namespaceImportDirect));
        let text = this.extractFullExposeText(importDeclCtx);
        if (!text) return undefined;

        const deep = text.endsWith('::**');
        if (deep) text = text.slice(0, -'::**'.length);

        const filter = filterExprs.length === 0
            ? undefined
            : filterExprs.reduce((left, right) => ({ kind: 'and', left, right }));

        if (isNamespaceImport) {
            const owner = text.endsWith('::*') ? text.slice(0, -'::*'.length) : text;
            return { kind: deep ? 'namespace-deep' : 'namespace-shallow', target: owner, visibility, filter };
        }
        return { kind: deep ? 'membership-deep' : 'membership', target: text, visibility, filter };
    }

    /**
     * Parse a `filter`/filtered-import boolean expression (§7.5.4) into a
     * FilterExpr, from an `ownedExpression` parse tree. Only the metadata
     * classification-test subset (`@Name`, `and`/`or`/`not`, simple
     * parenthesization) is modeled -- anything else (attribute-value
     * comparisons, etc.) parses to 'unsupported', which evaluates as passing.
     */
    private parseFilterExpression(ctx: ParserRuleContext): FilterExpr {
        const g = this.language.grammar;
        if (ctx.ruleIndex !== g.kermlRule(KerMLParser.RULE_ownedExpression)) return { kind: 'unsupported' };
        const expr = ctx;
        const children = g.children(expr, g.kermlRule(KerMLParser.RULE_ownedExpression));

        if (g.token(expr, g.kermlToken(KerMLLexer.AND)) && children.length === 2) {
            return { kind: 'and', left: this.parseFilterExpression(children[0]), right: this.parseFilterExpression(children[1]) };
        }
        if (g.token(expr, g.kermlToken(KerMLLexer.OR)) && children.length === 2) {
            return { kind: 'or', left: this.parseFilterExpression(children[0]), right: this.parseFilterExpression(children[1]) };
        }
        if (g.token(expr, g.kermlToken(KerMLLexer.NOT)) && children.length === 1) {
            return { kind: 'not', expr: this.parseFilterExpression(children[0]) };
        }
        const typeReference = g.child(expr, g.kermlRule(KerMLParser.RULE_typeReference));
        if (g.token(expr, g.kermlToken(KerMLLexer.AT_SIGN)) && typeReference && children.length === 0) {
            const qualifiedName = this.extractFullExposeText(typeReference);
            if (qualifiedName) {
                const simpleName = qualifiedName.includes('::') ? qualifiedName.split('::').pop()! : qualifiedName;
                return { kind: 'metadata', name: simpleName };
            }
        }
        // Parenthesized grouping: baseExpression -> LPAREN sequenceExpressionList RPAREN
        // with exactly one element, e.g. "(@Approval and @Deprecated)".
        const base = g.child(g.child(expr, g.kermlRule(KerMLParser.RULE_primaryExpression)), g.kermlRule(KerMLParser.RULE_baseExpression));
        if (base) {
            const seqList = this.findRule(base, this.language.grammar.kermlRule(KerMLParser.RULE_sequenceExpressionList), 1);
            if (seqList && seqList.getChildCount() === 1) {
                const inner = seqList.getChild(0);
                if (inner instanceof ParserRuleContext) return this.parseFilterExpression(inner);
            }
        }
        return { kind: 'unsupported' };
    }

    /**
     * Package-level `filter <expr>;` conditions (§7.5.4), applying to every
     * import of the package. Like imports, these are direct children of
     * packageBody, not nested arbitrarily.
     */
    private extractPackageFilterConditions(ctx: ParserRuleContext): FilterExpr[] {
        const results: FilterExpr[] = [];
        for (let i = 0; i < ctx.getChildCount(); i++) {
            const child = ctx.getChild(i);
            if (!(child instanceof ParserRuleContext) || child.ruleIndex !== this.language.grammar.kermlRule(KerMLParser.RULE_packageBody)) continue;
            for (let j = 0; j < child.getChildCount(); j++) {
                const bodyItem = child.getChild(j);
                if (!(bodyItem instanceof ParserRuleContext)) continue;
                // KerML's package body has its filters as items of their own (KerML 8.2.5.13),
                // SysML's within its package body elements (SysML 8.2.2.5.1).
                const members = bodyItem.ruleIndex === this.language.grammar.kermlRule(KerMLParser.RULE_elementFilterMember) ? [bodyItem]
                    : NAMESPACE_BODY_ITEM_RULES.has(this.language.grammar, bodyItem.ruleIndex) ? Array.from({ length: bodyItem.getChildCount() }, (_, k) => bodyItem.getChild(k))
                    : [];
                for (const maybeFilterMember of members) {
                    if (maybeFilterMember instanceof ParserRuleContext && maybeFilterMember.ruleIndex === this.language.grammar.kermlRule(KerMLParser.RULE_elementFilterMember)) {
                        const exprCtx = this.findRule(maybeFilterMember, this.language.grammar.kermlRule(KerMLParser.RULE_ownedExpression));
                        if (exprCtx) results.push(this.parseFilterExpression(exprCtx));
                    }
                }
            }
        }
        return results;
    }

    /**
     * Extract expose target qualified names from a view body.
     * Walks viewBody/viewDefinitionBody children to find expose rules,
     * then extracts the qualified name from membershipExpose or namespaceExpose.
     */
    private extractExposeTargets(ctx: ParserRuleContext): string[] {
        const targets: string[] = [];
        this.collectExposeTargets(ctx, targets, 0);
        return targets;
    }

    private collectExposeTargets(ctx: ParserRuleContext, targets: string[], depth: number): void {
        if (depth > 6) return;
        for (let i = 0; i < ctx.getChildCount(); i++) {
            const child = ctx.getChild(i);
            if (!(child instanceof ParserRuleContext)) continue;
            const ri = child.ruleIndex;
            if (ri === this.language.grammar.sysmlRule(SysMLv2Parser.RULE_expose)) {
                // Extract the qualified name(s) from the expose's child
                // expose → EXPOSE (membershipExpose | namespaceExpose) relationshipBody
                const target = this.extractExposeQualifiedName(child);
                if (target) targets.push(target);
            } else if (
                ri === this.language.grammar.sysmlRule(SysMLv2Parser.RULE_viewBody) ||
                ri === this.language.grammar.sysmlRule(SysMLv2Parser.RULE_viewBodyItem) ||
                ri === this.language.grammar.sysmlRule(SysMLv2Parser.RULE_viewDefinitionBody) ||
                ri === this.language.grammar.sysmlRule(SysMLv2Parser.RULE_viewDefinitionBodyItem)
            ) {
                this.collectExposeTargets(child, targets, depth + 1);
            }
        }
    }

    /**
     * Extract the qualified name from an expose rule.
     * Handles both membershipExpose (single name, optionally ::**)
     * and namespaceExpose (name::* or name::**).
     */
    private extractExposeQualifiedName(exposeCtx: ParserRuleContext): string | undefined {
        for (let i = 0; i < exposeCtx.getChildCount(); i++) {
            const child = exposeCtx.getChild(i);
            if (!(child instanceof ParserRuleContext)) continue;
            const ri = child.ruleIndex;
            if (ri === this.language.grammar.sysmlRule(SysMLv2Parser.RULE_membershipExpose) ||
                ri === this.language.grammar.sysmlRule(SysMLv2Parser.RULE_namespaceExpose)) {
                // Both wrap membershipImport/namespaceImport which contain qualifiedName
                // Collect all terminal text to preserve ::, *, ** tokens
                return this.extractFullExposeText(child);
            }
        }
        return undefined;
    }

    /**
     * Extract the full text of an expose target including :: and wildcard tokens.
     * Returns e.g. "Vehicle::engine", "Pkg::*", "Pkg::**"
     */
    private extractFullExposeText(ctx: ParserRuleContext): string | undefined {
        const parts: string[] = [];
        this.collectExposeText(ctx, parts);
        return parts.length > 0 ? parts.join('') : undefined;
    }

    private collectExposeText(ctx: ParserRuleContext, parts: string[]): void {
        for (let i = 0; i < ctx.getChildCount(); i++) {
            const child = ctx.getChild(i);
            if (child instanceof TerminalNode) {
                const text = child.symbol.text;
                if (text) parts.push(child.symbol.type === this.language.grammar.kermlToken(KerMLLexer.STRING)
                    ? joinQualifiedName([decodeName(text)]) : text);
            } else if (child instanceof ParserRuleContext) {
                this.collectExposeText(child, parts);
            }
        }
    }

    /**
     * Extract element filter expressions from a view body.
     * Looks for elementFilterMember rules containing `filter @ QualifiedName`.
     */
    private extractViewFilters(ctx: ParserRuleContext): string[] {
        const filters: string[] = [];
        this.collectViewFilters(ctx, filters, 0);
        return filters;
    }

    private collectViewFilters(ctx: ParserRuleContext, filters: string[], depth: number): void {
        if (depth > 6) return;
        for (let i = 0; i < ctx.getChildCount(); i++) {
            const child = ctx.getChild(i);
            if (!(child instanceof ParserRuleContext)) continue;
            const ri = child.ruleIndex;
            if (ri === this.language.grammar.kermlRule(KerMLParser.RULE_elementFilterMember)) {
                // elementFilterMember → memberPrefix FILTER ownedExpression SEMI: the
                // expression as written, one space wherever the source has whitespace
                // (`@Safety or @Security`, `@ SysML::PartUsage`).
                const expression = this.childRule(child, this.language.grammar.kermlRule(KerMLParser.RULE_ownedExpression));
                const text = this.writtenText(expression)?.trim();
                if (text) filters.push(text);
            } else if (
                ri === this.language.grammar.sysmlRule(SysMLv2Parser.RULE_viewBody) ||
                ri === this.language.grammar.sysmlRule(SysMLv2Parser.RULE_viewBodyItem) ||
                ri === this.language.grammar.sysmlRule(SysMLv2Parser.RULE_viewDefinitionBody) ||
                ri === this.language.grammar.sysmlRule(SysMLv2Parser.RULE_viewDefinitionBodyItem) ||
                ri === this.language.grammar.kermlRule(KerMLParser.RULE_packageBody) ||
                ri === this.language.grammar.sysmlRule(SysMLv2Parser.RULE_packageBodyElement)
            ) {
                this.collectViewFilters(child, filters, depth + 1);
            }
        }
    }

    /**
     * A view's rendering (8.3.26.10 `referencedRendering`), from the first
     * `render` member of its body: the rendering it names, as the reference is
     * written, or the rendering usage it declares, by its name or short name.
     * An anonymous declared one is the view's own rendering, with no name to
     * report: `''`, which keeps the view from inheriting one
     * (`inheritViewProperties`) and which `sysml/model` omits.
     */
    private extractViewRendering(ctx: ParserRuleContext): string | undefined {
        return this.findViewRendering(ctx, 0);
    }

    private findViewRendering(ctx: ParserRuleContext, depth: number): string | undefined {
        if (depth > 6) return undefined;
        for (let i = 0; i < ctx.getChildCount(); i++) {
            const child = ctx.getChild(i);
            if (!(child instanceof ParserRuleContext)) continue;
            const ri = child.ruleIndex;
            if (ri === this.language.grammar.sysmlRule(SysMLv2Parser.RULE_viewRenderingMember)) {
                const usage = this.childRule(child, this.language.grammar.sysmlRule(SysMLv2Parser.RULE_viewRenderingUsage));
                if (!usage) continue;
                const reference = this.childRule(usage, this.language.grammar.kermlRule(KerMLParser.RULE_ownedReferenceSubsetting));
                if (reference) return this.specializationTarget(reference)?.target;
                const identification = this.ownIdentification(usage);
                const name = identification?.name ?? identification?.shortName;
                return name ? escapedName(name, this.language.reservedKeywords) : '';
            } else if (
                ri === this.language.grammar.sysmlRule(SysMLv2Parser.RULE_viewBody) ||
                ri === this.language.grammar.sysmlRule(SysMLv2Parser.RULE_viewBodyItem) ||
                ri === this.language.grammar.sysmlRule(SysMLv2Parser.RULE_viewDefinitionBody) ||
                ri === this.language.grammar.sysmlRule(SysMLv2Parser.RULE_viewDefinitionBodyItem)
            ) {
                const found = this.findViewRendering(child, depth + 1);
                if (found !== undefined) return found;
            }
        }
        return undefined;
    }

    /**
     * Extract all text content from a subtree (concatenate terminal nodes).
     */
    private extractTextFromSubtree(ctx: ParserRuleContext): string | undefined {
        if (ctx.ruleIndex === this.language.grammar.kermlRule(KerMLParser.RULE_name)) return decodeName(ctx.getText());
        const parts: string[] = [];
        for (let i = 0; i < ctx.getChildCount(); i++) {
            const child = ctx.getChild(i);
            if (child instanceof TerminalNode) {
                const text = child.symbol.text;
                if (text && this.isNameTerminal(child)) {
                    parts.push(joinQualifiedName([this.unquoteName(text)]));
                }
            } else if (child instanceof ParserRuleContext) {
                const sub = this.extractTextFromSubtree(child);
                if (sub) parts.push(child.ruleIndex === this.language.grammar.kermlRule(KerMLParser.RULE_name)
                    ? joinQualifiedName([sub]) : sub);
            }
        }
        return parts.length > 0 ? parts.join('::') : undefined;
    }
}

/** The properties a view declares or inherits (SysML 7.26.2). */
type ViewProperties = Pick<SysMLSymbol, 'viewFilters' | 'viewRendering' | 'exposeTargets'>;

/** Whether `symbol` is a view definition or usage (SysML 7.26.2). */
function isView(symbol: SysMLSymbol): boolean {
    return symbol.kind === SysMLElementKind.ViewUsage || symbol.kind === SysMLElementKind.ViewDef;
}

/** The view properties `symbol` has now. */
function viewPropertiesOf(symbol: SysMLSymbol): ViewProperties {
    return { viewFilters: symbol.viewFilters, viewRendering: symbol.viewRendering, exposeTargets: symbol.exposeTargets };
}
