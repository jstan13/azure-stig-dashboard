@description('Base name used for all resources (lowercase letters and numbers only, 3-20 chars)')
@minLength(3)
@maxLength(20)
param baseName string = 'stigdash'

@description('Azure region for all resources')
param location string = resourceGroup().location

@description('App Service SKU (used when autoSizeByTrackedHosts=false)')
@allowed(['F1', 'B1', 'B2', 'S1', 'S2', 'P1v3'])
param appServiceSku string = 'B1'

@description('When true, App Service SKU + diagnostics + scheduler defaults are derived from trackedHostCount')
param autoSizeByTrackedHosts bool = true

@description('Estimated number of hosts this deployment will track')
@minValue(1)
param trackedHostCount int = 25

@description('Azure AD tenant ID for OIDC auth')
param azureTenantId string = subscription().tenantId

@description('Azure AD client ID (app registration). Optional: demo mode has no sign-in.')
param azureClientId string = ''

@description('Azure AD client secret (store in Key Vault in production)')
@secure()
param azureClientSecret string = ''

@description('PostgreSQL administrator login')
param dbAdminLogin string = 'stigadmin'

@description('PostgreSQL administrator password. Not needed in demo mode, which provisions no database.')
@secure()
param dbAdminPassword string = ''

@description('Stable, high-entropy key that encrypts eMASS credentials saved from Settings. Keep it constant across deployments; changing it makes saved eMASS credentials undecryptable. When empty, the client secret is used for compatibility with earlier releases.')
@secure()
param emassConfigEncryptionKey string = ''

@description('Demo mode — serves seeded sample data, disables sign-in and accepts every API request unauthenticated. Never enable for a deployment holding real data.')
param mockMode bool = false

@description('Target Azure cloud environment')
@allowed([
  'AzureCloud'
  'AzureUSGovernment'
  'AzureUSGovernmentDoD'
])
param cloudEnvironment string = 'AzureCloud'

@description('Enforce strict finding traceability on exports')
param strictTraceability bool = true

@description('JSON public-key trust anchors authenticated from the actual STIG publishers. Empty blocks all new content activation; never substitute project/team signing keys.')
param stigPublisherTrustJson string = ''

@description('HTTPS compact-JWS manifest from a configured publisher origin. No unverified feed or key is assumed.')
param stigPublisherManifestUrl string = ''

@description('Optional comma-separated existing Log Analytics workspace UUIDs for read-only ConfigurationData software inventory. Grant workspace-level Log Analytics Reader separately through IaC.')
param productInventoryWorkspaceIds string = ''

@description('When true, disable public telemetry/query and require explicit ingress CIDR allow-list for App Services')
param lockdownNetworking bool = false

@description('Allowed ingress CIDRs for frontend/backend when lockdownNetworking=true')
param allowedIngressCidrs array = []

@description('Resource group containing VMs/Arc machines that this app may assess and remediate')
param remediationTargetResourceGroupName string = resourceGroup().name

@description('Provision the scheduled-scan Azure Function App + Storage on a Consumption plan')
param enableScheduler bool = true

@description('Forward backend + Function App diagnostics to Log Analytics so Sentinel/Splunk can pull from there')
param enableDiagnostics bool = true

@description('When true, scheduled jobs only run during the configured business-hours window')
param businessHoursMode bool = false

@description('IANA timezone used for business-hours gating in the Function App (for example: UTC, America/New_York)')
param businessHoursTimeZone string = 'UTC'

@description('Business-hours start hour (0-23, inclusive) in businessHoursTimeZone')
@minValue(0)
@maxValue(23)
param businessHoursStartHour int = 8

@description('Business-hours end hour (0-23, exclusive) in businessHoursTimeZone')
@minValue(0)
@maxValue(23)
param businessHoursEndHour int = 18

@description('When true, the Function App will stop the web apps + PostgreSQL outside business hours and start them before business hours')
param autoShutdownOutsideBusinessHours bool = false

@description('Comma-separated names of additional VMs in this resource group (e.g. STIG test hosts) to start/deallocate on the same business-hours schedule as the web apps + PostgreSQL. Leave empty to manage none.')
param powerScheduleExtraVmNames string = ''

@description('Start schedule for business-hours auto-start (NCRONTAB with seconds, UTC). Default: 07:45 UTC weekdays')
param businessHoursStartCron string = '0 45 7 * * 1-5'

@description('Stop schedule for business-hours auto-shutdown (NCRONTAB with seconds, UTC). Default: 18:15 UTC weekdays')
param businessHoursStopCron string = '0 15 18 * * 1-5'

@description('Optional incoming-webhook URL for Microsoft Teams compliance drift alerts')
param teamsWebhookUrl string = ''

@description('CAT I open finding threshold for drift alerts (0 = alert on any open CAT I)')
param driftCat1Threshold int = 0

