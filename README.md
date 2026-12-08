# Azure STIG Dashboard (Co-Pilot Generated)

A production-ready full-stack TypeScript dashboard for tracking STIG compliance of Azure workloads. Ingests data from Azure Resource Graph, Azure Policy, Microsoft Defender for Cloud, and ARM, normalises findings against STIG controls, and produces STIG Viewer-compatible `.ckl` exports.

### Easiest path — one command

This path works from an otherwise empty subscription. Your Azure account needs:

- **Owner**, or **Contributor** plus **User Access Administrator**, on the target subscription so the script can create resources and grant the dashboard read-only access.
- Permission to create Microsoft Entra app registrations and assign an app role to yourself. **Application Administrator** or **Cloud Application Administrator** is sufficient; some tenants also allow ordinary users to register apps.
- [Azure CLI](https://aka.ms/installazurecli), [Azure Developer CLI](https://aka.ms/install-azd), Git, and PowerShell 7.

Then run:

```pwsh
git clone https://github.com/jstan13/azure-stig-dashboard.git
cd azure-stig-dashboard
./scripts/deploy.ps1 `
  -OrgName <your-org> `
  -ResourceGroupName <resource-group> `
  -Location eastus `
  -TrackedHostCount 1
```

If the preview reports `SubscriptionIsOverQuotaForSku`, choose another region or request an App Service quota increase. Visual Studio subscriptions can have zero workers available in some regions even when credits remain; quota and credit balance are separate limits.

The script signs you in, creates the Entra app registration with the correct API scope, roles, and redirect URI, generates a database password, runs `azd up`, and grants the backend managed identity `Reader` + `Security Reader` at subscription scope. You'll be granted the `admin` role on your own user automatically so the first login works.

The **Application (client) ID**, often shortened to **app ID** or **client ID**, identifies that Entra app registration. It is not your subscription ID, tenant ID, VM ID, or managed-identity object ID. You do not need to create or paste one when using `deploy.ps1`; the script creates it and configures the deployment automatically. The ID is not secret, but the generated client secret is.

Set `-ResourceGroupName` when you want all billable Azure resources in one group for easy test cleanup. The Entra app registration is tenant-scoped rather than resource-group-scoped, so remove it separately after deleting a test deployment:

```pwsh
az group delete --name <resource-group> --yes
$appId = az ad app list --display-name "<your-org> STIG Dashboard" --query "[0].appId" -o tsv
if ($appId) { az ad app delete --id $appId }
```

When it finishes, browse to `https://<your-org>-stig-web.azurewebsites.net` and sign in.

### Deploy to Azure (portal wizard)

Prefer clicking a button? Use these. They run the same Bicep template. The tenant is detected from the subscription you pick, so you only supply an app registration client ID and secret — run `./scripts/create-app-registration.ps1 -OrgName <your-org>` first to create one and print those values. Turning on **demo mode** in the wizard skips the sign-in page entirely.

| Cloud | Button |
|---|---|
| **Azure Commercial** (`portal.azure.com`) | [![Deploy to Azure](https://raw.githubusercontent.com/Azure/azure-quickstart-templates/master/1-CONTRIBUTION-GUIDE/images/deploytoazure.svg)](https://portal.azure.com/#create/Microsoft.Template/uri/https%3A%2F%2Fraw.githubusercontent.com%2Fjstan13%2Fazure-stig-dashboard%2Fdeploy-templates%2Flatest%2Fazuredeploy.json/createUIDefinitionUri/https%3A%2F%2Fraw.githubusercontent.com%2Fjstan13%2Fazure-stig-dashboard%2Fdeploy-templates%2Flatest%2FcreateUiDefinition.json) |
| **Azure US Government** (`portal.azure.us`) | [![Deploy to Azure US Gov](https://raw.githubusercontent.com/Azure/azure-quickstart-templates/master/1-CONTRIBUTION-GUIDE/images/deploytoazuregov.svg)](https://portal.azure.us/#create/Microsoft.Template/uri/https%3A%2F%2Fraw.githubusercontent.com%2Fjstan13%2Fazure-stig-dashboard%2Fdeploy-templates%2Flatest%2Fazuredeploy.json/createUIDefinitionUri/https%3A%2F%2Fraw.githubusercontent.com%2Fjstan13%2Fazure-stig-dashboard%2Fdeploy-templates%2Flatest%2FcreateUiDefinition.json) |

> Badge art comes from `Azure/azure-quickstart-templates`, not `aka.ms/deploytoazuregovbutton` — that short link was retired and now redirects to Bing, which GitHub renders as a broken image.

> The buttons load `deploy-templates/latest/`, a branch the release workflow rewrites on every tag with the exact template it attached to that release. It exists because the Azure portal fetches the template from your browser and GitHub's release-asset downloads answer without CORS headers, which the browser blocks; `raw.githubusercontent.com` sends them. Per-release copies live alongside it at `deploy-templates/<tag>/`, and the same files stay attached to each GitHub Release.

> Each release ships a fresh `azuredeploy.json` whose container image parameters are pinned to immutable `@sha256:<digest>` references built by GitHub Actions and signed via Sigstore cosign (keyless OIDC). Deployers can independently verify the signatures before deploying — see [docs/verifying-releases.md](docs/verifying-releases.md).

> The portal path runs the app **from those container images** (App Service pulls them straight from `ghcr.io`) and the scheduler Function from the `scheduler.zip` asset attached to the release — no source build, no `azd` required. The `azd` path leaves the image parameters empty and deploys from source instead.

> **Repo owners / forkers:** the `stig-backend` and `stig-frontend` GHCR packages must be set to **Public** (repo → Packages → package → *Package settings* → *Change visibility*). App Service pulls them anonymously, so a private package leaves both Web Apps stuck on image-pull errors. The release workflow verifies this and fails the release if either package is private.

> The two buttons load the **same** template + UI definition; the difference is which sovereign portal hosts the deployment blade. Choose the one matching the cloud your tenant lives in. Inside the wizard you can still pick `AzureCloud`, `AzureUSGovernment`, or `AzureUSGovernmentDoD` — the template will adjust App Service hostnames (`.azurewebsites.net` vs `.azurewebsites.us`), the PostgreSQL DNS zone, and the Microsoft Entra authority (`login.microsoftonline.com` vs `login.microsoftonline.us`) accordingly.

> If you forked this repo, replace `jstan13/azure-stig-dashboard` in the URLs above with `<your-org>/<your-repo>` and cut your own tagged release (`git tag v1.0.0 && git push origin v1.0.0`). The release workflow does the rest.

---

## Table of Contents

1. [Architecture overview](#architecture-overview)
2. [Features](#features)
3. [Quick start — mock mode (no Azure required)](#quick-start--mock-mode)
4. [One-click Deploy to Azure](#one-click-deploy-to-azure)
5. [Deploy with `azd up` (recommended for prod)](#deploy-with-azd-up-recommended-for-prod)
6. [Sizing & monthly cost estimates](#sizing--monthly-cost-estimates)
7. [Where this fits in your STIG toolchain](#where-this-fits-in-your-stig-toolchain)
8. [Using the dashboard](#using-the-dashboard)
9. [Azure AD app registration](#azure-ad-app-registration)
10. [GitHub Secrets configuration](#github-secrets-configuration)
11. [Local development — real Azure data](#local-development--real-azure-data)
12. [Database migrations](#database-migrations)
13. [Running tests](#running-tests)
14. [Project structure](#project-structure)
15. [API reference](#api-reference)
16. [Export formats](#export-formats)
17. [Contributing](#contributing)
18. [Security](#security)
19. [License](#license)

---

## Architecture overview

```
React (Fluent UI + MSAL.js)
        │  HTTPS + Azure AD JWT
        ▼
Express API (Node 22 / TypeScript)
  ├── Azure Resource Graph connector
  ├── Azure Policy connector
  ├── Defender for Cloud connector (assessments + sub-assessments)
  ├── ARM connector
  ├── eMASS v3 REST connector (mTLS)
  └── CKL / CKLB / JSON / CSV exporters
        │
        ▼
PostgreSQL 16 (TypeORM)
        │
Azure Functions (timer)  ── nightly scan + 6 h drift check → Teams
Log Analytics workspace  ── SIEM forwarding (Sentinel / Splunk)
Azure AD                 ── Auth tokens + Function MI -> backend
App Insights             ── Telemetry
```

Full details: [docs/architecture.md](docs/architecture.md) · [docs/data-flow.md](docs/data-flow.md)

---

## Features

| Area | Details |
|------|---------|
| **Auth** | MSAL.js v3 (SPA) + express-jwt RBAC (admin / operator / auditor) |
| **Ingestion** | Resource Graph · Policy compliance states · Defender assessments · ARM VM metadata · **Azure Arc-connected machines** |
| **Data model** | 13 TypeORM entities: Machine, Control, Finding, Scan, Checklist, Exception, AuditLog, … |
| **Dashboard** | Compliance donut, per-machine bar chart, inventory table, audit timeline |
| **Findings** | Per-control status edit, comments, finding details — all logged to audit trail |
| **Cross-checklist assessment (experimental)** | Import CKLBs, compare an exact rule/release, explicitly select hosts, apply one reviewed decision, and download individual CKLBs or a ZIP. PostgreSQL required; disabled by default pending actual SCC/STIG Viewer 3 acceptance. See [workflow](#experimental-cross-checklist-cklb-assessment). |
| **Export** | STIG Viewer `.ckl` XML · JSON · CSV |
| **Mock mode** | `MOCK_MODE=true` — full app with demo data, zero Azure credentials needed (add `ALLOW_MOCK_IN_PRODUCTION=true` alongside `NODE_ENV=production`). Deployed with demo mode on, the template provisions no database server. |
| **Auto-update** | Administration → Updates. Off / notify / install automatically, with per-release approval or unattended ("set and forget"), a maintenance window in your timezone, and automatic rollback if the new version fails its health check. Your database is never redeployed. |
| **CI/CD** | GitHub Actions lint → test → Docker → App Service deploy |
| **IaC** | Bicep + ARM JSON (Deploy-to-Azure button) |

---

## Quick start — mock mode

No Azure subscription or credentials required.

### Docker Compose (recommended)

```bash
git clone https://github.com/YOUR_ORG/azure-stig-dashboard.git
cd azure-stig-dashboard
docker compose up --build
```

| Service  | URL                          |
|----------|------------------------------|
| Frontend | http://localhost              |
| Backend  | http://localhost:3001         |
| API docs | http://localhost:3001/api/docs |

### Local dev servers

**Prerequisites:** Node.js 22.13+, npm 10+

```bash
# Install all workspace dependencies
npm install

# Start backend dev server
cd backend
cp ../sample.env .env          # MOCK_MODE=true already set
npm run dev                    # ts-node + nodemon on :3001

# Start frontend dev server (new terminal)
cd frontend
cp ../sample.env .env          # VITE_MOCK_MODE=true already set
npm run dev                    # Vite on :5173 → proxies /api → :3001
```

Open http://localhost:5173. You are signed in automatically as **Demo Admin** in mock mode.

---

## One-click Deploy to Azure

Click one of the buttons at the top of this README — Commercial uses `portal.azure.com`, US Gov uses `portal.azure.us`. The portal renders a four-step wizard powered by [`infra/createUiDefinition.json`](infra/createUiDefinition.json):

1. **Basics** — Organization name (resource prefix), Azure cloud environment, region, App Service SKU, demo-mode toggle.
2. **Microsoft Entra sign-in** — app registration client ID + secret. The tenant is taken from the subscription you selected, with an override if the registration lives elsewhere. Skipped entirely when demo mode is on, because there is no sign-in to configure.
3. **PostgreSQL** — admin login + complex password. Skipped entirely when demo mode is on, because demo mode serves seeded sample data from memory and no database server is created.
4. **Review + create**.

> The template cannot create the app registration for you: registrations live in Microsoft Entra ID, which ARM templates have no ability to write to. That is what `scripts/create-app-registration.ps1` is for.

The ARM template provisions:

| Resource | SKU / tier |
|---|---|
| App Service Plan | B1 Linux (configurable) |
| Backend App Service | Node 22 LTS |
| Frontend App Service | Node 22 LTS (Vite static bundle) |
| PostgreSQL Flexible Server | Burstable B1ms + `AllowAzureServices` firewall rule (not created in demo mode) |
| Application Insights | Pay-as-you-go |

### Sovereign cloud support (Azure US Gov / DoD)

The deployment has explicit Commercial, Azure Government, and DoD endpoint profiles. Commercial Azure is the tested release path. Azure Government and DoD are configurable in the code and templates, but this project does not claim certification in those clouds without deployment and authorization testing in the target tenant.

| Resource | Commercial / GCC | GCC High | DoD |
|---|---|---|---|
| Cloud selection | `AzureCloud` | `AzureUSGovernment` | `AzureUSGovernmentDoD` |
| App Service hostname | `*.azurewebsites.net` | `*.azurewebsites.us` | `*.azurewebsites.us` |
| PostgreSQL DNS | `*.postgres.database.azure.com` | `*.postgres.database.usgovcloudapi.net` | `*.postgres.database.usgovcloudapi.net` |
| Microsoft Entra authority | `login.microsoftonline.com` | `login.microsoftonline.us` | `login.microsoftonline.us` |
| ARM endpoint | `management.azure.com` | `management.usgovcloudapi.net` | `management.usgovcloudapi.net` |
| Microsoft Graph | `graph.microsoft.com` | `graph.microsoft.us` | `dod-graph.microsoft.us` |

The backend reads `AZURE_AUTHORITY_HOST`, `AZURE_ARM_ENDPOINT`, and `AZURE_GRAPH_ENDPOINT` from app settings. The deployment and app-registration scripts also switch Azure CLI, `azd`, Graph, and App Service hostnames to the selected profile.

**Disconnected Azure Stack Hub is not supported by this deployment.** Endpoint replacement alone is insufficient: this topology depends on services and control-plane APIs such as App Service, PostgreSQL Flexible Server, Azure Functions, Application Insights, Defender, Policy Insights, Resource Graph, and Entra ID that may be absent or materially different in a disconnected Stack Hub installation. Supporting it requires a separate infrastructure profile and authentication/inventory implementation validated against that installation.

For restricted networks that can reach approved internal mirrors:

```pwsh
azd env set POWERSTIG_PACKAGE_URL https://packages.example.mil/PowerSTIG/4.30.0
azd env set POWERSTIG_REPOSITORY ApprovedPowerShellRepository

# Or preinstall PowerSTIG 4.30.0 on assessed hosts and forbid downloads.
azd env set POWERSTIG_ALLOW_INSTALL false

# Disable public release checks, or point them at a GitHub Enterprise-compatible mirror.
azd env set AUTO_UPDATE_MODE off
# azd env set UPDATE_SOURCE_REPO security/azure-stig-dashboard
# azd env set GITHUB_API_BASE_URL https://github.example.mil/api/v3
# azd env set GITHUB_RAW_BASE_URL https://raw.github.example.mil
```

**Before deploying** you must:
1. Complete the [Azure AD app registration](#azure-ad-app-registration) steps **inside the matching tenant** (Commercial AAD vs Gov AAD — they are separate directories).
2. Have your Tenant ID and Client IDs ready to paste into the wizard.

**After deploying** you must:
1. Note the `redirectUriToConfigure` deployment output and add it as an SPA redirect URI on the frontend app registration.
2. Navigate to the **backend App Service > Identity > System assigned** — note the Object ID.
3. Assign the managed identity the following Azure RBAC roles on each subscription you want to scan:
   - `Reader`
   - `Security Reader`
4. For Azure Arc-connected machines: the Arc agent on each on-premises server connects outbound to Azure — no additional Azure RBAC role is needed to read those resources, but the machine must be enrolled in Azure Arc first (`Microsoft.HybridCompute/machines` resource type). Assign the `Azure Connected Machine Resource Reader` built-in role to the managed identity if you need to query Arc-only resource groups.
5. For Policy data: `Reader` is sufficient for read-only compliance state queries.

---

## Deploy with `azd up` (recommended for prod)

If you've cloned the repo and have the [Azure Developer CLI](https://learn.microsoft.com/azure/developer/azure-developer-cli/install-azd) installed, this is the fastest path to a real production deployment. It runs the same Bicep template as the portal button but also builds and deploys both apps in one shot.

```pwsh
git clone https://github.com/<your-org>/azure-stig-dashboard.git
cd azure-stig-dashboard

azd auth login                      # add --use-device-code in restricted shells
azd env new prod                    # creates .azure/prod/ env
azd env set AZURE_TENANT_ID     <tenant-guid>
azd env set AZURE_CLIENT_ID     <backend-app-registration-client-id>
azd env set AZURE_CLIENT_SECRET <backend-app-registration-secret>
azd env set DB_ADMIN_PASSWORD   '<strong-password>'
azd env set MOCK_MODE           false                # IMPORTANT for prod
azd env set APP_SERVICE_SKU     S1                   # see sizing table below

# Cost-aware defaults (recommended for small deployments)
# azd env set AUTO_SIZE_BY_TRACKED_HOSTS true
# azd env set TRACKED_HOST_COUNT 25

# Optional — scheduled-scan Function App alert channel
# azd env set TEAMS_WEBHOOK_URL    https://outlook.office.com/webhook/...
# azd env set DRIFT_CAT1_THRESHOLD 0

# Optional — disable the Function App or SIEM diagnostics
# azd env set ENABLE_SCHEDULER     false
# azd env set ENABLE_DIAGNOSTICS   false

# Optional — business-hours mode + auto shutdown/start of app + DB
# azd env set BUSINESS_HOURS_MODE true
# azd env set BUSINESS_HOURS_TIME_ZONE America/New_York
# azd env set BUSINESS_HOURS_START_HOUR 8
# azd env set BUSINESS_HOURS_END_HOUR 18
# azd env set AUTO_SHUTDOWN_OUTSIDE_BUSINESS_HOURS true

# Recommended — stable key for eMASS credentials saved from Settings. Set once and
# never change it; scripts/deploy.ps1 does this for you.
# azd env set EMASS_CONFIG_ENCRYPTION_KEY "$([Convert]::ToBase64String([Security.Cryptography.RandomNumberGenerator]::GetBytes(32)))"

# Optional sovereign cloud (Azure US Gov / DoD)
# az cloud set --name AzureUSGovernment
# azd config set cloud.name AzureUSGovernment
# azd env set AZURE_CLOUD_ENVIRONMENT AzureUSGovernment # or AzureUSGovernmentDoD
# azd config set defaults.location usgovvirginia

azd up                              # provisions infra + builds + deploys
```

`azd up` will:

1. Provision the resource group + every resource defined in [infra/main.bicep](infra/main.bicep) (~10–15 min) including the **scheduled-scan Function App**, **Storage account**, and **Log Analytics workspace** for SIEM forwarding.
2. Store `AZURE-CLIENT-SECRET`, `DB-PASSWORD`, and `EMASS-CONFIG-ENCRYPTION-KEY` in **Key Vault**, wired into App Service via Key Vault references — secrets are never logged.
3. Grant the backend's system-assigned managed identity the **Key Vault Secrets User** role.
4. Build the backend (`tsc`), frontend (`vite build`), and Function App (`tsc`) and deploy all three.
5. Run the post-deploy hook ([scripts/post-deploy.ps1](scripts/post-deploy.ps1)) which grants the Function App MI the **operator** app role on the backend Entra registration via Microsoft Graph and verifies the `api://` Application ID URI is set.
6. Apply pending TypeORM migrations on backend startup automatically — no manual `migration:run` step needed (override with `SKIP_AUTO_MIGRATIONS=true`).
7. Print the frontend URL, backend URL, and the **redirect URI you must register** on your SPA app registration.

**One-time post-deploy step (manual):**

```pwsh
# Add the printed redirect URI to the SPA app registration:
#    Entra ID > App registrations > <your-spa> > Authentication > Single-page application
```

To redeploy code-only changes later: `azd deploy` (or `azd deploy backend` / `frontend` / `scheduler` for a single service). To tear everything down: `azd down --purge`.

---

## Sizing & monthly cost estimates

This deployment is **reasonably cost-optimized by default** for a compliance dashboard (burstable Postgres, single shared App Service plan for frontend+backend, Consumption Function, no VNet/private endpoints by default), but the **big swing factor is observability ingestion** when diagnostics are enabled.

All numbers below are **public Azure Commercial, East US, pay-as-you-go, USD/month** from Azure retail pricing, and are meant as planning estimates.

### What the template provisions by default

| Resource | Default setting |
|---|---|
| App Service Plan (Linux) | `appServiceSku` (default parameter is `B1`; can auto-size from host count) |
| Backend App Service | Shares same plan |
| Frontend App Service | Shares same plan |
| PostgreSQL Flexible Server | `Standard_B1ms`, 32 GB storage, 7-day backup, no HA |
| Key Vault | Standard |
| Application Insights | Pay-as-you-go |
| Function App + Storage | Enabled by default (`enableScheduler=true`; can auto-disable for tiny footprints) |
| Log Analytics diagnostics | Enabled by default (`enableDiagnostics=true`; can auto-disable for tiny footprints) |

### Host-count-driven defaults

If `AUTO_SIZE_BY_TRACKED_HOSTS=true`, infrastructure defaults are inferred from `TRACKED_HOST_COUNT`:

| Tracked hosts | App Service SKU | Scheduler | Diagnostics |
|---|---|---|---|
| 1-25 | B1 | Off | Off |
| 26-150 | B1 | On | Off |
| 151+ | S1 | On | On |

`B1` is the minimum tier that supports custom containers and Always-On, so it is
used as the floor even for the smallest environments. Set
`AUTO_SIZE_BY_TRACKED_HOSTS=false` to use explicit `APP_SERVICE_SKU`,
`ENABLE_SCHEDULER`, and `ENABLE_DIAGNOSTICS` values.

### Business-hours mode

You can run scheduled jobs only during business hours and optionally auto-stop/start the web apps + PostgreSQL outside those hours:

- `BUSINESS_HOURS_MODE=true` enables business-hours gating for scheduler jobs.
- `AUTO_SHUTDOWN_OUTSIDE_BUSINESS_HOURS=true` enables scheduled ARM stop/start actions.
- `BUSINESS_HOURS_TIME_ZONE`, `BUSINESS_HOURS_START_HOUR`, and `BUSINESS_HOURS_END_HOUR` define the local business window.

This can materially reduce spend in small internal environments, at the cost of availability outside business hours.

> **Where the savings come from:** stopping the PostgreSQL Flexible Server pauses
> its compute billing (you keep paying only for storage). Stopping the web apps
> does **not** reduce App Service Plan cost — the plan bills 24/7 regardless — so
> the auto-stop savings are driven primarily by the database.

### Price points used (East US retail)

| Meter | Price used |
|---|---:|
| PostgreSQL Flexible Server `B1ms` compute | **$0.02/hour** (~$14.60/mo) |
| PostgreSQL Flexible Server storage | **$0.12/GB-month** (32 GB ~= $3.84/mo) |
| Log Analytics ingestion | **$2.30/GB** |
| Application Insights overage ingestion | **$2.30/GB** |
| Application Insights / Log Analytics retention | **$0.10/GB-month** |
| Key Vault operations | **$0.03 per 10,000 ops** |
| App Service Basic `B2` (shown by East US retail feed) | **$0.15/hour** (~$109.50/mo) |

Note: East US retail feed did not return `B1` for App Service during sampling, even though `B1` is in the template allowed values. Treat App Service plan price as **region-variant** and confirm in calculator for your target region.

### Estimated monthly total (what users should expect)

| Scenario | Assumptions | Estimated total |
|---|---|---:|
| Lean dev/test | B1/B2-class App Service, low telemetry (<1 GB/mo), low Log Analytics ingestion | **~$35 to $140/mo** |
| Typical internal production | B2-class App Service, ~0.5 GB/day diagnostics + telemetry, default DB/storage | **~$170 to $230/mo** |
| Heavier production | S1+ plan and ~1 GB/day+ diagnostics/telemetry | **~$240+/mo** |

### Cost optimization levers

| Lever | Impact |
|---|---|
| Set `enableDiagnostics=false` if you do not need centralized SIEM pipeline yet | Often biggest immediate savings |
| Keep Postgres on `Standard_B1ms` until CPU/IO pressure requires upgrade | Avoids large DB step-up cost |
| Keep one shared App Service plan for frontend+backend | Lowest web-hosting baseline |
| Tune log volume (sampling, fewer verbose logs) | Directly reduces $2.30/GB ingestion charges |
| Enable lockdown/private networking only when required | Security goes up, but networking/data-path costs can rise |

> Always validate final numbers with the official [Azure Pricing Calculator](https://azure.microsoft.com/pricing/calculator/) for your region and contract (EA/MCA discounts can materially change totals).

---

## Where this fits in your STIG toolchain

This dashboard is the **central system of record and reporting layer** for STIG compliance across your Azure (and Azure Arc-connected) estate. It is *not* a SCAP scanner, a vulnerability scanner, or a remediation engine on its own — it **orchestrates, ingests, normalises, and reports** on data those other tools produce.

### Automatic STIG content lifecycle

The tracker polls the official DISA Cyber Exchange catalog hourly by default
instead of assuming the STIG and GPO packages appear on the first day of a
quarter. When an installed benchmark has a newer release, the backend:

1. downloads the manual XCCDF package from the DISA catalog URL;
2. records its SHA-256 hash and parses it without changing the active release;
3. stages a rule-level summary of added, removed, changed, and
   severity-changed vulnerability IDs in **STIG Library**;
4. automatically activates the validated, exact hashed package (or waits for
   an operator with `stig:import` when automatic activation is disabled); and
5. retains the old version and version-qualified controls so historical
   findings continue to reference the content against which they were assessed.

Default configuration:

```env
STIG_CHECK_CRON=0 * * * *
STIG_AUTO_IMPORT=true
STIG_REASSESS_ENABLED=true
```

Set `STIG_AUTO_IMPORT=false` where authorization requires manual approval.
Set `STIG_REASSESS_ENABLED=false` to prohibit automatic baseline reassessment.
Existing explicit environment overrides are honored. `STIG_IMPORT_CRON`, if
set, retains a separate activation schedule; remove a legacy quarterly value
to activate validated releases during hourly checks. Schedules use server time.
Discovery runs once at startup and then on its configured schedule.

Catalog matching must be exact and unambiguous after title normalization.
Numerically older versions cannot replace the current release. Downloaded
content must match the staged benchmark ID and version, contain unique,
nonempty rules, and pass strict parsing. Activation writes benchmark metadata,
rules, version status, and its audit entry in one database transaction. Each
benchmark failure is isolated; a bad release does not stop healthy updates.
Recognized Windows-family identity changes require the same normalized product
title, OS version, and PowerSTIG role family. For example, the Server 2022
member-server archived ID differs from the current generic DISA ID. Its
replacement is activated and the original benchmark/version retired in the
same transaction, retaining historical controls/findings. Domain-controller,
different-product, and unrecognized identity changes are not silently merged.
The SHA-256 hash pins the downloaded artifact; it is not an independent
publisher-signature verification.

The durable reassessment queue reconciles active inventory with active required
OS releases every minute. It also repairs missed enqueue work after a restart
and covers newly discovered machines. Five due jobs are processed per worker
pass, sequentially. PostgreSQL locks serialize remote assessments against
manual/comprehensive assessments and prevent duplicate workers/activation.
Offline or scanner-incompatible hosts are explicitly **blocked** and rechecked
hourly; scanner failures retry hourly, and a busy scanner retries after a
minute. Interrupted work is recoverable. Requirements and the score change
with content activation, **before** a fresh scan succeeds; old-release results
do not satisfy new requirements.

The overview and STIG Library show durable last-check outcome, activation
failures, queued/running/blocked/failed reassessments, and machine drilldowns.
These status displays refresh every 30 seconds. Queue completion means the
scanner finished, **not** that every rule was automatically evaluated.
PowerSTIG reads the detailed result of the current
`Test-DscConfiguration -ReferenceConfiguration` invocation, not a historical
DSC job's status. This tests the reference without applying security settings.

**Not implemented by content automation:** new benchmark-family discovery,
automatic PowerSTIG/SCC/OpenSCAP binary upgrades, verified executable Linux
SCAP/profile management, or continuous drift collection. PowerSTIG remains
pinned; a newer unsupported DISA baseline becomes visibly unevaluated/blocked,
not falsely compliant. Linux manual XCCDF is not executable SCAP content.
Recurring estate-wide collection still requires enabling the comprehensive
scan policy (or configuring the independent Function scheduler). No extra host
monitoring component or automatic security/GPO remediation is introduced.

### DISA GPO release lifecycle (test → production)

When DISA publishes a new quarterly GPO package, the tracker prepares it for
review and then moves it through a test domain and production only with human
approval at both gates:

```
DISA publishes ─▶ Production survey ─▶ 1. Review ─(approve)─▶ 2. Test deploy
   ─▶ 3. Test validation ─(evidence passes)─▶ 4. Production staging (links disabled)
   ─▶ 5. Production approval ─(approve)─▶ 6. Released ─(optional)─▶ Roll back
```

| Stage | Who | What happens |
|---|---|---|
| Discovery | Tracker — manually (**Check DISA now**) or on a schedule, chosen in **Settings → GPO releases** | Downloads `U_STIG_GPO_Package_<Month>_<Year>.zip`, pins its SHA-256, parses every GPO backup's `gpreport.xml`, and diffs it **setting by setting** against what is live in production. |
| Production survey | Production agent (automatic, read-only) | Backs up each live production GPO the release will replace and compares it with the DISA backup it was imported from. Settings your team changed become exceptions, so the new release keeps them. |
| 1. Review | Human with `gpo:approve` (ISSM) | Reviews the DISA diff, the customizations found in production, and the exceptions. Approval freezes all approved exceptions into the release. |
| 2. Test deploy | Test agent | Imports the selected backups as new GPOs (e.g. `DoD WinSvr 2022 MS STIG Comp v2r9 [October 2026 TEST]`), applies the frozen exceptions, uploads each GPO's report, and links them to the configured **test** OUs in place of the previous release. |
| 3. Validation | Test agent, after the configured soak period | Runs `gpupdate` + `gpresult` on each validation computer and, optionally, your scan script (Evaluate-STIG, PowerSTIG). The **tracker** decides pass/fail from the raw evidence: every computer reachable, every linked GPO applied, no client-side extension errors, every GPO applied somewhere, scan passed. |
| 4. Production staging | Production agent (automatic after a pass) | Re-surveys production, imports the same hashed package and exceptions, and links each new GPO to its production OUs **with the link disabled**, directly above the live GPO it replaces, so both can be compared in GPMC. Nothing that applies to computers changes. |
| 5. Approval | Human with `gpo:approve` | Second review of test evidence and production deviations. Blocked if production GPOs were edited after the first review (restart the release to include those edits); differences the agent cannot carry forward must be acknowledged. Optionally requires a different person than step 1. |
| 6. Release | Production agent | Enables the staged links, then removes the links of the GPOs they replace (recorded for rollback). |
| Rollback | Human with `gpo:approve` | Unlinks the release and restores the replaced links; the previous release is marked live again. |

**Production customizations carry forward.** The survey performs a three-way
comparison per GPO: the DISA backup the production GPO came from, the
production GPO today, and the new DISA backup. Local changes to Administrative
Template/registry settings (`registry.pol`) and security settings
(`GptTmpl.inf`: account policy, user rights, security options, event log,
restricted groups) become exceptions. A local change DISA has since adopted is
dropped. With **Carry forward automatically** (the default) they are recorded as
approved exceptions; with **Hold for approval** they wait on the Exceptions
tab. If the original DISA release of a production GPO is unknown (for example a
GPO deployed before the agent), differences are compared with the new DISA GPO
and always wait for approval. Differences in advanced audit policy, Group Policy
Preferences, scripts, and registry/file permissions are listed as **not carried
forward** and must be acknowledged at production approval.

**Exceptions carry forward.** An exception targets a GPO *family* (the DISA name
without its version) and is re-applied to every future release. Manual
exceptions are authored with `exception:write` and must be approved by someone
else with `exception:approve`. DISA ships `ADD YOUR …` placeholders in the
Windows deny-logon user rights; if your production GPOs already fill them in,
the survey carries your accounts forward. Otherwise agents refuse to import
those GPOs until a security-template exception supplies your accounts, because
clients would fail with error 1332.

**Security boundaries.**

- The tracker never holds AD credentials. Agents run on-premises under a gMSA and
  connect outbound over HTTPS.
- Agent endpoints accept only *application* tokens carrying
  `gpo-agent-test` or `gpo-agent-production`; a signed-in user cannot act as an
  agent, and a test agent cannot claim production work. Use one Entra
  registration per environment ([`register-gpo-agent.ps1`](scripts/register-gpo-agent.ps1)).
- Each agent's local config is the allow-list for which DISA GPOs it imports,
  which OUs it may link, and which computers it validates. Instructions outside
  it are refused, and the agent will not overwrite or link GPOs it did not create
  for the same release and environment.
- Every environment verifies the approved SHA-256 before importing. The
  production agent keeps a local archive of every package it deploys, so the
  survey still has the original baseline after DISA removes old packages.

Setup is in [agent/gpo/README.md](agent/gpo/README.md). Discovery mode and
schedule, carry-forward mode, test soak period, and separation of approvers are
set in **Settings → GPO releases** (administrators, `gpo:configure`). The
environment variables below only seed those settings on first start:

```env
GPO_LIFECYCLE_ENABLED=false        # true = start in scheduled mode
GPO_CHECK_CRON=30 6 * * 1          # initial schedule (minute hour * * weekday)
GPO_TEST_SOAK_HOURS=24
GPO_REQUIRE_DISTINCT_APPROVERS=false
GPO_JOB_LEASE_MINUTES=60           # agent lease before a job is retried (3 attempts)
```

### TL;DR — what to keep, what to retire

| Tool | Role | After deploying this dashboard |
|---|---|---|
| **DISA STIG Viewer 3** | Open/edit `.ckl` checklists | **Keep** — auditors still use it to review the `.ckl` files this dashboard exports |
| **eMASS** | DoD compliance system of record | **Keep** — upload our `.ckl` and POA&M exports; this dashboard is your day-to-day driver |
| **DISA SCAP Compliance Checker (SCC)** | Run SCAP scans on Windows hosts | **Optional** — invoke from this dashboard via Azure Run Command/Arc; results parsed by [`scapResultParser.ts`](backend/src/scanning/scapResultParser.ts) |
| **OpenSCAP / `oscap`** | Run SCAP scans on Linux hosts | **Built in** — [`openScapRunner.ts`](backend/src/scanning/openScapRunner.ts) drives oscap remotely; results auto-ingested |
| **PowerSTIG (DSC)** | Audit + remediate Windows hosts | **Built in** — [`powerStigRunner.ts`](backend/src/scanning/powerStigRunner.ts) + [`dscResultParser.ts`](backend/src/scanning/dscResultParser.ts) ingest DSC audit JSON; remediation triggered via [`remediationRunner.ts`](backend/src/scanning/remediationRunner.ts) |
| **Evaluate-STIG** (NSWC) | PowerShell-based STIG scanner | **Replaced** — same data class as PowerSTIG/SCAP runners above |
| **Azure Policy** | Resource configuration compliance | **Ingested** — [`policyConnector.ts`](backend/src/connectors/policyConnector.ts) maps Policy IDs → STIG controls |
| **Microsoft Defender for Cloud** | CSPM + workload protection | **Ingested** — [`defenderConnector.ts`](backend/src/connectors/defenderConnector.ts) maps assessment IDs → STIG controls |
| **Azure Resource Graph / ARM** | Resource inventory | **Ingested** — [`resourceGraphConnector.ts`](backend/src/connectors/resourceGraphConnector.ts), [`armConnector.ts`](backend/src/connectors/armConnector.ts) |
| **Azure Arc** | On-prem/multi-cloud machine onboarding | **Required** for non-Azure hosts you want to scan |
| **Azure Guest Configuration** | Assign DSC packages to VMs and Arc machines | In-guest evidence requires an applicable, deployed package and collected rule-level reports. Neither agent presence nor assignment compliance establishes full STIG coverage. See [Source coverage & precedence](#source-coverage--precedence). |
| **ACAS / Tenable Nessus** | Vulnerability (CVE) scanning | **Keep separate** — different data class (CVEs ≠ STIG rules); roadmap item below |
| **Splunk / Microsoft Sentinel** | SIEM / log correlation | **Keep** — point at this app's App Insights workspace; roadmap for native push |
| **Wazuh / OSSEC** | HIDS + SCAP | **Keep** if already deployed; we don't replace HIDS |
| **STIG Manager** (NSWC OSS) | Web app for managing `.ckl` files | **Replaced** — superset of features, plus Azure-native ingestion |

### What this dashboard is the source of truth for

- **Asset → control → finding → POA&M** lifecycle across all tenants/subscriptions
- **`.ckl` / JSON / CSV exports** for STIG Viewer and eMASS
- **RMF/NIST 800-53 control rollups** ([RmfPage](frontend/src/pages/RmfPage.tsx))
- **Compliance trend history** ([ComplianceTrendPage](frontend/src/pages/ComplianceTrendPage.tsx))
- **Audit log** of every scan, finding edit, exception, and export ([AuditPage](frontend/src/pages/AuditPage.tsx))

### Data-flow summary

```
                 ┌──────────────────────────────────────────────┐
                 │           Azure STIG Dashboard               │
                 │  (this app — Postgres + React + Express)     │
                 └──────────────────────────────────────────────┘
                          ▲                ▲              │
   ┌──────────────────────┘                │              │
   │  Resource Graph / ARM / Policy /      │              ▼
   │  Defender for Cloud (REST APIs)       │   .ckl / JSON / CSV
   │                                       │   ──► STIG Viewer 3
   │  PowerSTIG DSC results                │   ──► eMASS upload
   │  OpenSCAP XCCDF results               │
   │  SCC ARF / XCCDF results              │
   │  (pulled via Guest Config /            │
   │   Run Command on Azure + Arc VMs)     │
   │                                        │
   ▼                                        │
Azure VMs · Azure Arc machines ─────────────┘
(Windows + Linux, on-prem / multi-cloud)
```

---

### Source coverage & precedence

A single STIG control on a single host can be evaluated by more than one source.
They do **not** see the same things, so the dashboard records the result from the
**highest-fidelity source** for each `(machine, control)` pair and never lets a
weaker signal downgrade a stronger one. This selection is centralized in
[`sourceFidelity.ts`](backend/src/scanning/sourceFidelity.ts) and applied by every
ingestion path (scan orchestrator, PowerSTIG/DSC parser, SCAP parser, Guest
Configuration sync).

| Source | `sourceType` | Sees | Approx. STIG coverage | Fidelity |
|---|---|---|---|---|
| Human reviewer (manual / STIG Manager edit) | `manual`, `stig-manager` | Reviewer decisions, NA justifications, risk acceptance | n/a | **Highest — never auto-overwritten** |
| PowerSTIG (DSC) | `powerstig` | Real in-guest OS state (registry, audit policy, user rights, services, …) | Depends on OS, release, and returned rules | 100 |
| DISA SCC | `scc` | Reserved source precedence; no automatic SCC runner is wired into comprehensive scans | Not established | 95 |
| OpenSCAP / SCAP | `openscap`, `scap` | In-guest XCCDF/ARF results; see the Linux limitation below | Depends on runnable SCAP content | 90 |
| **Azure Guest Configuration** | `guest-configuration` | In-guest OS state via existing Azure/Arc agents | Depends on deployed packages and collected reports | 85 |
| Microsoft Defender for Cloud | `defender` | Cloud-plane CSPM posture | thin slice | 50 |
| Azure Policy | `azure-policy` | Cloud-plane resource configuration | thin slice | 40 |
| Azure Resource Graph / ARM | `resource-graph` | Inventory / metadata only | none (inventory) | 20 |

**Why in-guest evidence is necessary.** Azure Policy and
Defender for Cloud observe only the cloud control plane — they can answer a small
set of high-level controls (MFA, disk encryption, anti-malware presence, network
exposure) but **cannot read in-guest OS settings**, which are the bulk of any
STIG. Guest Configuration packages and PowerSTIG/SCAP Run Command assessments can
provide guest evidence, but no fixed percentage is guaranteed. Missing automation,
unsupported releases, scanner errors, and genuinely procedural checks must be
distinguished. An unanswered technical rule must not be described as a manual
question merely because the current integration cannot check it.

The scan orchestrator pulls Guest Configuration compliance automatically during a
scan. Set `GUEST_CONFIG_INGEST=off` to skip it (e.g. in environments where GC is
not deployed). This leaves an evidence gap, not equivalent STIG coverage. The
current comprehensive-scan Guest Configuration ingestion uses the native VM report
API only; it does not yet collect Arc assignment reports.

---

### How the compliance score is calculated

Current machine, inventory, hierarchy, resource-group and pool scores use the
definition in [`complianceScore.ts`](backend/src/services/complianceScore.ts).
Historical snapshots retain the evidence and calculations recorded at their capture time.

```text
score = Not a Finding ÷ (Open + Not a Finding + Not Reviewed + Not Evaluated)
```

| Count | Meaning |
|---|---|
| **Open** | A source reported the rule as failing. |
| **Not a Finding** | A source (or a reviewer) reported the rule as passing. |
| **Not Applicable** | Reported N/A. **Excluded** from the denominator. |
| **Not Reviewed** | A result exists but carries no verdict: scanner error/skipped/unknown, or never reviewed. |
| **Not Evaluated** | The required active benchmark expects the rule, but the machine has **no result for that release**. Counts against the score, including rules the installed scanner cannot execute. |
| **Out of scope** | A stored result outside the required active release, including older-release evidence. Retained as historical evidence, but **not scored**. |

Rules to be aware of:

- **Never rounded up.** Percentages are truncated to one decimal, so 99.96% shows as
  99.9%. **100% appears only when every scored rule is Not a Finding.** Averages
  across machines follow the same rule.
- **The denominator is the benchmark, not whatever happened to be stored.** The
  expected rule set is every rule in the newest active imported OS benchmark for the machine's
  OS (see [Supported operating systems](#supported-operating-systems--scanners)).
  Only evidence linked to that release counts. An older-release pass cannot satisfy
  a current-release rule, even when its V-ID has not changed.
- **Unknown coverage is flagged and capped.** If no applicable benchmark can be resolved
  (OS metadata cannot be matched, or an active benchmark is not imported), only stored
  findings can be counted. The machine page shows a warning and the score is capped at
  99.9% because the full rule set is unknown.
  Arc connectivity and scanner support do not determine the required denominator.
  Database errors or an active release with no imported controls fail explicitly.
- **The machine page shows the evidence mix** — how many results came from in-guest
  scanners, from manual answers, or from Azure Policy/Defender only — so a high score
  backed mostly by cloud-plane signals is visible as such.
- **Manual-check rules** that nothing has answered are *Not Evaluated* until a reviewer
  answers them (per machine, or once for a pool/platform — see
  [Manual answers](#manual-answers-answer-once-for-a-pool-or-platform)).

`GET /api/machines/:id` returns these counts in `summary` (`open`, `notAFinding`,
`notApplicable`, `notReviewed`, `notEvaluated`, `outOfScope`, `expectedRules`,
`scoredRules`, `scoreBasis`, `evidence`, `bySource`, `complianceScore`).
It also returns `benchmarks`, `missingControls`, and `historicalFindings`.
The machine page can list missing rule IDs, titles, severities and check procedures.

### Agentless monitoring and overview drilldowns

The application does not deploy an additional host monitoring component. It uses
existing Azure/Arc management and scanner execution paths. Monitoring is a **pull
model**, not a stream of every guest configuration change.

- The overview refreshes database-backed data every 30 seconds and immediately
  requests a refresh after a manually triggered comprehensive scan. This does
  **not** trigger Azure collection or remote scans every 30 seconds.
- Overview cards link to server-filtered, paginated inventory for below-80% hosts,
  open CAT I/II/III findings, missing current-release results, unknown coverage, and
  offline/unknown hosts. Selecting a host preserves the finding severity/status.
  Tenant tiles scope the Cloud Explorer; pool tiles open the selected pool.
- The overview exposes the backend scan policy, its next run and last error.
  Disabled backend scheduling is explicitly warned about; external Function
  schedules are independent and are not inferred to be enabled.
- Detection latency includes the source's evaluation/reporting interval, time
  until the next collection or remote assessment, assessment duration, and UI
  refresh. Guest changes generally are not Azure Resource Manager change events.
- A machine's `lastScanDate` is a collection/assessment attempt timestamp, not
  proof that every rule was successfully and recently assessed.

**Remaining monitoring gaps:** automatic PowerSTIG/SCC/OpenSCAP release discovery,
compatibility validation and promotion; runnable Linux SCAP content/profile
selection; Arc Guest Configuration report collection; cross-tenant onboarding and
permission coverage verification; per-rule freshness and drift history. Existing
source-fidelity precedence can also retain older stronger evidence over a newer
weaker-source observation. A high displayed score is not a guarantee that these
gaps have been resolved. Cloud-control mappings, especially transitive CCI/NIST
mappings, are related posture evidence rather than proof the STIG check ran.

---

### Supported operating systems & scanners

Automatic assessment is limited to **operating-system STIGs** on the platforms below.
Application, browser, database, and network-device STIGs are not assessed (see
"Still gaps" below).

**Windows — PowerSTIG 4.30.0** (pinned; Azure VM or Arc, via Run Command). The versions
below are the DISA releases included in the package and declared as audit targets.
Package content is not runtime certification on every host. They are defined in
[`powerStigSupport.ts`](backend/src/scanning/powerStigSupport.ts).

| Operating system | DISA STIG releases assessed |
|---|---|
| Windows 10 | V3R5, V3R6 |
| Windows 11 | V2R6, V2R7 |
| Windows Server 2016 | V2R9, V2R10 |
| Windows Server 2019 | V3R7, V3R8 |
| Windows Server 2022 | V2R7, V2R8 |
| Windows Server 2025 | V1R1 |
| Windows Server 2012 / 2012 R2 | **Not supported by this PowerSTIG package**. Imported applicable OS rules still count as required; without a matching active import, coverage is unknown. |

- A newer DISA release (for example Windows 10 V3R7) can be imported and reviewed, but
  remote PowerSTIG assessment remains limited to releases in this table. The
  **required score baseline follows the newest active imported release**, not the
  scanner table; current-release rules without results lower the score.
- Member-server vs domain-controller rules are chosen from the imported benchmark's
  identity. A combined Windows Server benchmark is audited with the member-server role;
  DC-specific rules are only assessed when the imported benchmark identifies itself as
  a domain-controller benchmark.

**Linux — OpenSCAP via Azure Arc Run Command.**

| Requirement | Detail |
|---|---|
| Connectivity | The host must be **Azure Arc-connected**. Linux Azure VMs that are not Arc-enabled are not assessed. |
| Distributions | Ubuntu, RHEL / Red Hat, CentOS, SUSE. The distribution **and major release** must match the imported benchmark (for example an Ubuntu 22.04 host is only matched to an Ubuntu 22.04 benchmark). |
| Releases covered | Whatever active DISA OS benchmarks you have imported — this is driven by DISA content, **not** by OpenSCAP or PowerSTIG releases. Activating a new DISA release (see the automatic content lifecycle above) makes it applicable. |
| OpenSCAP version | `oscap` is installed from the host's own package repository at scan time. It is **not pinned or tracked** by this app. |

> **Known limitation — Linux results.** The imported DISA benchmark is *manual*
> XCCDF content: its profiles are `MAC-1/2/3_*` and its checks are manual-check
> references, not automated OVAL. The runner evaluates it with the profile ID
> `xccdf_mil.disa.stig_profile_CAT_I_II_III`, which does not exist in that content, so
> an `oscap` run against it cannot be relied on to produce automated rule results.
> Until the Linux path is reworked to evaluate SCAP content (for example the DISA SCAP
> benchmark or `scap-security-guide`), treat Linux machine scores as **unverified**;
> unanswered rules show as *Not Evaluated* (or *Not Reviewed*) and lower the score rather than inflating it.
> Missing ARF output, scanner exit codes other than 0/2, absent profiles and results
> with no matching rules now fail explicitly. Results are scoped to the selected
> release; these safeguards do not supply the missing automated content.

#### Keeping scanner support current

The table below describes **current behavior**, not the intended unattended update
lifecycle. Automatic scanner adoption still needs source verification, compatibility
tests, safe promotion/rollback, and reassessment; scanner updates execute privileged
code on hosts and must not be implemented as an unchecked "install latest".

| Component | Updated automatically? | How it is updated |
|---|---|---|
| DISA STIG content (benchmarks, versions, rules) | Detected automatically; **activated on approval** | Quarterly lifecycle above. Activation changes the required score baseline immediately, independently of scanner support. |
| **PowerSTIG module and the supported-version table** | **No** | Update the app (below). |
| OpenSCAP (`oscap`) | No — host package manager | Patch the host; the app does not manage it. |
| The dashboard itself | Optional | **Settings → Updates** (notify / approve / auto). |

To adopt a new PowerSTIG release:

1. Set `POWERSTIG_MODULE_VERSION` and update `POWERSTIG_SUPPORTED_STIGS` in
   [`powerStigSupport.ts`](backend/src/scanning/powerStigSupport.ts) from the new
   package's `StigData/Archive/<OS>/*_Manual-xccdf.xml` files.
2. Update the package URL default in `infra/main.bicep`, `infra/main.parameters.json`,
   and `infra/azuredeploy.json`, and the version in this README.
3. Run the backend tests. `powerStigSupport.test.ts` fails if the infra defaults or
   this README no longer match the pinned version.
4. Update the Windows table above, then deploy. Preinstall the module on hosts if
   `POWERSTIG_ALLOW_INSTALL=false`.

---

### Control mapping build-out (Policy/Defender → STIG)

Cloud-plane findings (Azure Policy, Defender) arrive keyed by
`policyDefinitionId` / assessment id. The dashboard needs a join from those ids to
STIG controls; that join lives in the `control_mappings` table and is built by
[`controlMappingSeeder.ts`](backend/src/data/controlMappingSeeder.ts) in two tiers:

| Tier | Confidence | Source |
|---|---|---|
| **Direct** | 1 | Explicit STIG-rule → Azure-source pairs from [`docs/example-mapping.json`](docs/example-mapping.json) (override with `CONTROL_MAPPING_FILE`) and from each control's `azurePolicyIds` / `defenderRuleIds` columns. |
| **Transitive** | 2 | Each rule's CCIs resolve to NIST 800-53 controls ([`cciNistMapping.ts`](backend/src/data/cciNistMapping.ts)); any Azure source known for a NIST control ([`nistAzurePolicyMap.ts`](backend/src/data/nistAzurePolicyMap.ts)) fans out to every rule sharing it. A handful of authoritative mappings thereby cover hundreds of related controls. |

The seeder runs automatically after each STIG import. You can also drive it via the API:

```http
POST /api/controls/mappings/rebuild      # requires stig:import; rebuilds the table (real mode only)
GET  /api/controls/mappings/coverage      # controls mapped, % coverage, breakdown by source & confidence
```

**Authoritative NIST → Azure Policy data.** The curated registry in
`nistAzurePolicyMap.ts` is seeded with a representative subset. To pull the exact,
tenant-current GUIDs from Microsoft's built-in *NIST SP 800-53 Rev. 5* initiative,
run:

```powershell
./scripts/build-nist-policy-map.ps1   # writes backend/src/data/nistAzurePolicyMap.generated.json
```

The seeder automatically merges that generated overlay (or set
`NIST_POLICY_MAP_FILE` to point elsewhere), then rebuild via the endpoint above.
Using Azure-sourced GUIDs guarantees they match what the connectors observe at
runtime.

---

### Manual answers: answer once for a pool or platform

The ~10–20% of a STIG that is procedural/physical/documentation has no automated
check — a human must record the decision. Re-answering identical checks on every
Domain Controller (or every machine in a cloud) is wasteful, so manual answers
can be authored once at a broader **scope** and inherited:

| Scope | Applies to | Authored from |
|---|---|---|
| **Machine** | one machine's finding | machine detail → **Edit** finding → *This machine only* |
| **Pool / hierarchy scope** | every machine in a scope and its descendants | **Assessment Hierarchy** → open scope → **Inherited assessments**, or machine finding editor |
| **Platform** | every machine on a derived platform (`azure`, `arc`, `arc-<cloud>`) | finding editor → *Apply to all machines on platform* |

Precedence is **machine > child scope > ancestor scope > platform > automated**: a more specific answer
is never overwritten by a broader one. The broader answers are stored in
`manual_answers` (source of truth) and **applied** onto member findings, so:

- newly-discovered machines automatically inherit applicable answers on their
  next scan ([`reapplyAllForMachine`](backend/src/services/manualAnswers.ts)), and
- editing one answer re-propagates to every member.

#### Domain/GPO assessment inheritance

Open **Assessment Hierarchy** and use **New Scope** to create your tree, for
example:

```text
Cloud
  Azure
    corp.example.mil (Active Directory Domain)
      Windows
        Server 2022
          Member Servers
```

Select the parent while creating or editing each scope. Add machines at the
appropriate leaf; they automatically belong to its ancestors. You can also
enable **Tag-matched membership**, for example
`{"adDomain":"corp.example.mil","serverRole":"member"}`. Tag keys and values
must match inventory exactly. Explicit members are additive. A child scope's
membership places its machines in every ancestor regardless of an ancestor's
own tag selector, so configure the tree deliberately. Domain, OU, GPO security
filtering and WMI-filter applicability are **not** discovered or proven by this
configuration.

After verifying a GPO, open the domain scope:

1. Find the exact STIG rule and release.
2. Select **Not a Finding (remediated / verified)**, or another assessment status.
3. Enter Finding Details with the GPO GUID/name, validated settings, actual
   applicability, verification date, and evidence reference. Comments and
   Finding Details are stored separately.
4. Choose **Preview descendant changes**. Compare each host's old/new status
   and evidence, including preserved exceptions and missing results.
5. Acknowledge the scope and choose **Save and apply inherited assessment**.

This records a human assessment; it does not deploy a GPO, verify that it
applied, or automatically pass unrelated rules. Matching uses the exact
release-specific control ID, not only a V-number. A missing finding is shown
but is not manufactured as a passing result. Once a matching finding exists,
future explicit/tag-matched descendants inherit on scan. Both comprehensive
scans and successful queued STIG reassessments reapply shared answers.

Child answers and machine-specific answers remain exceptions, even when the
ancestor answer is edited. In the machine finding editor, **Use inherited
answer** removes a machine exception; without an applicable shared answer it
becomes **Not Reviewed**. Conflicting answers from unrelated overlapping scopes
are rejected rather than resolved by arbitrary ordering. Use a machine
exception or correct the overlapping membership to resolve them.

Membership, parent, and answer changes reconcile affected inheritance
transactionally. Removing an answer falls back to the next applicable shared
answer, or the original saved per-host result. Original results retain their
original review dates; they are not fresh scan evidence. Older inherited
findings without a saved baseline become **Not Reviewed** when withdrawn.
Scopes with active children cannot be archived until their children are moved
or archived. A changed target/answer invalidates a preview; it must be refreshed
before applying. Confirmed domain assessments are audited with per-target
before/after values and author identity.

Hierarchy administration requires global `collection:manage`; shared-answer
authoring requires global `findings:write`, and hierarchy browsing requires
global `dashboard:read`. Collection-only grants do not authorize a persistent
rule that might affect future machines outside that collection. This feature
requires the real PostgreSQL-backed application; demo mode returns an explicit
unavailable error rather than simulating persistence. Apply the
`AssessmentHierarchy1700000022000` migration through the normal application
startup/migration process before using it.

##### Live PostgreSQL validation

The repeatable [integration suite](backend/tests/integration/assessmentHierarchy.postgres.test.ts)
has been validated against PostgreSQL **16.16**, using real TypeORM repositories,
transactions, compliance updates, and database-backed audit records. It covers
populated-schema migration and metadata-created schema migration bookkeeping,
exactly 20 descendants out of 30 hosts, persistence after reconnect, child and
machine exceptions (including duplicate scanner rows), future tag-matched hosts,
branch reparenting, fallback, rollback, real row locks, and concurrent/stale
preview commits. API tests use a synthetic administrator; they do not validate
Entra authentication or real GPO applicability.

Create a **disposable** database named exactly `stig_hierarchy_validation` on a
test PostgreSQL instance, with a test account allowed to create schemas and the
`pgcrypto` extension. Never supply application or production database credentials.
From the repository root, run in PowerShell:

```powershell
$env:HIERARCHY_TEST_DATABASE_URL = 'postgresql://TEST_USER:TEST_PASSWORD@127.0.0.1:5432/stig_hierarchy_validation'
npm run test:hierarchy:postgres --workspace=backend
Remove-Item Env:HIERARCHY_TEST_DATABASE_URL
```

Replace the connection placeholders with your disposable instance's settings.
The dedicated command fails without the URL; the suite rejects any other
database name before connecting. Each test creates and drops only its own
randomized `hierarchy_test_*` schema and closes its connections. The database
itself is not dropped. Ordinary Jest runs skip these tests when the URL is unset.
No additional test framework or deployment is required. Without a matching
imported benchmark, the synthetic hosts intentionally retain the normal 99.9%
unknown-coverage score cap, even when all stored findings are Not a Finding.

Platforms are derived with no data entry: native Azure VMs are `azure`; Azure
Arc-connected servers (which can run on-prem, AWS, or GCP and still report
in-guest state through Azure) are `arc`, refined to `arc-<cloud>` when a cloud
tag is present. See [`utils/platform.ts`](backend/src/utils/platform.ts).

API:

```http
GET    /api/pools                                  list pools (+ member/answer counts)
POST   /api/pools                                  create a pool
GET    /api/pools/:id                              pool detail + members
PATCH  /api/pools/:id                              edit scope, parent or tag selector
POST   /api/pools/:id/members                      add machines
DELETE /api/pools/:id/members/:machineId           remove a machine
PUT    /api/pools/:id/answers/:controlId           upsert + apply a pool answer
POST   /api/pools/:id/assessment-preview           preview exact rule on descendants
POST   /api/pools/:id/assessments                  commit confirmed preview (previewHash required)
DELETE /api/pools/:id/answers/:controlId           withdraw answer and resolve fallback
GET    /api/pools/platforms                         list platforms (+ counts)
PUT    /api/pools/platforms/:platform/answers/:controlId   upsert + apply a platform answer
```

Machine exceptions can resume inheritance with
`DELETE /api/machines/:machineId/findings/:findingId/manual-answer`, subject to
that machine's `findings:write` permission.

---

## Experimental cross-checklist CKLB assessment

The [workspace](frontend/src/pages/ChecklistWorkspacePage.tsx) at `/checklists`
implements **one-time, explicitly selected checklist edits**, separately from
[ongoing domain/GPO inheritance](#domaingpo-assessment-inheritance).
It does not remediate hosts, verify GPO applicability, link imported hosts to
inventory, or change scanner findings. Scans and hierarchy answers do not update
imported CKLBs, and future imports never inherit an earlier batch.

### Enable only in an approved assessment boundary

- Requires a real PostgreSQL database with the normal application migrations,
  including [imported-checklist storage](backend/src/database/migrations/1700000023000-ImportedChecklists.ts).
  Demo/mock mode explicitly refuses persistent authoring.
- Set `CKLB_WORKSPACE_ENABLED=true` on **both** backend and frontend container
  runtime. For a local frontend build/dev server use
  `VITE_CKLB_WORKSPACE_ENABLED=true`. Flags default to disabled; enabling only
  the UI does not enable the backend.
- Import/edit requires `findings:write`, reading requires `dashboard:read`,
  and download requires `export:generate`, for **every** affected checklist.
  At import, deliberately choose one writable collection, or global-only
  storage requiring global permission. That boundary is immutable; matching
  a hostname never grants access through an inventory collection.
- Original source documents, assessment history, and audit records are retained
  indefinitely by this workflow. There is no deletion/retention automation.
  Confirm permitted storage, access, backups, and retention before importing
  real ATO data; an experimental flag is not approval to move assessment data.

### Operator workflow

1. Select UTF-8 CKLB files, choose the access boundary, and preview per-file
   diagnostics before confirming source retention and import. Invalid imports
   commit nothing. Byte-identical files are reused within the same boundary;
   changed files remain separate documents rather than replacing reviewed work.
2. Choose an exact benchmark/release and rule. Compare each source checklist's
   host, status, Finding Details, Comments, and assessment provenance. Multiple
   documents for the same hostname remain distinct.
3. Explicitly select the checklist-rule instances receiving a common decision.
   Selection starts empty and persists across pages/filters; a visible tray
   lists every selected checklist. Changing the exact rule clears assessment
   selection. Inventory/pool filters and automatic inventory linkage are not
   implemented in this workspace.
4. Enter status/evidence once and provide a rationale. Each evidence field has
   explicit **leave unchanged** or **replace** intent; an empty replacement
   clears it. Preview the exact before/after values and acknowledge overwriting
   reviewed answers before committing.
5. A stale or unauthorized target rejects the whole batch. Network retries use
   the same request ID without duplicating history. History offers guarded,
   all-or-nothing undo; later edits prevent undo rather than losing newer work.
6. Download one checklist or explicitly select documents for a ZIP of separate
   CKLBs. Export selection also persists across pages with a complete selection
   tray. Unique filenames and a manifest identify sources, revisions, hashes,
   and relevant batches. Review every result in STIG Viewer 3 before submission.

The [parser/serializer](backend/src/checklists/cklb.ts) retains immutable original
UTF-8 source text, UUIDs, target data, multi-STIG layout, rule order, and unknown
properties. Only status, Comments, and Finding Details receive overlays.
Unchanged assessment states export the original bytes, including after undo.
Import, assessment, undo, and export audits persist in the same database
transaction: **audit failure fails the operation**, rather than reporting success
without its required record. Integrity/serialization failure cannot produce a
partially successful export. Checklist responses use `Cache-Control: no-store`.

### Limits and compatibility gate

- Import: **100 files**, **10 MiB per file**, **100 MiB total**, measured in UTF-8
  bytes. ZIP: at most **100 documents / 100 MiB** of rendered CKLB content.
  Assessment: at most **1,000 explicit rule instances**.
- Replacement text: **100,000 characters per field**; nonempty rationale:
  **10,000 characters**. JSON transport permits up to 210 MiB for imports
  because escaping expands source text; non-upload bodies allow 2 MiB.
- Structural baseline: public Navy-maintained
  [CKLB parser fixtures](https://github.com/NUWCDIVNPT/stig-manager-client-modules/tree/main/test-files/parsers/cklb)
  and independently authored synthetic fixtures, not the existing eMASS generator.
  The parser accepts absent legacy `cklb_version` or explicit `"1.0"`.
  Unsupported versions, malformed/duplicate identities or JSON keys, inconsistent
  rule counts, unsafe numbers, excessive nesting, invalid UTF-8, NUL, and unpaired
  Unicode surrogates fail explicitly rather than being silently rewritten.
- **Actual SCC/STIG Viewer 3 versions are not certified.** Before removing the
  experimental gate, use approved actual SCC output to import, edit, export,
  open without repair prompts, inspect each selected/unselected result, save,
  and reopen in the agreed Viewer version. Automated structural tests do not
  satisfy that acceptance gate. Existing CKL/JSON/CSV and eMASS exports are unchanged.

### Repeatable CKLB validation

Use a disposable PostgreSQL database named exactly `stig_checklist_validation`
with a test account allowed to create schemas and `pgcrypto`. Never use application
or production credentials. From the repository root:

```powershell
$env:CKLB_TEST_DATABASE_URL = 'postgresql://<test-user>:<test-password>@127.0.0.1:5432/stig_checklist_validation'
npm run test:checklists:postgres --workspace=backend
Remove-Item Env:CKLB_TEST_DATABASE_URL
```

The [live integration suite](backend/tests/integration/checklistWorkspace.postgres.test.ts)
rejects other database names before connecting. Its dedicated command requires
the URL; ordinary Jest skips the suite without it. Tests create/drop only their
randomized `cklb_test_*` schemas, close connections, and do not drop the database.
Coverage includes exactly 20 of 30 selected hosts, no changes to future imports,
byte-limit boundaries, scope authorization, stale/idempotent/concurrent commits,
real row locks, audit rollback, reconnect persistence, undo, and complete ZIP
content/hash validation.

One local PostgreSQL 16.16 synthetic run on Windows (AMD Ryzen AI 7 PRO 350,
16 logical processors) imported **100 documents x 500 rules = 50,000 rules** in
8,214 ms, compared 20 rows in 16 ms, previewed/committed 20 targets in 945 ms,
and exported all 100 CKLBs plus a manifest in 5,003 ms. These are development
observations, **not production latency guarantees or agreed SLAs**.

The [Chromium contracts](e2e/tests/checklistWorkspace.spec.ts) use synthetic API
responses, not actual SCC/Viewer acceptance. Against a frontend dev server with
the UI flag enabled:

```powershell
$env:E2E_BASE_URL = 'http://127.0.0.1:5174'
Set-Location e2e
npx playwright test checklistWorkspace.spec.ts assessmentHierarchy.spec.ts --project=chromium --workers=1
```

## Using the dashboard

After signing in, the left rail groups every page into three sections.

### Compliance

| Page | Path | What you do here |
|---|---|---|
| **Overview**          | `/dashboard`     | Tenant rollup, compliance score donut, CAT I/II/III heatmap, scan freshness KPIs. Drill in by clicking a tenant or severity tile. |
| **Cloud Explorer**    | `/explorer`      | Azure-portal-style tree of management group → subscription → resource group → machine. Click any node for its filtered findings. |
| **Machine Inventory** | `/inventory`     | Sortable / filterable table of every Azure + Arc machine. Click a row for the machine detail view (per-control status, comments, scan history, remediation actions). |
| **Resource Groups**   | `/groups/all`    | Group-level rollup with per-group compliance score and open CAT I count. |
| **Assessment Hierarchy** | `/pools`      | Nest cloud/domain/OU/OS/role scopes, configure explicit or tag membership, and preview/apply one assessment to descendants while preserving lower-level exceptions. Also lists derived platforms. |
| **Cross-checklist Assessment (experimental)** | `/checklists` | Import CKLBs, compare exact rules, apply one-time answers to explicit selections, inspect history/undo, and export individual CKLBs. Requires both feature flags and PostgreSQL. |

### Reporting

| Page | Path | What you do here |
|---|---|---|
| **Compliance Trends** | `/trends`           | Time-series of compliance score, CAT I drift, remediation throughput. Snapshots are taken nightly by the scheduler. |
| **POA&M**             | `/poams`            | Create / edit / close Plans of Action & Milestones. **New POA&M** records a single weakness — from an assessment, audit or pen test, or linked to one open finding — and **Edit** (in the detail panel) updates any field except the linked finding. Risk acceptance goes through approval: the POA&M author can draft a rationale and residual risk in **Edit**, and an approver with `poam:approve` who did not create the POA&M uses **Accept risk** in the detail panel. The rationale is required and is locked once accepted (changing the status withdraws the acceptance). The accepted rationale, residual risk, approver and date appear in the POA&M CSV, in the linked finding's COMMENTS in `.ckl`/`.cklb` exports (the checklist status stays Open), and in eMASS POA&M comments. Bulk-create from open findings; export all POA&Ms as CSV. |
| **Vulnerabilities**   | `/vulnerabilities`  | CVE-class findings from Microsoft Defender Vulnerability Management. Filter by severity/exploit availability, change status (Open / Mitigated / Risk Accepted / False Positive), or click **Sync from Defender** to pull a fresh batch. |
| **RMF / NIST**        | `/rmf`              | NIST 800-53 control coverage view, mapping STIG findings → RMF families. |
| **STIG Library**      | `/stigs`            | Browse benchmarks pulled from DISA, with version history and per-rule details. |

### Administration

| Page | Path | What you do here |
|---|---|---|
| **Bulk Remediation** | `/remediation` | Multi-select open findings across machines, choose severity filter, review the approval prompt, then push DSC/PowerSTIG remediation jobs in one batch. Recent jobs and their status are listed below. |
| **eMASS Sync**       | `/emass`       | Push all open POA&Ms or upload a CKLB checklist for a specific machine to eMASS. The page reports connector configuration status; if PEMs / API key are missing it explains exactly which App Settings to add. |
| **Audit Log**        | `/audit`       | Immutable log of every privileged action (scan triggered, status changed, POA&M edited, eMASS pushed, remediation job submitted). Filter by user, action, or date range. |
| **Users**            | `/users`       | View Entra-assigned roles (admin / operator / auditor). Role assignment itself is done in the Entra portal. |
| **Comprehensive scans** | `/scan-schedule` | Schedule inventory refresh, Azure signal collection, applicable OS STIG assessments, and immediate compliance rollups. |
| **Updates**          | `/updates`     | Choose whether releases are reported or installed automatically, with approval and maintenance-window controls. |

### Common workflows

**1. Run a comprehensive scan right now.**
On the Overview page, choose **Run Comprehensive Scan**. It refreshes inventory and Azure Policy/Defender/Guest Configuration signals, resolves each online machine's applicable active OS STIG from its discovered OS metadata, runs PowerSTIG for Windows or OpenSCAP for Arc Linux, and immediately recomputes compliance. On a machine page, **Assess Machine** runs the same flow for that host. CI can call `POST /api/scan/trigger`.

Application, browser, and database STIGs are not inferred merely because their platform says Windows or Linux. They require trustworthy installed-product inventory and a product-specific assessment runner; until those exist, the scheduler deliberately limits automatic applicability to supported operating-system benchmarks rather than reporting false coverage.

**1a. Schedule comprehensive scans (how often *you* decide).**
The dashboard is a **database that is refreshed by scans**, not a live query against Azure, so it only changes when a scan runs. Automatic comprehensive scans are **off by default**. Open **Settings → Comprehensive scans**, enable the schedule, then choose hourly, daily, or weekly, the run time, and your time zone. The page shows the calculated next run and latest result. Changes take effect without restarting or redeploying the app.

Pick hourly for active remediation, daily for steady-state monitoring, or weekly for slow-changing estates and audit preparation.

> **Resource overhead.** Each run pulls Resource Graph, Policy, Defender, ARM, and Guest Configuration data, then executes applicable in-guest OS assessments. Duration scales with machines and benchmarks and may be substantial, so weekly is the preferred steady-state cadence. Each run writes scan evidence and findings. **Overlapping runs are skipped** rather than stacked.

> **Assessment prerequisites.** The applicable STIG must have an active imported version. Windows assessment uses PowerSTIG through VM/Arc Run Command; Arc Linux uses OpenSCAP and the imported benchmark content URL. Offline hosts are skipped and per-host failures do not prevent the rest of the fleet from completing. Azure Policy and Defender signals can still take up to 24 hours to appear.

For business-hours gating, retries, and bundling vulnerability sync + history snapshots, the [Azure Functions timer](functions/README.md) (`scheduledScan`) is an alternative that calls the same endpoint from outside the app.

**2. Get a Teams alert when CAT I drift happens.**
Set `TEAMS_WEBHOOK_URL` in azd (`azd env set TEAMS_WEBHOOK_URL https://outlook.office.com/...`) before `azd up`, or set it on the Function App after the fact. The `complianceDriftCheck` function runs every 6 hours and posts to the channel when CAT I open or critical/exploitable CVE counts cross your `DRIFT_CAT1_THRESHOLD`.

**3. Push everything you have to eMASS.**
On the **eMASS Sync** page, pick the target eMASS system and click **Push all open POA&Ms**. To upload a CKLB for a single host, paste the machine ID and click **Upload CKLB**. Both actions are written to the audit log.

**4. Forward logs to Sentinel / Splunk.**
The deployment provisions a Log Analytics workspace and pipes all four resources (backend, frontend, Function App, Key Vault) into it. Connect Sentinel to that workspace, or use a Splunk add-on with the same workspace ID — no app changes needed.

**5. Bulk-fix a CAT I across the estate.**
*Bulk Remediation* → severity = **high** → select the affected findings → tick the authorisation checkbox → **Push remediation**. Each machine's job appears in the *Recent jobs* table with status updates.

**6. Roll back a scan/remediation.**
The audit log preserves before/after state; the *Machine* detail page exposes a **Revert** button on remediation jobs that have a captured DSC compiled MOF.

---

## Is this an "all-in-one" yet?

**~95%.** Items 1–5 of the original roadmap shipped in the v0.2 release. Honest gap analysis below.

### ✅ Already integrated (no other tool needed for these)

- Azure-native CSPM ingestion (Policy + Defender + Resource Graph + ARM)
- Azure Arc for non-Azure hosts (Windows, Linux, on-prem, AWS, GCP)
- Host-level STIG scanning (PowerSTIG for Windows, OpenSCAP for Linux) via Guest Configuration
- DISA SCAP Compliance Checker (SCC) result parsing
- POA&M lifecycle, exceptions, audit trail, RMF mapping
- `.ckl` / `.cklb` / JSON / CSV exports compatible with STIG Viewer 3 and eMASS
- Multi-tenant + multi-subscription rollup with executive dashboard
- Sovereign cloud support (Commercial / US Gov / DoD)
- **eMASS direct push** — v3 REST + DoD PKI mTLS, push POA&Ms and CKLB checklists from the **eMASS Sync** page
- **Scheduled scanning + drift alerts** — Azure Functions timer (`scheduledScan` 06:00 UTC; `complianceDriftCheck` every 6 h → Teams webhook)
- **SIEM forwarding** — Log Analytics workspace + diagnostic settings on backend / frontend / Function App / Key Vault, ready for Sentinel/Splunk pull
- **Vulnerability (CVE) ingestion** — Microsoft Defender Vulnerability Management sub-assessments rendered on the **Vulnerabilities** page with severity, CVSS, exploit availability, inline status
- **Bulk remediation** — multi-select open findings across machines, approval gate, batched DSC/PowerSTIG job submission

### ⚠️ Still gaps

| Gap | Status | What's needed |
|---|---|---|
| **Network device STIGs** (Cisco IOS, F5, etc.) | Not in scope | SSH-based scanners via Azure Automation hybrid worker |
| **Container image STIG scanning** | Not started | Defender for Containers ingestion + ACR webhook |
| **cATO body-of-evidence pack** | Not started | DOCX/PDF templated SSP/SAR/POA&M generator |
| **Hardware/firmware compliance** | Out of cloud-native scope | Keep ACAS/Tenable for this |
| **Multi-tenant SSO across customer tenants** (MSP) | Single-tenant Entra design today | Multi-tenant app reg + per-tenant data isolation |

### Remaining roadmap (in priority order)

1. ~~eMASS REST connector~~ — **shipped**
2. ~~Scheduled scanning + alerting~~ — **shipped**
3. ~~SIEM diagnostic setting~~ — **shipped**
4. ~~Vulnerability ingestion from MDC Servers Plan 2~~ — **shipped**
5. ~~Bulk remediation UI~~ — **shipped**
6. **Container & ACR image STIG scanning** (~2 weeks) — add Defender for Containers ingestion.
7. **cATO evidence pack generator** (~1 week) — DOCX/PDF templates for SSP/SAR/POA&M.

Completing items 6–7 brings this to **true single-pane-of-glass parity** with commercial CSPM+VM+STIG suites.

---

## Azure AD app registration

The deployed dashboard uses **one single-tenant app registration** for both SPA sign-in and API authorization. The recommended `scripts/deploy.ps1` path creates and configures it automatically through [scripts/create-app-registration.ps1](scripts/create-app-registration.ps1).

That registration contains:

- SPA redirect URIs for the deployed frontend and `http://localhost:5173`
- Application ID URI `api://<application-client-id>`
- Delegated scope `access_as_user`
- App roles `admin`, `issm`, `isso`, `operator`, and `auditor`
- Group claims limited to groups assigned to this enterprise application

The same Application (client) ID is used as `AZURE_CLIENT_ID` by the backend and exposed to the frontend runtime configuration. The deployment stores the generated secret in Key Vault and uses a Key Vault reference in App Service; do not put the secret in source control.

To assign other users or groups after deployment, open **Microsoft Entra ID > Enterprise applications > `<your-org> STIG Dashboard` > Users and groups > Add user/group**, then select the appropriate app role.

For a manual or portal-button deployment, first run:

```pwsh
./scripts/create-app-registration.ps1 -OrgName <your-org>
```

Use the printed Tenant ID, Application (client) ID, and secret in the deployment wizard. The secret value is shown only when it is created.

---

## GitHub Secrets configuration

Add the following secrets to your repository (**Settings > Secrets and variables > Actions**):

| Secret | Description |
|--------|-------------|
| `AZURE_CREDENTIALS` | Output of `az ad sp create-for-rbac --sdk-auth --role contributor --scopes /subscriptions/<SUB_ID>` |
| `AZURE_BACKEND_APP_NAME` | App Service name for the backend (from the ARM deployment output) |
| `AZURE_FRONTEND_APP_NAME` | App Service name for the frontend |
| `AZURE_CONTAINER_REGISTRY` | ACR login server, e.g. `myregistry.azurecr.io` |
| `ACR_USERNAME` | ACR admin username (ACR > Access keys) |
| `ACR_PASSWORD` | ACR admin password |
| `VITE_AZURE_CLIENT_ID` | Frontend SPA client ID (embedded at build time) |
| `VITE_AZURE_TENANT_ID` | Azure AD tenant ID |
| `VITE_API_SCOPE` | `api://<BACKEND_CLIENT_ID>/access_as_user` |

---

## Local development — real Azure data

```bash
# Authenticate with Azure (uses DefaultAzureCredential → AzureCliCredential)
az login

# Backend .env — disable mock mode and set real credentials
cat > backend/.env <<EOF
NODE_ENV=development
MOCK_MODE=false
PORT=3001
AZURE_TENANT_ID=<your-tenant-id>
AZURE_CLIENT_ID=<backend-client-id>
AZURE_CLIENT_SECRET=<backend-client-secret>
DATABASE_URL=postgresql://stiguser:changeme@localhost:5432/stigdb
FRONTEND_URL=http://localhost:5173
LOG_LEVEL=debug
AZURE_SUBSCRIPTION_IDS=<sub1-id>,<sub2-id>
EOF

# Start local PostgreSQL (Docker)
docker run -d --name stig-postgres \
  -e POSTGRES_USER=stiguser \
  -e POSTGRES_PASSWORD=changeme \
  -e POSTGRES_DB=stigdb \
  -p 5432:5432 postgres:16-alpine

# Run TypeORM migrations
cd backend && npm run migration:run

# Start backend
npm run dev

# Frontend .env
cat > frontend/.env <<EOF
VITE_AZURE_CLIENT_ID=<spa-client-id>
VITE_AZURE_TENANT_ID=<your-tenant-id>
VITE_API_SCOPE=api://<backend-client-id>/access_as_user
VITE_MOCK_MODE=false
EOF

# Start frontend
cd frontend && npm run dev
```

---

## Database migrations

> Migrations now run **automatically** on backend startup in production. Set `SKIP_AUTO_MIGRATIONS=true` to disable. The commands below are still useful for local dev.

```bash
cd backend

# Generate migration from entity changes
npm run migration:generate -- src/database/migrations/MyMigration

# Run pending migrations
npm run migration:run

# Revert last migration
npm run migration:revert
```

---

## Running tests

Database-backed opt-in suites: [hierarchy validation](#live-postgresql-validation)
and [CKLB validation](#repeatable-cklb-validation). Both require dedicated disposable
databases and are skipped by ordinary Jest runs without their respective URLs.

```bash
# Unit + integration tests (MOCK_MODE automatically set by jest setup)
cd backend && npm test

# Frontend component tests
cd frontend && npm test

# E2E tests (requires Docker Compose stack running on localhost)
docker compose up -d
cd e2e && npm test
```

---

## Project structure

```
azure-stig-dashboard/
├── backend/
│   ├── src/
│   │   ├── connectors/          # Azure SDK connectors + ScanOrchestrator
│   │   ├── database/            # TypeORM DataSource, entities, mockSeed
│   │   ├── exporters/           # CKL / JSON / CSV exporter
│   │   ├── middleware/          # auth.ts (JWT RBAC), errorHandler.ts
│   │   ├── models/              # 13 TypeORM entity classes
│   │   ├── routes/              # Express routers (machines, scan, export, …)
│   │   ├── utils/               # Winston logger
│   │   └── index.ts             # App entry point
│   ├── openapi.yaml             # OpenAPI 3.0 spec
│   ├── Dockerfile
│   └── package.json
├── frontend/
│   ├── src/
│   │   ├── auth/                # MSAL configuration
│   │   ├── components/          # NavBar, ComplianceDonut, ComplianceBadge
│   │   ├── hooks/               # useApi (Axios + token injection)
│   │   ├── pages/               # Dashboard, Inventory, Machine, Group, Audit
│   │   ├── types/               # Shared TypeScript interfaces
│   │   ├── App.tsx
│   │   └── main.tsx
│   ├── Dockerfile
│   ├── nginx.conf
│   └── package.json
├── e2e/                         # Playwright end-to-end tests
├── infra/
│   ├── main.bicep               # Bicep IaC template
│   └── azuredeploy.json         # ARM JSON for Deploy to Azure button
├── docs/
│   ├── architecture.md
│   ├── data-flow.md
│   ├── example-mapping.json     # Azure Policy/Defender → STIG control mapping
│   └── sample.ckl               # Sample STIG Viewer checklist export
├── .github/workflows/deploy.yml # 3-job CI/CD pipeline
├── docker-compose.yml
├── sample.env                   # Template for .env files
└── package.json                 # npm workspaces root
```

---

## API reference

Interactive Swagger UI is served at `/api/docs` when the backend is running.

Key endpoints:

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/health` | None | Health check |
| GET | `/api/machines` | Any role | Paginated machine list with compliance scores |
| GET | `/api/machines/:id` | Any role | Machine detail with all findings |
| PATCH | `/api/machines/:id/findings/:fid` | operator+ | Update finding status/comments |
| POST | `/api/scan/trigger` | operator+ | Trigger on-demand scan |
| GET | `/api/scan` | Any role | List scans / latest scan status |
| GET | `/api/groups` | Any role | List resource groups |
| GET | `/api/groups/:id/compliance` | Any role | Resource group compliance rollup |
| POST | `/api/export/checklist` | auditor+ | Export .ckl / JSON / CSV |
| GET | `/api/controls` | Any role | List STIG controls |
| GET | `/api/audit` | Any role | Audit log |

Full spec: [backend/openapi.yaml](backend/openapi.yaml)

Experimental CKLB endpoints are documented here; they are not yet included in
the OpenAPI spec. All require authentication and per-document permissions:

```http
GET    /api/checklists/config                   feature/readiness/limits/writable boundaries
POST   /api/checklists/import-preview           validate files and preview import
POST   /api/checklists/imports                  confirm import (previewHash required)
GET    /api/checklists                          paginated library
GET    /api/checklists/groups                   benchmark/release groups
GET    /api/checklists/rules                     exact rule search within a benchmarkKey
GET    /api/checklists/targets                   paginated comparison for a ruleKey
POST   /api/checklists/assessment-preview       preview explicit rule-instance IDs
POST   /api/checklists/assessments               confirm preview with stable requestId
GET    /api/checklists/batches                   authorized history and undo availability
POST   /api/checklists/batches/:id/undo          guarded confirmed undo
POST   /api/checklists/exports                  explicit documents as individual CKLB or ZIP
GET    /api/checklists/:id/download             individual CKLB
```

`ruleIds` are stored rule-instance UUIDs, **not** public V/SV identifiers.
Disabled authoring routes return `FEATURE_DISABLED` (404); demo/uninitialized
storage returns `DATABASE_REQUIRED` (503). See the
[router](backend/src/routes/checklists.ts) and
[typed input schemas](backend/src/checklists/workspace.ts) for request shapes.

---

## Export formats

### Imported CKLB round-trip (experimental)

Use the [cross-checklist workspace](#experimental-cross-checklist-cklb-assessment)
for individual CKLB or ZIP downloads from immutable imported sources plus approved
assessment overlays. This is distinct from generated inventory exports and the
existing eMASS CKLB generator; actual SCC/Viewer acceptance remains outstanding.

### STIG Viewer Checklist (`.ckl`)

POST `/api/export/checklist` with `{ "machineId": "...", "format": "ckl" }`.

Returns a STIG Viewer-compatible XML file that can be opened directly in **STIG Viewer 3** or imported into **eMASS**.

Status mapping:

| Database value | CKL status |
|---|---|
| `open` | `Open` |
| `not_a_finding` | `NotAFinding` |
| `not_applicable` | `Not_Applicable` |
| `not_reviewed` | `Not_Reviewed` |

See [docs/sample.ckl](docs/sample.ckl) for a complete example.

### JSON / CSV

Same endpoint with `"format": "json"` or `"format": "csv"`. Returns all findings for the machine or resource group as a flat array / spreadsheet.

---

## Contributing

1. Fork and create a feature branch.
2. `npm install` at the repo root to install all workspace dependencies.
3. Run `MOCK_MODE=true npm test` in `backend/` to verify all tests pass.
4. Open a pull request — the GitHub Actions workflow will run lint + tests automatically.

---

## Security

Found a vulnerability? **Do not open a public issue** — use
[private vulnerability reporting](https://github.com/jstan13/azure-stig-dashboard/security/advisories/new).
Full policy, scope, and safe-harbour terms: [SECURITY.md](SECURITY.md).

To verify release signatures and provenance before deploying, see
[docs/verifying-releases.md](docs/verifying-releases.md).

---

## License

MIT — see [LICENSE](LICENSE).
