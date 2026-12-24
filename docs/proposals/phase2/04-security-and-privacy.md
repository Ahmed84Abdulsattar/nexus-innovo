# Phase 2 plan · 04 · Security and privacy

**Status:** proposal, 2026-12-22. Written by the security and privacy specialist of the planning team.
**Amended:** ADR 0026 (accepted 2026-12-24, "automation first") wins over this file: nobody uploads, draws, types or links project data in phase 2. The upload, scan and write-route parts (model files, drawings, the materials sheet) describe work that is not built; the worker is the only writer of synced data. See `docs/adr/0026-automation-first-no-manual-data-entry.md` and section 0 of `docs/sprints/P2.md`.
**Scope:** the new parts for the mid-January demo, built for production: 3D models and floor plans from Autodesk on the ArcGIS map, SkadAI vehicle trips, Hikvision CCTV, biometric manpower counts, long-lead materials.
**Not legal advice.** The legal parts below are a reading of public sources. Innovo's legal counsel must sign them off (open question A1).

Read with `docs/08-auth-and-access.md` (auth, audit, scope), `docs/06-database.md` section 9 (database roles) and `docs/runbooks/release.md` section 7 (open findings before the first deploy). Nothing here changes phase 1.

---

## 0. The short version

1. **CCTV is the one part that can hurt people and Innovo.** It shows identifiable people. It needs a network path from the site, a new gateway, a legal check and a security review **before any build**. Everything else can start once its must-haves below are met.
2. **Nexus stores no biometric data, no names of workers and no video.** Counts only for manpower. Streams pass through; nothing is recorded by Nexus.
3. **Avoid personal data in trips.** The email asks for daily, weekly and monthly vehicle movement. Counts answer that. Plates and driver names are personal data, so do not store them unless a real need is decided.
4. **Models and floor plans are confidential, not personal.** Keep them in private storage. Viewers see rendered tiles only. Only admins download an original, and that is audited.
5. **"Admin and viewer only" is fine for four of the five parts.** For CCTV it is the main accepted risk. The cheapest safe step costs no new permission key: the key `cctv.view` already exists in the database since migration 0001 and only admin holds it. Start CCTV admin-only and widen it by one small migration when Ahmed and legal agree (section 8).
6. **One conflict with the house rules:** hard rule 8 says "never delete synced rows". The PDPL says personal data may not be kept after its purpose ends. Any personal data we do store needs a real delete (partition drop), written down in an ADR (section 3.6).

---

## 1. The law, in brief

### 1.1 Which law applies

| Law | Applies to Nexus? | Why |
|---|---|---|
| **Federal Decree-Law No. 45 of 2021 on the Protection of Personal Data (PDPL)** | **Yes** | Innovo is a UAE company that processes data of people in the UAE. In force since 2 January 2022 [S1] [S4]. |
| **Dubai Law No. 12 of 2016 (security industry, SIRA)** and its bylaw | **Yes, for CCTV at Dubai sites** | It governs security systems in Dubai, free zones included. It superseded Law No. 24 of 2008 (Article 26) [S7] [S8]. Ghaf Woods is in Dubai. |
| **Federal Decree-Law No. 34 of 2021 (rumours and cybercrimes)** | **Yes, as a risk** | It punishes obtaining or publishing personal data without right (Article 6) and invading privacy with images (Article 44). Reported fines reach AED 500,000 [S9] [S10]. This is what a leaked CCTV screenshot touches. |
| **DIFC Data Protection Law No. 5 of 2020** | Only if relevant | It applies if the Innovo entity that runs Nexus is registered in the DIFC, or a site's operator is. The PDPL does not apply to free-zone companies that have their own data law [S3] [S4]. |
| **ADGM Data Protection Regulations 2021** | Only if relevant | Same test for ADGM (Al Maryah and Al Reem islands in Abu Dhabi). |
| Abu Dhabi and other emirates' CCTV rules | Later | Each emirate has its own security-camera regulator. Check before the first camera at a site outside Dubai. |

We assume Innovo is a mainland company and Ghaf Woods is a mainland Dubai site. Ahmed must confirm (A2).

### 1.2 Where the PDPL stands today

- The law is in force. Its Executive Regulations were due in 2022 and **had still not been issued** in the latest sources we found (June 2026) [S5] [S6].
- Companies get six months after the regulations are issued to comply [S6].
- The UAE Data Office never became fully operational. On 14 June 2026 the UAE announced a **Federal Authority for Artificial Intelligence and Data** that takes over its role. The market expects it to finish the regulations and start enforcing [S5].
- So enforcement is light today and may change quickly. **We build to the law as written.** It is cheap now and expensive later.

### 1.3 What the PDPL says (the parts that matter here)

Article numbers are from published copies and law-firm summaries of the law [S2] [S3] [S4] [S11]. The official portal refused an automated read, so counsel should check them against the gazette text [S1].

| Topic | What the law says | Source |
|---|---|---|
| Personal data (Art. 1) | Any data about a person who is identified or can be identified, directly or indirectly. Names, ID numbers and location data are examples. | [S2] |
| Sensitive personal data (Art. 1) | Includes **biometric data**, health data, criminal records, and data that shows race, religion or beliefs. | [S2] |
| Biometric data (Art. 1) | Personal data that comes from a technical process and identifies a person uniquely by body or behaviour: **fingerprints, facial images used for recognition**. | [S2] |
| Consent (Art. 4) | Processing needs consent unless a listed case applies. | [S2] [S11] |
| Cases without consent (Art. 4) | Among them: a contract with the person; a legal duty of the controller; **the employer's duties and rights under employment and social security law, as far as those laws allow**; public interest; legal claims. | [S3] [S11] |
| No "legitimate interests" | Unlike the GDPR, there is no general "legitimate interests" case. | [S3] [S4] |
| Principles (Art. 5) | Fair, transparent and lawful. One clear purpose. **Only the data the purpose needs.** Accurate. Secure. **Not kept after the purpose ends**, unless made anonymous. | [S2] [S11] |
| Controller duties (Art. 7) | Security measures. Protection by design and by default. **A record of processing** that names, among other things, **who is authorised to access the data**. Careful choice of processors. | [S2] [S3] |
| Processor duties (Art. 8) | Act only on the controller's instructions. Secure the data. Erase or return it at the end. | [S2] |
| Breach (Art. 9) | Report a breach to the regulator **as soon as the controller knows of it**, and tell the people affected. | [S2] [S3] |
| Data protection officer (Art. 10) | Needed for high-risk processing: new technology, large volumes of sensitive data, systematic profiling. | [S2] [S4] |
| Security (Art. 20) | Measures that fit the risk: encryption, pseudonymisation, recovery, regular testing. | [S2] |
| Impact assessment (Art. 21) | Needed **before** high-risk processing. It states the purpose, the need, the risks and the measures. | [S2] [S4] |
| Transfers abroad (Art. 22, 23) | Allowed to countries with adequate protection, or with a contract, explicit consent or another listed case. | [S2] [S3] [S4] |