// ── Auto-update ──
// The scheduler Function performs the swap. It has to live outside both web
// apps, because replacing the backend image kills whatever is doing the work.
@description('How new releases reach this deployment: off (never check), notify (tell me only), auto (install during the maintenance window)')
@allowed([
  'off'
  'notify'
  'auto'
])
param autoUpdateMode string = 'notify'

@description('When true an administrator approves each release before it installs; when false approved releases install unattended ("set and forget")')
param autoUpdateRequireApproval bool = true

@description('Day of the auto-update maintenance window: -1 = any day, 0 = Sunday through 6 = Saturday')
@minValue(-1)
@maxValue(6)
param autoUpdateDay int = -1

@description('Hour (0-23) in autoUpdateTimeZone when auto-updates may install')
@minValue(0)
@maxValue(23)
param autoUpdateHour int = 2

@description('IANA timezone for the auto-update maintenance window (for example: UTC, America/New_York)')
param autoUpdateTimeZone string = 'UTC'

@description('GitHub repository (owner/name) that publishes releases for this deployment')
param updateSourceRepo string = 'jstan13/azure-stig-dashboard'

@description('Release tag currently deployed. Release builds set this; leave empty for source deployments.')
param releaseTag string = ''

// Release builds pin these to signed, immutable digests; azd leaves them empty
// and deploys the app code from source instead.
@description('Backend container image, e.g. ghcr.io/org/stig-backend@sha256:... Leave empty to deploy code from source (azd).')
param backendImage string = ''

@description('Frontend container image, e.g. ghcr.io/org/stig-frontend@sha256:... Leave empty to deploy code from source (azd).')
param frontendImage string = ''

@description('Public URL of the scheduler Function zip package. Leave empty to deploy code from source (azd).')
param schedulerPackageUrl string = ''

@description('PowerSTIG 4.30.0 package URL. Point this at an approved internal mirror in restricted networks.')
param powerStigPackageUrl string = 'https://www.powershellgallery.com/api/v2/package/PowerSTIG/4.30.0'

@description('PowerShell repository used to install PowerSTIG on assessed machines.')
param powerStigRepository string = 'PSGallery'

@description('Allow assessed machines to install PowerSTIG. Set false when the module is preinstalled from an offline source.')
param powerStigAllowInstall bool = true

@description('GitHub-compatible API base URL used for update checks. Only used when auto-update is enabled.')
param githubApiBaseUrl string = 'https://api.github.com'

@description('GitHub-compatible raw-content base URL used to retrieve release templates. Only used when auto-update is enabled.')
param githubRawBaseUrl string = 'https://raw.githubusercontent.com'

// ── Variables ─────────────────────────────────────────────────────────────────
var planName     = '${baseName}-plan'
var backendName  = '${baseName}-api'
var frontendName = '${baseName}-web'
var dbServerName = '${baseName}-pg'
var dbName       = 'stigdashboard'
var aiName       = '${baseName}-ai'
var lawName      = '${baseName}-law'
var funcName     = '${baseName}-func'
var funcStorageName = take(replace('${baseName}funcsa', '-', ''), 24)
var scanStorageName = '${take(replace(baseName, '-', ''), 6)}${uniqueString(resourceGroup().id, baseName)}audit'
var keyVaultName = take(replace('${baseName}-stig-kv', '-', ''), 24)
// Built-in role: Key Vault Secrets User
var kvSecretsUserRoleId = '4633458b-17de-408a-b874-0445c86b69e6'
var isGov = cloudEnvironment == 'AzureUSGovernment' || cloudEnvironment == 'AzureUSGovernmentDoD'
var appHostSuffix = isGov ? 'azurewebsites.us' : 'azurewebsites.net'
var authorityHost = isGov ? 'https://login.microsoftonline.us' : 'https://login.microsoftonline.com'
var graphHost = cloudEnvironment == 'AzureUSGovernmentDoD' ? 'https://dod-graph.microsoft.us' : (isGov ? 'https://graph.microsoft.us' : 'https://graph.microsoft.com')
var armHost = isGov ? 'https://management.usgovcloudapi.net' : 'https://management.azure.com'
var backendLinuxFxVersion  = empty(backendImage)  ? 'NODE|22-lts' : 'DOCKER|${backendImage}'
var frontendLinuxFxVersion = empty(frontendImage) ? 'NODE|22-lts' : 'DOCKER|${frontendImage}'
var backendRegistryUrl  = 'https://${first(split(backendImage, '/'))}'
var frontendRegistryUrl = 'https://${first(split(frontendImage, '/'))}'
var autoAppServiceSku = trackedHostCount <= 150 ? 'B1' : 'S1'
var autoEnableScheduler = trackedHostCount > 25
var autoEnableDiagnostics = trackedHostCount > 150
var effectiveAppServiceSku = autoSizeByTrackedHosts ? autoAppServiceSku : appServiceSku
var effectiveEnableDiagnostics = autoSizeByTrackedHosts ? autoEnableDiagnostics : enableDiagnostics
var autoUpdateEnabled = autoUpdateMode != 'off'
// Scheduled scanning is what sizing decides; deploying the Function App is not.
// Auto-update needs that Function App even on the smallest deployment, so the
// two decisions are kept apart and the scan timers are gated by a setting.
var scheduledScansEnabled = autoSizeByTrackedHosts ? autoEnableScheduler : enableScheduler
var effectiveEnableScheduler = scheduledScansEnabled || autoUpdateEnabled
var enableBusinessHoursShutdown = effectiveEnableScheduler && businessHoursMode && autoShutdownOutsideBusinessHours
// One custom role covers both jobs the Function performs against ARM.
var needsSchedulerOpsRole = enableBusinessHoursShutdown || autoUpdateEnabled
// Resolved from names (not declared as `existing` resources) so this works whether
// or not the VM was created by this template — it only needs to live in this RG.
var powerScheduleExtraVmNamesSplit = [for n in split(powerScheduleExtraVmNames, ','): trim(n)]
var powerScheduleExtraVmNamesTrimmed = filter(powerScheduleExtraVmNamesSplit, n => !empty(n))
var powerScheduleExtraVmResourceIds = [for n in powerScheduleExtraVmNamesTrimmed: resourceId('Microsoft.Compute/virtualMachines', n)]

