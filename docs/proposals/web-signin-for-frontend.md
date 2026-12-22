# Web sign-in with Microsoft (S0-08): what the frontend must build

For: the frontend engineers who own `apps/web`. Written by the backend side on 2026-12-22. Nothing in `apps/web` was changed for this note.

Related: `docs/08-auth-and-access.md` (sections 1, 2, 5, 7), `docs/10-api-design.md` (errors), `docs/runbooks/entra-app-registration.md` (what Innovo IT sets up), `docs/runbooks/release.md` section 7 (L8), backlog S0-08.

**State:** the API side is finished and tested. The web app has no Microsoft sign-in yet: a production build signs nobody in, so every API call answers 401. No real tenant exists for us yet, so nothing below was run against Microsoft. Where a point depends on the MSAL version, it says so: check it against the version you install.

## 1. The contract with the API (fixed, tested)

The API accepts a request only with `Authorization: Bearer <access token>`, and the token must be:

| Check | Value |
|---|---|
| Issued by | The Innovo tenant, version 2 endpoint (`https://login.microsoftonline.com/<tenant>/v2.0`) |
| Issued to | The Nexus web registration (`azp` = `VITE_ENTRA_WEB_CLIENT_ID`) |
| Issued for | The Nexus API, with the scope `access_as_user` (`VITE_ENTRA_API_SCOPE`, the full text, for example `api://<api id>/access_as_user`) |
| Kind | An **access token**. The ID token is refused (401). |

What the API answers:

| Status | Meaning | What the web does |
|---|---|---|
| 401 | No token, or the token is expired, malformed or not for this API. Header `WWW-Authenticate: Bearer`. The body is the same for every cause (`detail` "Invalid or expired token."), so the web cannot and need not tell them apart. | Get a new token silently and repeat the request **once**. If that fails or answers 401 again, the session is over: section 5. |
| 403 | The token is fine, the person may not do this: no permission, the user is turned off in Nexus, or the token has a group problem. | Never retry, never sign in again. Show "No access". On `GET /v1/me` it means the person cannot use Nexus at all: section 6. |
| 404 | Also the answer for a project outside the person's scope. | As today. |
| 429 | Too many requests (600 per user per minute by default). `Retry-After` header. | As today. |
| 503 on any call with "Token keys are temporarily unavailable." | The API cannot reach Microsoft for the signing keys. | Treat as a server error. Do **not** sign the user out. |

Do not read the `detail` text of a 401 or 403 in code. It is for people.

There is no session on the server and no cookie. The API never sees a refresh token. `GET /v1/me` is the first call after sign-in: it returns `id`, `name`, `email`, `roles`, `permissions` and `projectScope`. The API creates the user row at that moment; there is no "register" call.

## 2. What exists in `apps/web` today

| Piece | Where | State |
|---|---|---|
| Token hook of the API client | `src/api/client.ts`: `setAccessTokenProvider(fn)`. The client calls `fn` before each request and sends the token only to the API origin, never to `/health/*` or another host. | Ready. Give it a function that returns a fresh access token. |
| `ApiError` with `status` | `src/api/client.ts` | Ready. It has no retry on 401 yet. |
| Session shape | `src/auth/useCurrentUser.ts`: `CurrentSession` (`user`, `signOut`, `permissions`, `userId`, `allProjects`, `projectScopeKey`, `signOuts`, `loading`) | Ready. The MSAL session must return the same shape. |
| Which session a build uses | Last lines of `useCurrentUser.ts`: `useDevSession` in the Vite dev server with `VITE_AUTH_MODE=dev`, else `useNoSession` | **`useNoSession` must be replaced by the MSAL session.** |
| A working example of the whole behaviour | `useDevSession` in the same file: reads `/v1/me`, clears the query cache on sign-in and sign-out, ends the session on a 401, counts sign-outs, reports `loading` | Copy its behaviour. It stays for local work. |
| Permission gating | `src/auth/access.ts`, `src/app/RequirePermission.tsx`, `MainNav` | Ready. They read only the session. |
| Build settings | `plugins/envGuards.ts` allows `VITE_ENTRA_TENANT_ID`, `VITE_ENTRA_API_SCOPE`, `VITE_ENTRA_WEB_CLIENT_ID`; `.github/workflows/build-web.yml` sets them | Ready. No code reads them yet. |
| Content Security Policy | `public/staticwebapp.config.json`: `connect-src` and `frame-src` allow `https://login.microsoftonline.com` | Ready for the redirect flow. The silent-renew page needs more: section 4. |
| 401 text | `src/api/errors.ts`, `byStatus`: "Sign-in is not available yet." with a `TODO(S0-08)` | To change. |
| Map key reset on sign-out | `src/components/map/arcgis/factory.ts` has `configureArcgis(apiKey)` only | Missing: S0-08 step 5 asks for the key to be cleared through the map adapter. |

