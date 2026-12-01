import { type RouteObject } from 'react-router';

/** Routes of this feature. The page is a lazy chunk; its charts load ECharts in a further chunk. */
export const energyRoutes: RouteObject[] = [
  {
    path: 'projects/:projectId/energy',
    lazy: async () => ({ Component: (await import('./EnergyPage')).EnergyPage }),
  },
];