// ── App Service Plan ───────────────────────────────────────────────────────────
resource appServicePlan 'Microsoft.Web/serverfarms@2023-01-01' = {
  name: planName
  location: location
  sku: {
    name: effectiveAppServiceSku
  }
  kind: 'linux'
  properties: {
    reserved: true
  }
}

// ── Application Insights ───────────────────────────────────────────────────────
resource appInsights 'Microsoft.Insights/components@2020-02-02' = {
  name: aiName
  location: location
  kind: 'web'
  properties: {
    Application_Type: 'web'
    WorkspaceResourceId: logAnalytics.id
    publicNetworkAccessForIngestion: lockdownNetworking ? 'Disabled' : 'Enabled'
    publicNetworkAccessForQuery: lockdownNetworking ? 'Disabled' : 'Enabled'
  }
}
// ── Key Vault (Audit #3 — store AZURE_CLIENT_SECRET + DB password) ───────────
resource keyVault 'Microsoft.KeyVault/vaults@2023-07-01' = {
  name: keyVaultName
  location: location
  properties: {
    tenantId: subscription().tenantId
    sku: { family: 'A', name: 'standard' }
    enableRbacAuthorization: true
    enableSoftDelete: true
    enablePurgeProtection: true
    softDeleteRetentionInDays: 90
    publicNetworkAccess: lockdownNetworking ? 'Disabled' : 'Enabled'
  }
}

resource kvSecretClientSecret 'Microsoft.KeyVault/vaults/secrets@2023-07-01' = {
  parent: keyVault
  name: 'AZURE-CLIENT-SECRET'
  // Key Vault rejects an empty secret value, and demo deployments have none.
  properties: { value: empty(azureClientSecret) ? 'not-configured' : azureClientSecret }
}

// Only the password is stored as a secret. The full connection string is
// composed by the backend at runtime from the discrete DB_* settings, so no
// credential is ever embedded in a template variable or deployment output.
resource kvSecretDbPassword 'Microsoft.KeyVault/vaults/secrets@2023-07-01' = {
  parent: keyVault
  name: 'DB-PASSWORD'
  properties: { value: empty(dbAdminPassword) ? 'not-configured' : dbAdminPassword }
}

// Separate from AZURE-CLIENT-SECRET so client-secret rotation does not strand
// saved eMASS credentials. Outside demo mode the backend refuses the
// 'not-configured' placeholder.
resource kvSecretEmassKey 'Microsoft.KeyVault/vaults/secrets@2023-07-01' = {
  parent: keyVault
  name: 'EMASS-CONFIG-ENCRYPTION-KEY'
  properties: {
    value: !empty(emassConfigEncryptionKey)
      ? emassConfigEncryptionKey
      : (empty(azureClientSecret) ? 'not-configured' : azureClientSecret)
  }
}
// ── PostgreSQL Flexible Server ────────────────────────────────────
// Demo mode serves seeded sample data from memory and never opens a connection,
// so it gets no server to pay for.
resource pgServer 'Microsoft.DBforPostgreSQL/flexibleServers@2023-06-01-preview' = if (!mockMode) {
  name: dbServerName
  location: location
  sku: {
    name: 'Standard_B1ms'
    tier: 'Burstable'
  }
  properties: {
    administratorLogin: dbAdminLogin
    administratorLoginPassword: dbAdminPassword
    version: '16'
    storage: {
      storageSizeGB: 32
    }
    backup: {
      backupRetentionDays: 7
      geoRedundantBackup: 'Disabled'
    }
    highAvailability: {
      mode: 'Disabled'
    }
    authConfig: {
      activeDirectoryAuth: 'Disabled'
      passwordAuth: 'Enabled'
    }
  }
}

