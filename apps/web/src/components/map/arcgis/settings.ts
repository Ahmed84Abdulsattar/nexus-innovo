import type { MapMode } from '../types';

/**
 * ArcGIS basemap ids per mode (docs/09 sections 3 and 4). They are Esri service names, not data.
 * The key needs the basemap, elevation and (for 3D buildings) 3D content privileges.
 */
export const BASEMAP_BY_MODE: Record<MapMode, string> = {
  '2d': 'arcgis/navigation',
  satellite: 'arcgis/imagery',
  '3d': 'arcgis/imagery',
};

/** World elevation for the simple 3D mode (ADR 0008). */
export const GROUND_3D = 'world-elevation';

/**
 * Esri's OpenStreetMap 3D buildings scene service (Living Atlas, "where available"). Its service
 * metadata answers without a key; rendering it needs the key's 3D privilege. Confirm with the real
 * key when Q23 is answered.
 */
export const BUILDINGS_3D_URL =
  'https://basemaps3d.arcgis.com/arcgis/rest/services/OpenStreetMap3D_Buildings_v1/SceneServer';

/** Camera tilt over the site in 3D (docs/09 section 4). */
export const TILT_3D = 60;

export const CLUSTER_RADIUS = '60px';
/** Cluster circle sizes (smallest cluster, largest cluster). Single pins keep their own symbol. */
export const CLUSTER_MIN_SIZE = '24px';
export const CLUSTER_MAX_SIZE = '44px';

/**
 * Fitting the pins (2D and satellite): never closer than this zoom, so a tight group of pins (or
 * one) still shows the streets around it.
 */
export const FIT_MAX_ZOOM = 18;
/** Selecting an asset centres on it and keeps the zoom inside this range (site context). */
export const SELECT_MIN_ZOOM = 16;
export const SELECT_MAX_ZOOM = 18;

/** Corner for the zoom, navigation and compass widgets. The mode switch owns the top-left. */
export const WIDGET_CORNER = 'top-right';

/** Pin label halo: a brand surface token and width, so labels stay readable over basemap text. */
export const LABEL_HALO_TOKEN = 'surface-raised';
export const LABEL_HALO_SIZE = 2;

/** Pin labels show only when zoomed in past this scale (about city level), to clear basemap text. */
export const LABEL_MIN_SCALE = 1_000_000;