### 1.4 What this asks of an employer like Innovo

1. **Have a lawful case for each kind of personal data.** For Innovo's own staff, the employment case (Art. 4) may cover attendance. **Subcontractor workers are not Innovo's employees**, so that case is weaker for them. This is the main reason Nexus should hold counts only.
2. **Collect the least.** If a count answers the question, do not take the names.
3. **Tell people.** Signs at the site for CCTV. A notice to workers about the biometric system. These are site duties, not Nexus features, but Nexus must not show what the notices do not cover.
4. **Keep a record of processing**, including who may access the data. "Every Nexus user" is a weak answer for CCTV.
5. **Assess the impact before high-risk processing.** Remote viewing of site CCTV by head office is new for Innovo. Do a short impact assessment before go-live (A1).
6. **Be able to delete** when the purpose ends, and to answer a person's request for access or erasure.
7. **Be ready to report a breach at once.** That needs an owner and a runbook page (A6).
8. **Keep personal data in the UAE** where we can. It avoids the transfer rules altogether. Nexus already keeps its data in Azure UAE North (`docs/08` section 6).

---

## 2. Classification of each new data type

Classes: **Sensitive** (PDPL sensitive personal data), **Personal**, **Confidential** (business or site security, no people), **Plain**.

| Data | Class | Why | Does Nexus hold it? |
|---|---|---|---|
| CCTV live video | **Personal** | People can be recognised. It becomes **Sensitive** (biometric) the moment face recognition or similar is run on it. | Passes through. Never stored. |
| CCTV recorded video (on the NVR) | **Personal** | Same. Also evidence in an incident. | Stays on the NVR. Never copied. |
| Camera list: name, position on the map, NVR channel | **Confidential** | It shows where the site is watched and where it is not. | Yes |
| NVR address and credentials | **Secret** | Full access to the cameras. | Key Vault only |
| Fingerprint or face templates, worker photos | **Sensitive** (biometric) | Named in the PDPL definition. | **Never.** Not read, not cached, not logged. |
| Worker names, ID numbers, per-person punch times | **Personal** | Identifies a person and their movements. | **Never** stored. See 3.4 for what the connector may touch. |
| Daily manpower counts per company and trade | **Plain** (aggregate) | No person can be identified, except in very small groups (3.4). | Yes |
| Vehicle plate | **Personal** | A plate can be linked to an owner or a regular driver. | Not by default (3.3) |
| Driver name or ID | **Personal** | Identifies a person. | **No** |
| Trip record without plate or driver (vehicle class, gate, time) | **Plain / Confidential** | No person in it. | Yes |
| Trip counts per day, week, month | **Plain** | Aggregate. | Yes |
| 3D model (RVT, IFC, NWD, derived tiles) | **Confidential** | Full design of the building: structure, services, security rooms. Often the client's property. May carry author names in its metadata (minor personal data). | Yes |
| Floor plans, site layout, zoning | **Confidential** | Same, lighter. | Yes |
| Long-lead materials: package, supplier, order and required dates, status | **Confidential** (commercial) | Supplier and schedule information. Not personal if we keep people out of it. | Yes |
| Supplier contact person, prices | Personal / Confidential | Not needed for tracking. | **No** |
| New audit rows (who watched which camera, who downloaded which model) | **Personal** (Innovo staff) | Already the case for `audit.log`. Employment case applies. | Yes, 730 days as today |

**No AI on video in this phase.** No face recognition, no people counting, no helmet detection from Nexus. That would turn CCTV into sensitive data, trigger the impact assessment and DPO rules, and is a different decision (see `docs/13`, phase 4).

---

## 3. Rules per data type

"Viewer" below means every signed-in role that is not admin. Section 8 explains the choice.

### 3.1 3D models and floor plans

| Rule | Detail |
|---|---|
| May store | The original file as received. Derived tiles and images. Model metadata (name, version, discipline, levels). The link from model elements to `building`, `level`, `zone`. |
| Must not store | Nothing personal is needed. Strip author and "last saved by" fields from what the browser receives. |
| Retention | Keep every version while the project is live (rule 8: retire, do not delete). Review at project hand-over: the client contract may require return or deletion (A4). |
| Viewer may | See the model and plans in the map. **Rendered tiles and images only.** |
| Viewer may not | Download the original file. Get a link that works outside the session. |
| Admin may | Upload or register a model, publish or retire a version, download the original. |
| Audit entry | Upload, publish, retire, **download of an original**, and each issue of an access link if signed links are used (4.2). Not each tile. |

### 3.2 CCTV

| Rule | Detail |
|---|---|
| May store | The camera list (name, project, position, level or zone, NVR and channel reference, enabled flag). Stream session records in the audit log. |
| Must not store | Video, audio, snapshots, thumbnails, clips. No "last frame" cache. No recording copy in Nexus unless decided later with its own review. |
| Retention | None in Nexus. The NVR's own retention applies; that is a site and SIRA matter. Practitioner sources quote a 31-day minimum in Dubai, which we could not confirm from an official text [S8]. |
| Who may see | Decision D1 (section 8). Recommended start: holders of `cctv.view`, which today means admin only. |
| Never in Nexus | Camera control (PTZ, presets), NVR settings, export or download buttons, audio. Device control is out of scope for Nexus. |
| Audit entry | **Every stream start**, live or recorded: user, camera, live or playback, the playback time range, client IP. One row per session, written before the token is returned. A failed audit write means no token. |
| On screen | A notice the first time: "Site CCTV. Authorised use only. Viewing is logged. Do not record or share." A light overlay with the viewer's name and the time on the video. It deters screenshots; it does not prevent them. |