Missing completely: the MSAL packages, the MSAL configuration, a sign-in screen for signed-out people, the redirect handling at start, the silent-renew page, the 401 retry, sign-out, and a "no access" screen.

## 3. MSAL configuration

Packages: `@azure/msal-browser` (and `@azure/msal-react` if you want its hooks; S0-08 step 1 names it). Add them to the pnpm catalog like the other dependencies.

```ts
// A sketch of the values, not finished code.
const msalConfig = {
  auth: {
    clientId: import.meta.env.VITE_ENTRA_WEB_CLIENT_ID,
    authority: `https://login.microsoftonline.com/${import.meta.env.VITE_ENTRA_TENANT_ID}`,
    redirectUri: `${window.location.origin}/`,
    postLogoutRedirectUri: `${window.location.origin}/`,
  },
  cache: { cacheLocation: 'sessionStorage' },
  system: { loggerOptions: { piiLoggingEnabled: false, logLevel: LogLevel.Warning } },
};
const apiRequest = { scopes: [import.meta.env.VITE_ENTRA_API_SCOPE] };
```

Rules:

- **Authority is the tenant, never `common` or `organizations`.** The API refuses tokens of any other tenant.
- **One scope for the API:** exactly `VITE_ENTRA_API_SCOPE`. MSAL adds `openid`, `profile` and `offline_access` itself. Do not ask for `User.Read` or any Graph scope: Nexus has no Graph permission, and a token for Graph is refused by the API.
- **Never mix scopes of two resources in one request.** One token is for one API.
- **MSAL logging:** `piiLoggingEnabled: false`, always, in every build. Do not send MSAL log lines to Application Insights or any other collector, and do not add a `loggerCallback` that forwards them: they can hold account names, ids and addresses with codes in them. At most, print warnings to the browser console in the Vite dev server.
- **`sessionStorage`, not `localStorage`** (`docs/08` section 5). A new tab signs in again without a prompt through the Microsoft session.
- **Redirect URIs are registered letter by letter** (`entra-app-registration.md` section 4): `<origin>/` for the interactive flow and `<origin>/auth-redirect.html` for silent renewal. The origin is the Static Web App address or `http://localhost:5173` (dev registration only).
- **Redirect flow, not popup,** as the default: popups are blocked on many phones and by some Innovo browsers. `docs/08` section 5 allows a popup on desktop if you want it later; then the popup's redirect URI is `/auth-redirect.html` too.
- Create the MSAL instance once, `await` its initialisation, then `await handleRedirectPromise()` **before** React renders anything that calls the API. Otherwise the first `/v1/me` goes out without a token.
- With no account after that: show the sign-in screen with one button "Sign in with Microsoft" that calls `loginRedirect(apiRequest)`. Do not redirect without a click on the first visit: a person who lands on Nexus by mistake should see what it is. (MSAL returns to the page the sign-in started from, so a deep link survives; check the option name for this in your MSAL version.)
- With more than one account in the cache, use the one of the Innovo tenant (`account.tenantId === VITE_ENTRA_TENANT_ID`) and call `setActiveAccount`.

