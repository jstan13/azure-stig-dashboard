# Assessment interchange

## Export contract

`POST /api/export/checklist` retains the existing machine/format contract and
adds `cklb`, `xccdf`, and `oscal` alongside `ckl`, `json`, and `csv`.
Requires `export:generate` for the selected machine.

```json
{
  "machineId": "existing-machine-id",
  "format": "xccdf",
  "stigVersionIds": ["installed-release-uuid"]
}
```

Omit `stigVersionIds` to use the current required OS and reviewed product
releases. An explicit selection can include an installed historical release.
No finding from another release can satisfy a selected rule. All six formats
project the **same complete control set**, with missing rules Not Reviewed,
original/effective verdicts, real observation dates, and retained provenance.
Release publisher-proof metadata is preserved separately from assessment
provenance; a legacy null proof remains explicitly unverified.
JSON retains `machine`, `exportDate`, and `findings`, adding `releases`.
CSV retains existing columns and appends release/rule/provenance columns.
The existing eMASS CKLB upload route uses this same complete projection.

Automated successful/excluded evidence expires at 90 days. Human decisions
remain authoritative. Exporting does not renew evidence, update findings, or
claim a scan occurred. Content hashes identify the installed release, not proof
that a publisher signed an uploaded assessment. Mock hashes are explicitly
identified fixture-content hashes, not DISA artifact hashes.

XCCDF is namespace-qualified **1.2**, using the NIST **1.2.1 XSD**, with one
standalone `TestResult` per exact release. Multiple releases download as a ZIP
of independent `.xccdf.xml` documents. Each result references its benchmark,
full VnRn release and source hash. Rule timestamps remain original; absent
observations have no rule timestamp. Required result `end-time` is the latest
retained observation, or the explicitly labelled projection time for an entirely
undated release. Such a projection is never re-ingested as a new observation.

OSCAL support is pinned to **1.1.3 assessment-results JSON**. The caller must
also supply `assessmentPlanHref`, an HTTPS URI or URN of an **actual assessment
plan defining the selected STIG-native objectives**. The UI asks for this URI.
The exporter does not invent an assessment plan, fetch the URI, validate plan
contents, or assert a universal STIG→NIST mapping. `not_applicable` and
`not_reviewed` are distinguished in properties and do not assert objective
satisfaction. Only dated evidence produces observations. The document's
`last-modified` is generation time, not evidence collection time.

## External assessment ingestion

The machine page's **Import external assessment** panel implements this workflow:
explicit benchmark/release selection, original UTF-8 file upload, optional
observation assertion, rationale, complete preview and separate confirmation.
It invalidates edited/rejected previews and offers the retained receipt as a
download after success. Read-only viewers cannot access import writes.

Only explicit existing Azure VM / Azure Arc machine IDs are accepted.
Hostnames in files are preview hints, **never an inventory-linking mechanism**.
No unmanaged asset or benchmark is created from these files.

1. `POST /api/export/assessments/import-preview` with:

   ```json
   {
     "machineId": "existing-machine-id",
     "stigVersionId": "installed-release-uuid",
     "format": "cklb",
     "content": "<original complete file text>",
     "observedAt": "2026-12-01T10:00:00Z",
     "rationale": "Why this external evidence is approved for this machine"
   }
   ```

2. Inspect `reportedTarget`, selected machine/release, source hash, every rule
   outcome, omitted rules and `changes`. The preview performs no writes.
3. `POST /api/export/assessments/import` with the **identical input**, returned
   `previewHash`, and `confirmed: true`. Any intervening machine, release,
   control, finding or shared-human-answer change invalidates the preview.
4. The response includes a persistent `receiptId`.
   `GET /api/export/assessments/{machineId}/imports/{receiptId}` returns the
   original source and receipt, scoped by `dashboard:read` for that machine.

Both POST operations require machine-scoped `findings:write`. Content is
limited to 10 MiB UTF-8 per file and the JSON transport to 21 MiB. Exactly one
benchmark/result is accepted per request; split multi-target/multi-release
scanner files into explicit requests rather than guessing their scope.

Supported inputs: native CKLB 1.0 / legacy unversioned CKLB via the existing
lossless parser; legacy CKL CHECKLIST; XCCDF 1.2 standalone TestResult or a
Benchmark containing exactly one TestResult. Benchmark ID, full version/release,
vulnerability and exact rule revision must match installed content. Optional
embedded source hashes must also match. Unknown/duplicate rules, conflicting
metadata, foreign namespaces, DTD/entities/includes, impossible/future dates,
timezone-ambiguous dates and unsupported statuses are rejected.