resource pgDatabase 'Microsoft.DBforPostgreSQL/flexibleServers/databases@2023-06-01-preview' = if (!mockMode) {
  parent: pgServer
  name: dbName
  properties: {
    charset: 'UTF8'
    collation: 'en_US.utf8'
  }
}

// Enforce TLS on all client connections (defense-in-depth; pairs with the
// backend's certificate-verifying TLS connection). Clients that connect
// without SSL are rejected by the server.
resource pgRequireSsl 'Microsoft.DBforPostgreSQL/flexibleServers/configurations@2023-06-01-preview' = if (!mockMode) {
  parent: pgServer
  name: 'require_secure_transport'
  properties: {
    value: 'ON'
    source: 'user-override'
  }
}

// Allow Azure-hosted services (App Service) to reach the flexible server.
// 0.0.0.0 -> 0.0.0.0 is the special "Allow Azure services" rule.
resource pgFirewallAzure 'Microsoft.DBforPostgreSQL/flexibleServers/firewallRules@2023-06-01-preview' = if (!mockMode && !lockdownNetworking) {
  parent: pgServer
  name: 'AllowAzureServices'
  properties: {
    startIpAddress: '0.0.0.0'
    endIpAddress: '0.0.0.0'
  }
}

// ── Backend App Service (API) ─────────────────────────────────────────────────
// Demo mode has no server to point at, and the backend never opens a connection.
var dbAppSettings = mockMode ? [] : [
  { name: 'DB_HOST',                        value: pgServer.properties.fullyQualifiedDomainName    }
  { name: 'DB_PORT',                        value: '5432'                                         }
  { name: 'DB_NAME',                        value: dbName                                         }
  { name: 'DB_USER',                        value: dbAdminLogin                                   }
  { name: 'DB_PASSWORD',                    value: '@Microsoft.KeyVault(SecretUri=${kvSecretDbPassword.properties.secretUri})' }
  { name: 'DB_SSL',                         value: 'true'                                         }
]