## 4. The token for the API, and silent renewal

```ts
// Once, after sign-in:
setAccessTokenProvider(async () => {
  const result = await msal.acquireTokenSilent({ ...apiRequest, account });
  return result.accessToken; // never result.idToken
});
```

- Call `acquireTokenSilent` **for every request** (the client already asks the provider each time). MSAL answers from its cache and renews by itself a few minutes before the token ends. Do not keep the token in your own variable or state, and never put it in a URL, a log line, an error report or the query cache.
- An access token lives about one hour. MSAL renews it with the refresh token (a request to `login.microsoftonline.com`, already allowed by `connect-src`). The refresh token of a browser app lives 24 hours.
- After those 24 hours, or when the refresh token is gone, MSAL tries a **hidden frame**: the frame loads Microsoft and comes back to our `redirectUri`. For this, pass `redirectUri: \`${origin}/auth-redirect.html\`` in the silent request (and in `ssoSilent`), so the frame loads an empty page and not the whole app.
- When the silent call throws `InteractionRequiredAuthError` (the Microsoft session ended, the password changed, MFA is asked again, or the browser blocks third-party cookies so the hidden frame cannot work: Safari always, Chrome in some modes): call `acquireTokenRedirect(apiRequest)`. This is normal about once a day, not an error to show.

### The silent-renew page, `/auth-redirect.html`

- The file is `apps/web/public/auth-redirect.html`. Builder A adds it together with its header rule (`release.md` section 7, L8). If the name there differs from this note, the name in `apps/web/public/` wins: use it in `redirectUri` and tell Innovo IT, because the registered address must match.
- It must be an **empty page that does not load the app bundle**. With `@azure/msal-browser` 3 and 4 an empty HTML file is enough: the parent page reads the answer from the frame's address. Newer major versions changed how the frame hands the answer back (a small "redirect bridge" script on that page): read the migration guide of the version you install and put only what it asks for on the page. This point was not tested here.
- Headers this one page needs, and only this page (owner: builder A, `staticwebapp.config.json`):
  - `Content-Security-Policy` with `frame-ancestors 'self'` instead of `'none'`;
  - `X-Frame-Options: SAMEORIGIN` instead of `DENY` (both headers are checked by the browser);
  - `Cache-Control: no-store`.
- The general policy needs `'self'` in **`frame-src`** next to the sign-in origin. Today it is `frame-src https://login.microsoftonline.com` only. The hidden frame starts at Microsoft and is then redirected to our own page, and the browser checks that redirect against `frame-src` of the page that holds the frame. Without `'self'` the renewal in the frame is blocked even when the page itself may be framed.
- The page must never be reachable by the SPA fallback: it is a real file, so `navigationFallback` does not apply. Keep it out of the router.

## 5. When the API answers 401

Put this in one place (a middleware next to `authMiddleware` in `src/api/client.ts` is the natural spot):

1. On a 401, call `acquireTokenSilent({ ...apiRequest, account, forceRefresh: true })` and repeat the request **once** with the new token.
2. If the silent call needs interaction, start `acquireTokenRedirect`, within the loop guard below.
3. If the repeated request answers 401 again, stop: end the session as in section 7 without calling Microsoft's sign-out (the MSAL cache of the account is cleared, section 7), and show the sign-in screen. Never loop; the loop guard below is the backstop.
4. Several requests fail at the same moment when a token ends: make them share one renewal (one promise), not one each.
5. A request that is not safe to repeat by itself does not exist in Nexus today except the CSV export (`POST /v1/explorer/export`, a streamed download): repeat it only before the download has started.

### Loop guard (required)

A wrong setting (clock, scope, a registration change) can make every new token fail. Without a guard the page then goes to Microsoft and back for ever.

