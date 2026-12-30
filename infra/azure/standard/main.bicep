targetScope = 'resourceGroup'

@description('Deployment environment profile.')
type environmentType = 'dev' | 'prod'

@description('Edge ingress mode: direct ACA HTTPS (default) or internal ACA behind Application Gateway WAF_v2.')
type edgeModeType = 'direct' | 'app-gateway-waf'

@description('PostgreSQL 18 Flexible Server sizing and availability configuration.')
type postgresConfigType = {
  @description('Compute SKU name (e.g., Standard_D2ds_v5 in japaneast, or Standard_B2als_v2 in japanwest for Burstable dev).')
  skuName: string
  @description('Compute tier matching the chosen SKU and region.')
  tier: 'Burstable' | 'GeneralPurpose' | 'MemoryOptimized'
  @description('Storage capacity in GiB (minimum 32).')
  storageSizeGB: int
  @description('High availability mode (Disabled in dev, ZoneRedundant in prod).')
  highAvailability: 'Disabled' | 'SameZone' | 'ZoneRedundant'
  @description('Primary availability zone (-1 for no preference, or 1, 2, 3).')
  availabilityZone: -1 | 1 | 2 | 3
  @description('Standby availability zone when highAvailability is ZoneRedundant (-1 for automatic, or 1, 2, 3).')
  highAvailabilityZone: -1 | 1 | 2 | 3
  @description('Backup retention window in days (7-35).')
  backupRetentionDays: int
  @description('Enable geo-redundant backups.')
  geoRedundantBackup: 'Disabled' | 'Enabled'
  @description('Enable Microsoft Defender threat protection on PostgreSQL.')
  enableThreatProtection: bool
}

@description('Authentication and access-control configuration for apps/web.')
type authConfigType = {
  @description('Access control mode (allowlist default or open).')
  accessMode: 'allowlist' | 'open'
  @description('Comma-separated allowlisted email addresses.')
  allowedEmails: string
  @description('Comma-separated allowlisted email domains.')
  allowedDomains: string
  @description('Enable E2E password auth (always forced false in prod).')
  enableE2ePasswordAuth: bool
  @description('Enable Microsoft Entra ID (Workforce) OAuth provider.')
  enableMicrosoftAuth: bool
  @description('Microsoft Entra ID application (client) ID.')
  microsoftClientId: string
  @description('Microsoft Entra ID tenant ID (or organizations/common).')
  microsoftTenantId: string
  @description('Microsoft Entra ID authority host URL (leave empty to default to environment().authentication.loginEndpoint).')
  microsoftAuthority: string
  @description('Enable Google OAuth 2.0 provider.')
  enableGoogleAuth: bool
  @description('Google OAuth 2.0 client ID.')
  googleClientId: string
}

@description('Container Apps horizontal replica bounds.')
type containerScaleType = {
  @description('Minimum replicas for apps/web (0 for dev scale-to-zero, 2+ for prod).')
  webMinReplicas: int
  @description('Maximum replicas for apps/web.')
  webMaxReplicas: int
  @description('Minimum replicas for internal apps/api (0 for dev scale-to-zero, 2+ for prod).')
  apiMinReplicas: int
  @description('Maximum replicas for internal apps/api.')
  apiMaxReplicas: int
}

@description('Optional GitHub Actions OIDC federated identity configuration for id-deploy.')
type githubOidcConfigType = {
  @description('Provision id-deploy UAMI with GitHub Actions OIDC federated credential.')
  enabled: bool
  @description('GitHub repository in owner/repo format.')
  repository: string
  @description('GitHub Actions environment name (e.g., dev or prod).')
  environmentName: string
}

@description('Application name prefix used to construct Azure resource names (lowercase alphanumeric and hyphens).')
@minLength(3)
@maxLength(16)
param appName string = 'agentapp'

@description('Target environment (dev or prod).')
param environment environmentType = 'dev'

@description('Azure region (japaneast default; use japanwest for Burstable Basv2 dev cost option).')
param location string = 'japaneast'

@description('Edge ingress topology: direct (default) or app-gateway-waf (optional prod WAF_v2).')
param edgeMode edgeModeType = 'direct'

@description('Azure Container Registry SKU (Basic in dev; Standard or Premium in prod).')
param acrSku 'Basic' | 'Standard' | 'Premium' = 'Basic'

@description('Enable optional Application Insights linked to the Log Analytics Workspace.')
param enableApplicationInsights bool = false

@description('Two-step Key Vault secret bootstrap switch. Deploy false first, populate secrets, then redeploy true.')
param enableKeyVaultSecretRefs bool = false

@description('Container image for apps/web (linux/amd64). Defaults to a public bootstrap image until ACR push.')
param webContainerImage string = 'mcr.microsoft.com/azuredocs/containerapps-helloworld:latest'

@description('Container image for internal apps/api (linux/amd64). Defaults to a public bootstrap image until ACR push.')
param apiContainerImage string = 'mcr.microsoft.com/azuredocs/containerapps-helloworld:latest'

@description('Container image for db-bootstrap Job (defaults to webContainerImage when empty).')
param dbBootstrapContainerImage string = ''

@description('Container image for api-migrate Job (defaults to apiContainerImage when empty).')
param apiMigrateContainerImage string = ''

@description('Optional public application URL override (e.g., https://app.example.com). Defaults to the Container App FQDN.')
param publicAppUrl string = ''

@description('PostgreSQL Flexible Server administrator login name (used only by db-bootstrap Job).')
param postgresAdminLogin string = 'pgadmin'

@description('PostgreSQL Flexible Server initial administrator password (Option A baseline). Leave empty on updates when already provisioned.')
@secure()
param postgresAdminPassword string = ''

