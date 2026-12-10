# Outstanding work and human unblock actions

Updated: 2026-12-10. This is a local development handoff, not a production
certification, deployment approval, or claim that all Azure resources have an
automatic STIG evaluator.

## Current boundaries

- Assets must be Azure-native or explicitly Azure Arc-connected. Discovery is
  not compliance, and missing evidence never implies a pass or Not Applicable.
- New content must have genuine, independently verified publisher signatures.
  Team signing, reviewer approval, HTTPS and locally computed hashes are not
  substitutes.
- PowerSTIG maintenance, updating its rule content and automatic module upgrades
  remain out of scope. The supported evaluator is still pinned to 4.30.0.
- Human assessments remain authoritative. Automated evidence expires after
  90 days; retaining evidence does not make it current indefinitely.
- Current live Azure permission is read-only. Publishing the next GitHub release
  is authorized, but no Azure deployment, resource creation, live assessment,
  GPO change or VM shutdown is authorized.
- The Azure operating budget is $150/month. No new spend was approved here.

## What this development pass added

The Windows PowerSTIG execution path no longer treats a native VM stderr
message as an exit code or relies on console output to carry an entire audit.

- Both native Windows VMs and Arc use documented managed Run Command resources.
  The backend requires actual execution success and an explicit zero exit code;
  provisioning success alone is insufficient.
- Native VM status requests explicitly expand `instanceView`.
- Full results use private Azure Blob storage, reusing the Linux transport's
  storage/account/cloud/private-container checks.
- Each run gets a unique `powerstig/<run-id>/audit.json` destination and a
  short-lived, HTTPS-only, blob-scoped create/write SAS. The URI is delivered
  through ARM `protectedParameters`, not embedded in script source.
- Results must be valid UTF-8 and structured audit JSON, at most 16 MiB, with
  matching machine ID, run ID and exact benchmark/release. Reads are ETag-bound
  and length-checked; there is no console fallback.
- Guest observation time must be within five minutes of the current run window.
  Findings retain the observation time rather than restarting their freshness
  clock at ingestion.
- Filtered single-rule results remain an array. Legacy gzip output remains
  readable with a bounded decompression limit.
- The Bicep execution role now includes native managed Run Command read/write.
  This is a source change only; existing Azure role assignments were not changed.

Earlier local work also implemented Guest Configuration report ingestion,
inventory-linked checklist filtering, opt-in retention, append-only finding
history, assessment import/export workflows, reviewed exact-release Linux SCAP
execution, broad product inventory, and explicit Windows Chrome/Edge/Firefox
evaluator selection. Those implementations are not blanket live qualification.

See the [README](README.md) for supported releases and operational contracts.
This handoff accompanies the v0.7.0 release candidate. Publishing downloadable
test artifacts does not close the live qualification or human approval gates.

## Human help: prioritized actions

### H1. Obtain actual publisher trust material - activation blocker

**Owner:** compliance/content lead and the actual content publisher.

**Why help is required:** no genuine compatible publisher manifest/key feed has
been established. Code cannot safely invent a publisher key or turn an unsigned
download into publisher-authenticated evidence.

**Provide or arrange:**

1. An authoritative publisher distribution/signature specification and a genuine
   signed sample for each relevant artifact family: manual STIG archives,
   executable SCAP XML and the pinned PowerSTIG package.
2. Independently authenticated publisher public keys or certificate chains,
   identifiers, approved distribution origins, and a rotation/revocation contact
   or process. Never provide private signing keys.
3. If the publisher supports the implemented compact-JWS contract, the actual
   approved manifest URL and public trust anchors for
   `STIG_PUBLISHER_MANIFEST_URL` and `STIG_PUBLISHER_TRUST_JSON`.
4. If the publisher instead supplies native signatures, the genuine signed bytes,
   chain and verification rules. Engineering must implement and test a compatible
   verifier; repackaging or team-resigning does not satisfy this requirement.

