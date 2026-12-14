// Private network of one environment (docs/03 section 6; Q104 answered by Ahmed 2026-12-14: dev gets
// it too, so prod uses the same, already tested module).
//   snet-aca   Container Apps environment (VNet-integrated, workload profiles; delegated to Microsoft.App)
//   snet-pe    private endpoints of PostgreSQL and Key Vault
//   snet-ops   the temporary ops container (Azure Container Instances) used for the app logins and the
//              hand-made secrets, because PostgreSQL and Key Vault have no public endpoint
//              (runbook azure-environment.md section 4.1). Empty except while someone works there.
// Every subnet has an NSG. Outbound internet goes through one NAT gateway (fixed egress IP, e.g. for a
// DATOMS allowlist); no subnet relies on Azure's default outbound access, which is being retired.
// The subnets are defined inside the VNet (not as child resources), so a redeploy never tries to
// remove or recreate a subnet that is in use.
// Plus the private DNS zones of PostgreSQL and Key Vault, linked to the VNet, so the normal host names
// resolve to the private endpoints inside it.
param location string
param tags object

@description('Base of the resource names, e.g. nexus-dev.')
param baseName string

@description('Address space of the VNet, a /16 (one per environment, no overlap; Q104).')
param addressPrefix string

var vnetName = 'vnet-${baseName}'
var subnets = {
  aca: cidrSubnet(addressPrefix, 23, 0)
  privateEndpoints: cidrSubnet(addressPrefix, 27, 16)
  ops: cidrSubnet(addressPrefix, 27, 17)
}

// ---------------------------------------------------------------------
// Outbound: NAT gateway with one static public IP
// ---------------------------------------------------------------------
resource natIp 'Microsoft.Network/publicIPAddresses@2024-05-01' = {
  name: 'pip-${baseName}-nat'
  location: location
  tags: tags
  sku: {
    name: 'Standard'
  }
  properties: {
    publicIPAllocationMethod: 'Static'
    publicIPAddressVersion: 'IPv4'
  }
}

resource nat 'Microsoft.Network/natGateways@2024-05-01' = {
  name: 'ng-${baseName}'
  location: location
  tags: tags
  sku: {
    name: 'Standard'
  }
  properties: {
    idleTimeoutInMinutes: 4
    publicIpAddresses: [
      {
        id: natIp.id
      }
    ]
  }
}

// ---------------------------------------------------------------------
// Network security groups
// ---------------------------------------------------------------------
// Allow rules are TCP on the listed ports; deny rules are every protocol and port.
func allowRule(ruleName string, priority int, direction string, source string, destination string, ports array) object => {
  name: ruleName
  properties: {
    priority: priority
    direction: direction
    access: 'Allow'
    protocol: 'Tcp'
    sourceAddressPrefix: source
    sourcePortRange: '*'
    destinationAddressPrefix: destination
    destinationPortRanges: ports
  }
}

func denyAllRule(ruleName string, priority int, direction string) object => {
  name: ruleName
  properties: {
    priority: priority
    direction: direction
    access: 'Deny'
    protocol: '*'
    sourceAddressPrefix: '*'
    sourcePortRange: '*'
    destinationAddressPrefix: '*'
    destinationPortRange: '*'
  }
}

// Container Apps (external ingress): the defaults (VNet, Azure load balancer, all outbound) plus HTTP(S)
// from the internet to the ingress.
resource acaNsg 'Microsoft.Network/networkSecurityGroups@2024-05-01' = {
  name: 'nsg-${baseName}-aca'
  location: location
  tags: tags
  properties: {
    securityRules: [
      allowRule('allow-ingress-https', 100, 'Inbound', 'Internet', '*', ['443', '80'])
    ]
  }
}

// Private endpoints: only the apps and the ops container, only PostgreSQL and HTTPS (Key Vault).
resource peNsg 'Microsoft.Network/networkSecurityGroups@2024-05-01' = {
  name: 'nsg-${baseName}-pe'
  location: location
  tags: tags
  properties: {
    securityRules: [
      allowRule('allow-from-aca', 100, 'Inbound', subnets.aca, subnets.privateEndpoints, ['5432', '443'])
      allowRule('allow-from-ops', 110, 'Inbound', subnets.ops, subnets.privateEndpoints, ['5432', '443'])
      denyAllRule('deny-all-inbound', 4000, 'Inbound')
    ]
  }
}

// Ops container: nothing comes in (az container exec goes through the Azure control plane, not the
// network); out only to the private endpoints and to HTTPS on the internet (image pull, packages,
// Entra sign-in, Azure Resource Manager). Azure DNS and the managed identity endpoint (168.63.129.16,
// 169.254.169.254) are platform addresses that a deny-all rule does not block.
resource opsNsg 'Microsoft.Network/networkSecurityGroups@2024-05-01' = {
  name: 'nsg-${baseName}-ops'
  location: location
  tags: tags
  properties: {
    securityRules: [
      denyAllRule('deny-all-inbound', 4000, 'Inbound')
      allowRule('allow-to-private-endpoints', 100, 'Outbound', subnets.ops, subnets.privateEndpoints, ['5432', '443'])
      allowRule('allow-https-internet', 110, 'Outbound', subnets.ops, 'Internet', ['443'])
      denyAllRule('deny-all-outbound', 4000, 'Outbound')
    ]
  }
}

// ---------------------------------------------------------------------
// VNet and subnets
// ---------------------------------------------------------------------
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
          defaultOutboundAccess: false
          natGateway: {
            id: nat.id
          }
          networkSecurityGroup: {
            id: acaNsg.id
          }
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
          defaultOutboundAccess: false
          // Lets the NSG apply to private endpoint traffic.
          privateEndpointNetworkPolicies: 'NetworkSecurityGroupEnabled'
          networkSecurityGroup: {
            id: peNsg.id
          }
        }
      }
      {
        name: 'snet-ops'
        properties: {
          addressPrefix: subnets.ops
          defaultOutboundAccess: false
          natGateway: {
            id: nat.id
          }
          networkSecurityGroup: {
            id: opsNsg.id
          }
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

// ---------------------------------------------------------------------
// Private DNS (zone names are fixed by Azure for each service)
// ---------------------------------------------------------------------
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
output egressIp string = natIp.properties.ipAddress
