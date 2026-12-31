# 09 · Map: Esri ArcGIS

**Decision:** Esri ArcGIS is the map provider (`adr/0002-map-arcgis.md`). This replaces sprint task S0-09, which was the provider comparison.

**Why ArcGIS:**
- Real 3D (SceneView with terrain and buildings) for the Satellite / 2D / 3D switch.
- The strongest path to BIM later (ArcGIS GeoBIM, Building Scene Layers / I3S, IFC support).
- Enterprise GIS that Innovo can grow into.
- Built-in clustering and large point layers.

## 1. Library and setup
- `@arcgis/core` (ArcGIS Maps SDK for JavaScript, ES modules). Use the current 4.x/5.x release, pinned. Optionally `@arcgis/map-components` for widgets.
- Import it **only** inside `apps/web/src/components/map/arcgis/`. Pages use `<MapView>` from `components/map/`.
- Lazy-load the map chunk (`React.lazy`), because the SDK is large. Other routes must not load it.
- Assets: **target is self-hosting** (`esriConfig.assetsPath = '/arcgis-assets'`, copied from `@arcgis/core/assets` at build, no CDN). **Not done in S0-09:** `@arcgis/core@5.1.27/assets` is 68 MB in 11,089 files (`esri/` 52 MB, `components/` 17 MB), which is large for a Static Web App deploy, and which subset the SDK needs cannot be verified without a real key. Until that follow-up (before S7-02), the SDK loads its assets from Esri's CDN (`https://js.arcgis.com`), and the CSP must allow it.
- Build output: the SDK is split by Rollup into about 1,000 lazy chunks under `assets/arcgis/` (a single chunk is 4 MB gzipped, over the 2 MB budget). `apps/web/plugins/checkDist.ts` runs on every build and fails it if an ArcGIS chunk is on the first-load path, or if a key, MSW or sample data is in `dist/`.
- Auth:
  - **Phase 1:** an ArcGIS **API key** (ArcGIS Location Platform or an ArcGIS Online developer credential) with basemap and elevation privileges. It is restricted by HTTP referrer to the Nexus domains, kept in Key Vault, and served to the SPA through `/v1/config`, never committed.
  - **If Innovo has an ArcGIS Online / Enterprise organisation:** use OAuth with the org (Entra SSO into ArcGIS) instead. This is an open question for Innovo IT; record the answer in the ADR.
- `esriConfig.apiKey = config.arcgis.apiKey` is set once in the adapter.

## 2. The wrapper (provider-neutral)
```ts
// apps/web/src/components/map/types.ts
export type MapMode = '2d' | 'satellite' | '3d';
export interface MapMarker {
  id: string;                 // asset or project id
  kind: 'project' | 'asset';
  lat: number; lng: number;
  icon: string;               // 'tower-crane' | 'hoist' | 'generator' | … | 'generic'
  colorKey: string;           // project state or display status: 'active' | 'running' | …
  label: string;
  selected?: boolean;         // the picked asset or project: drawn with a ring
  pulse?: boolean;            // recent change → blink
  data?: Record<string, unknown>;
}
export interface MapViewProps {
  mode: MapMode;
  markers: MapMarker[];
  cluster?: boolean;
  focus?:
    | { lat: number; lng: number; zoom: number }
    | { fitTo: 'markers' | 'boundary' }
    | { centerOn: { lat: number; lng: number } }; // selection: centre, keep a site zoom
  boundary?: GeoJSON.Polygon;           // project site outline if provided
  onMarkerClick?(m: MapMarker): void;
  onViewChange?(extent: { xmin: number; ymin: number; xmax: number; ymax: number; zoom: number }): void;
  overlays?: React.ReactNode;           // legend, mode switch, "coming later" buttons
}
```
- `MapView.tsx` picks the adapter (only `arcgis/` exists). If the provider ever changes, only `components/map/<provider>/` is replaced.
- Colours come from `styles/tokens.css`. ArcGIS renderers read them through a small token map, so they are never hard-coded in the adapter.