var backendAppSettings = concat([
  { name: 'NODE_ENV',                       value: 'production'                                    }
  { name: 'MOCK_MODE',                      value: mockMode ? 'true' : 'false'                    }
  { name: 'ALLOW_MOCK_IN_PRODUCTION',       value: mockMode ? 'true' : 'false'                    }
  { name: 'STRICT_TRACEABILITY',            value: strictTraceability ? 'true' : 'false'           }
  { name: 'STIG_PUBLISHER_TRUST_JSON',       value: stigPublisherTrustJson                           }
  { name: 'STIG_PUBLISHER_MANIFEST_URL',     value: stigPublisherManifestUrl                         }
  { name: 'PRODUCT_INVENTORY_WORKSPACE_IDS', value: productInventoryWorkspaceIds                    }
  // Seed values only: once the policy row exists, the Updates page owns it.
  { name: 'AUTO_UPDATE_MODE',               value: autoUpdateMode                                  }
  { name: 'AUTO_UPDATE_REQUIRE_APPROVAL',   value: autoUpdateRequireApproval ? 'true' : 'false'    }
  { name: 'AUTO_UPDATE_DAY',                value: autoUpdateDay < 0 ? '' : string(autoUpdateDay)  }
  { name: 'AUTO_UPDATE_HOUR',               value: string(autoUpdateHour)                          }
  { name: 'AUTO_UPDATE_TIME_ZONE',          value: autoUpdateTimeZone                              }
  // Seed values only: once the power_schedule row exists, the Settings page
  // owns the window and the scheduler Function reads it from the backend.
  { name: 'BUSINESS_HOURS_MODE',            value: businessHoursMode ? 'true' : 'false'            }
  { name: 'BUSINESS_HOURS_AUTO_SHUTDOWN',   value: autoShutdownOutsideBusinessHours ? 'true' : 'false' }
  { name: 'BUSINESS_HOURS_TIME_ZONE',       value: businessHoursTimeZone                           }
  { name: 'BUSINESS_HOURS_START_HOUR',      value: string(businessHoursStartHour)                  }
  { name: 'BUSINESS_HOURS_END_HOUR',        value: string(businessHoursEndHour)                    }
  { name: 'RELEASE_TAG',                    value: releaseTag                                      }
  { name: 'AZURE_CLOUD',                    value: cloudEnvironment                                }
  { name: 'AZURE_AUTHORITY_HOST',           value: authorityHost                                   }
  { name: 'AZURE_GRAPH_ENDPOINT',           value: graphHost                                       }
  { name: 'AZURE_ARM_ENDPOINT',             value: armHost                                         }
  { name: 'POWERSTIG_PACKAGE_URL',          value: powerStigPackageUrl                              }
  { name: 'POWERSTIG_REPOSITORY',           value: powerStigRepository                              }
  { name: 'POWERSTIG_ALLOW_INSTALL',        value: powerStigAllowInstall ? 'true' : 'false'         }
  { name: 'AZURE_TENANT_ID',                value: azureTenantId                                  }
  { name: 'AZURE_CLIENT_ID',                value: azureClientId                                  }
  { name: 'AZURE_CLIENT_SECRET',            value: '@Microsoft.KeyVault(SecretUri=${kvSecretClientSecret.properties.secretUri})' }
  { name: 'EMASS_CONFIG_ENCRYPTION_KEY',     value: '@Microsoft.KeyVault(SecretUri=${kvSecretEmassKey.properties.secretUri})' }
  { name: 'AZURE_SUBSCRIPTION_ID',           value: subscription().subscriptionId                   }
  { name: 'AZURE_SUBSCRIPTION_IDS',          value: subscription().subscriptionId                   }
  { name: 'APPINSIGHTS_INSTRUMENTATIONKEY', value: appInsights.properties.InstrumentationKey      }
  { name: 'FRONTEND_URL',                   value: 'https://${frontendName}.${appHostSuffix}'     }
], dbAppSettings, mockMode ? [] : [
  { name: 'AZURE_STORAGE_ACCOUNT_NAME', value: scanStorage!.name }
], empty(backendImage) ? [
  { name: 'WEBSITE_NODE_DEFAULT_VERSION',   value: '~22'                                          }
  { name: 'SCM_DO_BUILD_DURING_DEPLOYMENT', value: 'false'                                        }
  { name: 'ENABLE_ORYX_BUILD',               value: 'false'                                        }
] : [
  { name: 'WEBSITES_PORT',                  value: '3001'                                         }
  { name: 'DOCKER_REGISTRY_SERVER_URL',     value: backendRegistryUrl                             }
  { name: 'WEBSITES_ENABLE_APP_SERVICE_STORAGE', value: 'false'                                   }
])

resource backendApp 'Microsoft.Web/sites@2023-01-01' = {
  name: backendName
  location: location
  tags: {
    'azd-service-name': 'backend'
  }
  identity: {
    type: 'SystemAssigned'
  }
  properties: {
    serverFarmId: appServicePlan.id
    httpsOnly: true
    siteConfig: {
      linuxFxVersion: backendLinuxFxVersion
      appCommandLine: empty(backendImage) ? 'npm start' : ''
      alwaysOn: effectiveAppServiceSku != 'F1'
      http20Enabled: true
      minTlsVersion: '1.2'
      ftpsState: 'Disabled'
      ipSecurityRestrictionsDefaultAction: lockdownNetworking ? 'Deny' : 'Allow'
      scmIpSecurityRestrictionsDefaultAction: lockdownNetworking ? 'Deny' : 'Allow'
      ipSecurityRestrictions: [for (cidr, i) in allowedIngressCidrs: {
        ipAddress: cidr
        action: 'Allow'
        priority: 100 + i
        name: 'allow-${i}'
      }]
    }
  }
}

// Applied after the Key Vault RBAC grant so the @Microsoft.KeyVault references
// resolve on first boot instead of leaving the API without DB credentials.
resource backendAppConfig 'Microsoft.Web/sites/config@2023-01-01' = {
  parent: backendApp
  name: 'appsettings'
  properties: toObject(backendAppSettings, s => s.name, s => s.value)
  dependsOn: [
    kvRoleAssignment
  ]
}

// Grant the backend's system-assigned managed identity permission to read
// secrets from the Key Vault (Audit #3).
resource kvRoleAssignment 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: keyVault
  name: guid(keyVault.id, backendApp.id, kvSecretsUserRoleId)
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', kvSecretsUserRoleId)
    principalId: backendApp.identity.principalId
    principalType: 'ServicePrincipal'
  }
}

resource scanStorage 'Microsoft.Storage/storageAccounts@2023-01-01' = if (!mockMode) {
  name: scanStorageName
  location: location
  sku: { name: 'Standard_LRS' }
  kind: 'StorageV2'
  properties: {
    accessTier: 'Hot'
    minimumTlsVersion: 'TLS1_2'
    allowBlobPublicAccess: false
    allowSharedKeyAccess: false
    supportsHttpsTrafficOnly: true
  }
}

