using './main.bicep'

// Production profile in japaneast (Tokyo) with Zone-Redundant HA across Container Apps and PostgreSQL 18.
// Set `edgeMode = 'app-gateway-waf'` to deploy an internal-only ACA Environment behind Application Gateway WAF_v2.

param appName = 'agentapp'
param environment = 'prod'
param location = 'japaneast'
param edgeMode = 'direct'
param acrSku = 'Standard'
param enableApplicationInsights = true
param enableKeyVaultSecretRefs = false

param postgres = {
  skuName: 'Standard_D2ds_v5'
  tier: 'GeneralPurpose'
  storageSizeGB: 64
  highAvailability: 'ZoneRedundant'
  availabilityZone: 1
  highAvailabilityZone: 2
  backupRetentionDays: 14
  geoRedundantBackup: 'Enabled'
  enableThreatProtection: true
}

param auth = {
  accessMode: 'allowlist'
  allowedEmails: ''
  allowedDomains: ''
  // Production safety guardrail: always kept false (also enforced unconditionally inside main.bicep).
  enableE2ePasswordAuth: false
  enableMicrosoftAuth: true
  microsoftClientId: ''
  microsoftTenantId: ''
  microsoftAuthority: ''
  enableGoogleAuth: false
  googleClientId: ''
}

param autoCreatePersonalTenant = true

param scale = {
  webMinReplicas: 2
  webMaxReplicas: 10
  apiMinReplicas: 2
  apiMaxReplicas: 10
}

param githubOidc = {
  enabled: true
  repository: 'owner/repo'
  environmentName: 'prod'
}

param monthlyBudgetAmount = 500
param budgetAlertEmail = ''