- **At most one automatic redirect per 10 minutes.** Before any redirect that the user did not ask for (`acquireTokenRedirect` after a failed silent call, or after the second 401), read a flag in `sessionStorage` (for example `nexus.auth.autoRedirectAt`, a time). If the last automatic redirect was less than 10 minutes ago, do **not** redirect: end the session and show the sign-in screen with "Sign-in did not work. Try again, or ask the Nexus administrator." Otherwise write the time and redirect. The flag holds a time only, never a token or an account.
- A click on "Sign in with Microsoft" is not automatic: it always redirects, and it does not reset the flag. Clear the flag only after a `GET /v1/me` that answered 200.
- **A background refetch never redirects.** The 60 second refresh of the map and the boxes (`refetchInterval`), a refetch on window focus and any request the user did not just start must not navigate the page away: somebody may be typing a data issue report. When such a request ends the session, show the sign-in screen (or a "Your session ended, sign in again" bar) and let the user click. Only a request that follows a user action, or the first load of the page, may redirect by itself, and then within the limit above.

A 401 never means "wrong permission". A 403 never gets better by signing in again.

Server clocks: the API allows 30 seconds of difference. A laptop whose clock is minutes off gets 401 on a token MSAL still believes is good; the forced refresh of step 1 covers it once, step 3 stops the loop.

## 6. The three ways a person can have no access

| Case | What happens | Screen |
|---|---|---|
| Not in any Nexus group | Microsoft refuses the sign-in itself. `handleRedirectPromise()` rejects with a server error whose text contains `AADSTS50105`. | "Your account has no access to Nexus. Ask the Nexus administrator." with a "Use another account" button (`loginRedirect` with `prompt: 'select_account'`). |
| Signed in, `GET /v1/me` answers 403 | The user is turned off in Nexus, or the token is not acceptable for a reason only IT can fix | The same message, the user's name if MSAL has it, and "Sign out". Show the `correlationId` of the problem body so support can find the log line. |
| Signed in, `/v1/me` answers 200 with `permissions: []` | The person's group is not mapped to a role yet | The same message. Do not show an empty app shell. |

Any other error from `handleRedirectPromise()` (the user pressed Cancel, a network failure): back to the sign-in screen with a short "Sign-in did not finish. Try again." Never show the raw MSAL error text, and never log the URL of the page at that moment: it can hold the authorisation code.

## 7. Sign-out

In this order:

1. `setAccessTokenProvider(() => Promise.resolve(undefined))`.
2. `queryClient.clear()`, not `invalidate`: the next person on this browser must never see the previous person's data (S0-08 step 5, security review S0-09 I3). `useDevSession` shows the pattern with the `epoch` state that makes mounted queries ask again.
3. Clear the ArcGIS key through the map adapter (a new small function next to `configureArcgis` in `components/map/arcgis/`, called through `components/map/`; rule 7 of `CLAUDE.md` keeps `@arcgis/*` imports inside that folder).
4. Nothing else is stored per person in the browser today: the data issue drafts (`src/features/data-issues/drafts.ts`) are in memory, belong to one `userId`, and are dropped on a deliberate sign-out through the `signOuts` counter of `CurrentSession`. So the MSAL session must raise `signOuts` exactly as `useDevSession` does. If you add per-person storage later, clear it here.
5. `logoutRedirect({ account, postLogoutRedirectUri: \`${origin}/\` })`. This clears the MSAL cache and ends the Microsoft session for that account, so the next visit asks for the account again.

A session that only ended (section 5, step 3, or the loop guard) does steps 1 to 4, then **removes this account's entries from the MSAL cache without going to Microsoft**, and shows the sign-in screen. It does not count as a sign-out in `signOuts`.

- Why the cache must go: otherwise the next page load finds the old account, tries the same tokens, gets the same 401 and ends the session again, and a shared computer keeps the previous person's refresh token in `sessionStorage` until the tab closes.
- How: MSAL has a call that clears the local cache for one account without a redirect (`clearCache({ account })` on the public client application in recent `@azure/msal-browser` versions; older ones offer `logoutRedirect` with `onRedirectNavigate: () => false`). Use the one your version has, and check after it that `getAllAccounts()` is empty. Do not delete `sessionStorage` keys by hand: the key names are MSAL's own and change between versions.
- The Microsoft session itself stays, so "Sign in with Microsoft" may pass without a password. That is intended for a session that merely ended; a person who wants to leave uses Sign out.

