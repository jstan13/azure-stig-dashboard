# Cross-checklist assessment and CKLB round-trip plan

## Goal

Companion functionality now exists for ongoing nested scope/domain inheritance
in the dashboard's database-backed finding workflow; see
[Domain/GPO assessment inheritance](../README.md#domaingpo-assessment-inheritance).
The separate CKLB import/round-trip workflow is now implemented experimentally;
see the implementation status below.
The inventory below describes the baseline at the time this plan was created.

Import SCC-generated CKLBs, assess one requirement across explicitly selected
hosts, and export each original host checklist as a valid CKLB for final review
in STIG Viewer 3. This is checklist authoring, not host remediation.

The operator makes every assessment decision. Matching OS, STIG, application,
GPO, pool, or platform membership must never imply that a machine passes.

## Experimental implementation status

Implemented behind disabled-by-default backend/frontend flags:

- Immutable CKLB source storage and queryable exact benchmark/release/rule
  instances, with original-byte export when assessment states are unchanged.
- Previewed, confirmed multi-file import with boundary-scoped duplicate handling
  and separate changed documents; no automatic inventory linkage.
- Rule-first comparison, explicit selections retained across pages/filters,
  complete selection trays, per-field keep/replace/clear intent, reviewed-answer
  acknowledgement, and per-target before/after previews.
- Atomic, authorized, revision-checked assessment commits, idempotent retries,
  persisted provenance/history, and guarded whole-batch undo.
- Individual CKLB and ZIP-of-separate-CKLB exports with unique filenames and
  a source/revision/export-hash manifest. No scanner or inheritance coupling.
- Optional explicit inventory links with hostname suggestions and separate
  checklist/machine authorization; consistent machine/pool/OS/link/lifecycle
  filters. Application searches declared checklist metadata, not installed
  software. Changing scope filters clears selections.
- Disabled-by-default retention: archive after 365 inactive days, retain a
  30-day restore window, then purge source/rule content. Admin reasons, legal
  holds, restore and read-only previews; preserved audits/batch evidence.
- PostgreSQL migration, transaction/locking/rollback/integrity/authorization
  tests, synthetic Chromium contracts, and
  [operator/validation documentation](../README.md#experimental-cross-checklist-cklb-assessment).

The user-approved initial limits are 100 files, 10 MiB per file, and 100 MiB
total; assessment selections are capped at 1,000 instances, ZIP selections at
100 documents. Sources/rules are retained unless retention is explicitly enabled;
audits and batch before/after evidence remain after purge. Restoring starts a
fresh 365-day inactivity window; legal holds prevent automatic archive/purge.

**Compatibility remains a release gate:** the baseline uses public
Navy-maintained structural references and independently authored synthetic
fixtures. Legacy absent `cklb_version` and explicit `"1.0"` are supported.
Actual SCC output and specific STIG Viewer 3 versions have not completed
open/inspect/save/reopen acceptance. Keep the feature experimental and disabled
unless deliberately enabled within an approved boundary.

Automated validation covers a real 100-document/50,000-rule dataset, exactly
20 of 30 chosen targets, future-import isolation, limits, scopes, locks,
conflicts, rollback, reconnect persistence, undo, and export fidelity. Browser
tests use synthetic API contracts. Measured development timings are documented
in the README, not production SLAs.

Remaining scope: actual SCC/Viewer acceptance, agreed production latency
targets, and trustworthy installed-product discovery/product-specific runners.
Inventory links are optional and confirmed, not inferred; pool/OS filters use
live inventory while application filtering uses declared checklist metadata.
Existing inventory/eMASS exports
remain separate and unchanged.

## Historical implementation assessment

Baseline at plan creation, before the experimental CKLB implementation:

| Required capability | Current implementation | Gap |
|---|---|---|
| Import SCC-generated CKLBs | STIG catalog import exists; no CKLB assessment importer or upload UI was found. | Build checklist ingestion and source retention. |
| Group by OS/STIG/application | Inventory, STIG catalog, asset pools, and resource groups exist. | Add grouping driven by imported checklist benchmark/release metadata, with OS/application filters where metadata is available. |
| Select a rule | Machine pages show individual findings and controls. | Add a rule-first cross-checklist workspace. |
| Compare every applicable VM's result | Group pages show control counts, not a per-host comparison editor. | Add a per-checklist/host comparison table including current status and evidence. |
| Choose exactly which machines receive an answer | Machine edits support machine, pool, or platform scope. | Add explicit, fixed checklist-rule selection and preview. |
| Enter status and evidence once | Finding editor already supports status, Finding Details, and Comments. | Reuse the field conventions for the new batch editor. |
| Apply to selected CKLBs only | Pool/platform answers propagate to matching findings and are inherited by future members. | Add one-time batch changes without ongoing inheritance. |
| Download individual valid CKLBs | Normal exports offer CKL, dashboard JSON, and CSV. A separate CKLB generator is called by the eMASS upload route. | Add loss-preserving CKLB download, ZIP batch export, and actual STIG Viewer 3 acceptance testing. |

### Relevant existing code

- [Machine finding editor](../frontend/src/pages/MachinePage.tsx):
  status, Finding Details, Comments, and machine/pool/platform scope.
- [Machine update API](../backend/src/routes/machines.ts):
  direct finding updates and pool/platform authoring.
- [Shared manual answers](../backend/src/services/manualAnswers.ts) and
  [ManualAnswer model](../backend/src/models/ManualAnswer.ts):
  persistent inheritance with machine > pool > platform precedence.
- [Asset pool APIs](../backend/src/routes/pools.ts):
  reusable grouping and shared-answer management.
- [Finding model](../backend/src/models/Finding.ts):
  machine/control results, not lossless imported checklist documents.
- [Checklist model](../backend/src/models/Checklist.ts):
  generated-export tracking, not imported assessment storage.
- [Bulk Remediation page](../frontend/src/pages/BulkRemediationPage.tsx):
  pushes operational remediation jobs; do not repurpose it for assessment edits.
- [Export API](../backend/src/routes/export.ts) and
  [group export UI](../frontend/src/pages/GroupPage.tsx):
  existing individual export and multi-machine download patterns.
- [CKLB generator](../backend/src/exporters/cklbExporter.ts) and
  [eMASS route](../backend/src/routes/emass.ts):
  generation exists, but does not establish round-trip fidelity or Viewer 3
  compatibility. The generator's control field names also differ from the
  [Control model](../backend/src/models/Control.ts), so reuse requires a typed
  adapter and dedicated tests rather than directly passing control entities.

## Behavioral contract

1. A batch targets explicit checklist-rule instances, not every machine with a
   matching V-number. Default grouping uses benchmark identity, exact release,
   and rule identity. Do not mix releases automatically.
2. Display `V-xxxxx` for search, but retain the full rule ID, benchmark release,
   and source checklist identity. A host may have several checklists, including
   multiple STIGs or releases; hostname alone is not a unique identifier.
3. Default selection is empty. Show current status, Finding Details, Comments,
   source checklist, host, release, and last assessment provenance before apply.
4. Status uses the four STIG values: Open, Not a Finding, Not Applicable, and
   Not Reviewed. Finding Details and Comments remain separate fields.
5. Evidence fields have explicit "leave unchanged" versus "replace" intent;
   clearing a field is an explicit replacement with an empty value. Never
   silently append, erase, or copy unrelated host-specific content.
6. Require a preview of the exact target set and field changes before applying.
   Existing reviewed answers are visible; replacing them requires explicit
   acknowledgement. Newly imported or newly grouped hosts never inherit a batch.
7. Imported checklist assessments remain separate from scanner findings and
   persistent pool/platform inheritance. Rescans cannot silently replace them.
8. Authorization applies to every source checklist and every mutation/export
   target. A bulk request cannot broaden a user's existing access.
9. Preserve source evidence provenance honestly. Imported results need import
   provenance, not fabricated Azure mapping chains or benchmark hashes.
10. Errors identify the affected file or target. Do not report a partially
    applied batch or incomplete export as successful.

## Delivery plan

This is the original delivery sequence. The experimental implementation above
covers storage, import, comparison, batch editing, export, and automated checks;
Viewer-dependent exit criteria below remain outstanding.

### Phase 1 - Establish CKLB compatibility and persistence

Deliver a small verified round-trip path before building the full editor.

- Establish supported SCC and STIG Viewer 3 versions and obtain approved,
  sanitized fixtures produced by those tools. Do not upload assessment data
  to external services.
- Verify CKLB structure and status encodings against those fixtures and
  authoritative format documentation; do not treat the existing generator's
  schema comment as proof of compatibility.
- Add shared typed CKLB validation/serialization helpers, including explicit
  handling of unsupported format versions and malformed rules.
- Add imported-checklist storage with immutable original document, source
  filename, hash, importer/time, target metadata, benchmark instances, and
  document revision. Store rule-instance identities and editable assessment
  fields in a queryable projection linked to their original document locations.
- Preserve unknown properties, UUIDs, target data, benchmark metadata, all
  rules, and non-assessment fields. Store the original upload immutably and
  export a copy with only approved assessment-field changes.
- Keep imported checklist identity distinct from optional inventory linkage.
  Support hosts absent from Azure inventory; require deliberate resolution of
  ambiguous inventory matches.
- Add a migration and repository/service tests. Do not overload the existing
  export-history entity as if it represented imported source documents.

**Exit:** An unchanged imported fixture exports with semantic JSON equality
and opens in the supported STIG Viewer 3 version without repair prompts.

### Phase 2 - Import and organize checklists

- Add authenticated multi-file upload with configured count/size limits,
  validation, per-file diagnostics, and a preview before persistence.
- Detect byte-identical duplicate imports by hash. For a changed checklist
  associated with an existing host, retain a separate revision rather than
  silently merging or replacing reviewed work.
- Add an import/library UI with host, source filename, OS/application metadata
  when available, STIG, release, import date, and review counts.
- Derive STIG/release from each imported benchmark; do not guess application
  identity or release from a filename. Allow an explicit operator label where
  grouping metadata is absent.
- Group by exact benchmark/release first, then filter by OS/application,
  inventory group, pool, host, and import batch. Membership is a search aid,
  never authorization or evidence of applicability.
- Show rule presence separately from assessment status: a rule marked Not
  Applicable remains selectable for correction; an absent rule is not a pass
  and cannot be synthesized into the imported document by a bulk edit.

**Exit:** Multiple hosts and multi-STIG documents import without losing source
fields; invalid files and duplicates receive actionable outcomes.

### Phase 3 - Rule-first cross-checklist assessment

- Add a dedicated "Cross-checklist Assessment" navigation entry and page.
- Provide benchmark/release selection and rule search by V-number, full rule
  ID, STIG ID, or title, with check/fix text available to the reviewer.
- Show one comparison row per checklist-rule instance, with host, checklist,
  status, Finding Details, Comments, and provenance. Make duplicate host names
  and multiple documents unmistakable.
- Support explicit row selection, visible selection counts, and clear
  page/filter selection behavior. No hidden "all matching hosts" selection.
- Add one shared assessment form and a per-target change preview. Show
  conflicting existing evidence rather than flattening it into one value.
- Add a server-side preview/commit API bound to explicit rule-instance IDs,
  document revisions, requested field changes, and the authorized principal.
  Recheck authorization and revisions at commit; reject stale previews.
- Apply a confirmed batch transactionally. If any target is stale, invalid,
  unauthorized, or missing, commit nothing and return a visible error.
  Use idempotency protection so a retried request does not duplicate history.
- Record batch ID, actor, time, rationale, and per-target before/after values.
  Provide a batch history view and guarded undo: restore only when affected
  fields still match that batch's after-state; otherwise report conflicts.
- Do not create ManualAnswer inheritance, trigger scans, or submit remediation
  jobs from this workflow.

**Exit:** One GPO assessment can update exactly 20 chosen checklist instances,
while all unselected hosts and all unrelated rules retain their prior values.

### Phase 4 - Individual CKLB and batch export

- Add an authorized download endpoint for one imported checklist and a batch
  endpoint returning a ZIP of separate CKLBs, not one merged checklist.
- Export the preserved document plus current approved assessment overlays.
  Keep multiple STIGs in their original document; one input checklist remains
  one output checklist.
- Validate the final documents before returning success. Give each ZIP entry
  a safe, unique filename even when hosts or source filenames collide.
- Include a manifest with source hashes, checklist/revision IDs, export hashes,
  and relevant batch IDs. ZIP generation must not quietly skip failed files;
  validate the requested set before producing a successful archive.
- Keep legacy CKL/JSON/CSV exports intact. Generic dashboard JSON is not CKLB.
  Adapt the existing eMASS generator separately only where compatible; this
  feature does not require changing eMASS behavior.
- Define honest import-provenance validation for this path rather than
  disabling existing strict mapping-chain validation on Azure-derived exports.

**Exit:** Every exported checklist opens individually in STIG Viewer 3 and
contains the intended statuses, evidence, and original host identity.

### Phase 5 - Verification and operator documentation

Use the repository's existing backend/frontend test runners and Playwright
setup; add DB-backed integration coverage for transactions and concurrency.

Required checks:

- No-op import/export semantic equality, including unknown/nested fields.
- Edit only status/assessment text while preserving UUIDs, target information,
  benchmark metadata, rule count/order, and all untouched properties.
- Mixed Windows/Linux/application STIGs, multiple STIGs per CKLB, same
  V-number across releases, duplicate host names, and repeated imports.
- Twenty selected hosts out of thirty: exactly twenty matching rule instances
  change, with no inheritance to a thirty-first host imported afterward.
- All four statuses, Unicode/multiline evidence, explicit clearing, and
  preservation of fields marked "leave unchanged."
- Existing host-specific evidence is never overwritten without confirmation.
- Stale preview, double submission, unauthorized target, database rollback,
  interrupted export, and undo after a later edit.
- Scanner runs, shared-answer updates, and inventory refresh do not silently
  alter imported checklist assessments.
- Authorization and functionality in both demo mode and the database-backed
  application; demo behavior must not imply unsupported production features.
- Manual acceptance with actual SCC output and the agreed STIG Viewer 3
  version: import, edit one shared decision, export, open, inspect, save, reopen.
  Schema tests alone do not satisfy this release gate.

Suggested initial performance fixture: 100 checklists with 500 rules each.
Agree on production reference hardware and latency limits before promotion; measure
import, paginated rule comparison, a 20-target commit, and complete ZIP export.
Never truncate a target list to satisfy a performance goal.

Document import limits, supported tool versions, exact-selection semantics,
preview/conflict handling, undo, source retention, and final Viewer 3 review.

## Scope and rollout

- Implement phases in order: persistence/round-trip -> import ->
  comparison/batch editing -> export -> end-to-end acceptance.
- Ship behind an explicit feature flag until round-trip and Viewer 3 acceptance
  pass. Existing dashboard/reporting/remediation workflows remain unchanged.
- Initial scope excludes automatic GPO validation, auto-pass decisions,
  cross-release answer migration, and continuous inheritance.
- This plan does not authorize deployment or moving ATO data. Confirm the
  permitted execution/storage boundary before using real assessment files.
  A fully disconnected edition requires its own runtime/dependency assessment;
  mock mode is not a production offline assessment store.
- Initial import limits, experimental structural baseline, and persistent
  explicit selection behavior were confirmed during implementation. Before
  promotion, confirm actual SCC/Viewer versions, production latency targets,
  and the permitted source/evidence retention policy.

## Definition of done

This final acceptance definition is **not yet met**: actual SCC/Viewer manual
acceptance remains unverified despite the implemented and automated-tested
experimental workflow.

An operator imports SCC CKLBs, chooses a benchmark/release and rule, compares
hosts, selects twenty intended targets, enters one assessment, previews and
confirms exactly those changes, then downloads separate CKLBs that pass final
review in STIG Viewer 3. Every source document and assessment change is
traceable, and unselected hosts retain their individual results and evidence.