resource scanBlobService 'Microsoft.Storage/storageAccounts/blobServices@2023-01-01' = if (!mockMode) {
  parent: scanStorage
  name: 'default'
}

resource scanResultsContainer 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-01-01' = if (!mockMode) {
  parent: scanBlobService
  name: 'stig-scan-results'
  properties: { publicAccess: 'None' }
}

resource scanStorageAccess 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!mockMode) {
  name: guid(scanStorage!.id, backendApp.id, 'scan-results-blob-contributor')
  scope: scanStorage
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', 'ba92f5b4-2d11-453d-a403-e96b0029c9fe')
    principalId: backendApp.identity.principalId
    principalType: 'ServicePrincipal'
  }
}

// Grant the backend's managed identity least-privilege execution rights in the
// remediation target resource group. Deployed as a module scoped to that RG so
// the custom role and assignment are created at the correct scope.
module remediationAccess 'modules/remediationAccess.bicep' = if (!empty(remediationTargetResourceGroupName)) {
  name: 'stig-remediation-access'
  scope: resourceGroup(remediationTargetResourceGroupName)
  params: {
    baseName: baseName
    principalId: backendApp.identity.principalId
  }
}

// ── Frontend App Service (Static HTML served by nginx via Docker) ─────────────
resource frontendApp 'Microsoft.Web/sites@2023-01-01' = {
  name: frontendName
  location: location
  tags: {
    'azd-service-name': 'frontend'
  }
  properties: {
    serverFarmId: appServicePlan.id
    httpsOnly: true
    siteConfig: {
      linuxFxVersion: frontendLinuxFxVersion
      appCommandLine: empty(frontendImage) ? 'node server.cjs' : ''
      http20Enabled: true
      minTlsVersion: '1.2'
      ftpsState: 'Disabled'
      ipSecurityRestrictionsDefaultAction: lockdownNetworking ? 'Deny' : 'Allow'
      scmIpSecurityRestrictionsDefaultAction: lockdownNetworking ? 'Deny' : 'Allow'
      ipSecurityRestrictions: [for (cidr, i) in allowedIngressCidrs: {
        ipAddress: cidr
        action: 'Allow'
        priority: 100 + i
        name: 'allow-${i}'
      }]
      appSettings: concat([
        // Names consumed by the frontend container entrypoint to render runtime-config.js.
        { name: 'AZURE_CLIENT_ID',           value: azureClientId   }
        { name: 'AZURE_TENANT_ID',           value: azureTenantId   }
        { name: 'AZURE_CLOUD',               value: cloudEnvironment }
        { name: 'AZURE_AUTHORITY_HOST',      value: authorityHost   }
        { name: 'API_URL',                   value: 'https://${backendName}.${appHostSuffix}' }
        { name: 'API_SCOPE',                 value: 'api://${azureClientId}/access_as_user' }
        // nginx resolves its proxy upstream while loading config, so this has
        // to name a host that exists outside the compose network.
        { name: 'BACKEND_ORIGIN',            value: 'https://${backendName}.${appHostSuffix}' }
        { name: 'MOCK_MODE',                 value: mockMode ? 'true' : 'false' }
        { name: 'WEBSITES_PORT',             value: '8080' }
      ], empty(frontendImage) ? [
        { name: 'SCM_DO_BUILD_DURING_DEPLOYMENT', value: 'false' }
      ] : [
        { name: 'DOCKER_REGISTRY_SERVER_URL', value: frontendRegistryUrl }
        { name: 'WEBSITES_ENABLE_APP_SERVICE_STORAGE', value: 'false' }
      ])
    }
  }
}

// ── Log Analytics + Diagnostics (SIEM-ready) ───────────────────────────────
// Unconditional: classic Application Insights components can no longer be
// created, so the component needs a workspace even when diagnostics are off.
// The workspace itself is free; only ingestion is billed, and the diagnostic
// settings that drive most of that stay behind the toggle below.
resource logAnalytics 'Microsoft.OperationalInsights/workspaces@2022-10-01' = {
  name: lawName
  location: location
  properties: {
    sku: { name: 'PerGB2018' }
    retentionInDays: 30
    features: { enableLogAccessUsingOnlyResourcePermissions: true }
  }
}

// Stream backend App Service logs + metrics to Log Analytics so Sentinel /
// Splunk / 3rd-party SIEMs can pull from a single workspace.
resource backendDiag 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = if (effectiveEnableDiagnostics) {
  scope: backendApp
  name: 'siem-stream'
  properties: {
    workspaceId: logAnalytics.id
    logs: [
      { category: 'AppServiceHTTPLogs',         enabled: true }
      { category: 'AppServiceConsoleLogs',      enabled: true }
      { category: 'AppServiceAppLogs',          enabled: true }
      { category: 'AppServiceAuditLogs',        enabled: true }
      { category: 'AppServiceIPSecAuditLogs',   enabled: true }
      { category: 'AppServicePlatformLogs',     enabled: true }
    ]
    metrics: [ { category: 'AllMetrics', enabled: true } ]
  }
}

