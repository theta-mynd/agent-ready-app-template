using './main.bicep'

// Cost-optimized dev profile in japanwest using Burstable Basv2 (`Standard_B2als_v2`)
// (~$50-$75/month vs ~$165-$200/month in japaneast General Purpose, where Burstable Basv2 SKUs are unavailable).

param appName = 'agentapp'
param environment = 'dev'
param location = 'japanwest'
param edgeMode = 'direct'
param acrSku = 'Basic'
param enableApplicationInsights = false
param enableKeyVaultSecretRefs = false

param postgres = {
  skuName: 'Standard_B2als_v2'
  tier: 'Burstable'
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
  webMaxReplicas: 2
  apiMinReplicas: 0
  apiMaxReplicas: 2
}

param githubOidc = {
  enabled: false
  repository: ''
  environmentName: 'dev'
}

param monthlyBudgetAmount = 80
param budgetAlertEmail = ''