**Acceptance:** a real published artifact verifies end-to-end, while tampered
bytes, wrong benchmark/release, expired proof and revoked/unknown keys block
activation. Prior active content and historical evidence remain intact.

**Until then:** new activation and affected automatic assessments stay blocked.
This is not resolved by granting more Azure permissions.

### H2. Authorize a small live Azure/Arc assessment pilot - execution blocker

**Owner:** Azure subscription/resource owners and the security approver.

**Provide an explicit authorization containing:**

- Target subscription/resource-group/resource IDs and an approved test window.
- Which actions are permitted: deploying the local build, updating scoped RBAC,
  creating per-run managed Run Command resources, using private artifact storage,
  and running audit-only guest scripts.
- Windows and Linux test hosts. Include both native VMs and Arc-connected hosts
  if both execution paths are to be qualified.
- Permitted temporary resources/spend, cleanup owner and rollback expectations.
  Do not assume permission to start, stop, replace or reprovision existing VMs.

No Arc host was available in the prior read-only inventory check. That was a
past observation, not a current inventory guarantee. An owner must supply an
existing approved Arc target or authorize onboarding one; the app must not
silently replace Arc with an unmanaged direct-host connection.

**Acceptance:** retain run IDs and full artifacts from successful native/Arc
Windows and Linux audits, compare findings to the guest state, and exercise
offline, permission-denied, timeout, missing-tool and failed-upload cases.
Use more than 4 KiB of Windows results and confirm the final rule is retained.
Confirm no configuration was applied and no failed run reports successful
evidence. Local mocks and generated-script parsing do not close this gate.

### H3. Prepare runtime permissions, private storage and guest prerequisites

**Owner:** Azure/storage/network administrators and host administrators.

**Required setup for approved Windows targets:**

- Backend identity: machine read and target-scoped
  `Microsoft.Compute/virtualMachines/runCommands/read` and `/write`, or
  `Microsoft.HybridCompute/machines/runcommands/read` and `/write` for Arc.
  The legacy native `runCommand/action` grant alone is no longer sufficient.
- Inventory must include the exact resource identity and Azure location.
- Agents must support managed Run Command; provision the pinned PowerSTIG
  4.30.0 and required DSC dependencies from approved sources.
- Browser assessments never install/update PowerSTIG. For an audit-only pilot,
  also set `POWERSTIG_ALLOW_INSTALL=false` so OS audits cannot bootstrap it.
- Allow the guest and backend to reach the approved Azure Blob endpoint over
  HTTPS. Validate DNS, private-endpoint routing/firewall rules and guest clocks.
- Firefox currently supports only the standard 64-bit Program Files installation
  and requires passing autoconfiguration prerequisites. Custom, portable,
  per-user or ambiguous installations need external/manual evidence.

**Shared artifact storage:**

- Configure `AZURE_STORAGE_ACCOUNT_NAME` and the correct `AZURE_CLOUD`, or an
  approved account-key connection string in secret storage. Do not commit keys.
- Use a private `stig-scan-results` container. Backend identity needs Blob
  read/write/container access and user-delegation-key permission; the existing
  real-mode Bicep grants Blob Data Contributor at the artifact-account scope.
- Demo deployments do not provision this artifact account. Existing deployments
  must be updated deliberately; editing local Bicep does not change Azure.
- Approve retention for `powerstig/` and `oscap/` artifacts separately from
  checklist retention. SAS expiry only expires access, not stored evidence.
- Approve an operational process for inspecting and eventually cleaning retained
  Run Command resources. The application does not delete arbitrary commands.

**Linux-specific:** preinstall `oscap`, `curl`, `sha256sum`, `python3` and
`timeout`; allow the owned CustomScript handler and scoped extension read/write.
Existing incompatible/unowned extensions must be resolved by their owner,
not overwritten by the app.

**Acceptance:** least-privilege pilot succeeds; missing storage, public
containers, bad scope/identity, missing tools and blocked network paths fail
explicitly. Verify no SAS, connection string or bearer token appears in stored
scan errors or application logs.