XCCDF dates come from the report's per-rule timestamp or its assessment end
time. CKL/CKLB ordinarily have no reliable standardized observation timestamp:
the uploader must assert `observedAt` to apply those rows. This assertion and
its actor are recorded, not silently equated with a successful fresh scan.
Retained observation annotations in this application's own exports take
precedence over uploader dates, including explicitly missing dates.

### Precedence and atomicity

- Existing machine/pool/platform human decisions (`manual`, `stig-manager`,
  or a manual-answer scope) always win.
- Undated incoming rows are not applied.
- Ambiguous duplicate persisted findings are surfaced and left unchanged.
- Newer **or equal-time** observations always win.
- Higher-fidelity sources always win. External XCCDF is conservatively `scap`
  (90), below PowerSTIG (100) / SCC (95), equal to OpenSCAP (90).
  CKL/CKLB are `external-checklist` (30): their file format alone does not prove
  scanner execution or a human decision.
- Omitted rules are unchanged; no implicit deletion or cross-release carryover.
- Imported evidence is never classified as `manual` or `publisherVerified`.
  Its success/exclusion still expires after 90 days.

Confirmation rechecks the preview under native remote-assessment, hierarchy
and checklist locks, then commits findings, source receipt, score and
before/after actor/correlation/IP audit records in one transaction. Audit
failure rolls everything back. Original source documents remain in
`external_assessment_imports`; database triggers reject UPDATE, DELETE and
TRUNCATE, and no update/delete API is exposed. Finding-history
triggers apply in the same transaction when the parent history migration is
installed. Retention for these immutable assessment receipts is not inferred
from the separate experimental checklist-workspace retention policy.

## Authoritative local verification

Unmodified schemas are vendored under
`backend/tests/fixtures/interchange/schemas` from:

- <https://csrc.nist.gov/schema/xccdf/1.2/xccdf_1.2.xsd>
- <https://csrc.nist.gov/schema/cpe/2.3/cpe-language_2.3.xsd>
- <https://csrc.nist.gov/schema/cpe/2.3/cpe-naming_2.3.xsd>
- <https://www.w3.org/2009/01/xml.xsd>
- <https://github.com/usnistgov/OSCAL/releases/download/v1.1.3/oscal_assessment-results_schema.json>

The schema test requires Python `lxml`, `jsonschema`, and `regex` (OSCAL uses
Unicode-property regular expressions unsupported by Python's built-in `re`).
All schema dependencies resolve locally, with network access disabled.

```powershell
python -m pip install lxml jsonschema regex
$env:INTERCHANGE_SCHEMA_VALIDATION = 'true'
npm test --workspace backend -- --runInBand --runTestsByPath src\__tests__\assessmentSchemas.test.ts
```

PostgreSQL atomicity/migration/lock tests are opt-in using a **dedicated**
database named `stig_interchange_validation`:

```powershell
$env:INTERCHANGE_TEST_DATABASE_URL = 'postgresql://test-user@127.0.0.1:55484/stig_interchange_validation'
npm test --workspace backend -- --runInBand --runTestsByPath tests\integration\assessmentInterchange.postgres.test.ts
```

The local checks validate schema behavior and native-parser round trips, not
live latest SCC execution or a latest STIG Viewer open/save acceptance cycle.
Those desktop-tool acceptance tests remain required before claiming that
interoperability. Nothing in this workflow executes Azure actions or updates
PowerSTIG.

## Application integration

`ExternalAssessmentImportEntity` is registered in the application data source.
The normal compiled migration discovery runs
`ExternalAssessmentInterchange1700000030000` for existing databases. Fresh
databases create equivalent foreign keys/indexes from entity metadata, install
the append-only receipt triggers explicitly, then record migrations as applied.

No separate route mount or runtime environment variable is needed. The default
1 MiB JSON-parser bypass includes only these exact import paths:

```typescript
if (/^\/api\/export\/assessments\/(?:import-preview|import)$/.test(req.path)) return next();
```

The export router authenticates/authorizes the upload before its own 21 MiB
parser, then performs a second, machine-scoped authorization after parsing.
The central canonical `FindingSource` list declares `external-checklist` with
fidelity **30**, without elevating it to an authoritative human decision.
The public routes and schemas are documented in `backend/openapi.yaml`.
