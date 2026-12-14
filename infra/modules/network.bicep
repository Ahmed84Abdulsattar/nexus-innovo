// Private network of one environment (docs/03 section 6; Q104 answered by Ahmed 2026-12-14: dev gets
// it too, so prod uses the same, already tested module).
//   snet-aca   Container Apps environment (VNet-integrated, workload profiles; delegated to Microsoft.App)
//   snet-pe    private endpoints of PostgreSQL and Key Vault
//   snet-ops   the temporary ops container (Azure Container Instances) used for the first migration and
//              the hand-made secrets, because PostgreSQL and Key Vault have no public endpoint
//              (runbook azure-environment.md section 4). Empty except while someone works there.
// Plus the private DNS zones of PostgreSQL and Key Vault, linked to the VNet, so the normal host names
// resolve to the private endpoints inside it.
param location string
param tags object
param vnetName string

@description('Address space of the VNet, a /16 (one per environment, no overlap; Q104).')
param addressPrefix string

var subnets = {
  aca: cidrSubnet(addressPrefix, 23, 0)
  privateEndpoints: cidrSubnet(addressPrefix, 27, 16)
  ops: cidrSubnet(addressPrefix, 27, 17)
}

resource vnet 'Microsoft.Network/virtualNetworks@2024-05-01' = {
  name: vnetName
  location: location
  tags: tags
  properties: {
    addressSpace: {
      addressPrefixes: [addressPrefix]
    }
    subnets: [
      {
        name: 'snet-aca'
        properties: {
          addressPrefix: subnets.aca
          delegations: [
            {
              name: 'containerApps'
              properties: {
                serviceName: 'Microsoft.App/environments'
              }
            }
          ]
        }
      }
      {
        name: 'snet-pe'
        properties: {
          addressPrefix: subnets.privateEndpoints
          privateEndpointNetworkPolicies: 'Disabled'
          defaultOutboundAccess: false
        }
      }
      {
        name: 'snet-ops'
        properties: {
          addressPrefix: subnets.ops
          // The ops container pulls its public image and signs in to Azure, so it needs outbound access.
          defaultOutboundAccess: true
          delegations: [
            {
              name: 'containerInstances'
              properties: {
                serviceName: 'Microsoft.ContainerInstance/containerGroups'
              }
            }
          ]
        }
      }
    ]
  }
}

// Private DNS zone names are fixed by Azure for each service.
var zoneNames = {
  postgres: 'privatelink.postgres.database.azure.com'
  keyVault: 'privatelink.vaultcore.azure.net'
}

resource postgresZone 'Microsoft.Network/privateDnsZones@2020-06-01' = {
  name: zoneNames.postgres
  location: 'global'
  tags: tags
}

resource keyVaultZone 'Microsoft.Network/privateDnsZones@2020-06-01' = {
  name: zoneNames.keyVault
  location: 'global'
  tags: tags
}

resource postgresZoneLink 'Microsoft.Network/privateDnsZones/virtualNetworkLinks@2020-06-01' = {
  parent: postgresZone
  name: vnetName
  location: 'global'
  tags: tags
  properties: {
    registrationEnabled: false
    virtualNetwork: {
      id: vnet.id
    }
  }
}

resource keyVaultZoneLink 'Microsoft.Network/privateDnsZones/virtualNetworkLinks@2020-06-01' = {
  parent: keyVaultZone
  name: vnetName
  location: 'global'
  tags: tags
  properties: {
    registrationEnabled: false
    virtualNetwork: {
      id: vnet.id
    }
  }
}

output vnetName string = vnet.name
output acaSubnetId string = '${vnet.id}/subnets/snet-aca'
output privateEndpointSubnetId string = '${vnet.id}/subnets/snet-pe'
output opsSubnetName string = 'snet-ops'
output postgresZoneId string = postgresZone.id
output keyVaultZoneId string = keyVaultZone.id
