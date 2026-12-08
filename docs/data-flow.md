# Data Flow

This document describes how data moves through the Azure STIG Dashboard at every stage.

---

## 1. Ingestion — Azure → Database

> **Pull model, not real-time.** The dashboard reads from the database; the
> findings are refreshed only when evidence is collected or reviewed. Activating
> newer STIG content also changes the required denominator immediately, without
> pretending that machines have already been evaluated against it. Scans are triggered manually
> (`POST /api/scan/trigger`) or by the optional recurring scheduler
> (`SCAN_SCHEDULE_ENABLED=true`, cadence via `SCAN_CRON_SCHEDULE` —
> [`scanScheduler.ts`](../backend/src/scanning/scanScheduler.ts), off by default).
> Each run is a batch pull whose cost scales with fleet size; overlapping runs
> are skipped. On a new deployment coverage fills in **gradually** — inventory on
> the first run, Policy/Defender posture once Azure finishes evaluating
> (source-dependent delays), and guest evidence only after successful applicable
> assessments or collected Guest Configuration reports. No fixed rule-coverage
> percentage or real-time guest-change detection is guaranteed.
> The overview refreshes stored results every 30 seconds; this is not the
> collection cadence. The backend policy and independent Function timers govern
> collection. See README "Agentless monitoring and overview drilldowns".

### Content updates and baseline reassessments

The backend checks the DISA catalog hourly and at startup. By default it stages,
strictly validates, and activates newer releases for installed active benchmark
families. `STIG_AUTO_IMPORT=false` preserves manual approval;
`STIG_IMPORT_CRON` can retain a separate activation window. Identity/version
matching, duplicate-rule rejection, a pinned artifact hash, transactional
activation, and PostgreSQL locks prevent ambiguous, partial, downgraded, or
concurrent activation. Failed staging/application is persisted and visible.
The update-cycle audit records success, partial errors, and interrupted checks.

`stig_assessment_jobs` is a durable per-machine/per-version queue. A minute
worker reconciles active inventory with required OS releases, including after
restart, and processes up to five due jobs sequentially. Compatible Windows
assessments run through existing VM/Arc Run Command. Offline/unsupported releases
remain blocked and retry hourly; actual scan failures retry hourly. A shared
assessment lock also covers manual/comprehensive in-guest audits. Superseded
or inactive-machine work is not executed. Queue failures do not manufacture
passing findings.
PowerSTIG uses the current reference test's detailed resource states, not
`Get-DscConfigurationStatus` history; it does not apply the reference configuration.

The overview links to release/assessment health in STIG Library, including
filtered, paginated outstanding jobs and each affected machine. A successful
scanner run is not full rule coverage. Scanner binary updates, executable Linux
content, Arc Guest Configuration collection, and prompt ongoing drift
collection are separate work still required; this queue is baseline
reassessment, not a continuous host monitor.

```
Trigger (scheduler / POST /api/scan/trigger)
  │
  ▼
ScanOrchestrator.runScan(options)
  ├─ ResourceGraphConnector.scan()
  │     Azure Resource Graph API → list VMs, resource groups, tags
  │     Normalised → Machine[] records (hostname, OS, resourceId, ...)
  │
  ├─ PolicyConnector.scan()
  │     Azure Policy complianceStates API
  │     → per-resource compliance state for each policy assignment
  │     → mapped to Control.azurePolicyId
  │
  ├─ DefenderConnector.scan()
  │     Microsoft Defender for Cloud assessments API
  │     → security recommendations with severity
  │     → mapped to Control.defenderRuleId
  │
  ├─ Guest Configuration ingestion (ingestGuestConfiguration)
  │     Azure Guest Configuration assignment reports API
  │     → per-VM in-guest DSC compliance (registry, audit policy, services, …)
  │     → version-scoped rule evidence; native VM report ingestion currently
  │       does not collect Arc assignment reports
  │     → set GUEST_CONFIG_INGEST=off to skip when GC is not deployed
  │
  └─ ARMConnector.scan()
        Azure Compute API → VM details, OS info, extension list
        Checks: GuestConfiguration agent present, MMA/AMA agent

  All results merged into ScanResult {
    machines[], findings[], controls[], metadata
  }

ScanOrchestrator.persistResults()
  ├─ upsert Machine rows (resourceId = PK equivalent)
  ├─ upsert Finding rows (machineId + controlId = composite key)
  │     ▸ Best-source precedence: the highest-fidelity source wins; a weaker
  │       signal (Policy/Defender) never downgrades a stronger in-guest result,
  │       and no automated scan overwrites a human reviewer's decision.
  │       See backend/src/scanning/sourceFidelity.ts
  ├─ update Scan record (status, summary counts recomputed from DB)
  └─ append AuditLog entry
```