resource frontendDiag 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = if (effectiveEnableDiagnostics) {
  scope: frontendApp
  name: 'siem-stream'
  properties: {
    workspaceId: logAnalytics.id
    logs: [
      { category: 'AppServiceHTTPLogs',         enabled: true }
      { category: 'AppServiceConsoleLogs',      enabled: true }
      { category: 'AppServiceAppLogs',          enabled: true }
    ]
    metrics: [ { category: 'AllMetrics', enabled: true } ]
  }
}

resource kvDiag 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = if (effectiveEnableDiagnostics) {
  scope: keyVault
  name: 'siem-stream'
  properties: {
    workspaceId: logAnalytics.id
    logs: [
      { category: 'AuditEvent',           enabled: true }
      { category: 'AzurePolicyEvaluationDetails', enabled: true }
    ]
    metrics: [ { category: 'AllMetrics', enabled: true } ]
  }
}

// ── Scheduled Scan Function App (Consumption plan) ─────────────────────────
resource funcStorage 'Microsoft.Storage/storageAccounts@2023-01-01' = if (effectiveEnableScheduler) {
  name: funcStorageName
  location: location
  sku: { name: 'Standard_LRS' }
  kind: 'StorageV2'
  properties: {
    minimumTlsVersion: 'TLS1_2'
    allowBlobPublicAccess: false
    supportsHttpsTrafficOnly: true
  }
}

resource funcPlan 'Microsoft.Web/serverfarms@2023-01-01' = if (effectiveEnableScheduler) {
  name: '${funcName}-plan'
  location: location
  sku: { name: 'Y1', tier: 'Dynamic' }
  properties: { reserved: true }
  kind: 'functionapp'
}

resource funcApp 'Microsoft.Web/sites@2023-01-01' = if (effectiveEnableScheduler) {
  name: funcName
  location: location
  tags: {
    'azd-service-name': 'scheduler'
  }
  kind: 'functionapp,linux'
  identity: { type: 'SystemAssigned' }
  properties: {
    serverFarmId: funcPlan.id
    httpsOnly: true
    siteConfig: {
      linuxFxVersion: 'NODE|22'
      minTlsVersion: '1.2'
      ftpsState: 'Disabled'
      appSettings: concat(empty(schedulerPackageUrl) ? [] : [
        { name: 'WEBSITE_RUN_FROM_PACKAGE',            value: schedulerPackageUrl }
      ], [
        { name: 'AzureWebJobsStorage',                 value: 'DefaultEndpointsProtocol=https;AccountName=${funcStorage.name};AccountKey=${funcStorage.listKeys().keys[0].value};EndpointSuffix=${environment().suffixes.storage}' }
        { name: 'FUNCTIONS_EXTENSION_VERSION',         value: '~4' }
        { name: 'FUNCTIONS_WORKER_RUNTIME',            value: 'node' }
        { name: 'WEBSITE_NODE_DEFAULT_VERSION',        value: '~22' }
        { name: 'SCM_DO_BUILD_DURING_DEPLOYMENT',      value: 'false' }
        { name: 'ENABLE_ORYX_BUILD',                    value: 'false' }
        { name: 'APPLICATIONINSIGHTS_CONNECTION_STRING', value: appInsights.properties.ConnectionString }
        { name: 'BACKEND_BASE_URL',                    value: 'https://${backendApp.properties.defaultHostName}' }
        { name: 'BACKEND_API_AUDIENCE',                value: 'api://${azureClientId}' }
        { name: 'TEAMS_WEBHOOK_URL',                   value: teamsWebhookUrl }
        { name: 'DRIFT_CAT1_THRESHOLD',                value: string(driftCat1Threshold) }
        { name: 'BUSINESS_HOURS_MODE',                 value: businessHoursMode ? 'true' : 'false' }
        { name: 'BUSINESS_HOURS_TIME_ZONE',            value: businessHoursTimeZone }
        { name: 'BUSINESS_HOURS_START_HOUR',           value: string(businessHoursStartHour) }
        { name: 'BUSINESS_HOURS_END_HOUR',             value: string(businessHoursEndHour) }
        { name: 'BUSINESS_HOURS_AUTO_SHUTDOWN',        value: autoShutdownOutsideBusinessHours ? 'true' : 'false' }
        // Legacy: the scheduler now reconciles on a 5-minute poll against the
        // backend's power_schedule policy, which follows DST correctly. These
        // are retained only so existing parameter files keep validating.
        { name: 'BUSINESS_HOURS_START_CRON',           value: businessHoursStartCron }
        { name: 'BUSINESS_HOURS_STOP_CRON',            value: businessHoursStopCron }
        { name: 'AZURE_ARM_ENDPOINT',                  value: armHost }
        { name: 'BACKEND_APP_RESOURCE_ID',             value: backendApp.id }
        { name: 'FRONTEND_APP_RESOURCE_ID',            value: frontendApp.id }
        { name: 'POSTGRES_SERVER_RESOURCE_ID',         value: mockMode ? '' : pgServer.id }
        { name: 'EXTRA_VM_RESOURCE_IDS',               value: join(powerScheduleExtraVmResourceIds, ',') }
        { name: 'SCHEDULED_SCAN_ENABLED',              value: scheduledScansEnabled ? 'true' : 'false' }
        { name: 'FRONTEND_BASE_URL',                   value: 'https://${frontendApp.properties.defaultHostName}' }
        { name: 'UPDATE_SOURCE_REPO',                  value: updateSourceRepo }
        { name: 'GITHUB_API_BASE_URL',                 value: githubApiBaseUrl }
        { name: 'GITHUB_RAW_BASE_URL',                 value: githubRawBaseUrl }
        { name: 'RELEASE_TAG',                         value: releaseTag }
      ])
    }
  }
}