## 3. Portfolio map (top level)
- **View:** `MapView` (2D), basemap `arcgis/dark-gray` (Esri's dark vector basemap, tinted to the Slate map tokens at load; UI-01, docs/11 "Map basemap"), centred on the UAE (≈ 24.4 N, 54.4 E, zoom 7). It is constrained to the UAE extent plus a margin.
- **Extent (confirmed by Ahmed on 2026-10-19):** 51.0 to 57.0 E, 22.0 to 26.6 N. It is a config value (`UAE_EXTENT` and `INITIAL_VIEW` in `apps/api/src/modules/config/client-config.ts`, served by `GET /v1/config`); do not hard-code it elsewhere.
- **Layer:** the same client-side `FeatureLayer` as the site map (fields `id`, `kind`, `label`, `colorKey`, `icon`, `token`, `symbol`), one marker per project with coordinates. A project without coordinates is listed as "Not on map" and never placed.
- **Symbol (portfolio markers, S2-03 follow-up):** one **rounded-square site tile per project** with a construction-site glyph (a tower crane over a building, `SITE_GLYPH` in `arcgis/pinSvg.ts`) inside, drawn as an SVG data URI in a `PictureMarkerSymbol` (`projectPinSvg`), 32 px like an asset pin. The square shape tells a project from a round asset pin; the glyph is the same for every project, because the API has no project category to choose an icon from (`type` is free text). The tile colour is the project `state` through the existing `state-*` tokens (`markerToken`): active, central store, finished, in bid. **An unknown state, or any state with no token, is a hollow tile** (outline in `status-unknown`, the page background inside, the glyph in the outline colour), so colour is never the only cue. The tile has a `bg`-coloured edge, so it reads on the light 2D basemap and on satellite imagery alike, and 3D draws the same picture (ADR 0008). Renderer keys are `project|<token>` plus `|sel` when selected (`projectKey` in `arcgis/symbols.ts`); a page's `icon` value is ignored for a project and the feature carries `icon: 'site'`.
- **Labels:** unchanged: the project name above the marker from city scale (`LABEL_MIN_SCALE`), 2D and satellite only.
- **Clustering:** `featureReduction: { type: 'cluster', clusterRadius: '60px' }`, styled with `featureReduction.symbol` (see section 4). Clicking a cluster zooms in two levels. There is no cluster popup.
- **Click (S2-03 follow-up):** clicking or tapping a project marker selects the project. Clicking its row in the list does exactly the same. The selection:
  - marks the row (`aria-pressed`) and gives the marker a **ring** in the `fg` token (`MapMarker.selected`; only the two changed features are updated through `applyEdits`);
  - centres the map on the project at standard zoom 12;
  - opens a **project card** over the map: name, code, the state tag (text plus token), the place as the list shows it ("District, Emirate", or "—"), and an **"Open project"** button to `/projects/:id`.
  - The card is a React component (`features/portfolio/components/ProjectCard.tsx`) **docked** over the map (bottom left; full width on a phone, above the attribution), not an ArcGIS popup: `popupEnabled` stays `false` on the view and every layer, and the project name (from the database) is rendered as text only, never as HTML.
  - The selection is in the URL (`?project=<id>`, a malformed id is ignored, a filter change keeps it), so a link opens the card and centres the map on the project.
  - **Click fix (both maps):** a hit graphic from the client-side layer carries only its object id and the fields it draws with, not `id`, so the adapter used to find no marker and a click did nothing. The adapter now keeps an object id to marker id map per layer and finds the marker through `markerIdOf` (`arcgis/features.ts`). This also makes a click on an asset pin open its panel on the project page.
  - A pick moves focus to the card. Esc or the close button closes it and returns focus to what opened it: the row, else the project's row if the list is shown, else the map panel. On a phone, a pick from the List tab shows the Map tab with the card, and closing it goes back to the List tab and the row.
- **Keyboard:** the project list is the accessible way to every project; every map action (select, open) has a list equivalent, and the card is keyboard operable.
- **Legend:** a custom React legend (not the Esri widget) so it matches the design.

## 4. Project site map (Level 1)
- **Mode switch** (radio): 2D, Satellite or 3D.
  - **2D:** `MapView` + `arcgis/dark-gray`, with the Slate tint (`basemapTint.ts`; `BASEMAP_TINT = false` in `settings.ts` switches it off).
  - **Satellite:** `MapView` + `arcgis/imagery` (or `arcgis/imagery/standard` with labels).
  - **Basemap labels under the markers (S2-03 real-key fix):** the SDK draws a basemap's reference layers (the place labels of the imagery style) above every operational layer, so a city label covered the marker on that city ("Al Ain" over its project in satellite). Once the basemap has loaded, the adapter moves its reference layers to the top of its base layers: labels stay over the imagery, markers stay over the labels. The 2D navigation style has no reference layer, so nothing changes there.
  - **3D (simple, ADR 0008):** `SceneView` + `arcgis/imagery` basemap + `ground: 'world-elevation'`, plus a 3D buildings scene layer where available (Esri / OSM 3D buildings from Living Atlas). Keep the camera tilted (~60°) over the site. Assets use the **same icons** as 2D. There are no callouts, vertical offsets or pulse in 3D.
  - When switching modes, keep the same layer data and move only the view. Destroy the old view to free memory.
- **Assets layer:** a client-side `FeatureLayer` with fields `id`, `kind`, `label`, `colorKey`, `icon`, `token` and `symbol`. It holds equipment only (`kind = 'physical'`, ADR 0009); site-level records are never drawn. The project page builds one marker per asset that has a stored position (`GET /projects/{id}/assets`, `latitude` and `longitude`); an asset with no position is listed as "No position" and never placed at a made-up point.
  - Symbol (S4-05): one **round badge per asset** with the asset-type glyph inside, drawn as an SVG data URI (`arcgis/pinSvg.ts`) in a `PictureMarkerSymbol`, so no icon file is fetched. The glyph set is `components/map/icons.ts` (`tower-crane`, `generator`, `fuel-tank`, `solar`, `mains`, `forklift`, `boom-lift`, `bus`, `truck`, `generic`); `iconForAssetType(code)` maps the API's asset type code (`core.asset_type.code`) to an icon key and any other code or none is `generic`. There is **no hoist icon** (the DATOMS API has no hoist category, ADR 0014). The API does not return `core.asset_type.icon` yet, so the code-to-icon table lives in the web app; it holds icon keys only, never labels.
  - Colour per DATOMS status through the API's `statusDisplay` bucket and the existing `status-*` tokens: running, idle, maintenance, off, and **unknown as a hollow badge** (outline only, so colour is never the only cue). A DATOMS label no admin has mapped is `unknown`; no colour is chosen from the label text.
  - The selected asset (`MapMarker.selected`) gets an extra ring; selecting only updates the two affected features through `applyEdits`.
  - The renderer is a unique-value renderer on the `symbol` attribute (`status-token|icon[|sel]`), built once from the tokens in `tokens.css` when the view is created (`arcgis/symbols.ts`, pure and unit-tested). The same renderer holds the project tiles (`project|state-token[|sel]`, section 3). Picture sizes are given in `px` (a bare number is points).
  - **Clusters are styled with `featureReduction.symbol` (plus `clusterMinSize` / `clusterMaxSize`), never `featureReduction.renderer`.** A cluster renderer replaces the symbol of every feature, single pins included, so every pin was drawn as the same plain circle (S4-05 fix). `featureReduction` is set when the layer is created and again only when clustering is switched on or off.
  - **Camera (S4-05 fix).** The camera works in **map scales, never zoom numbers**: a zoom number is a different scale on each basemap (the 2D vector basemap uses 512 px tiles, so its level n is level n + 1 of the 256 px imagery; assuming 256 px zoom numbers put the 2D fit one level too close). `fitTo: 'markers'` in 2D and Satellite uses `fitCamera` (`arcgis/camera.ts`): the closest scale at which every pin, plus room for its badge and label (`PIN_FIT_MARGIN`), fits inside the view padding, never closer than `FIT_MIN_SCALE` (1:2,257), moved out to one of the view's own levels (`constraints.effectiveLODs`). After the move the adapter checks the drawn pins with `view.toScreen` and steps out a level (up to 4 times) until every pin is inside the padded view, so the fit holds on any basemap, tiling scheme or snapping. 3D lets the SDK fit the tilted camera to the features. Selecting an asset sends `{ centerOn }`: the map centres on the pin and keeps the current scale between `SELECT_CLOSEST_SCALE` and `SELECT_FURTHEST_SCALE` (1:2,257 to 1:9,028), so its neighbours stay in view. The first camera move of a view jumps, and any move of more than two levels (a scale ratio over 4) jumps too: an animated flight from the UAE to street level left the clustered 2D layer undrawn at 1440 px until the next pan. When the page asks for a focus, the opening UAE fit is skipped so the two moves never race. A page zoom number (`{ lat, lng, zoom }` focus: the portfolio pick, a project with one pin or none; `UAE_VIEW.zoom`) is a **standard web-map zoom** (256 px tiles): the adapter turns it into its scale (`scaleForZoom`) and moves out to a view level, so zoom 17 shows the same area in 2D as in Satellite. `onViewChange` reports the standard zoom of the view's scale (`zoomForScale`).
  - 3D uses the same layer and the same symbols (ADR 0008): no clustering, no callouts, no vertical offsets.
- **Blink or pulse (2D only):** when a live update changes an asset's status, add a short pulsing graphic (`GraphicsLayer` with an animated CIM symbol or a CSS-animated HTML overlay) for 10 s. Never blink everything all the time. Q19 asks Innovo whether "blinkers" on the structure sheet means a constant blink.
- **Live updates:** the page asks the API again every 60 s (ADR 0017; Web PubSub push is deferred). The adapter compares the new markers with the old ones and applies only the changes with `layer.applyEdits`. Do not rebuild the layer.
- **Site boundary:** if the source provides a boundary, draw it as a polygon `GraphicsLayer` and fit the view to it. Otherwise fit to the asset markers.
- **Click:** opens the asset side panel. The map does not navigate away.
- **Assets without coordinates:** listed in the side panel and marked "No position". They are never placed at a made-up position.

## 5. Performance targets
- 500 project markers and 5,000 asset markers stay smooth (client-side FeatureLayer + clustering).
- The map chunk is ≤ 2 MB gzipped and is lazy-loaded.
- Only one map view exists at a time. Views are destroyed on unmount (`view.destroy()`).
- Basemap sessions: one map load per page view. Do not re-create views on every re-render (keep them in refs).
- Licence usage at scale (basemap, elevation and 3D requests at up to 5,000 users) is planned in `12-scalability.md` §2 and measured in App Insights.

## 5a. Key handling and hardening (S0-09 security review)
- **Telemetry (I1).** The SDK puts the key in tile, style and elevation URLs (`token=`). Before web App Insights is added: exclude `*.arcgis.com` and `*.arcgisonline.com` from automatic dependency tracking, and strip `token=` in a telemetry initializer. Keep Playwright traces and videos off for real-key specs (`playwright.config.ts` does).
- **CSP for S7-02 (I2).**
  - `script-src 'self' 'wasm-unsafe-eval'`: no CDN once the assets are self-hosted. No `unsafe-eval`; verify with report-only first.
  - `worker-src 'self' blob:`
  - **Exact ArcGIS hosts, no `*.arcgis.com`** (security review L7, 2026-12-22): a star also covers the services of every other ArcGIS customer. The list is in `apps/web/public/staticwebapp.config.json`, a test in `infra/scripts/alert-signals.test.mjs` keeps it, and `docs/runbooks/release.md` section 7 says which hosts a real run must still confirm.
  - `img-src 'self' data: blob:` plus `js`, `basemapstyles-api`, `basemaps-api`, `ibasemaps-api`, `static` and `basemaps3d` (each `.arcgis.com`).
  - `connect-src`: the same six plus `elevation3d`. `www.arcgis.com` and `cdn.arcgis.com` are **not** allowed: both also serve the content of every other ArcGIS customer. Add one back only if a run with a real key needs it (`release.md` 7.4). Also `data:`: the SDK fetches the marker icons as `data:` addresses, and without it every marker is missing (found on 2026-12-17 with the production build).
  - A new layer or basemap on another host needs its host added there, or the browser blocks it without a message on the page (the console shows "Refused to connect").
  - `font-src 'self'`
  - Check the Calcite and SDK style needs (`style-src`).
  - `Referrer-Policy: strict-origin-when-cross-origin`, never `no-referrer` (the key's referrer restriction needs the origin).
- **Sign-out (I3, for S0-08).** On sign-out call `queryClient.clear()` and set `esriConfig.apiKey = undefined`.
- **Privileges are the control.** Referrers can be spoofed, so each key has only basemap and elevation (and 3D if needed), plus a usage alert or cap (`docs/runbooks/arcgis-key.md`).

## 6. Future (do not build now)
- **BIM:** in the same `SceneView`, add a `BuildingSceneLayer` (I3S from Revit/IFC, published to ArcGIS) or an `IntegratedMeshLayer` from drone surveys. Assets link to model elements through `core.zone.bim_ref` and `bim.element_link`. ADR 0025 (accepted 2026-12-23) chose the other route: models are streamed from Autodesk into the Autodesk viewer on the project page.
- **Phase 2, the project's own buildings (P2-09, P2-48):** the maps read `GET /v1/projects/{projectId}/buildings` (docs/10 "Endpoints (phase 2, built)"), which carries an `ETag` and `Cache-Control: private, no-cache`, so the browser asks before every use and mostly gets a 304. The map draws only what `shape.display` says and opens no model for it. **Today every building answers `shape.display: none`** with `footprintMissingReason: not_read_yet`: the route is built (P2-09), the shape and the floor slices are worked out by P2-48a and filled by the worker in P2-48b. That worker step is built but not wired: no real shape reader exists yet (Q678, Q681). The drawing rules are in `docs/11-frontend-guide.md`, "Building shapes on the maps".
- **Site plans:** a 2D georeferenced image overlay (`MediaLayer`) from Blob.
- **Moving assets:** a playback timeline from `telemetry.asset_location_history`.
- **Zones / geofences:** drawn from `core.zone.boundary`, but only as the source defines them.

## 7. Tests
- Unit-test the wrapper logic (marker mapping, colour keys) with the adapter mocked. **Don't** unit-test the ArcGIS internals.
- Playwright e2e uses a real map in one smoke test, with network stubs for tiles in the rest.
- **Camera fit and test hooks (S2-03 fixes):** every mode opens on the whole UAE (`UAE_FIT_EXTENT` in `components/map/arcgis/camera.ts`) with `goTo` after `when()`; 3D adds the tilt from settings. `view.padding` (`fitPadding(width)`: phone below 640 px, otherwise wide) keeps the fit clear of the mode switch (top-left) and the widget column (top-right). 3D buildings are added after the view is ready. Pin labels show only below 1:1,000,000 (`LABEL_MIN_SCALE`). The map container exposes `data-basemap-status`, `data-camera-center` (`lng,lat`) and `data-pin-count` (features drawn after layer views stop updating; a cluster counts its members). `e2e/map.spec.ts` asserts, with a real key, in 2D, Satellite and 3D at xl and sm: basemap loaded, centre inside the UAE (lon 51-57, lat 22-26.6), pin count 10.
- **Pin look and framing (S4-05 fix).** A pin count only proves features exist. Dev builds also expose `data-pin-points` (JSON `{ id, x, y, selected, single }` per marker, from `view.toScreen`, pixels from the map's top-left). `e2e/pins.ts` checks that every pin is fully inside the map, and reads the screenshot pixels around each pin, at the pin's drawn centre (the best match within 3 px of the `toScreen` point, which can be 1-2 px off), in bands that labels, glyphs and the basemap never reach: a known status must fill the band between its glyph and its edge (radius 9 to 9.5 px) with its `status-*` token at 75% of 32 angles or more, with the glyph present inside; unknown must show its `status-unknown` outline at 11 to 11.5 px, nothing in that colour at 8.5 px, and its glyph; the selected pin a ring in `fg` at 13 to 16 px; and two statuses never the same colour. The project-map checks run at xl and sm in 2D, Satellite (colours) and 3D (framing), plus a selection check at xl (pin centred and ringed, at least 4 of 6 pins still in view). Without a key they run over a **stand-in basemap**: `useStandInBasemap` answers the basemap style requests late (1.5 s) with a blank tiled basemap that has the real style's tiling scheme (512 px vector levels for 2D, 256 px imagery levels for satellite and 3D), so it fails the same way the real basemap does, lets the SDK's own files load from js.arcgis.com, and refuses every other Esri service, so the real SDK draws real pins on every run. With a key the same checks run over the real basemap. The three-mode tests are marked `test.slow()` (software WebGL under load). A separate check decodes every pin and project-tile data URI as a 32 x 32 image in Chromium.
- **Project markers (S2-03 follow-up).** The same pixel checks read the square project tiles (`PinLook.shape: 'square'`: a radius is a half-side, so the samples sit on the square's edge): the state fill at 9 to 9.5 px with the glyph inside, the hollow unknown outline at 11 to 11.5 px with nothing in its colour at 8.5 px, and the selection ring at 14 to 15.5 px. At country scale nearby projects are one cluster, so the portfolio checks read only markers drawn alone: `data-pin-points` also carries `single` (dev builds: the marker is not a member of a drawn cluster of two or more; the layer view's `queryFeatures` returns every marker whether clustered or not, so the clusters come from `queryAggregates` and their members from `queryObjectIds` with `aggregateIds`), and on a phone, where the whole UAE is a few clusters, the test zooms in with the map's own zoom button until one is. The unknown marker is required at xl. A badge that another drawn symbol overlaps has no clean pixels, so it is skipped and the skip is logged: another marker drawn by itself within 32 px (two badge radii), or a cluster bubble within 16 + 23 px (the largest bubble, 44 px plus its outline). Dev builds report the bubbles in `data-cluster-points` (JSON `{ x, y, count }` per drawn cluster of two or more, from `queryAggregates`). A required or selected marker that is overlapped fails the check. ArcGIS cannot draw single markers above cluster bubbles: `orderBy` does not control the drawing order of clusters (SDK 5.1 limitation), so overlaps stay possible at country scale. The stand-in's imagery style (satellite and 3D) also carries a reference layer, a translucent magenta veil over the whole map, so a reference layer drawn above the markers fails every satellite pixel check without a key. When a pixel check fails it prints `data-pin-points`, `data-cluster-points` and, per failing pin, its point, the drawn centre found, the commonest colours in its band and its distance to every marker and cluster, and attaches the pin's pixels as an 8x PNG. `e2e/map.spec.ts` checks, over the stand-in basemap at xl and sm: the three modes (count 10, colours and glyphs in 2D and satellite); a click on a lone marker (card with name, code, place, focus, fits the screen with 44 px targets and no sideways scroll; the marker centred, ringed and in its colour; `?project=`; "Open project" reaches the project page); and at xl a list pick (row pressed, marker ringed, its neighbour in its own colour, Esc closes and focus returns to the row). Without the SDK (MSW, no key), a row opens the card over the "no key" panel at xl and sm. The real-key describe runs the same three functions.
- Accessibility: keyboard focus to the project list as an alternative to the map. Every map action is also possible from the list. Unit tests: `test/map-symbols.test.ts` (project tiles per state, hollow unknown, the site glyph inside its box, the ring), `test/portfolio-select.test.tsx` (marker click and row pick, card values and "—", URL, Esc and focus return, phone List tab, a name with HTML stays text, axe).