**Source precedence (fidelity, highest first):** `manual`/`stig-manager`
(human) ▸ `powerstig` ▸ `scc` ▸ `openscap`/`scap` ▸ `guest-configuration` ▸
`defender` ▸ `azure-policy` ▸ `resource-graph`. In-guest scanners read actual OS
state and outrank cloud-plane connectors, which only cover a thin slice of a
STIG. Guest Configuration (or the PowerSTIG/SCAP Run Command path) is required
for guest rule evidence, but does not establish full coverage by itself. Older
stronger-source findings can still block newer weaker-source observations; source
precedence is not a freshness guarantee.

**Mock mode** (`MOCK_MODE=true`): connectors return pre-seeded data from
`mockSeed.ts` without making any HTTP calls.

---

## 2. Control Mapping — Azure Artefacts → STIG IDs

```
Raw finding from Policy/Defender connector
  └─ policyDefinitionId or defenderRuleId
       │
       ▼
ControlMapping table  (control_mappings)
  ├─ sourceType + sourceId  → controlId   (confidence 1 = direct, 2 = transitive)
  └─ populated by backend/src/data/controlMappingSeeder.ts

Control record
  ├─ stigId            (e.g. WN10-AU-000005)
  ├─ vulnId            (e.g. V-220700)
  ├─ ruleId            (e.g. SV-220700r849121_rule)
  ├─ ccis[]            (e.g. CCI-000130) ──┐
  ├─ severity          (CAT I / II / III)  │ transitive expansion
  ├─ title             (short description)  │
  └─ checkText / fixText (STIG procedures)  │
                                            ▼
                                CCI → NIST 800-53 (cciNistMapping.ts)
                                            ▼
                                NIST control → Azure Policy (nistAzurePolicyMap.ts
                                  + scripts/build-nist-policy-map.ps1 overlay)
```

**How the mapping table is built** (`controlMappingSeeder.rebuildControlMappings`,
run automatically after each STIG import and via `POST /api/controls/mappings/rebuild`):

1. **Direct (confidence 1)** — explicit STIG-rule → Azure source pairs from the
   operator-maintained `docs/example-mapping.json` (or `CONTROL_MAPPING_FILE`) and
   from each Control's `azurePolicyIds` / `defenderRuleIds` columns.
2. **Transitive (confidence 2)** — every rule carries CCIs; CCIs resolve to NIST
   800-53 controls; any Azure source known for that NIST control is fanned out to
   all rules sharing it. A few authoritative direct mappings thereby cover
   hundreds of related controls.

The authoritative NIST → Azure Policy data is Microsoft's built-in
"NIST SP 800-53 Rev. 5" initiative; regenerate the exact GUIDs from your tenant
with `scripts/build-nist-policy-map.ps1`. Check current coverage at
`GET /api/controls/mappings/coverage`. See `docs/example-mapping.json` for the
direct-mapping file shape.

---

## 3. Dashboard — Database → Frontend