resource schedulerOpsRole 'Microsoft.Authorization/roleDefinitions@2022-05-01-preview' = if (needsSchedulerOpsRole) {
  name: guid(subscription().id, resourceGroup().id, '${baseName}-ops-scheduler-role')
  scope: resourceGroup()
  properties: {
    roleName: '${baseName}-ops-scheduler'
    description: 'Least-privilege role so the scheduler Function can start/stop dashboard web apps, PostgreSQL, and any configured extra VMs, and swap container images when installing an update.'
    type: 'CustomRole'
    assignableScopes: [
      resourceGroup().id
    ]
    permissions: [
      {
        actions: [
          'Microsoft.Web/sites/read'
          'Microsoft.Web/sites/start/action'
          'Microsoft.Web/sites/stop/action'
          'Microsoft.Web/sites/restart/action'
          // Reading and rewriting linuxFxVersion is how an update is installed
          // and, when health checks fail, how it is undone.
          'Microsoft.Web/sites/config/read'
          'Microsoft.Web/sites/config/write'
          'Microsoft.Web/sites/config/list/action'
          'Microsoft.DBforPostgreSQL/flexibleServers/read'
          'Microsoft.DBforPostgreSQL/flexibleServers/start/action'
          'Microsoft.DBforPostgreSQL/flexibleServers/stop/action'
          'Microsoft.Compute/virtualMachines/read'
          'Microsoft.Compute/virtualMachines/start/action'
          'Microsoft.Compute/virtualMachines/deallocate/action'
        ]
        notActions: []
        dataActions: []
        notDataActions: []
      }
    ]
  }
}

resource schedulerOpsAssignment 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (needsSchedulerOpsRole) {
  scope: resourceGroup()
  name: guid(resourceGroup().id, funcApp.id, 'ops-scheduler-assignment')
  properties: {
    roleDefinitionId: schedulerOpsRole.id
    principalId: funcApp.identity.principalId
    principalType: 'ServicePrincipal'
  }
}

resource funcDiag 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = if (effectiveEnableScheduler && effectiveEnableDiagnostics) {
  scope: funcApp
  name: 'siem-stream'
  properties: {
    workspaceId: logAnalytics.id
    logs: [
      { category: 'FunctionAppLogs', enabled: true }
    ]
    metrics: [ { category: 'AllMetrics', enabled: true } ]
  }
}

// ── Outputs ────────────────────────────────────────────────────────────────────
// ── Outputs ─────────────────────────────────────────────────────────────────
output cloudEnvironment string = cloudEnvironment
output backendUrl   string = 'https://${backendApp.properties.defaultHostName}'
output frontendUrl  string = 'https://${frontendApp.properties.defaultHostName}'
output redirectUriToConfigure string = 'https://${frontendApp.properties.defaultHostName}'
output dbServerFqdn string = mockMode ? '' : pgServer.properties.fullyQualifiedDomainName
output aiKey        string = appInsights.properties.InstrumentationKey
output backendPrincipalId string = backendApp.identity.principalId
output functionAppName string = effectiveEnableScheduler ? funcApp.name : ''
output functionPrincipalId string = effectiveEnableScheduler ? funcApp.identity.principalId : ''
output logAnalyticsWorkspaceId string = logAnalytics.id
output effectiveAppServiceSku string = effectiveAppServiceSku
output effectiveEnableScheduler bool = effectiveEnableScheduler
output effectiveEnableDiagnostics bool = effectiveEnableDiagnostics