@description('PostgreSQL 18 Flexible Server configuration.')
param postgres postgresConfigType = {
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

@description('Authentication and access-control settings for apps/web.')
param auth authConfigType = {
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

@description('Automatically create a personal tenant workspace on first sign-in in apps/api (default true; set false for organization-only B2B deployments).')
param autoCreatePersonalTenant bool = true

@description('Replica scaling bounds for web and api Container Apps.')
param scale containerScaleType = {
  webMinReplicas: 0
  webMaxReplicas: 3
  apiMinReplicas: 0
  apiMaxReplicas: 3
}

@description('GitHub Actions OIDC identity settings.')
param githubOidc githubOidcConfigType = {
  enabled: false
  repository: ''
  environmentName: 'dev'
}

@description('Monthly Resource Group budget cap in USD.')
@minValue(10)
param monthlyBudgetAmount int = 200

@description('Email address for Azure Consumption Budget alerts. Leave empty to skip budget provisioning.')
param budgetAlertEmail string = ''

@description('Optional resource tags applied to all provisioned resources.')
param tags object = {}

var uniqueSuffix = take(uniqueString(resourceGroup().id, appName, environment), 6)
var namePrefix = '${appName}-${environment}'
var compactPrefix = replace('${appName}${environment}', '-', '')
var isProd = environment == 'prod'
var useAppGatewayWaf = edgeMode == 'app-gateway-waf'
var effectiveEnableE2ePasswordAuth = isProd ? false : auth.enableE2ePasswordAuth
var defaultLoginEndpoint = az.environment().authentication.loginEndpoint
var normalizedLoginEndpoint = endsWith(defaultLoginEndpoint, '/')
  ? substring(defaultLoginEndpoint, 0, max(length(defaultLoginEndpoint) - 1, 0))
  : defaultLoginEndpoint
var effectiveMicrosoftAuthority = !empty(auth.microsoftAuthority) ? auth.microsoftAuthority : normalizedLoginEndpoint

// VNet address plan: /16 VNet, /23 ACA, /27 PostgreSQL, optional /26 App Gateway.
var vnetAddressPrefix = '10.0.0.0/16'
var acaSubnetPrefix = '10.0.0.0/23'
var pgSubnetPrefix = '10.0.2.0/27'
var appGwSubnetPrefix = '10.0.3.0/26'

// Globally unique names adhering to Azure naming constraints.
var acrName = toLower(take('${compactPrefix}acr${uniqueSuffix}', 50))
var keyVaultName = toLower(take('kv-${appName}-${environment}-${uniqueSuffix}', 24))
var postgresServerName = toLower(take('psql-${namePrefix}-${uniqueSuffix}', 63))
var webAppName = 'ca-${namePrefix}-web'
var apiAppName = 'ca-${namePrefix}-api'
var dbBootstrapJobName = 'job-${namePrefix}-db-bootstrap'
var apiMigrateJobName = 'job-${namePrefix}-api-migrate'

var azurePgRootCertPath = '/certs/azure-pg-root-ca.pem'
var dbBootstrapScript = loadTextContent('scripts/db-bootstrap.mjs')
var effectiveDbBootstrapImage = !empty(dbBootstrapContainerImage) ? dbBootstrapContainerImage : webContainerImage
var effectiveApiMigrateImage = !empty(apiMigrateContainerImage) ? apiMigrateContainerImage : apiContainerImage

var commonTags = union(
  {
    app: appName
    environment: environment
    architecture: 'standard'
    managedBy: 'bicep-avm'
  },
  tags
)

// Built-in Azure RBAC role definitions (names are resolved by AVM builtInRoleNames).
var roleAcrPull = 'AcrPull'
var roleAcrPush = 'AcrPush'
var roleKeyVaultSecretsUser = 'Key Vault Secrets User'

// ---- Network Security Groups ----

module nsgAca 'br/public:avm/res/network/network-security-group:0.5.4' = {
  params: {
    name: 'nsg-${namePrefix}-aca'
    location: location
    tags: commonTags
    securityRules: [
      {
        name: 'AllowHttpsInbound'
        properties: {
          access: 'Allow'
          direction: 'Inbound'
          priority: 100
          protocol: 'Tcp'
          sourceAddressPrefix: useAppGatewayWaf ? appGwSubnetPrefix : 'Internet'
          sourcePortRange: '*'
          destinationAddressPrefix: acaSubnetPrefix
          destinationPortRange: '443'
          description: 'Allow HTTPS ingress to Container Apps Environment.'
        }
      }
      {
        name: 'AllowHttpInboundForRedirect'
        properties: {
          access: 'Allow'
          direction: 'Inbound'
          priority: 110
          protocol: 'Tcp'
          sourceAddressPrefix: useAppGatewayWaf ? appGwSubnetPrefix : 'Internet'
          sourcePortRange: '*'
          destinationAddressPrefix: acaSubnetPrefix
          destinationPortRange: '80'
          description: 'Allow HTTP ingress so ACA redirects to HTTPS.'
        }
      }
    ]
  }
}

module nsgPg 'br/public:avm/res/network/network-security-group:0.5.4' = {
  params: {
    name: 'nsg-${namePrefix}-pg'
    location: location
    tags: commonTags
    securityRules: [
      {
        name: 'AllowPostgresFromAcaSubnet'
        properties: {
          access: 'Allow'
          direction: 'Inbound'
          priority: 100
          protocol: 'Tcp'
          sourceAddressPrefix: acaSubnetPrefix
          sourcePortRange: '*'
          destinationAddressPrefix: pgSubnetPrefix
          destinationPortRange: '5432'
          description: 'Allow PostgreSQL TCP 5432 strictly from the Container Apps subnet.'
        }
      }
      {
        name: 'DenyAllOtherInbound'
        properties: {
          access: 'Deny'
          direction: 'Inbound'
          priority: 4096
          protocol: '*'
          sourceAddressPrefix: '*'
          sourcePortRange: '*'
          destinationAddressPrefix: '*'
          destinationPortRange: '*'
          description: 'Fail-closed: deny all inbound traffic not explicitly allowed from snet-aca.'
        }
      }
    ]
  }
}

module nsgAppGw 'br/public:avm/res/network/network-security-group:0.5.4' = if (useAppGatewayWaf) {
  params: {
    name: 'nsg-${namePrefix}-appgw'
    location: location
    tags: commonTags
    securityRules: [
      {
        name: 'AllowGatewayManager'
        properties: {
          access: 'Allow'
          direction: 'Inbound'
          priority: 100
          protocol: 'Tcp'
          sourceAddressPrefix: 'GatewayManager'
          sourcePortRange: '*'
          destinationAddressPrefix: '*'
          destinationPortRange: '65200-65535'
          description: 'Required by Azure Application Gateway v2 control plane.'
        }
      }
      {
        name: 'AllowAzureLoadBalancer'
        properties: {
          access: 'Allow'
          direction: 'Inbound'
          priority: 110
          protocol: '*'
          sourceAddressPrefix: 'AzureLoadBalancer'
          sourcePortRange: '*'
          destinationAddressPrefix: '*'
          destinationPortRange: '*'
          description: 'Allow Azure Load Balancer health probes.'
        }
      }
      {
        name: 'AllowHttpHttpsFromInternet'
        properties: {
          access: 'Allow'
          direction: 'Inbound'
          priority: 120
          protocol: 'Tcp'
          sourceAddressPrefix: 'Internet'
          sourcePortRange: '*'
          destinationAddressPrefix: '*'
          destinationPortRanges: ['80', '443']
          description: 'Allow public web traffic to Application Gateway WAF_v2.'
        }
      }
    ]
  }
}

// ---- Virtual Network & Private DNS Zone ----

var baseSubnets = [
  {
    name: 'snet-aca'
    addressPrefix: acaSubnetPrefix
    delegation: 'Microsoft.App/environments'
    networkSecurityGroupResourceId: nsgAca.outputs.resourceId
  }
  {
    name: 'snet-pg'
    addressPrefix: pgSubnetPrefix
    delegation: 'Microsoft.DBforPostgreSQL/flexibleServers'
    networkSecurityGroupResourceId: nsgPg.outputs.resourceId
  }
]

var appGwSubnets = useAppGatewayWaf
  ? [
      {
        name: 'snet-appgw'
        addressPrefix: appGwSubnetPrefix
        networkSecurityGroupResourceId: nsgAppGw!.outputs.resourceId
      }
    ]
  : []

module vnet 'br/public:avm/res/network/virtual-network:0.10.2' = {
  params: {
    name: 'vnet-${namePrefix}'
    location: location
    tags: commonTags
    addressPrefixes: [vnetAddressPrefix]
    subnets: concat(baseSubnets, appGwSubnets)
  }
}

module pgPrivateDnsZone 'br/public:avm/res/network/private-dns-zone:0.8.1' = {
  params: {
    name: 'privatelink.postgres.database.azure.com'
    location: 'global'
    tags: commonTags
    virtualNetworkLinks: [
      {
        name: 'link-${namePrefix}-pg'
        virtualNetworkResourceId: vnet.outputs.resourceId
        registrationEnabled: false
      }
    ]
  }
}

// ---- Observability ----

module logAnalytics 'br/public:avm/res/operational-insights/workspace:0.16.2' = {
  params: {
    name: 'law-${namePrefix}-${uniqueSuffix}'
    location: location
    tags: commonTags
    skuName: 'PerGB2018'
    dataRetention: isProd ? 90 : 30
  }
}

module appInsights 'br/public:avm/res/insights/component:0.8.0' = if (enableApplicationInsights) {
  params: {
    name: 'appi-${namePrefix}-${uniqueSuffix}'
    location: location
    tags: commonTags
    workspaceResourceId: logAnalytics.outputs.resourceId
    applicationType: 'web'
    retentionInDays: isProd ? 90 : 30
  }
}

// ---- Dedicated Least-Privilege User-Assigned Managed Identities ----

module idWeb 'br/public:avm/res/managed-identity/user-assigned-identity:0.6.0' = {
  params: {
    name: 'id-${namePrefix}-web'
    location: location
    tags: commonTags
  }
}

module idApi 'br/public:avm/res/managed-identity/user-assigned-identity:0.6.0' = {
  params: {
    name: 'id-${namePrefix}-api'
    location: location
    tags: commonTags
  }
}

module idMigrate 'br/public:avm/res/managed-identity/user-assigned-identity:0.6.0' = {
  params: {
    name: 'id-${namePrefix}-migrate'
    location: location
    tags: commonTags
  }
}

module idDeploy 'br/public:avm/res/managed-identity/user-assigned-identity:0.6.0' = if (githubOidc.enabled) {
  params: {
    name: 'id-${namePrefix}-deploy'
    location: location
    tags: commonTags
    federatedIdentityCredentials: !empty(githubOidc.repository)
      ? [
          {
            name: 'github-actions-${githubOidc.environmentName}'
            issuer: 'https://token.actions.githubusercontent.com'
            subject: 'repo:${githubOidc.repository}:environment:${githubOidc.environmentName}'
            audiences: ['api://AzureADTokenExchange']
          }
        ]
      : []
  }
}

// ---- Azure Container Registry ----

var acrDeployRoleAssignments = githubOidc.enabled
  ? [
      {
        roleDefinitionIdOrName: roleAcrPush
        principalId: idDeploy!.outputs.principalId
        principalType: 'ServicePrincipal'
        description: 'Allow GitHub Actions OIDC deploy identity to push container images.'
      }
      {
        roleDefinitionIdOrName: roleAcrPull
        principalId: idDeploy!.outputs.principalId
        principalType: 'ServicePrincipal'
        description: 'Allow GitHub Actions OIDC deploy identity to verify container images.'
      }
    ]
  : []

module acr 'br/public:avm/res/container-registry/registry:0.13.3' = {
  params: {
    name: acrName
    location: location
    tags: commonTags
    acrSku: acrSku
    acrAdminUserEnabled: false
    anonymousPullEnabled: false
    publicNetworkAccess: 'Enabled'
    networkRuleSetDefaultAction: 'Allow'
    zoneRedundancy: acrSku == 'Premium' && isProd ? 'Enabled' : 'Disabled'
    retentionPolicyStatus: acrSku == 'Premium' ? 'enabled' : 'disabled'
    roleAssignments: concat(
      [
        {
          roleDefinitionIdOrName: roleAcrPull
          principalId: idWeb.outputs.principalId
          principalType: 'ServicePrincipal'
          description: 'Allow apps/web UAMI to pull container images.'
        }
        {
          roleDefinitionIdOrName: roleAcrPull
          principalId: idApi.outputs.principalId
          principalType: 'ServicePrincipal'
          description: 'Allow apps/api UAMI to pull container images.'
        }
        {
          roleDefinitionIdOrName: roleAcrPull
          principalId: idMigrate.outputs.principalId
          principalType: 'ServicePrincipal'
          description: 'Allow migration Jobs UAMI to pull container images.'
        }
      ],
      acrDeployRoleAssignments
    )
  }
}

// ---- Azure Key Vault (RBAC + Purge Protection) ----

module keyVault 'br/public:avm/res/key-vault/vault:0.15.0' = {
  params: {
    name: keyVaultName
    location: location
    tags: commonTags
    sku: 'standard'
    enableRbacAuthorization: true
    enablePurgeProtection: true
    enableSoftDelete: true
    softDeleteRetentionInDays: isProd ? 90 : 7
    publicNetworkAccess: 'Enabled'
    networkAcls: {
      bypass: 'AzureServices'
      defaultAction: 'Allow'
    }
    roleAssignments: [
      {
        roleDefinitionIdOrName: roleKeyVaultSecretsUser
        principalId: idWeb.outputs.principalId
        principalType: 'ServicePrincipal'
        description: 'Allow apps/web UAMI to read runtime secrets.'
      }
      {
        roleDefinitionIdOrName: roleKeyVaultSecretsUser
        principalId: idApi.outputs.principalId
        principalType: 'ServicePrincipal'
        description: 'Allow apps/api UAMI to read runtime secrets.'
      }
      {
        roleDefinitionIdOrName: roleKeyVaultSecretsUser
        principalId: idMigrate.outputs.principalId
        principalType: 'ServicePrincipal'
        description: 'Allow migration Jobs UAMI to read DB bootstrap and migration secrets.'
      }
    ]
  }
}

// ---- Azure Database for PostgreSQL 18 Flexible Server (Private VNet Integration) ----

module postgresServer 'br/public:avm/res/db-for-postgre-sql/flexible-server:0.16.2' = {
  params: {
    name: postgresServerName
    location: location
    tags: commonTags
    skuName: postgres.skuName
    tier: postgres.tier
    version: '18'
    storageSizeGB: postgres.storageSizeGB
    storageType: 'Premium_LRS'
    availabilityZone: postgres.availabilityZone
    highAvailability: postgres.highAvailability
    highAvailabilityZone: postgres.highAvailability == 'ZoneRedundant' ? postgres.highAvailabilityZone : -1
    backupRetentionDays: postgres.backupRetentionDays
    geoRedundantBackup: postgres.geoRedundantBackup
    publicNetworkAccess: 'Disabled'
    delegatedSubnetResourceId: vnet.outputs.subnetResourceIds[1]
    privateDnsZoneArmResourceId: pgPrivateDnsZone.outputs.resourceId
    administratorLogin: postgresAdminLogin
    administratorLoginPassword: !empty(postgresAdminPassword) ? postgresAdminPassword : null
    authConfig: {
      activeDirectoryAuth: 'Enabled'
      passwordAuth: 'Enabled'
    }
    enableAdvancedThreatProtection: postgres.enableThreatProtection
    serverThreatProtection: postgres.enableThreatProtection ? 'Enabled' : 'Disabled'
    configurations: [
      {
        name: 'require_secure_transport'
        source: 'user-override'
        value: 'ON'
      }
      {
        name: 'ssl_min_protocol_version'
        source: 'user-override'
        value: 'TLSv1.3'
      }
      {
        name: 'password_encryption'
        source: 'user-override'
        value: 'SCRAM-SHA-256'
      }
    ]
    databases: [
      {
        name: 'app'
        charset: 'UTF8'
        collation: 'en_US.utf8'
      }
    ]
    diagnosticSettings: [
      {
        name: 'to-log-analytics'
        workspaceResourceId: logAnalytics.outputs.resourceId
      }
    ]
  }
}

// ---- VNet-Injected Azure Container Apps Environment ----

module containerAppsEnv 'br/public:avm/res/app/managed-environment:0.17.1' = {
  params: {
    name: 'cae-${namePrefix}'
    location: location
    tags: commonTags
    infrastructureSubnetResourceId: vnet.outputs.subnetResourceIds[0]
    internal: useAppGatewayWaf
    publicNetworkAccess: useAppGatewayWaf ? 'Disabled' : 'Enabled'
    zoneRedundant: isProd
    workloadProfiles: [
      {
        name: 'Consumption'
        workloadProfileType: 'Consumption'
      }
    ]
    peerTrafficEncryption: true
    appLogsConfiguration: {
      destination: 'log-analytics'
      logAnalyticsWorkspaceResourceId: logAnalytics.outputs.resourceId
    }
  }
}

// ---- Container App: Internal Rust Connect RPC API (`apps/api`, external: false) ----

var kvUri = keyVault.outputs.uri

var apiSecrets = enableKeyVaultSecretRefs
  ? [
      {
        name: 'api-database-url'
        keyVaultUrl: '${kvUri}secrets/api-database-url'
        identity: idApi.outputs.resourceId
      }
      {
        name: 'internal-api-jwt-secret'
        keyVaultUrl: '${kvUri}secrets/internal-api-jwt-secret'
        identity: idApi.outputs.resourceId
      }
    ]
  : []

var apiSecretEnv = enableKeyVaultSecretRefs
  ? [
      {
        name: 'DATABASE_URL'
        secretRef: 'api-database-url'
      }
      {
        name: 'INTERNAL_API_JWT_SECRET'
        secretRef: 'internal-api-jwt-secret'
      }
    ]
  : []

var useApiAppImage = !startsWith(apiContainerImage, 'mcr.microsoft.com/azuredocs/containerapps-helloworld')
var useWebAppImage = !startsWith(webContainerImage, 'mcr.microsoft.com/azuredocs/containerapps-helloworld')

module apiApp 'br/public:avm/res/app/container-app:0.23.1' = {
  params: {
    name: apiAppName
    location: location
    tags: commonTags
    environmentResourceId: containerAppsEnv.outputs.resourceId
    workloadProfileName: 'Consumption'
    activeRevisionsMode: 'Single'
    ingressExternal: false
    // Internal-only ingress accepts Envoy mesh calls at http://<api-app-name>; environment peerTrafficEncryption secures in-transit traffic.
    ingressAllowInsecure: true
    ingressTargetPort: useApiAppImage ? 8080 : 80
    ingressTransport: 'auto'
    managedIdentities: {
      systemAssigned: false
      userAssignedResourceIds: [idApi.outputs.resourceId]
    }
    registries: [
      {
        server: acr.outputs.loginServer
        identity: idApi.outputs.resourceId
      }
    ]
    secrets: apiSecrets
    scaleSettings: {
      minReplicas: scale.apiMinReplicas
      maxReplicas: scale.apiMaxReplicas
    }
    containers: [
      {
        name: 'api'
        image: apiContainerImage
        resources: {
          cpu: json('0.5')
          memory: '1Gi'
        }
        env: concat(
          [
            {
              name: 'PORT'
              value: '8080'
            }
            {
              name: 'RUST_LOG'
              value: 'info'
            }
            {
              name: 'AUTO_CREATE_PERSONAL_TENANT'
              value: autoCreatePersonalTenant ? 'true' : 'false'
            }
            {
              name: 'PGSSLROOTCERT'
              value: azurePgRootCertPath
            }
            {
              name: 'AZURE_CLIENT_ID'
              value: idApi.outputs.clientId
            }
          ],
          apiSecretEnv
        )
      }
    ]
  }
}

// ---- Container App: Public SvelteKit BFF (`apps/web`, external: true) ----

var defaultWebUrl = 'https://${webAppName}.${containerAppsEnv.outputs.defaultDomain}'
var effectiveAppUrl = !empty(publicAppUrl) ? publicAppUrl : defaultWebUrl

var webBaseSecrets = enableKeyVaultSecretRefs
  ? [
      {
        name: 'better-auth-secret'
        keyVaultUrl: '${kvUri}secrets/better-auth-secret'
        identity: idWeb.outputs.resourceId
      }
      {
        name: 'internal-api-jwt-secret'
        keyVaultUrl: '${kvUri}secrets/internal-api-jwt-secret'
        identity: idWeb.outputs.resourceId
      }
      {
        name: 'auth-database-url'
        keyVaultUrl: '${kvUri}secrets/auth-database-url'
        identity: idWeb.outputs.resourceId
      }
    ]
  : []

var webMicrosoftSecrets = enableKeyVaultSecretRefs && auth.enableMicrosoftAuth
  ? [
      {
        name: 'microsoft-client-secret'
        keyVaultUrl: '${kvUri}secrets/microsoft-client-secret'
        identity: idWeb.outputs.resourceId
      }
    ]
  : []

var webGoogleSecrets = enableKeyVaultSecretRefs && auth.enableGoogleAuth
  ? [
      {
        name: 'google-client-secret'
        keyVaultUrl: '${kvUri}secrets/google-client-secret'
        identity: idWeb.outputs.resourceId
      }
    ]
  : []

var webBaseSecretEnv = enableKeyVaultSecretRefs
  ? [
      {
        name: 'BETTER_AUTH_SECRET'
        secretRef: 'better-auth-secret'
      }
      {
        name: 'INTERNAL_API_JWT_SECRET'
        secretRef: 'internal-api-jwt-secret'
      }
      {
        name: 'AUTH_DATABASE_URL'
        secretRef: 'auth-database-url'
      }
    ]
  : []

var webMicrosoftEnv = auth.enableMicrosoftAuth
  ? concat(
      [
        {
          name: 'MICROSOFT_CLIENT_ID'
          value: auth.microsoftClientId
        }
        {
          name: 'MICROSOFT_TENANT_ID'
          value: auth.microsoftTenantId
        }
        {
          name: 'MICROSOFT_AUTHORITY'
          value: effectiveMicrosoftAuthority
        }
      ],
      enableKeyVaultSecretRefs
        ? [
            {
              name: 'MICROSOFT_CLIENT_SECRET'
              secretRef: 'microsoft-client-secret'
            }
          ]
        : []
    )
  : []

var webGoogleEnv = auth.enableGoogleAuth
  ? concat(
      [
        {
          name: 'GOOGLE_CLIENT_ID'
          value: auth.googleClientId
        }
      ],
      enableKeyVaultSecretRefs
        ? [
            {
              name: 'GOOGLE_CLIENT_SECRET'
              secretRef: 'google-client-secret'
            }
          ]
        : []
    )
  : []

var webAppInsightsEnv = enableApplicationInsights
  ? [
      {
        name: 'APPLICATIONINSIGHTS_CONNECTION_STRING'
        value: appInsights!.outputs.connectionString
      }
    ]
  : []

module webApp 'br/public:avm/res/app/container-app:0.23.1' = {
  params: {
    name: webAppName
    location: location
    tags: commonTags
    environmentResourceId: containerAppsEnv.outputs.resourceId
    workloadProfileName: 'Consumption'
    activeRevisionsMode: 'Single'
    ingressExternal: true
    ingressAllowInsecure: false
    ingressTargetPort: useWebAppImage ? 8080 : 80
    ingressTransport: 'auto'
    managedIdentities: {
      systemAssigned: false
      userAssignedResourceIds: [idWeb.outputs.resourceId]
    }
    registries: [
      {
        server: acr.outputs.loginServer
        identity: idWeb.outputs.resourceId
      }
    ]
    secrets: concat(webBaseSecrets, webMicrosoftSecrets, webGoogleSecrets)
    scaleSettings: {
      minReplicas: scale.webMinReplicas
      maxReplicas: scale.webMaxReplicas
    }
    containers: [
      {
        name: 'web'
        image: webContainerImage
        resources: {
          cpu: json('0.5')
          memory: '1Gi'
        }
        env: concat(
          [
            {
              name: 'PORT'
              value: '8080'
            }
            {
              name: 'ARCHITECTURE_VARIANT'
              value: 'standard'
            }
            {
              name: 'PUBLIC_APP_URL'
              value: effectiveAppUrl
            }
            {
              name: 'BETTER_AUTH_URL'
              value: effectiveAppUrl
            }
            {
              name: 'ORIGIN'
              value: effectiveAppUrl
            }
            {
              name: 'API_BASE_URL'
              value: 'http://${apiApp.outputs.name}'
            }
            {
              name: 'PGSSLROOTCERT'
              value: azurePgRootCertPath
            }
            {
              name: 'AUTH_ACCESS_MODE'
              value: auth.accessMode
            }
            {
              name: 'ALLOWED_EMAILS'
              value: auth.allowedEmails
            }
            {
              name: 'ALLOWED_DOMAINS'
              value: auth.allowedDomains
            }
            {
              name: 'ENABLE_E2E_PASSWORD_AUTH'
              value: string(effectiveEnableE2ePasswordAuth)
            }
            {
              // Mock screens serve fixture data instead of real data. Development only: apps/web
              // refuses to start with it on unless APP_STAGE is local, dev, or test.
              name: 'ENABLE_MOCK_SCREENS'
              value: 'false'
            }
            {
              name: 'AZURE_CLIENT_ID'
              value: idWeb.outputs.clientId
            }
          ],
          webBaseSecretEnv,
          webMicrosoftEnv,
          webGoogleEnv,
          webAppInsightsEnv
        )
        probes: useWebAppImage
          ? [
              {
                type: 'Readiness'
                httpGet: {
                  path: '/api/health'
                  port: 8080
                  scheme: 'HTTP'
                }
                initialDelaySeconds: 5
                periodSeconds: 10
              }
              {
                type: 'Liveness'
                httpGet: {
                  path: '/api/health'
                  port: 8080
                  scheme: 'HTTP'
                }
                initialDelaySeconds: 15
                periodSeconds: 30
              }
            ]
          : []
      }
    ]
  }
}

// ---- Manual-Trigger Container Apps Jobs (`db-bootstrap`, `api-migrate`) ----

var dbBootstrapSecrets = enableKeyVaultSecretRefs
  ? [
      {
        name: 'pg-admin-password'
        keyVaultUrl: '${kvUri}secrets/pg-admin-password'
        identity: idMigrate.outputs.resourceId
      }
      {
        name: 'pg-migrator-password'
        keyVaultUrl: '${kvUri}secrets/pg-migrator-password'
        identity: idMigrate.outputs.resourceId
      }
      {
        name: 'pg-auth-user-password'
        keyVaultUrl: '${kvUri}secrets/pg-auth-user-password'
        identity: idMigrate.outputs.resourceId
      }
      {
        name: 'pg-app-user-password'
        keyVaultUrl: '${kvUri}secrets/pg-app-user-password'
        identity: idMigrate.outputs.resourceId
      }
    ]
  : []

var dbBootstrapSecretEnv = enableKeyVaultSecretRefs
  ? [
      {
        name: 'PGPASSWORD'
        secretRef: 'pg-admin-password'
      }
      {
        name: 'MIGRATOR_PASSWORD'
        secretRef: 'pg-migrator-password'
      }
      {
        name: 'AUTH_USER_PASSWORD'
        secretRef: 'pg-auth-user-password'
      }
      {
        name: 'APP_USER_PASSWORD'
        secretRef: 'pg-app-user-password'
      }
    ]
  : []

module dbBootstrapJob 'br/public:avm/res/app/job:0.7.2' = {
  params: {
    name: dbBootstrapJobName
    location: location
    tags: commonTags
    environmentResourceId: containerAppsEnv.outputs.resourceId
    workloadProfileName: 'Consumption'
    triggerType: 'Manual'
    manualTriggerConfig: {
      parallelism: 1
      replicaCompletionCount: 1
    }
    replicaTimeout: 600
    replicaRetryLimit: 0
    managedIdentities: {
      systemAssigned: false
      userAssignedResourceIds: [idMigrate.outputs.resourceId]
    }
    registries: [
      {
        server: acr.outputs.loginServer
        identity: idMigrate.outputs.resourceId
      }
    ]
    secrets: dbBootstrapSecrets
    containers: [
      {
        name: 'db-bootstrap'
        image: effectiveDbBootstrapImage
        command: ['bun', '-e']
        args: [dbBootstrapScript]
        resources: {
          cpu: '0.5'
          memory: '1Gi'
        }
        env: concat(
          [
            {
              name: 'DB_HOST'
              value: postgresServer.outputs.?fqdn ?? ''
            }
            {
              name: 'DB_PORT'
              value: '5432'
            }
            {
              name: 'DB_NAME'
              value: 'app'
            }
            {
              name: 'DB_ADMIN_USER'
              value: postgresAdminLogin
            }
            {
              name: 'PGSSLROOTCERT'
              value: azurePgRootCertPath
            }
            {
              name: 'AZURE_CLIENT_ID'
              value: idMigrate.outputs.clientId
            }
          ],
          dbBootstrapSecretEnv
        )
      }
    ]
  }
}

var apiMigrateSecrets = enableKeyVaultSecretRefs
  ? [
      {
        name: 'migrator-database-url'
        keyVaultUrl: '${kvUri}secrets/migrator-database-url'
        identity: idMigrate.outputs.resourceId
      }
    ]
  : []

var apiMigrateSecretEnv = enableKeyVaultSecretRefs
  ? [
      {
        name: 'DATABASE_URL'
        secretRef: 'migrator-database-url'
      }
    ]
  : []

module apiMigrateJob 'br/public:avm/res/app/job:0.7.2' = {
  params: {
    name: apiMigrateJobName
    location: location
    tags: commonTags
    environmentResourceId: containerAppsEnv.outputs.resourceId
    workloadProfileName: 'Consumption'
    triggerType: 'Manual'
    manualTriggerConfig: {
      parallelism: 1
      replicaCompletionCount: 1
    }
    replicaTimeout: 600
    replicaRetryLimit: 0
    managedIdentities: {
      systemAssigned: false
      userAssignedResourceIds: [idMigrate.outputs.resourceId]
    }
    registries: [
      {
        server: acr.outputs.loginServer
        identity: idMigrate.outputs.resourceId
      }
    ]
    secrets: apiMigrateSecrets
    containers: [
      {
        name: 'api-migrate'
        image: effectiveApiMigrateImage
        args: ['--migrate-only']
        resources: {
          cpu: '0.5'
          memory: '1Gi'
        }
        env: concat(
          [
            {
              name: 'RUST_LOG'
              value: 'info'
            }
            {
              name: 'PGSSLROOTCERT'
              value: azurePgRootCertPath
            }
            {
              name: 'AZURE_CLIENT_ID'
              value: idMigrate.outputs.clientId
            }
          ],
          apiMigrateSecretEnv
        )
      }
    ]
  }
}

// ---- Optional Edge Layer: Application Gateway WAF_v2 (`edgeMode == 'app-gateway-waf'`) ----

module acaPrivateDnsZone 'br/public:avm/res/network/private-dns-zone:0.8.1' = if (useAppGatewayWaf) {
  params: {
    name: containerAppsEnv.outputs.defaultDomain
    location: 'global'
    tags: commonTags
    virtualNetworkLinks: [
      {
        name: 'link-${namePrefix}-aca'
        virtualNetworkResourceId: vnet.outputs.resourceId
        registrationEnabled: false
      }
    ]
    a: [
      {
        name: '*'
        ttl: 300
        aRecords: [
          {
            ipv4Address: containerAppsEnv.outputs.?staticIp ?? ''
          }
        ]
      }
    ]
  }
}

module appGwPublicIp 'br/public:avm/res/network/public-ip-address:0.13.0' = if (useAppGatewayWaf) {
  params: {
    name: 'pip-${namePrefix}-appgw'
    location: location
    tags: commonTags
    skuName: 'Standard'
    publicIPAllocationMethod: 'Static'
    availabilityZones: isProd ? [1, 2, 3] : []
  }
}

module wafPolicy 'br/public:avm/res/network/application-gateway-web-application-firewall-policy:0.3.0' = if (useAppGatewayWaf) {
  params: {
    name: 'waf-${namePrefix}'
    location: location
    tags: commonTags
    policySettings: {
      state: 'Enabled'
      mode: 'Prevention'
      requestBodyCheck: true
      maxRequestBodySizeInKb: 128
      fileUploadLimitInMb: 100
    }
    managedRules: {
      managedRuleSets: [
        {
          ruleSetType: 'OWASP'
          ruleSetVersion: '3.2'
        }
      ]
    }
  }
}

var appGwName = 'agw-${namePrefix}'

module appGateway 'br/public:avm/res/network/application-gateway:0.10.0' = if (useAppGatewayWaf) {
  params: {
    name: appGwName
    location: location
    tags: commonTags
    sku: 'WAF_v2'
    enableHttp2: true
    availabilityZones: isProd ? [1, 2, 3] : []
    autoscaleMinCapacity: isProd ? 2 : 1
    autoscaleMaxCapacity: isProd ? 5 : 2
    firewallPolicyResourceId: wafPolicy!.outputs.resourceId
    sslPolicyType: 'Predefined'
    sslPolicyName: 'AppGwSslPolicy20220101S'
    gatewayIPConfigurations: [
      {
        name: 'appgw-ip-config'
        properties: {
          subnet: {
            id: vnet.outputs.subnetResourceIds[2]
          }
        }
      }
    ]
    frontendIPConfigurations: [
      {
        name: 'appgw-frontend-public-ip'
        properties: {
          publicIPAddress: {
            id: appGwPublicIp!.outputs.resourceId
          }
        }
      }
    ]
    frontendPorts: [
      {
        name: 'port-80'
        properties: {
          port: 80
        }
      }
    ]
    backendAddressPools: [
      {
        name: 'aca-web-pool'
        properties: {
          backendAddresses: [
            {
              fqdn: webApp.outputs.fqdn
            }
          ]
        }
      }
    ]
    probes: [
      {
        name: 'aca-web-health-probe'
        properties: {
          protocol: 'Https'
          path: '/api/health'
          interval: 30
          timeout: 15
          unhealthyThreshold: 3
          pickHostNameFromBackendHttpSettings: true
          minServers: 0
          match: {
            statusCodes: ['200-399']
          }
        }
      }
    ]
    backendHttpSettingsCollection: [
      {
        name: 'aca-web-https-settings'
        properties: {
          port: 443
          protocol: 'Https'
          cookieBasedAffinity: 'Disabled'
          pickHostNameFromBackendAddress: true
          requestTimeout: 30
          probe: {
            id: resourceId('Microsoft.Network/applicationGateways/probes', appGwName, 'aca-web-health-probe')
          }
        }
      }
    ]
    httpListeners: [
      {
        name: 'http-listener'
        properties: {
          frontendIPConfiguration: {
            id: resourceId('Microsoft.Network/applicationGateways/frontendIPConfigurations', appGwName, 'appgw-frontend-public-ip')
          }
          frontendPort: {
            id: resourceId('Microsoft.Network/applicationGateways/frontendPorts', appGwName, 'port-80')
          }
          protocol: 'Http'
        }
      }
    ]
    requestRoutingRules: [
      {
        name: 'route-to-aca-web'
        properties: {
          ruleType: 'Basic'
          priority: 100
          httpListener: {
            id: resourceId('Microsoft.Network/applicationGateways/httpListeners', appGwName, 'http-listener')
          }
          backendAddressPool: {
            id: resourceId('Microsoft.Network/applicationGateways/backendAddressPools', appGwName, 'aca-web-pool')
          }
          backendHttpSettings: {
            id: resourceId('Microsoft.Network/applicationGateways/backendHttpSettingsCollection', appGwName, 'aca-web-https-settings')
          }
        }
      }
    ]
  }
  dependsOn: [
    acaPrivateDnsZone
  ]
}

// ---- Consumption Budget Alerts ----

module budget 'br/public:avm/res/consumption/budget/rg-scope:0.1.0' = if (!empty(budgetAlertEmail)) {
  params: {
    name: 'budget-${namePrefix}'
    amount: monthlyBudgetAmount
    resetPeriod: 'Monthly'
    thresholdType: 'Actual'
    thresholds: [50, 75, 100]
    contactEmails: [budgetAlertEmail]
  }
}

// ---- Outputs ----

@description('Primary public URL for apps/web.')
output webUrl string = effectiveAppUrl

@description('Container App FQDN for apps/web.')
output webFqdn string = webApp.outputs.fqdn

@description('Container App name for apps/web.')
output webAppName string = webApp.outputs.name

@description('Internal-only Container App name for apps/api (reachable at http://<apiAppName> inside ACA).')
output apiAppName string = apiApp.outputs.name

@description('Manual-trigger Container Apps Job name for PostgreSQL role/schema bootstrap.')
output dbBootstrapJobName string = dbBootstrapJob.outputs.name

@description('Manual-trigger Container Apps Job name for sqlx migrations.')
output apiMigrateJobName string = apiMigrateJob.outputs.name

@description('Azure Container Registry name.')
output acrName string = acr.outputs.name

@description('Azure Container Registry login server.')
output acrLoginServer string = acr.outputs.loginServer

@description('Azure Key Vault name.')
output keyVaultName string = keyVault.outputs.name

@description('Azure Key Vault URI.')
output keyVaultUri string = keyVault.outputs.uri

@description('Private FQDN of the Azure Database for PostgreSQL 18 Flexible Server.')
output postgresFqdn string = postgresServer.outputs.?fqdn ?? ''

@description('Client ID of the apps/web User-Assigned Managed Identity.')
output webIdentityClientId string = idWeb.outputs.clientId

@description('Client ID of the apps/api User-Assigned Managed Identity.')
output apiIdentityClientId string = idApi.outputs.clientId

@description('Client ID of the migration Jobs User-Assigned Managed Identity.')
output migrateIdentityClientId string = idMigrate.outputs.clientId

@description('Client ID of the optional GitHub Actions OIDC deploy identity (empty when disabled).')
output deployIdentityClientId string = githubOidc.enabled ? idDeploy!.outputs.clientId : ''

@description('Public IP address of the optional Application Gateway WAF_v2 (empty in direct edgeMode).')
output appGatewayPublicIp string = useAppGatewayWaf ? appGwPublicIp!.outputs.ipAddress : ''
