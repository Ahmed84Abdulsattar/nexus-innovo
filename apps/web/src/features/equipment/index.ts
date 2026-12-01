import { type RouteObject } from 'react-router';

/**
 * Routes of this feature (docs/05: the equipment table and the device card). Both pages are lazy
 * chunks and both sit behind `asset.read` in router.tsx.
 */
export const equipmentRoutes: RouteObject[] = [
  {
    path: 'projects/:projectId/equipment',
    lazy: async () => ({ Component: (await import('./EquipmentPage')).EquipmentPage }),
  },
  {
    path: 'assets/:assetId',
    lazy: async () => ({ Component: (await import('./DeviceCardPage')).DeviceCardPage }),
  },
];
