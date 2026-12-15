# Conformance to SysML v2

How the language server handles models that the OMG specification's pilot implementation accepts, and
which semantic rules of KerML and SysML v2 its name resolution and validation follow. Two test suites
check this, in `test/conformance/` (`npm run test:conformance`, part of `npm test` and CI):

- **`omgCorpus.test.ts`** runs the server, in process, over the 309 example, training and validation models of
  the OMG SysML v2 release (`test/fixtures/omg`, tag `2026-04`), with the standard library in the model. For
  each file it records the syntax errors, the semantic errors and warnings, the relationships whose target the
  server does not resolve, and the connector, flow and succession ends it does not resolve. The result must
  match `omg-baseline.json`, so a regression fails, and so does an improvement until the baseline is updated
  (`npm run conformance:update`, which also rewrites the summary below).
- **`semanticRules.test.ts`** checks one rule per test, with the clause it comes from. A rule the server does not
  follow yet is marked `it.fails`; the mark comes off with the fix.

These models are valid, so every diagnostic and every unresolved reference below is a deviation of the server,
except where the specification leaves the behaviour open (noted).

## Summary

<!-- summary:start -->
309 files. Files without syntax errors, semantic errors or unresolved references: 222.

| Check | sysml/examples | sysml/training | sysml/validation | kerml/examples | Files | Total |
|---|---:|---:|---:|---:|---:|---:|
| Syntax errors | 0 | 0 | 0 | 0 | 0 | 0 |
| Semantic errors | 30 | 4 | 27 | 0 | 8 | 61 |
| Semantic warnings | 32 | 19 | 16 | 3 | 29 | 70 |
| Unresolved relationship targets | 127 | 71 | 66 | 127 | 84 | 391 |
| Unresolved connector, flow and succession ends | 39 | 14 | 2 | 1 | 11 | 56 |
| Style hints (not SysML rules) | 735 | 375 | 412 | 0 | 231 | 1522 |

Standard library, its own unresolved relationship targets: 373.

| Kind | Count |
|---|---:|
| unresolved: redefinition | 294 |
| error: ambiguous-namespace-name | 61 |
| warning: unresolved-constraint-reference | 47 |
| unresolved: subsetting | 41 |
| unresolved: referenceSubsetting | 35 |
| warning: unresolved-type | 17 |
| unresolved end: succession | 16 |
| unresolved end: flow | 16 |
| unresolved end: binding | 14 |
| unresolved: redefinition (ambiguous) | 9 |
| unresolved end: connection | 8 |
| warning: invalid-constraint-body | 4 |
| unresolved: specializes | 3 |
| unresolved: specializes (ambiguous) | 3 |
| unresolved: typing | 3 |
| warning: circular-specialization | 2 |
| unresolved end: satisfy | 2 |
| unresolved: import (ambiguous) | 2 |
| unresolved: crossSubsetting | 1 |
<!-- summary:end -->

Style hints (`unused-definition`, `unsatisfied-requirement`, `unverified-requirement`, `missing-doc`,
`naming-convention`) are checks of modelling practice, not rules of the specification, and are counted
separately.

## Findings

### 1. Implied specializations from the standard library are not made (largest cause)

KerML 8.4 and SysML 8.4 make every element implicitly specialize a library type: a class an
`Occurrences::Occurrence`, a part definition a `Parts::Part`, a part usage a subset of `Parts::parts`, an action
an `Actions::Action`, a metadata definition a `Metaobjects::Metaobject`, and so on. The server only follows the
specializations written in the model, so the features these types give are not there to resolve:

- `portion t :> timeSlices;` in a class (KerML examples, `Occurrence::timeSlices`);
- `first start then x; then done;` and `call_getItems.start` (`Action::start`, `done`);
- `event m.sourceEvent;` for a message (`Transfer::sourceEvent`), `acceptedMessage`, `sentMessage`;
- `:> annotatedElement` in a metadata definition, `:>> isInstant`, `:>> shape`, `:>> transformation`.

This accounts for most unresolved subsettings, redefinitions and ends (an estimate: about half of all
unresolved references, and most of the standard library's own 373). Rule tests: *Implied specializations from
the library* (5, all `it.fails`).

### 2. A redefined feature is looked up only in the owner's generals

`feature subcomponents redefines massedThings;` in `class MassedThing` (KerML `MassRollup_2`), where
`massedThings` is declared in the enclosing package and not inherited. The server resolves a redefinition's
target only with the owner's generals as local namespace (KerML 8.2.3.5.1, as written); the pilot also finds
it in enclosing namespaces. The specification is unclear here and the question is open as OMG issue
KERML11-140 *Name resolution for the target of a redefinition*, so this is reported but not counted as a
rule test.

### 3. Positional redefinition of a requirement's subject

`requirement r : R { subject w : V; }` keeps `R`'s subject `v` as an inherited member next to `w`: the subject
of a requirement usage redefines the general's subject (SysML, `checkRequirementUsageSubjectRedefinition`),
as parameters do by position. Rule test: `it.fails`.

### 4. Ambiguity where the specification picks one

`class X :> A;` in KerML `Imports` sees `A` from two imports. KerML leaves it open which membership is chosen;
the server treats the name as ambiguous and resolves it to nothing (3 cases, and some `[ambiguous]` entries in
the baseline).

### 5. False diagnostics on valid models

- **`ambiguous-namespace-name` (61 errors, 8 files):** features of the same name in sibling namespaces are
  reported as ambiguous, e.g. `:>> t` in two snapshots of one individual (`6-Individual and Snapshots`).
  Distinguishability is per namespace (KerML 8.3.2.4.3). Rule test: `it.fails`.
- **`unresolved-constraint-reference` (47 warnings):** feature chains in constraint expressions
  (`frontAxleAssembly.mass`, `scenario.time`) are not resolved through the features' types.
  Rule test: `it.fails`.
- **`unresolved-type` (17 warnings):** found by reading text, not the model: words in comments
  (`/* Note: Value properties ... */` gives *Type 'Value'*), the ends of dependencies, and specializations
  (`:> ServiceMethod`). Rule test: `it.fails`.
- **`invalid-constraint-body` (4 warnings):** a constraint with only documentation (`assume constraint { doc ... }`)
  is valid; its expression is optional. Rule test: `it.fails`.
- **`circular-specialization` (2 warnings):** KerML `Classifiers` declares `A :> B` and `B :> A`, which KerML
  allows (8.2.3.5.1); a warning, not an error.

### What conforms

- **Syntax:** all 309 files and the standard library parse without a syntax error.
- **Name resolution** of what the model itself declares: imports (membership, namespace, recursive,
  public re-export, private not re-exported), aliases, short names, global names (`$::`), feature chains,
  hiding of imported names by owned ones, redefinitions in generals, enumeration literals. 222 of the 309 files
  have no unresolved reference and no error.
- **Inheritance:** inherited memberships with visibility and redefinition, positional redefinition of ends,
  parameters and results, conjugated port definitions.

## Not covered

- The semantics of expressions (evaluation, types of results) and of behaviour (successions, states).
- Diagnostics for invalid models: the suites check that valid models give none, not that invalid ones give the
  right ones.
- The model exchange formats (XMI, JSON) of the specification.
