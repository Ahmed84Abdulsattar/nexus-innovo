# Runbook: Microsoft Entra ID setup for Nexus sign-in (S0-04)

Who: an Innovo IT administrator who may create app registrations, create security groups and grant admin consent in the Innovo tenant (Application Administrator or Cloud Application Administrator, plus Groups Administrator). Time: about one hour per environment.

Related: `docs/08-auth-and-access.md` sections 1 and 2, ADR 0008, `docs/runbooks/release.md` section 2, `docs/proposals/web-signin-for-frontend.md`, open questions Q16, Q29, Q38, Q340, Q341.

**State (2026-12-22):** written before any Azure or Entra access existed. No step here has been run against the Innovo tenant. The menu names are those of the Entra admin centre (`https://entra.microsoft.com`) and may differ a little. The API side is built and tested with keys made in the tests, never with a real token: section 7 is the first real proof.

## What Nexus needs, in short

- **Two app registrations per environment**: the API (`nexus-api`) and the web app (`nexus-web`). Both single tenant.
- **No secret and no certificate.** The web app is a browser app (auth code with PKCE). The API only checks tokens. If a screen asks for a client secret, something is wrong: stop.
- **No Microsoft Graph permission.** Nexus never calls Graph (ADR 0008).
- **Security groups** decide who may sign in and what they may do. Nexus reads them from the token.
- **Entra ID P1 or P2** is needed, because groups are assigned to an application (Q16).

Rules for every step:

- Never paste a token into chat, a ticket, a PR or a log. To look inside a token, decode it on your own machine.
- The ids in this runbook (tenant id, client ids, group object ids) are identifiers, not secrets. They may be sent by email or ticket.

## 1. Decide the environments

Nexus has two deployed environments: **dev** and **prod**.

Recommended: **one pair of registrations per environment**, so four registrations:

| Environment | API registration | Web registration |
|---|---|---|
| dev | `nexus-api-dev` | `nexus-web-dev` |
| prod | `nexus-api` | `nexus-web` |

Why: with one shared pair, a token given to the dev web app would also be accepted by the prod API. Separate pairs keep dev and prod apart. The build and release settings already hold separate values for dev and prod. If Innovo IT wants one pair only, that works too: put the redirect addresses of both environments on the one web registration and use the same ids in both environments (Q341).

Do sections 2 to 6 once per environment.

You need from the Nexus team before you start: the web address of the environment (called `<web-origin>` below, for example `https://nexus.innovogroup.example`; no path and no slash at the end).

## 2. Security groups

1. Open **Groups**, then **New group**. Group type **Security**. Membership type **Assigned**.
2. Create at least these two:

   | Group | Who | Nexus role |
   |---|---|---|
   | `Nexus-Admins` | The few people who manage Nexus | `admin` |
   | `Nexus-Viewers` | Everyone else who may open Nexus | `viewer` |

   Nexus also has the roles `leadership`, `project_manager` and `site_user` (`docs/08` section 3). Create `Nexus-Leadership`, `Nexus-ProjectManagers` and `Nexus-SiteUsers` only when the Nexus team asks for them (Q17). Use separate groups for dev if dev should have other people.
3. Add the users as **direct members**. A group inside a group does not count: Entra does not use nested groups for application assignment.
4. Write down the **Object ID** of each group. The Nexus team needs it (section 6).

Keep the number of Nexus groups small. A token lists at most 200 groups; beyond that Entra sends a marker instead of the list, and Nexus refuses such a token. With only the Nexus groups assigned (section 3, step 8) a user is in a handful.

## 3. The API registration (`nexus-api`)

1. **App registrations**, **New registration**.
   - Name: `nexus-api` (or `nexus-api-dev`).
   - Supported account types: **Accounts in this organizational directory only** (single tenant).
   - Redirect URI: leave empty.
