// `pnpm keys:check arcgis`: the ArcGIS browser key (`ARCGIS_API_KEY`, docs/runbooks/arcgis-key.md). ONE request:
// the style of the basemap the web app draws first (the 2D map, `BASEMAP_BY_MODE['2d']` in
// apps/web/src/components/map/arcgis/settings.ts), from the Basemap Styles service that the CSP of the web app
// already allows (`basemapstyles-api.arcgis.com`). The key goes as the `token` parameter, as the Maps SDK sends it,
// with the Referer of the web app (the key is referrer-restricted). A style read draws no tile.
import { CALL_CAPS, describeError, guardedFetch, readJson, readEnv } from './lib.mjs';

export const ARCGIS_SETTINGS_FILE = 'apps/web/src/components/map/arcgis/settings.ts';
export const BASEMAP_STYLES_HOST = 'basemapstyles-api.arcgis.com';
/** The local web app (the API's CORS default with APP_ENV=local): the referrer a developer key allows. */
export const LOCAL_WEB_ORIGIN = 'http://localhost:5173';
const KEY = 'ARCGIS_API_KEY';
/** Printable, no space, no quote: what can be sent as a URL parameter as it is. */
const KEY_FORMAT = /^[A-Za-z0-9._~+/=-]{20,4096}$/;

/** The basemap id of the 2D map in the settings file of the web app, or undefined when it cannot be read safely. */
export function basemapOf(settingsText) {
  const block = /BASEMAP_BY_MODE[^=]*=\s*\{([^}]*)\}/.exec(settingsText ?? '')?.[1];
  const id = block && /'2d'\s*:\s*'([a-z0-9-]{1,40}\/[a-z0-9-]{1,40})'/.exec(block)?.[1];
  return id || undefined;
}

/** The referrer the browser would send: the first web origin of CORS_ALLOWED_ORIGINS, else the local web app. */
function originOf(raw) {
  const first = raw?.split(',')[0]?.trim();
  try {
    if (first) {
      const url = new URL(first);
      if (url.protocol === 'https:' || url.protocol === 'http:') return { origin: url.origin, from: 'the first origin of CORS_ALLOWED_ORIGINS' };
    }
  } catch {
    // Not an origin: the local web app is used.
  }
  return { origin: LOCAL_WEB_ORIGIN, from: `the local web app (${LOCAL_WEB_ORIGIN})` };
}

export async function checkArcgis({ env, fetch, report, redactor, counter, explicit, readText }) {
  const view = readEnv(
    env,
    { names: [KEY, 'CORS_ALLOWED_ORIGINS'], secretNames: [KEY], valueNames: [KEY, 'CORS_ALLOWED_ORIGINS'] },
    redactor,
  );
  const key = view[KEY]?.trim();
  if (key === undefined) {
    const message = `not configured: ${KEY} is not set`;
    if (explicit) report.fail('arcgis.config', message);
    else report.skip('arcgis.config', message);
    return;
  }
  if (!KEY_FORMAT.test(key)) {
    report.fail('arcgis.config', `${KEY} does not look like a key (20 or more letters, digits and . _ ~ + / = -; no space or quote)`);
    report.skip('arcgis.basemap', 'needs a key in a valid format');
    return;
  }
  report.pass('arcgis.config', `${KEY} is set and has the format of a key`);

  let basemap;
  try {
    basemap = basemapOf(await readText(ARCGIS_SETTINGS_FILE));
  } catch {
    basemap = undefined;
  }
  if (!basemap) {
    report.skip('arcgis.basemap', `the 2D basemap of the web app was not found in ${ARCGIS_SETTINGS_FILE}: only the format was checked`);
    return;
  }
  const { origin, from } = originOf(view.CORS_ALLOWED_ORIGINS);
  const url = new URL(`https://${BASEMAP_STYLES_HOST}/arcgis/rest/services/styles/v2/styles/${basemap}`);
  url.searchParams.set('token', key);
  const send = guardedFetch({ fetch, counter, methods: ['GET'], hosts: [BASEMAP_STYLES_HOST], redactor });
  counter.step(CALL_CAPS.arcgis);
  let response;
  try {
    response = await send(url, {
      method: 'GET',
      headers: { accept: 'application/json', referer: `${origin}/` },
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    report.fail('arcgis.basemap', `no answer from ArcGIS: ${describeError(error)}`);
    return;
  }
  const body = await readJson(response);
  // ArcGIS often answers an error with HTTP 200 and an `error` object (498 invalid token, 499 token required,
  // 403 not allowed for this referrer or without the Basemaps privilege).
  const code = Number.isInteger(body?.error?.code) ? body.error.code : undefined;
  const status = code ?? (response.ok ? undefined : response.status);
  if (status !== undefined) {
    const why =
      status === 498
        ? 'the key is invalid or expired'
        : status === 499
          ? 'the key was not accepted as a token'
          : status === 401 || status === 403
            ? `not allowed: the key lacks the Basemaps privilege, or its referrers do not include ${from}`
            : 'unexpected answer';
    report.fail('arcgis.basemap', `ArcGIS refused the style ${basemap} (code ${status}): ${why}`);
    return;
  }
  const isStyle = typeof body?.version === 'number' && body?.sources && typeof body.sources === 'object' && Array.isArray(body?.layers);
  if (!isStyle) {
    report.fail('arcgis.basemap', `ArcGIS answered HTTP ${response.status} without a basemap style`);
    return;
  }
  report.pass(
    'arcgis.basemap',
    `the style ${basemap} (the 2D map of the web app) was served for this key, with the referrer of ${from}`,
  );
  report.info(`arcgis calls: ${counter.count} of at most ${CALL_CAPS.arcgis} (one style read; no tile)`);
}
