import { type RouteObject } from 'react-router';

/** The data explorer (S7-03) at `/explorer`, a lazy chunk; ECharts is a further lazy chunk inside it. */
export const explorerRoutes: RouteObject[] = [
  {
    path: 'explorer',
    lazy: async () => ({ Component: (await import('./ExplorerPage')).ExplorerPage }),
  },
];
