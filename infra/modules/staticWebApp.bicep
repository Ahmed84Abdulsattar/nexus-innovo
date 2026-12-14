// Static Web App for apps/web (static files only, no secrets except public client ids; docs/03
// section 2). Static Web Apps is not offered in UAE North, so this resource lives in another region; it
// holds no Nexus data (Q108). Deployed by S0-07 with a deployment token fetched at run time (never
// stored). Preview environments are off: each would need its own Entra redirect URI and CORS origin.
param location string
param tags object
param name string

@allowed(['Free', 'Standard'])
param sku string

resource site 'Microsoft.Web/staticSites@2023-12-01' = {
  name: name
  location: location
  tags: tags
  sku: {
    name: sku
    tier: sku
  }
  properties: {
    stagingEnvironmentPolicy: 'Disabled'
    allowConfigFileUpdates: true
    publicNetworkAccess: 'Enabled'
  }
}

output name string = site.name
output defaultHostname string = site.properties.defaultHostname