### H4. Supply latest SCC/STIG Viewer acceptance evidence

**Owner:** assessment team with approved access to the actual desktop tools.

**Provide or perform:**

1. Record the exact latest approved SCC and STIG Viewer versions and obtain
   sanitized, approved fixtures generated by those versions. Keep real
   assessment data inside its authorized boundary.
2. Test actual CKL/CKLB imports, unchanged exports and changed exports in the
   latest Viewer: open without repair prompts, inspect, save and reopen.
3. For cross-checklist edits, select an explicit subset, change status/Finding
   Details/Comments, export, and verify selected targets changed while
   unselected targets, unknown fields, UUIDs and host metadata did not.
4. Test supported SCC XCCDF inputs with explicit machine and exact release
   selection. Confirm omitted rules stay unchanged, wrong targets/releases
   fail, and human decisions are preserved.
5. If OSCAL is required, supply the real assessment-plan reference and the
   receiving system's acceptance requirements. Do not invent a plan URL.

**Acceptance:** keep tool versions, fixture hashes and results for each round
trip and have an assessor sign off. Structural/schema and synthetic browser
tests are supporting evidence, not desktop-tool certification.

**Until then:** the original CKLB workspace remains experimental and
disabled by default. Deliberate test-boundary enablement requires both backend
`CKLB_WORKSPACE_ENABLED` and the corresponding frontend flag/runtime setting.
An automatic SCC runner is not implemented.

### H5. Approve content/applicability decisions and inventory sources

**Owner:** STIG assessors, product owners and existing monitoring owners.

- Identify required products, exact installed versions, instance/host scope,
  applicable benchmarks and exact required releases. Confirm uncertain
  observations; names alone are not authorization to run an evaluator.
- Supply access to existing Machine Configuration inventory or approved existing
  Log Analytics `ConfigurationData` workspaces. Set
  `PRODUCT_INVENTORY_WORKSPACE_IDS` only for authorized existing workspaces.
  The app does not install agents or enable collection on its own.
- For Linux, obtain publisher-authenticated self-contained executable SCAP
  content, select the real profile, review exact-release rule mappings and
  explicitly approve coverage/uncovered requirements.
- For browser audits, explicitly approve host-wide applicability and the
  preinstalled evaluator. Multiple instances, stale/undated inventory and
  unsupported releases remain blocked.
- Choose release discovery/activation policy after H1 is satisfied. The service
  supports hourly catalog checks by default; `sample.env` deliberately contains
  slower/manual overrides. Inspect actual configured cron values, including
  `STIG_IMPORT_CRON`, rather than assuming a monthly/quarterly default.

**Acceptance:** a new quarterly release is discovered, verified and staged;
review its diff and activate according to policy. Required coverage changes to
that exact release. If no compatible evaluator exists, it stays unevaluated:
the app must not fall back to an older release or update PowerSTIG automatically.

### H6. Approve retention, evidence access and recovery policy

**Owner:** information owner, records/compliance staff and database/storage owner.

- Approve whether to enable `CHECKLIST_RETENTION_ENABLED`. It is off by default.
  Current policy archives after 365 inactive days and allows at least a 30-day
  archive/restore window before purging original checklist/rule content.
- Confirm legal-hold owners, hold/release procedures, restore authority and
  required reasons. Review candidate counts before enablement.
- Decide retention for append-only finding history, import receipts, audit and
  batch before/after evidence, private scan artifacts, backups and exports.
  Checklist purge does not erase those other records.
- Approve capacity planning, encryption/access boundaries, backup schedules,
  recovery point/time requirements and a restore-test window.
- Reconcile storage lifecycle policies with legal holds and evidence obligations;
  do not apply a blanket artifact deletion rule without this review.

**Acceptance:** exercise archive, hold, restore, purge and database restore in an
approved nonproduction boundary. Demonstrate retained audit/history and prevent
held data from being deleted. Retention and 90-day compliance freshness are
different controls.

