import type { ReactNode } from 'react';

/** The three site-map modes (docs/09 section 4). 3D is the simple 3D of ADR 0008. */
export type MapMode = '2d' | 'satellite' | '3d';

/**
 * One point on the map. Pages build these from API data; the map shows exactly what it is given.
 * Provider-neutral: nothing here refers to ArcGIS.
 */
export interface MapMarker {
  /** Asset or project id. */
  id: string;
  kind: 'project' | 'asset';
  lat: number;
  lng: number;
  /**
   * Asset-type icon key (see `iconForAssetType` in ./icons: `'tower-crane'`, `'generator'`, ...) or
   * `'generic'`. A key the adapter has no glyph for is drawn with the generic one. Ignored for a
   * project: every project marker draws the same construction-site glyph (pass `'site'`).
   */
  icon: string;
  /**
   * Project state key (`'active'`, `'central_store'`, ...) when `kind` is `'project'`, or the
   * display-status key (`'running'`, `'idle'`, ...) when `kind` is `'asset'`. The colour comes from
   * the matching token; an unknown key is drawn with the neutral `status-unknown` token.
   */
  colorKey: string;
  label: string;
  /**
   * The asset or project the page has selected: drawn with a ring so it stands out from its
   * neighbours. Only the changed features are updated (`applyEdits`).
   */
  selected?: boolean;
  /** Recent status change. 2D only; 3D never pulses (ADR 0008). Not drawn until the live task. */
  pulse?: boolean;
  data?: Record<string, unknown>;
}

/** A named set of markers drawn as one client-side layer. */
export interface MapLayerSpec {
  id: string;
  markers: MapMarker[];
  /** Group nearby markers. Used in 2D and satellite only; SceneView has no clustering. */
  cluster: boolean;
}

export interface MapExtent {
  xmin: number;
  ymin: number;
  xmax: number;
  ymax: number;
  /** Standard web-map zoom (256 px tiles), the same on every basemap; fractional between levels. */
  zoom: number;
}

/**
 * Where the camera goes. `zoom` is a standard web-map zoom (256 px tiles: 7 shows the UAE, 17 a
 * site); the adapter turns it into a map scale, so it shows the same area on every basemap.
 * `fitTo: 'markers'` shows every marker with room for its symbol and label.
 * `centerOn` (a selected asset) centres on the point and keeps the current zoom inside a site-level
 * range, so the pins around it stay in view.
 */
export type MapFocus =
  | { lat: number; lng: number; zoom: number }
  | { fitTo: 'markers' }
  | { centerOn: { lat: number; lng: number } };

export interface MapViewProps {
  mode: MapMode;
  markers: MapMarker[];
  cluster?: boolean;
  focus?: MapFocus;
  onMarkerClick?(marker: MapMarker): void;
  onViewChange?(extent: MapExtent): void;
  /** Legend, mode switch, "coming later" buttons. Drawn over the map. */
  overlays?: ReactNode;
  /** Accessible name of the map region. */
  label?: string;
  className?: string;
}
