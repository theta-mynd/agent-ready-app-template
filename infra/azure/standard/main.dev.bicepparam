using './main.bicep'

// Default dev profile in japaneast (Tokyo) with General Purpose PostgreSQL 18.
// Cost tip: japaneast does not offer Burstable (Basv2) PostgreSQL SKUs.
//   - To pause dev DB compute charges ($0 compute for up to 7 days): `az postgres flexible-server stop`
//   - For lower-cost dev with Burstable (`Standard_B2als_v2`) in japanwest, use `main.dev.japanwest.bicepparam`.

param appName = 'agentapp'
param environment = 'dev'
param location = 'japaneast'
param edgeMode = 'direct'
param acrSku = 'Basic'
param enableApplicationInsights = false
param enableKeyVaultSecretRefs = false

param postgres = {
  skuName: 'Standard_D2ds_v5'
  tier: 'GeneralPurpose'
  storageSizeGB: 32
  highAvailability: 'Disabled'
  availabilityZone: -1
  highAvailabilityZone: -1
  backupRetentionDays: 7
  geoRedundantBackup: 'Disabled'
  enableThreatProtection: false
}

param auth = {
  accessMode: 'allowlist'
  allowedEmails: ''
  allowedDomains: ''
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
  webMinReplicas: 0
  webMaxReplicas: 3
  apiMinReplicas: 0
  apiMaxReplicas: 3
}

param githubOidc = {
  enabled: false
  repository: ''
  environmentName: 'dev'
}

param monthlyBudgetAmount = 200
param budgetAlertEmail = ''