### H7. Validate real identity and external integrations

**Owner:** Entra administrators, eMASS/GPO/integration owners and assessors.

- Supply approved test identities for admin/operator/auditor and scoped readers.
  Verify Entra claims, explicit resource scopes and denial of cross-boundary
  read/edit/export operations. Never post credentials or tokens into this file.
- For eMASS, provide a permitted test endpoint/system, PKI/mTLS provisioning
  through approved secret storage, and explicit permission for test writes.
  Confirm imported POA&M/CKLB semantics with the receiving owner.
- For GPO lifecycle qualification, provide an approved test domain, dedicated
  test OUs and correctly separated agent identities/approvers. Agree on soak,
  exceptions, drift and rollback tests before any production-domain action.
- If Teams/SIEM delivery is required, provide an approved test destination and
  confirm delivery and redaction. Source-code integration is not delivery proof.

**Acceptance:** record real success/denial/rollback results with the integration
owner. Multi-subscription discovery does not establish a separately isolated
multi-customer/multi-tenant SaaS product.

### H8. Approve production size, budget and release

**Owner:** product owner, operations and repository/release administrators.

- Agree on fleet size, concurrent users, p95 latency targets and maximum scan/
  reassessment completion times. Existing synthetic development timings are not
  production SLAs; 10,000-asset/100-asset p95 targets have not been qualified.
- Choose representative datasets and authorize load/restore testing separately
  from production operation.
- Review a current Azure cost estimate against the $150/month cap, including
  existing VMs, database, App Service, telemetry and artifact growth. Prior
  month-to-date costs are neither a forecast nor a budget guarantee.
- Approve a release candidate, migration/backups/rollback plan, staging deployment
  and smoke-test window. A published test release is not production deployment
  authorization.
- Rerun dependency/advisory checks from an approved reachable registry before
  release. Earlier advisory requests failed with rate-limit/TLS errors; no
  current clean vulnerability-audit result is claimed. Do not disable TLS
  verification to get a successful-looking audit.

**Acceptance:** required tests and staged migration/restore/smoke checks pass,
tool/content acceptance evidence is attached, forecast is approved, and an owner
explicitly authorizes publishing/deployment. No production changes are implied
by authorizing further local development.

## Engineering work still open - not all of this requires human help

These are real implementation/qualification gaps, not reasons to ask an
operator to invent technical behavior or call the product complete.

| Priority | Work | Human dependency |
|---|---|---|
| P0 | Real publisher-format integration if genuine material does not match the current manifest protocol; verify rotation/revocation against actual artifacts. | H1 trust material. |
| P1 | Complete Windows ingestion atomicity and rule-level aggregation hardening. The DSC parser saves results/findings sequentially; add rollback and mixed-resource outcome tests, not just transport tests. | Local engineering can continue; real guest cases help qualify it. |
| P1 | Broader product-specific evaluators for Windows applications, services/server roles and Linux products without a compatible reviewed SCAP pack. | Exact-release content, applicability decisions and approved test fixtures. |
| P1 | Instance-scoped database, network-appliance and Azure PaaS STIG evaluation. Broad ARG inventory does not implement these evaluators. Maintain Azure/Arc scope and fail closed for unsupported targets. | Product-specific access/test scope and authoritative rule semantics. |
| P1 | Close latest SCC/Viewer compatibility defects found in H4 and qualify full real Azure/Arc assessment paths in H2/H3. | Actual tools, fixtures and execution authorization. |
| P2 | Automatic SCC execution/binary release discovery and scanner qualification, if retained in the desired product scope. No automatic scanner/module upgrade is currently promised. | Approved binaries, licensing/distribution guidance and test hosts. |
| P2 | Container/image STIG coverage beyond current inventory/posture observations. Defender/CVE visibility alone is not image STIG evaluation. | Approved image registry/test images and rule/content sources. |
| P2 | Complete a cATO body-of-evidence package generator and receiving-system validation; six assessment export formats are not a finished SSP/SAR document generator. | Approved templates, required content and assessor acceptance. |
| P2 | Qualify fleet-scale performance, recovery, sovereign-cloud execution, integration delivery and production observability against agreed targets. | H7/H8 environment, budget and measurable acceptance criteria. |
| Decision-dependent | Separately isolated multi-customer tenant support, if required. The current single-tenant Entra model is not a validated MSP isolation architecture. | Explicit product requirement and tenant-isolation design approval. |