```
Browser loads /dashboard
  │
  ├─ GET /api/hierarchy/kpis + GET /api/hierarchy
  │     └─ Current required-release scores/counts, including missing rules
  ├─ GET /api/machines?pageSize=100
  │     └─ Chart sample; inventory pagination exposes the complete matching set
  │           │
  │           └─ Dashboard KPI cards, BarChart (score per machine)
  │
  ├─ GET /api/scan (latest scan info for header)
  │
  ├─ GET /api/scan/schedule (backend scheduling status, next run, last error)
  └─ Repeat reads every 30 seconds; refresh errors are visible

Overview card → /inventory?findingStatus=open&severity=high (example CAT I)
  ├─ GET /api/machines with the same filters; filtering precedes pagination
  └─ Host link preserves finding filters on /machines/:id

Browser loads /machines/:id
  ├─ GET /api/machines/:id
  │     └─ Current-release Finding[], required benchmarks and missingControls[]
  │        Older/out-of-scope findings are returned separately as historicalFindings[]
  │
  └─ ComplianceDonut + findings DetailsList + per-finding edit Panel
        PATCH /api/machines/:machineId/findings/:findingId
          └─ update status, comments, findingDetails
          └─ AuditLog entry created

Browser loads /groups/:id
  ├─ GET /api/groups                         (id=all → list all RGs)
  └─ GET /api/groups/:id/compliance          (specific RG rollup)
        └─ per-control failing machine count, BarChart
```

---

Current score computation is batched in `loadMachineCompliance`. OS requirements
come from active imported releases independently of scanner capability or Arc
connectivity. Finding control IDs are release-specific: older evidence cannot
satisfy a new release. Missing results count against the score; N/A is excluded;
percentages are truncated, never rounded up to 100. Unknown coverage is labeled,
and database or missing-content failures are surfaced rather than converted to
successful coverage. Applicability remains OS-based, not complete application or
domain-role discovery. Historical snapshots are not retroactively recalculated.

## 4. Export — Database → STIG Viewer file

```
User clicks "Export .ckl" on MachinePage or GroupPage
  │
  ▼
POST /api/export/checklist
  Body: { machineId?, groupId?, format: "ckl"|"json"|"csv", stigTitle, stigVersion }
  │
  ├─ [ckl]  CKLExporter.generateCKL(options)
  │           xml2js.Builder produces XML tree:
  │           <CHECKLIST>
  │             <ASSET> hostname, IP, FQDN, MAC, OS ...
  │             <STIGS>
  │               <iSTIG>
  │                 <STIG_INFO> title, version, classification
  │                 <VULN> × N findings
  │                   <STATUS>   Open | NotAFinding | Not_Applicable | Not_Reviewed
  │                   <FINDING_DETAILS>  operator comments
  │                   <COMMENTS>         additional notes
  │                   <STIG_DATA>        VUID, SV_ID, Rule_ID, Severity, ...
  │           Response: Content-Disposition: attachment; filename=...ckl
  │           Browser triggers file download
  │
  ├─ [json] JSON.stringify(findings[]) → attachment download
  └─ [csv]  CSV row per finding         → attachment download
```

---

## 5. Authentication Flow (MSAL)

```
Browser (un-authenticated)
  └─ MsalProvider + UnauthenticatedTemplate → /login page

User clicks "Sign in with Azure AD"
  └─ useMsal().instance.loginRedirect(loginRequest)
        Azure AD → consent screen → redirect_uri callback
        MSAL stores access_token + id_token in sessionStorage

Authenticated requests
  └─ useApi() hook (Axios instance)
        interceptor: instance.acquireTokenSilent({ scopes: [apiRequest.scopes] })
        sets header:  Authorization: Bearer <access_token>

Backend
  └─ authenticate middleware (auth/jwt.ts JwtValidator — jose + JWKS)
        fetches JWKS from https://login.microsoftonline.com/{tenant}/discovery/v2.0/keys
        verifies signature + aud + iss
        attaches canonical principal (oid, appRoles, groups) to req.principal

  └─ requirePermission('findings:write', scopeByMachineParam('machineId'))
        roleResolver merges app roles + group mappings + role bindings
        into global + per-Collection grants, then can() decides
        403 if the principal lacks the permission in the request's scope
```