2. On **Overview**, write down the **Application (client) ID** and the **Directory (tenant) ID**.
3. **Expose an API**:
   1. **Application ID URI**, **Add**. Accept the default `api://<API client id>`. (A custom name such as `api://nexus-api` also works if the tenant allows it. Whatever is set here is the value the Nexus team needs.)
   2. **Add a scope**:
      - Scope name: `access_as_user` (exactly this text).
      - Who can consent: **Admins only**.
      - Admin consent display name: `Access Nexus as the signed-in user`.
      - Admin consent description: `Lets the Nexus web app call the Nexus API for the signed-in user.`
      - State: **Enabled**.
   3. Come back here after section 4 and use **Add a client application**: enter the client id of the web registration and tick the `access_as_user` scope. Users then see no consent question.
4. **Manifest**: set the access token version to **2**.
   - In the manifest shown as "Microsoft Graph App Manifest": `"api": { "requestedAccessTokenVersion": 2 }`.
   - In the older format the same setting is `"accessTokenAcceptedVersion": 2`.
   - Save. **This step is easy to miss, and without it nobody can sign in**: the default gives version 1 tokens, and the Nexus API refuses them (answer 401).
5. **Token configuration**, **Add groups claim**:
   - Tick **Groups assigned to the application** only. Do not tick "Security groups" or "All groups".
   - Under **Access**, choose **Group ID**.
   - Save.
6. **Token configuration**, **Add optional claim**, token type **Access**: tick `email`. (Optional. Without it Nexus shows the sign-in name instead of the email address. If the screen offers to turn on the Microsoft Graph `email` permission, say no.) Q38 asks whether `sid` can be added as well; tick `sid` if it is offered.
7. **Certificates & secrets**: leave empty. **Authentication**: no platform. **API permissions**: remove `User.Read` if it was added by default; the API needs no permission.
8. **Enterprise applications**, open `nexus-api` (the enterprise application with the same name is created with the registration):
   1. **Properties**: **Assignment required?** = **Yes**. **Visible to users?** = **No**. Save.
   2. **Users and groups**, **Add user/group**: add every Nexus group of section 2. Add groups, not single users.

Why the groups are assigned here: the token is issued for the API, and "groups assigned to the application" means the groups assigned to this enterprise application. A group that is not assigned here never appears in a token, and its members cannot sign in.

## 4. The web registration (`nexus-web`)

1. **App registrations**, **New registration**.
   - Name: `nexus-web` (or `nexus-web-dev`).
   - Supported account types: single tenant, as above.
   - Redirect URI: platform **Single-page application (SPA)**, value `<web-origin>/auth-redirect.html`.
2. On **Overview**, write down the **Application (client) ID**.
3. **Authentication**, under the **Single-page application** platform, the list of redirect URIs must be exactly:

   | Environment | Redirect URIs |
   |---|---|
   | prod | `<prod web-origin>/` and `<prod web-origin>/auth-redirect.html` |
   | dev | `<dev web-origin>/` and `<dev web-origin>/auth-redirect.html` |
   | dev, only if developers test real sign-in on their own machine | also `http://localhost:5173/` and `http://localhost:5173/auth-redirect.html` |

   - The address with `/` at the end is where a user lands after signing in and after signing out.
   - `/auth-redirect.html` is an empty page that the web app uses to renew the sign-in without leaving the page (`docs/runbooks/release.md` section 7, L8).
   - Entra compares these addresses letter by letter. `https`, the host, the path and the slash at the end must match.
   - Never put a `localhost` address on the prod registration.
   - The type must be **Single-page application**, not "Web". With "Web" the sign-in fails with an error about cross-origin token redemption.
4. Same page: under **Implicit grant and hybrid flows** leave **both boxes unticked**. **Allow public client flows**: **No**. Front-channel logout URL: empty.
5. **Certificates & secrets**: leave empty.
6. **API permissions**:
   1. **Add a permission**, **My APIs**, `nexus-api`, **Delegated permissions**, tick `access_as_user`.
   2. Remove Microsoft Graph `User.Read` if it is listed. Nexus does not call Graph. (`openid`, `profile` and `offline_access` need no entry here.)
   3. **Grant admin consent for Innovo**. The status column must show "Granted".