PowerSTIG maintenance is deliberately excluded, not an item to quietly resume.
Unsupported controls remain Not Reviewed and can use existing external/manual
evidence workflows while evaluators are developed.

## Suggested unblock order

1. Start H1 with the publisher/content owner; this is the central content trust
   blocker and may require an upstream distribution decision.
2. In parallel, obtain H2 pilot authorization, H3 prerequisites and H4 sanitized
   desktop-tool fixtures. None authorizes unrestricted subscription changes.
3. Complete H5/H6 decisions before unattended activation or destructive retention.
4. Close remaining engineering and live/tool defects; complete H7/H8 gates.
5. Review the release candidate together, then separately authorize publication.

## Validation evidence and limits

Verified in this pass:

- v0.7.0 packaging checks: the full local backend suite passed **726 tests**;
  55 opt-in PostgreSQL/schema tests were skipped in that invocation. These are
  not additional to the focused test count below. Release-wide lint/build and
  five isolated product-review Chromium workflows also passed.
- The portal ARM template was regenerated from Bicep and semantic parity checked,
  including Hot LRS audit storage, private container, identity settings/role and
  native managed Run Command permissions. README cost examples now use verified
  East US retail storage meters and explicit retention/operation assumptions.
- The local production-dependency advisory request again received HTTP 429 from
  the configured package proxy. Use the published commit's CI audit result;
  the local failure is not a clean vulnerability report.
- **163 tests passed across seven targeted backend suites.**
- Full shared/frontend/backend production build passed.
- Updated Bicep compiled without deployment; existing template warnings remain.
- Scoped lint passed with two pre-existing unused-import warnings.
- Five generated Windows audit scripts parsed successfully. Isolated mocked
  upload/filter checks verified single-rule array shape, full JSON transfer and
  redacted upload failure, without executing an audit or making network requests.
- This report's eight human-action sections, ASCII encoding and seven local
  implementation/documentation links were checked.

This pass adds focused mocked-ARM/private-Blob tests for both native and Arc
Windows paths, including results larger than console limits, exact 16 MiB and
five-minute clock boundaries, mismatched/replayed evidence, failed execution,
timeouts and credential-safe failures. The shared storage refactor is covered
by the existing Linux private-transport tests.

Run the targeted suites from the repository root:

```powershell
npm test --workspace=backend -- --runInBand --silent --runTestsByPath src\__tests__\stigAssessmentService.test.ts src\__tests__\openScapRunner.test.ts src\__tests__\dscResultParser.test.ts src\__tests__\stigReassessmentQueue.test.ts src\__tests__\productCoverage.test.ts src\__tests__\powerStigSupport.test.ts src\__tests__\productsRoutes.test.ts
npm run build --workspace=backend
```

Generated PowerShell must also parse in Windows PowerShell, and isolated
synthetic guards/upload handling can be checked without executing an audit.
No live Azure/Arc execution, desktop SCC/Viewer certification or fleet-scale
SLA qualification was performed in this development pass.

Related implementation:
[Windows runner](backend/src/scanning/powerStigRunner.ts),
[private storage](backend/src/scanning/privateAuditStorage.ts),
[result parser](backend/src/scanning/dscResultParser.ts),
[scoped execution role](infra/modules/remediationAccess.bicep),
[checklist compatibility contract](docs/cross-checklist-assessment-plan.md),
[assessment interchange](docs/assessment-interchange.md).