When another tab signs out, this tab's next token request fails with "interaction required". Handle it as in section 5, do not show stale data meanwhile: once the session is gone, clear the query cache.

## 8. Web PubSub (live push)

**Not built, and not part of S0-08.** ADR 0017 put live push off: phase 1 screens refetch from the API every 60 seconds (`src/api/queries/refresh.ts`), with the same bearer token as every other call. There is no `/v1/live/token` route and no Web PubSub connection today. Do not add `@azure/web-pubsub-client` now.

The design for later is fixed, so the sign-in code should not block it (`docs/08` section 4, `docs/proposals/live-push-plan.md`):

- The browser never asks Microsoft for a Web PubSub token. It calls `POST /v1/live/token` with the normal API access token; the API answers with a short-lived connection address that is bound to the same user (`app_user.id`) and carries no rights.
- Joining a project is another API call (`POST /v1/live/subscriptions`), checked like any read.
- On sign-out and on a session end the connection is closed with the rest (section 7).

So the only token the web app ever requests from Microsoft is the one for the Nexus API.

## 9. Local development and tests

- `pnpm dev:local` keeps working as today with `VITE_AUTH_MODE=dev` and the demo users. Keep `useDevSession` and the build guard: `plugins/checkDist.ts` fails a production build that contains the dev sign-in.
- The MSAL code must be the choice for every production build, with no runtime switch to turn it off. Keep the choice a build-time constant, as the last lines of `useCurrentUser.ts` do now.
- Unit tests: mock `@azure/msal-browser` (S0-08 notes that steps 1, 3 and 5 can be built this way before the tenant exists). Cases worth a test: start with no account; return from the redirect; a 401 that is repaired by one silent renewal; a second 401 that ends the session; `InteractionRequiredAuthError` leads to a redirect; sign-out clears the query cache; `/v1/me` 403 and empty permissions show the no-access screen; the ID token is never sent.
- To try real sign-in on a laptop the dev web registration needs `http://localhost:5173/` and `http://localhost:5173/auth-redirect.html`, and the local API runs with `AUTH_MODE=entra`, the real dev ids and `CORS_ALLOWED_ORIGINS=http://localhost:5173`.
- The release compares the values a web build was made for (tenant, scope, client id, sign-in origin) with the expected ones of the environment (`webInfo` in `infra/scripts/release-checks.mjs`), so a wrong repository variable stops the release. Ids are in small letters.

## 10. Checklist for the S0-08 pull request

- [ ] MSAL instance with the tenant authority, `sessionStorage`, redirect flow.
- [ ] `handleRedirectPromise()` finished before the first API call.
- [ ] Sign-in screen; the user's name from `GET /v1/me` after sign-in (never from the ID token alone).
- [ ] `setAccessTokenProvider` backed by `acquireTokenSilent`, access token only.
- [ ] `/auth-redirect.html` used for silent requests; the name agreed with builder A and with the registered redirect URIs.
- [ ] One 401 retry with a forced renewal, shared between parallel requests.
- [ ] Loop guard: at most one automatic redirect per 10 minutes (flag in `sessionStorage`); a background refetch shows the sign-in screen and never redirects.
- [ ] A session that ends clears the MSAL cache of the account.
- [ ] `piiLoggingEnabled: false`; no MSAL log lines in Application Insights.
- [ ] No-access screens for the three cases of section 6.
- [ ] Sign-out in the order of section 7.
- [ ] The 401 text in `src/api/errors.ts` no longer says sign-in is not available.
- [ ] No token, code or MSAL error text in logs, URLs or the query cache.
- [ ] Acceptance check of the backlog with Innovo IT on dev: an Innovo user signs in, a user outside the Nexus groups is refused (`entra-app-registration.md` section 7).