7. **Enterprise applications**, open `nexus-web`:
   1. **Properties**: **Assignment required?** = **Yes**. **Visible to users?** as Innovo prefers (Yes puts Nexus on the My Apps page). Save.
   2. **Users and groups**: add the same Nexus groups as in section 3.
8. Go back to section 3, step 3.3 and add this client id as a client application of the API.

## 5. What a person outside the groups sees

Entra itself refuses them, before Nexus is reached: "AADSTS50105: Your administrator has configured the application to block users unless they are specifically granted access". This is expected. To give somebody access, add them to a Nexus group.

Removing somebody from every Nexus group ends their access when their current token runs out (about one hour). To end it at once, a Nexus admin also turns the user off in Nexus (Admin, Users).

## 6. Values to send to the Nexus team

Send these seven items per environment. None is a secret.

| # | Value | Where it is in Entra |
|---|---|---|
| 1 | Tenant ID | Overview of either registration, "Directory (tenant) ID" |
| 2 | API client ID | `nexus-api`, Overview, "Application (client) ID" |
| 3 | API Application ID URI | `nexus-api`, Expose an API (for example `api://<API client id>`) |
| 4 | Web client ID | `nexus-web`, Overview, "Application (client) ID" |
| 5 | Object ID and name of each Nexus group | Groups, the group, Overview |
| 6 | The web redirect URIs as registered | `nexus-web`, Authentication |
| 7 | Entra licence (P1 or P2) confirmed, and whether Conditional Access or MFA applies to Nexus | Q16 |

Write ids in small letters.

### Where the Nexus team puts them (names only)

| Value | Setting | Where |
|---|---|---|
| 1 | `entraTenantId` (becomes `ENTRA_TENANT_ID` of the api) | Deployment parameters, `infra/` (`docs/runbooks/azure-environment.md`) |
| 2 | `entraApiClientId` (becomes `ENTRA_API_CLIENT_ID`) | Deployment parameters |
| 3 | `entraApiAudience` (becomes `ENTRA_API_AUDIENCE`) | Deployment parameters |
| 4 | `entraWebClientId` (becomes `ENTRA_WEB_CLIENT_ID`) | Deployment parameters |
| 1 | `DEV_ENTRA_TENANT_ID` / `PROD_ENTRA_TENANT_ID` (becomes `VITE_ENTRA_TENANT_ID` in the web build) | GitHub repository variables (`release.md` section 2, step 5) |
| 3 + `/access_as_user` | `DEV_ENTRA_API_SCOPE` / `PROD_ENTRA_API_SCOPE` (becomes `VITE_ENTRA_API_SCOPE`) | GitHub repository variables |
| 4 | `DEV_ENTRA_WEB_CLIENT_ID` / `PROD_ENTRA_WEB_CLIENT_ID` (becomes `VITE_ENTRA_WEB_CLIENT_ID`) | GitHub repository variables |
| 1, 3, 4 again | `EXPECTED_ENTRA_TENANT_ID`, `EXPECTED_ENTRA_API_SCOPE`, `EXPECTED_ENTRA_WEB_CLIENT_ID` | Variables of the GitHub environment (`release.md` section 2, step 4) |
| fixed | `SIGN_IN_ORIGIN` and `EXPECTED_SIGN_IN_ORIGIN` = `https://login.microsoftonline.com` | GitHub variables |
| the web origin | `CORS_ALLOWED_ORIGINS` of the api | Deployment parameters |
| 5 | Rows of `access.group_role` (group object id to Nexus role) | The Nexus database; see below |

Settings that must stay **unset** in dev and prod: `AUTH_MODE` (the default is Entra; the API refuses to start with `AUTH_MODE=dev`), `ENTRA_JWKS_URL` (the API works out the address from the tenant id) and, in the web build, `VITE_AUTH_MODE`. The API also refuses to start when one of the three ids is still the placeholder of local development.