### 3.3 Vehicle trips (SkadAI)

| Rule | Detail |
|---|---|
| May store | Counts per day by vehicle class, gate and direction. If trip rows are needed: time in, time out, gate, vehicle class, company. |
| Must not store | Driver name, driver ID, driver photo, plate images. |
| Plates | **Default: do not store.** If a screen truly needs "this vehicle" (D3), store the plate for 90 days only, show it masked to viewers (last 3 characters), in full to admins, and never put it in an export for viewers. |
| Retention | Counts: kept like daily rollups. Trip rows without personal data: 13 months. Any row with a plate: 90 days, then deleted by partition drop. |
| Viewer may | See counts and charts. See trip rows without plate. |
| Audit entry | CSV export (as today for the explorer). Admin view of full plates, if plates exist. |

### 3.4 Manpower (biometric system)

| Rule | Detail |
|---|---|
| May store | One number per day, project, company and trade. Optional: direct or subcontractor, shift. |
| Must not store, log or cache | Templates, photos, names, worker or ID numbers, nationality, per-person punch times, device user lists. Not in the database, not in `sync_run.details`, not in logs, not in App Insights, not in fixtures. |
| Best source | A **summary report or endpoint** of the biometric system, read with an account that can read only that report. Then Nexus never touches a name. |
| If only per-person rows exist | The connector counts them in memory and drops them in the same call. This is still "processing" under the PDPL, so it needs counsel's yes first (A1). Better: ask the vendor or the site for a summary export (A5). |
| Small groups | A count of 1 or 2 for one trade in one company can point at a person. It reveals presence only, which is low risk. Accept it for viewers; do not add per-person detail to "fix" it. |
| Retention | Counts are not personal. Keep like daily rollups. |
| Viewer may | See all counts. |
| Audit entry | None for viewing. CSV export, if built. |

### 3.5 Long-lead materials

| Rule | Detail |
|---|---|
| May store | Package, description, supplier company, order reference, order date, required-on-site date, status, last update. |
| Must not store | Prices and contract values. Names, phones or emails of supplier staff. Free-text fields copied blindly from a source. |
| Retention | Life of the project. |
| Viewer may | See the list and status. |
| Source | Not decided. If data is **typed or uploaded into Nexus**, this is the first write feature: admin only, strict input validation, every change audited in the same transaction as the change (as `admin-access` does today). A CSV or Excel upload is untrusted input: size limit, type check, parse in the worker, escape cells that start with `=`, `+`, `-`, `@` on any later export. |
| Audit entry | Every create, change and retire. Export. |

### 3.6 Rules for all new data

1. **Deletion and rule 8.** Rule 8 ("never delete synced rows") protects catalogue rows. It was not written for personal data. Any table that holds personal data (only plates, if D3 says yes) is partitioned by time and dropped on schedule, like `telemetry.packet`. Write this as an ADR before the table exists. Note that backups keep deleted data for up to 35 days (`docs/06` section 9).
2. **Fixtures are synthetic.** Phase 1 records real DATOMS responses. Do **not** record real responses from SkadAI, the biometric system or Hikvision into `fixtures/`. Hand-write them, or scrub names, plates and ids before commit. Git history is forever.
3. **Dev and local hold no real personal data.** No real plates, no real video, no real attendance outside prod.
4. **Logs.** Connectors never log response bodies. Extend the audit redaction list (`common/audit/sanitize.ts`) to cover stream tokens and signed links if their names differ from today's patterns.
5. **Agents and prompts.** Never paste plates, names, video links or vendor responses into a prompt.
6. **Database roles.** Each new table gets exact grants in `db/roles.sql`: the worker writes source data and cannot read `audit`; the API reads, and writes only admin-held tables. No default grants.
7. **Source labels stay as reported** (hard rule 1), and every row keeps `source_system` and `external_id`.

---

## 4. 3D models and floor plans: storage and delivery

### 4.1 Storage

- **Private Azure Blob Storage.** The account in `infra/modules/storage.bicep` is already right: no public blobs, no shared keys, Entra only, TLS 1.2, public network access off. Keep all of that.
- Separate containers: `models-original` (as received) and `models-derived` (tiles, images). Paths start with the project id and the model version, so access can be cut to one model.
- Only the worker writes. The API reads. Managed identities with the narrow built-in roles (Blob Data Contributor on the worker for these containers, Blob Data Reader on the API). No account keys anywhere.
- Encryption at rest is on by default. Versioning or soft delete stays on (7 days today). Storage logs go to Log Analytics.
- **Uploaded and fetched files are untrusted.** RVT, IFC, NWD and PDF parsers have a long history of bugs. Convert in an isolated step with size and time limits, never in the API process. Scan uploads for malware (a managed scanner on the storage account is the simple way; need named in section 6). Never serve an original PDF or SVG inline: turn plans into images or tiles on the server.

### 4.2 How the browser gets the files

Two safe patterns. Both keep the rule "the browser never holds a long-lived link".

| | **A. Through the API** (recommended to start) | **B. Signed links (SAS)** |
|---|---|---|
| How | The browser asks the Nexus API for each tile. The API checks the token, the permission and the project scope, then streams the blob over the private endpoint. | The API checks permission and scope, then returns a short-lived signed link to one model version's folder. The browser reads tiles from storage directly. |
| Storage exposure | None. Public network access stays off. | The account must accept requests from the internet. It still refuses anything without a valid signature. This is a network change for Ahmed (A7). |
| Leak window | None. Every request is checked. Access ends at once when it is removed. | The life of the link. Anyone who copies it can read that model until it expires. |
| Load | On the API. A scene makes many small requests. Needs its own rate-limit bucket (the default 600 per user per minute is too low for tiles) and a load test. | On storage. The API only issues links. |
| Audit | Natural: the API sees each open. | One row per link issued. |

If B is chosen, these are fixed rules:

- **User delegation SAS only** (signed with the API's Entra identity, not an account key). Microsoft recommends it over the other kinds [S12]. Our account already forbids shared keys.
- Read only. HTTPS only. Scope: one model version's path prefix, never the container.
- Expiry **15 minutes or less**. The page asks for a new link before it ends. Microsoft's guidance is the smallest useful value [S12].
- Never write the link to logs, the audit `details`, the URL bar or `localStorage`. The web app already sends `Referrer-Policy: no-referrer`.
- Emergency stop: revoke the user delegation keys of the account. Put this in the runbook.
- A dedicated storage account for models, so opening it does not open future media or archives.

Originals are **always** pattern A, admin only, audited, sent with `Content-Disposition: attachment`.

### 4.3 ArcGIS and Autodesk

- **No public ArcGIS layers.** If a model is published as an ArcGIS Online item, its sharing level must be Owner or a named group. "Everyone" makes it readable without sign-in and adds it to the ArcGIS Online search index [S13]. Ask the ArcGIS admin to block public sharing for the organisation and to give the publishing account no right to share publicly (A8).
- **The ArcGIS API key in the browser must not open private model items.** That key ships to every user and is protected only by a referrer check (`docs/runbooks/arcgis-key.md`). If the model lives in ArcGIS Online, the API must hand the browser a short-lived token for that item only. If the model lives in our Blob Storage, the question does not arise. That is the simpler security story.
- **Where the data sits.** ArcGIS Online and Autodesk's cloud are outside UAE North. Models are not personal data, so the PDPL transfer rules do not bite. But `docs/08` says "data is held only in Azure UAE North", and the client contract for a project may restrict where its design may be hosted. Ahmed to check (A4).
- **Autodesk tokens stay on the server.** The worker uses a 2-legged token to read from Autodesk. No Autodesk token is sent to the browser. If an Autodesk viewer is ever used in the browser, its token must carry `viewables:read` only, as Autodesk itself advises [S14].
- **CSP.** Add only the exact new hosts to the web app's policy. Finding L7 in `release.md` section 7 (the wide `*.arcgis.com`) is still open and gets worse with every new host.

### 4.4 Watermarking

- **3D tiles:** no. It is costly and easy to strip. Rely on access control and audit.
- **Floor plan images for viewers:** no visible stamp by default. Optional and cheap if wanted: a small "Innovo confidential" footer drawn by the server when the image is made.
- **Original downloads (admin):** no stamp. The audit row is the control. A per-user stamp on PDFs can be added later if a leak ever happens.

---

## 5. CCTV: the safe pattern

### 5.1 The pattern

```text
browser ──HTTPS──▶ Nexus API ──▶ checks permission + project scope + camera enabled
                       │          writes the audit row
                       ▼
                 signed stream ticket (60 s to start, one camera, one user)
browser ──HTTPS / WebRTC──▶ media gateway ──private tunnel──▶ site NVR (RTSP)
```

Rules:

1. **No camera or NVR credential ever reaches the browser.** Not in a URL, not in a config call, not in an error message. The browser never learns the NVR's address.
2. **The browser never talks to the NVR.** No Hikvision web plug-in, no Hik-Connect, no cloud P2P, no RTSP link.
3. **A media gateway inside our network** pulls the stream from the NVR with a read-only NVR account and re-serves it to browsers in a web format (HLS or WebRTC). It is the only thing that holds NVR credentials at run time.
4. **Short-lived signed tickets.** The API signs a ticket: user id, camera id, live or playback with the time range, expiry. It is valid for **60 seconds to start a session**. A session lasts at most **15 minutes**; then the page asks again, and the permission is checked again. The API signs with a private key in Key Vault. The gateway holds only the public key, so a broken gateway cannot mint tickets.
5. **The gateway checks every request**, segments included. Responses are `no-store`. No CDN in front. No listing of streams.
6. **One pull per camera.** The gateway shares one NVR stream among all viewers of that camera and caps viewers per camera and per user. This protects the NVR and the site uplink, and keeps the spirit of hard rule 4: more users must not mean more load on the source.
7. **Sub-stream by default** (low resolution). Enough to see the site; less detail of faces; far less bandwidth.
8. **Playback** is the same path with a time range. Cap the window (for example 1 hour per request). No download. Every request is audited.
9. **Nothing is recorded in Nexus.** No disk buffer beyond the few seconds a web stream needs, held in memory.
10. **Kill switch.** A feature flag turns CCTV off for all, and an `enabled` flag per camera turns one off. Cameras that look at welfare areas, prayer rooms, changing rooms, accommodation or beyond the site fence are **never enabled**.

### 5.2 The network path from the site to Azure

- **Outbound from the site only, or a site-to-site VPN.** Either the site router builds an IPsec tunnel to the Nexus VNet, or a small agent on the site dials out to the gateway. Both avoid an open port at the site.
- **Never:** port forwarding to the NVR, UPnP, a public IP on the NVR, vendor cloud relay.
- The NVR sits on its own camera VLAN. The tunnel reaches only the NVR's stream port, and only from the gateway's address. Network security group rules on our side say the same.
- The site uplink carries the video. Its capacity and cost are a site matter (A9).
- All of this is hosting work. Per Ahmed's rule it is decided when he opens that stage. **CCTV cannot go live before it.**

### 5.3 The devices

- Hikvision devices have a record of serious flaws. CVE-2021-36260 allowed full takeover without a password, affected more than 70 camera and NVR models, was used by botnets, and is in the US CISA catalogue of exploited flaws [S15] [S16]. So: **firmware current, never internet-facing, default accounts removed.**
- A dedicated NVR account for Nexus per site: live view and playback only, on the listed channels only. No configuration, no PTZ, no user management, no export. Unique strong password, held in Key Vault.
- Use digest authentication and the NVR's encrypted options where the model supports them. Inside the tunnel, plain RTSP is acceptable.

### 5.4 Needs a security review before any build

| # | Item | Who |
|---|---|---|
| 1 | Legal yes for remote viewing by head office: lawful case, site signs, worker notice, impact assessment, SIRA position on remote access | Ahmed + counsel (A1, A3) |
| 2 | An ADR for the media gateway. It is a new deployable; the architecture is fixed until an ADR says otherwise (CLAUDE.md) | orchestrator, then Ahmed |
| 3 | The network path (5.2) and who operates the site end | Ahmed (A9) |
| 4 | The gateway software choice: maintained, pinned version, image scanned, no admin API exposed | security-reviewer |
| 5 | The ticket design: signing key, claims, expiry, replay, binding to user and camera | security-reviewer |
| 6 | The NVR account rights, proven on a real NVR | Ahmed + site |
| 7 | The camera allow-list for Ghaf Woods, checked against sensitive areas | Ahmed + site security |
| 8 | Who may view (D1) | orchestrator, Ahmed for the legal part |

**For the January demo:** if items 1 to 3 are not done, CCTV is not shown live. Do not fall back to an exposed NVR, a vendor cloud link or a shared NVR password for the demo. A feature flag keeps the box hidden (ADR 0014 style). A fake or recorded feed shown as live would break hard rule 1.

---

## 6. Keys and secrets per vendor

Needs only. Hosting, tiers and cost are Ahmed's and come later.

**For every vendor:**

- The secret lives in **Key Vault**, one secret per vendor per environment. Read through the managed identity. Never in the repo, in Bicep parameters, in logs or in a prompt (hard rule 10).
- **Only the process that calls the vendor can read its secret.** Today that is the worker. The API identity gets no vendor secret.
- **Read-only account at the vendor**, made for Nexus, not a person's login. Named so the vendor's own logs show "Nexus".
- **Rotation every 90 days** (`docs/08` section 6), and at once after any suspicion or when a person with access leaves. Ask each vendor for two valid secrets at a time, so rotation has no downtime.
- **IP allow-list at the vendor** where offered. Nexus leaves Azure through one fixed NAT address (Q104), so there is one address to give.
- **A call budget per connector**, like the DATOMS budget tracker: honour 429 and `Retry-After`, back off, never retry in a tight loop. User count never changes call volume.
- **Dev uses a different account** from prod, or fixtures.
- The secret scan finding L5 in `release.md` section 7 gets a rule for each new token format.

| Vendor | Secret | Held by | Least privilege asked of the vendor | Notes |
|---|---|---|---|---|
| **Autodesk (APS / ACC)** | App client id and secret (2-legged), or a service account | Worker | Read only (`data:read`); access to the Innovo hub and the named projects only; no write, no account admin | Token never sent to the browser. David and Marwan "getting the model into the platform" should mean adding the Nexus app to the project, not sharing a personal login. |
| **Esri ArcGIS** | Existing browser API key (referrer-restricted). New, if models are hosted in ArcGIS: a publishing credential | Browser key: web config. Publishing credential: worker | Publisher on one group; no public sharing; no admin | The browser key must not have access to private model items (4.3). |
| **SkadAI** | API key or token | Worker | Read only; the Ghaf Woods site only; if they can, an endpoint or view **without** plates and drivers | Ask for their rate limits and whether they can allow-list our address. |
| **Hikvision NVR** | NVR username and password, per site | **Gateway only** | Live view and playback on listed channels; nothing else | Not a cloud account. Reached only through the tunnel. |
| **Biometric system** | Report account or API key | Worker | Read only; the **summary report only**, no person records, no templates, no device admin | If the vendor cannot limit it this way, see 3.4 and A5. |
| **Stream ticket signing key** (ours) | Asymmetric key | Key Vault; the API may sign, the gateway gets the public key | The API identity has "sign" only, not "export" | Rotate yearly, or at once after a gateway or API compromise. |
| **Blob Storage** | None | — | Managed identities only; shared keys stay off | User delegation keys if 4.2 B. |
| **Materials source** | Not known yet | Worker | Read only | Depends on the source (3.5). |

---

## 7. Threat model in brief

### 7.1 Data flow and trust boundaries

```mermaid
flowchart LR
  subgraph TB1["Boundary 1 · User device (untrusted)"]
    BR[Browser<br/>Nexus web app]
  end

  subgraph TB2["Boundary 2 · Nexus in Azure UAE North (trusted, private network)"]
    API[Nexus API<br/>auth, scope, audit, tickets]
    WK[Nexus worker<br/>connectors]
    GW[Media gateway<br/>new, needs ADR]
    DB[(PostgreSQL<br/>counts, catalogues, audit)]
    BLOB[(Blob Storage<br/>models, plans · private)]
    KV[Key Vault<br/>vendor secrets, signing key]
  end

  subgraph TB3["Boundary 3 · Vendor clouds (outside our control)"]
    APS[Autodesk APS / ACC]
    ESRI[Esri ArcGIS]
    SKAD[SkadAI]
    BIO[Biometric system<br/>holds templates and names]
  end

  subgraph TB4["Boundary 4 · Construction site network (semi-trusted)"]
    NVR[Hikvision NVR<br/>and cameras]
  end

  ENTRA[Microsoft Entra ID]

  BR -->|sign-in| ENTRA
  BR -->|"1 · REST + Entra JWT"| API
  BR -->|"2 · model tiles, per request check<br/>(or short signed link)"| API
  BR -->|"3 · video, signed ticket 60 s"| GW
  BR -->|basemaps, API key by referrer| ESRI

  API --> DB
  API -->|read, private endpoint| BLOB
  API -->|sign ticket| KV
  WK --> DB
  WK -->|write| BLOB
  WK -->|read secrets| KV
  GW -->|NVR credentials| KV

  WK -->|"4 · read models, 2-legged token"| APS
  WK -->|"5 · trips, counts preferred"| SKAD
  WK -->|"6 · daily counts only"| BIO
  GW ==>|"7 · RTSP inside tunnel / VPN"| NVR
```

What crosses each boundary:

- **1 → 2:** only requests with a valid Entra token. Tickets and links are issued here and nowhere else.
- **2 → 3:** only the worker, outbound, from one fixed address, with read-only accounts.
- **2 → 4:** only the gateway, inside the tunnel, to the NVR's stream port.
- **3 or 4 → 2:** nothing calls in. No webhooks in this phase. Vendor responses are untrusted input.
- **Never:** browser → NVR, browser → SkadAI, browser → biometric system, browser → Autodesk with our token.

### 7.2 STRIDE per new component

S spoofing · T tampering · R repudiation · I information disclosure · D denial of service · E elevation of privilege.

**A. Model and floor plan pipeline (Autodesk → worker → Blob → browser):**

| | Threat | Control |
|---|---|---|
| S | A stolen Autodesk app secret reads Innovo's models | Key Vault, worker only, read-only scope, limited to named projects, rotation |
| T | A hostile or broken model file attacks the converter | Isolated conversion, size and time limits, malware scan, pinned converter version |
| T | Someone replaces a published model | Only the worker writes; versions are immutable paths; publish is an audited admin action |
| R | "I never downloaded it" | Audit row on every original download and link issue, written before the bytes are sent |
| I | A signed link is copied or leaks in a log | Pattern A (no links), or 15-minute read-only prefix links, redaction, no-referrer |
| I | A public ArcGIS item | No public sharing; organisation setting; a check in the publish step |
| I | Author names in metadata | Strip from what the browser gets |
| D | Tile requests exhaust the API | Separate rate bucket, caching headers for private caches only, load test |
| E | A viewer reaches originals or another project's model | `@RequirePermission` on every route, `ProjectScopeGuard`, 404 out of scope, a route-matrix test |

**B. CCTV (API ticket → gateway → NVR):**

| | Threat | Control |
|---|---|---|
| S | A forged or replayed ticket | Asymmetric signature, 60 s expiry, bound to user and camera, one use to start a session |
| S | Something pretends to be the NVR | Fixed address inside the tunnel, credentials per NVR |
| T | Camera control or NVR change through Nexus | NVR account has no such rights; the gateway exposes no control path |
| R | "I never watched that camera" | Audit row per session, before the ticket is returned |
| I | NVR credentials reach the browser or a log | Gateway only; never in responses or errors; redaction |
| I | A viewer records the screen | Cannot be prevented. Notice, name overlay, audit, and a small audience (D1) |
| I | A camera shows a private area | Allow-list per camera, checked by site security; default off |
| I | The NVR is reachable from the internet | No port forward, tunnel only, firmware current |
| D | Many viewers overload the NVR or the uplink | One pull per camera, viewer caps, sub-stream, session limit |
| D | A flood on the gateway | Ticket check first, rate limit, no anonymous path |
| E | A gateway takeover reaches the database or other sites | Own identity, no database access, reads only NVR secrets, network rules to NVR ports only |
| E | A compromised NVR attacks Nexus through the tunnel | Tunnel is one-way in practice: rules allow gateway → NVR only; treat the stream as untrusted input |

**C. SkadAI trips connector:**

| | Threat | Control |
|---|---|---|
| S | A stolen API key | Key Vault, IP allow-list, rotation |
| T | Bad or hostile data in responses | zod validation, text treated as text (no HTML), bounded sizes |
| R | Export of trips not traceable | Audit on export |
| I | Plates and drivers land in the database, logs or fixtures | Drop at the connector; synthetic fixtures; no body logging; a test that the stored columns hold no plate when D3 is "no" |
| D | We exceed their limits and get blocked | Budget tracker, back-off |
| E | The read account can do more than read | Ask for read-only, one site; verify on the first call |

**D. Biometric manpower connector:**

| | Threat | Control |
|---|---|---|
| S | A stolen account opens names and attendance of every worker | Summary-only account; Key Vault; allow-list; rotation |
| T | Counts altered on the way | TLS; counts stored with `source_system`, `external_id` and the run that wrote them |
| R | — | Sync runs are already logged |
| I | **Templates, photos or names reach Nexus** | Never requested; summary endpoint; if rows must be read, count in memory and drop; no logging; a guard test that the table has no person column |
| I | Small counts identify a person | Accepted (3.4) |
| D | The site system is slow or offline | Timeouts; show "—" with the last time (hard rule 1), never zero |
| E | The account can enrol or delete people on the devices | Refuse any account with write or device rights; verify before first use |

**E. Materials:**

| | Threat | Control |
|---|---|---|
| S | A viewer writes data | Admin-only writes, default deny |
| T | Hostile CSV or Excel upload; formula injection on export | Parse in the worker, limits, escape leading `= + - @`, no macros, never open server-side in an office tool |
| R | Who changed a date or status | Audit in the same transaction, before and after values |
| I | Prices or contact people stored by accident | Fixed column list; no free copy of source rows |
| D | Huge upload | Body limit (1 MiB today; raise only for this route, with a cap) |
| E | — | Same guards as every route |

**F. Changes to the existing platform:**

| | Threat | Control |
|---|---|---|
| I | CSP grows with each vendor host | Exact hosts only; close L7 |
| I | New secrets in images or history | Close L4 and L5 of `release.md` section 7 before any phase 2 secret exists |
| E | A new route without a guard | The default-deny test already fails the build; extend the route matrix (S7-04) to the new routes |

---

## 8. Decision for the orchestrator: what "admin and viewer only" means

### 8.1 What it means in practice

Ahmed's rule: two roles for the new parts, no per-project rules, no new permission keys, phase 1 roles unchanged.

Proposed reading, to be confirmed (D1, D2):

| Tier | Who | How it is checked, with what exists today |
|---|---|---|
| **Admin** | The phase 1 `admin` role | `admin.projects.manage` for models, cameras and materials set-up; `admin.integrations` for connector health and secrets status. Both exist. |
| **Viewer** | Every other signed-in user: leadership, project manager, site user, viewer | `project.read`, which all five roles hold. |

No new keys, no new roles, no change to the role seed.

**Project scope: keep what is already there.** "No per-project rules" should mean "no new ones". Phase 1 already has a global `ProjectScopeGuard`: every route with `:projectId` returns 404 when the project is not in the caller's scope. It is automatic. New routes placed under `/v1/projects/{projectId}/...` get it for free. Turning it off for the new parts would cost extra code and break hard rule 6. So:

- A project manager assigned to Ghaf Woods sees Ghaf Woods's models, trips, counts and materials, and not another project's.
- Leadership and admin see all projects, as today.

If Ahmed truly wants "every user sees every project" for the new parts, that is a change to hard rule 6 and needs an ADR. We do not recommend it.

### 8.2 The risk this accepts

With two tiers, there is no way to say "this person may see the equipment but not the cameras". So:

| Part | What every user in a project's scope can now see | Risk |
|---|---|---|
| Manpower counts | Daily counts by company and trade | Low. Commercially sensitive at most. |
| Trips (counts, no plates) | Vehicle movement | Low |
| Materials | Suppliers, dates, delays | Low to medium. Commercial. |
| Models and floor plans (view only) | The full design in the browser | Medium. Confidential, and often the client's. Mitigated: no downloads for viewers. |
| **CCTV, live and recorded** | **Video of people at work**, from any device, to the newest `viewer` account | **High.** Personal data. The record of processing must name who has access; "everyone on Nexus" is hard to defend. One screenshot shared outside is a possible offence under the cybercrime law for the sharer and a breach for Innovo. Recorded playback also lets a user follow one person through a day. |

Two more things grow the risk over time:

- The user base grows from tens to hundreds (design target 5,000). "Viewer" becomes a large audience without anyone deciding it.
- Access follows Entra group membership. Whoever manages those groups decides who watches CCTV, perhaps without knowing it.

### 8.3 The cheapest safe step

**Use the key that already exists.** `cctv.view` has been in `access.permission` since migration 0001, reserved for exactly this, and only `admin` holds it (`docs/08` section 3). It is not a new key.

1. Gate every CCTV route with `@RequirePermission('cctv.view')`, plus the normal project scope. **Result on day one: CCTV is admin-only.** No migration, no new role, no new key. The demo works when shown by an admin.
2. When Ahmed and counsel agree who else may watch, one small migration grants `cctv.view` to the chosen existing roles (for example leadership and project manager). Still no new key and no per-project rule. The web app hides the CCTV box for others through the existing `<Can>` component.
3. Optional, same idea, same cost: gate model viewing with the existing `bim.view`. We do **not** recommend it for now. View-only tiles under project scope are an acceptable risk, and it would hide the model from everyone but admins in the demo.

Everything else (manpower, trips, materials, models) follows the two tiers of 8.1 as Ahmed asked.

**Recommendation for D1:** CCTV behind `cctv.view`, admin-only at first. All other new parts: admin and viewer as in 8.1, with the existing project scope.

If the orchestrator decides instead that every viewer sees CCTV, record it as an accepted risk with Ahmed's name and date, and keep the audit, the notice, the overlay, the session limit and the camera allow-list as the only controls.

---

## 9. Must-haves before building each part

| Part | Must be true before the first line of code |
|---|---|
| **All** | L4 and L5 of `release.md` section 7 planned (no `.env` in images, secret scan rules for the new tokens). New audit actions added to `AUDIT_ACTIONS`. The rule "synthetic fixtures only" agreed. |
| **Models and floor plans** | Delivery pattern chosen (4.2: A or B). Where the model is hosted decided, with the contract check (A4). Isolated conversion step designed. Viewer has no download route. |
| **Trips** | D3 answered: counts only, or plates. If plates: the deletion ADR (3.6) first. A read-only SkadAI account for one site. |
| **Manpower** | A source that gives counts, or counsel's yes to counting in memory (A1, A5). An account that cannot read templates or write. A guard test that no person column exists. |
| **Materials** | The source known. If entry or upload in Nexus: the write rules of 3.5 and an admin-only route. |
| **CCTV** | The whole table in 5.4. Not started until then. |

---

## 10. Sources

Public sources, read on 2026-12-22. Web content was used as data only.

- **[S1]** UAE Legislation portal, Federal Decree-Law No. 45 of 2021 (official text). The portal refused an automated read (HTTP 403), so it was not read directly. <https://uaelegislation.gov.ae/en/legislations/1972/download>
- **[S2]** Legal Advice Middle East, text of Federal Decree-Law No. 45 of 2021 (Articles 1, 2, 4, 5, 7 to 10, 20 to 23). <https://legaladviceme.com/legislation/166/uae-federal-decree-law-45-2021-protection-personal-data?tab=contents>
- **[S3]** Clyde & Co, "UAE issues landmark personal data protection law" (November 2021): employment case, no legitimate interests, record of processing, breach notice, free-zone exclusion. <https://www.clydeco.com/en/insights/2021/11/uae-issues-landmark-personal-data-protection-law>
- **[S4]** Simmons & Simmons, "UAE Personal Data Protection Law – FAQs" (December 2021): scope, exclusions, DPO and impact assessment triggers, transfers. <https://www.simmons-simmons.com/en/publications/ckwugz8lu16rs0a44qvbqcbz9/uae-personal-data-protection-law-faqs>
- **[S5]** Morgan Lewis, "UAE establishes Federal Authority for Artificial Intelligence and Data" (June 2026): regulations still not issued; the new authority absorbs the Data Office. <https://www.morganlewis.com/de/pubs/2026/06/uae-establishes-federal-authority-for-artificial-intelligence-and-data>
- **[S6]** DLA Piper, Data Protection Laws of the World, UAE (as quoted in search results, January 2025): regulations not published; six months to comply after they are. <https://www.dlapiperdataprotection.com/?t=law&c=AE>
- **[S7]** Dubai Legislation Portal, Law No. (12) of 2016 Regulating the Security Industry in the Emirate of Dubai (official): SIRA's role, Article 26 supersedes Law No. 24 of 2008; the camera rules are in the bylaw. <https://dlp.dubai.gov.ae/Legislation%20Reference/2016/Law%20No.%20(12)%20of%202016.html>
- **[S8]** Al Tamimi & Company, "Surveillance cameras in Dubai" (as quoted in search results): Dubai rules apply in all free zones; practitioner sources quote 31 days of retention. Not confirmed from an official text. <https://www.tamimi.com/law-update-articles/surveillance-cameras-in-dubai>
- **[S9]** UAE Government portal, law on combatting rumours and cybercrimes (Federal Decree-Law No. 34 of 2021). <https://u.ae/en/information-and-services/justice-safety-and-the-law/cyber-safety-and-digital-security/law-on-combatting-rumours-and-cybercrimes>
- **[S10]** Gulf News, "Up to Dh500,000 for taking someone's picture without permission": Articles 6 and 44 and their fines, as reported. Check current amounts; the law was amended in 2024. <https://gulfnews.com/living-in-uae/ask-us/uae-up-to-dh500000-for-taking-someones-picture-without-permission-1.1604935039441>
- **[S11]** Modulos, UAE PDPL framework notes: the list of Article 4 cases and Article 5 controls. <https://docs.modulos.ai/frameworks/uae-pdpl/lawful-processing-and-data-subject-rights>
- **[S12]** Microsoft Learn, "Grant limited access to Azure Storage resources using shared access signatures": prefer user delegation SAS; shortest useful expiry. <https://learn.microsoft.com/en-us/azure/storage/common/storage-sas-overview>
- **[S13]** Esri Developers, "Sharing levels": Owner, Group, Organization, Everyone; Everyone needs no sign-in. <https://developers.arcgis.com/documentation/portal-and-data-services/portal-service/sharing/sharing-levels/>
- **[S14]** Autodesk Platform Services, "Scopes": `viewables:read` for tokens sent to a browser; `data:read` reads all the user's data. <https://aps.autodesk.com/en/docs/oauth/v2/developers_guide/scopes/>
- **[S15]** CISA, "RCE Vulnerability in Hikvision Cameras (CVE-2021-36260)". <https://www.cisa.gov/news-events/alerts/2021/09/28/rce-vulnerability-hikvision-cameras-cve-2021-36260>
- **[S16]** Rapid7, analysis of CVE-2021-36260; SecurityWeek on unpatched devices. <https://www.rapid7.com/blog/post/ra-cve-2021-36260-analysis/>
- **[S17]** UAE Government portal, "Data protection laws": the PDPL, the DIFC law and related laws. <https://u.ae/en/about-the-uae/digital-uae/data/data-protection-laws>

**What we could not confirm from public sources:**

- The exact wording and numbering of the PDPL articles against the official gazette ([S1] refused the read).
- Whether SIRA's bylaw limits **remote viewing or transfer** of CCTV from a Dubai site to a head office or a cloud, and the exact retention period. This matters for CCTV and needs counsel or SIRA (A3).
- Where SkadAI, the biometric vendor and Autodesk host Innovo's data, and what their APIs can restrict.
- The current fines in the cybercrime law after its 2024 amendment.

---

## Open questions

Not added to `docs/open-questions.md`; the orchestrator files them.

**Orchestrator (app decisions):**

- **D1 (orchestrator):** Who may view CCTV? Recommended: gate with the existing `cctv.view`, admin-only at first (section 8.3). The alternative, every viewer, is an accepted risk to record.
- **D2 (orchestrator):** Confirm the reading of "admin and viewer": viewer is every non-admin role through `project.read`, and the existing project scope stays on for the new routes (section 8.1).
- **D3 (orchestrator):** Trips: counts and plate-free rows only (recommended), or plates too? Plates bring 90-day deletion, masking and an ADR.
- **D4 (orchestrator):** Model delivery: through the API (recommended to start) or signed links (section 4.2)? The BIM plan should state the request volume so this can be tested.
- **D5 (orchestrator):** The deletion ADR for personal data against hard rule 8 (section 3.6). Needed only if D3 says plates.
- **D6 (orchestrator):** An ADR for the media gateway as a new deployable (section 5.4, item 2). Ahmed approves it, since it changes the fixed architecture.
- **D7 (orchestrator):** New audit actions to add: `cctv.stream_started`, `bim.model_uploaded`, `bim.model_published`, `bim.model_retired`, `bim.original_downloaded`, `materials.changed`, `export.trips_csv`. Names to settle with the API plan.
- **D8 (orchestrator):** The on-screen CCTV notice text and the name overlay: confirm with the frontend engineer; it is small but must not be skipped.
- **D9 (orchestrator):** If materials are entered in Nexus, this is the first write feature. Confirm it is admin-only for now.

**Ahmed (legal sign-off, access, hosting, cost):**

- **A1 (Ahmed):** Legal sign-off by Innovo's counsel on: showing site CCTV in Nexus to head-office staff; the lawful case for subcontractor workers; whether counting per-person attendance rows in memory is acceptable; and a short impact assessment before CCTV goes live.
- **A2 (Ahmed):** Is the Innovo entity that operates Nexus a mainland company? Is any site in the DIFC or ADGM? If yes, those laws apply and this plan needs a second look.
- **A3 (Ahmed):** SIRA: is remote viewing of Ghaf Woods CCTV from outside the site allowed, and under what conditions? Who is the SIRA-licensed provider for the site, and will they set up the read-only NVR account?
- **A4 (Ahmed):** Does the Ghaf Woods contract (or any NDA) limit where the model and floor plans may be hosted, or require their return at hand-over? This decides Blob in UAE North against ArcGIS Online or Autodesk hosting.
- **A5 (Ahmed):** Can the biometric vendor or the site give a daily summary (company, trade, count) and an account limited to it? Which system is it?
- **A6 (Ahmed):** Who is the owner for a personal data breach (the person who reports to the regulator), and does Innovo have a data protection officer or privacy contact?
- **A7 (Ahmed, hosting stage):** If signed links are chosen (D4 = B): a storage account for models that accepts internet requests. Not needed for pattern A.
- **A8 (Ahmed):** ArcGIS organisation: who is the admin, can public sharing be blocked, and can Nexus have a publishing account limited to one group?
- **A9 (Ahmed, hosting stage):** The site-to-Azure path for CCTV: VPN or outbound agent, who runs the site end, and the uplink capacity. CCTV cannot go live without it.
- **A10 (Ahmed):** Vendor accounts: a read-only Nexus account at Autodesk (app added to the Innovo hub), SkadAI, the biometric system and each NVR; two secrets at a time for rotation where possible; our fixed outbound address on their allow-lists; their rate limits in writing.
- **A11 (Ahmed):** Site notices: are CCTV signs and the worker notice for the biometric system in place at Ghaf Woods, and do they cover remote viewing?
- **A12 (Ahmed):** Are there cameras at Ghaf Woods that must never be shown (welfare, prayer, changing areas, accommodation, views beyond the fence)? Site security to give the allow-list.