### The first admin group (Nexus team, once per environment)

A new database knows no group, so nobody is an admin and the admin screen cannot be used to add the first mapping. The backend engineer adds one row by hand, with the database administrator login, after the migration and before the first sign-in:

```sql
INSERT INTO access.group_role (entra_group_id, role_code, group_name)
VALUES ('<object id of Nexus-Admins, small letters>', 'admin', 'Nexus-Admins')
ON CONFLICT DO NOTHING;
```

Every other mapping (`Nexus-Viewers` to `viewer`, and later groups) is then made by that admin in Nexus under Admin, Users, Group mappings, where each change is written to the audit log. The one row above is not audited, so note in the handover who ran it and when. Q340 asks whether this step should become part of the deployment.

## 7. Check the setup (IT and the Nexus team together)

Do this on dev first. It needs a deployed dev environment and the web sign-in of S0-08.

1. A member of `Nexus-Admins` signs in at `<web-origin>`. They see their name and the Admin menu.
2. A member of `Nexus-Viewers` signs in. They see the map and no Admin menu.
3. A person in no Nexus group tries. Entra shows the AADSTS50105 message of section 5.
4. Decode one access token **on your own machine** and compare. Do not paste it anywhere.

   | Claim | Must be |
   |---|---|
   | `ver` | `2.0` |
   | `iss` | `https://login.microsoftonline.com/<tenant id>/v2.0` |
   | `aud` | The API client ID (value 2), or the Application ID URI (value 3) |
   | `tid` | The tenant ID |
   | `azp` | The web client ID (value 4) |
   | `scp` | contains `access_as_user` |
   | `oid` | The user's object id |
   | `groups` | Only object ids of Nexus groups the user is in |
   | `hasgroups`, `_claim_names` | **Absent** |

5. Tell the Nexus team which of the two `aud` forms the token has. The API accepts both today and is then narrowed to that one (Q29).

### If sign-in fails

| What happens | Likely cause | Fix |
|---|---|---|
| Every API call answers 401, the user did sign in | Version 1 tokens (`iss` starts with `https://sts.windows.net/`) | Section 3, step 4 |
| 401, and `aud` is neither value 2 nor value 3 | The web app asks for another scope | `…_ENTRA_API_SCOPE` must be value 3 plus `/access_as_user` |
| 403 "Token was not issued to the Nexus web app." | `ENTRA_WEB_CLIENT_ID` of the api is not value 4, or the dev web app talks to the prod API | Correct the setting |
| 403 "Token carries a group overage marker instead of groups." | The groups claim is not "Groups assigned to the application", or far too many groups are assigned | Section 3, step 5. The API log has a line "Group overage in token of user …" |
| The user signs in and sees "No access" everywhere | Their group has no mapping in Nexus, or the group is not assigned to `nexus-api` | Admin, Users, Group mappings; section 3, step 8 |
| AADSTS50011, redirect URI mismatch | The address in the browser is not in the list of section 4, step 3 | Add it exactly |
| AADSTS65001, consent required | Admin consent was not granted | Section 4, step 6.3 |
| AADSTS9002326, cross-origin token redemption | The redirect URI was added as "Web" | Move it to "Single-page application" |
| 503 "Token keys are temporarily unavailable." | The API cannot reach `login.microsoftonline.com`, or the tenant id is wrong | Check the outbound rule and `ENTRA_TENANT_ID` |

## 8. Later changes

- **A new Nexus group:** create it (section 2), assign it to both enterprise applications (sections 3.8 and 4.7), send its object id; a Nexus admin maps it to a role.
- **A new web address** (own domain, new environment): add both redirect URIs (section 4, step 3) before the address goes live, and tell the Nexus team, who change `CORS_ALLOWED_ORIGINS`.
- **Nothing expires.** There is no secret or certificate to renew. Microsoft rolls the signing keys by itself; the API picks up new keys without a restart.
- **Leaving staff:** disabling the account in Entra ends new sign-ins at once and running sessions within about an hour.
