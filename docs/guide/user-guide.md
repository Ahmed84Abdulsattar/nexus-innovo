# Nexus user guide

- **For:** Innovo staff who use Nexus (backlog S8-06).
- **State:** written 2026-12-04, checked against the app on 2026-12-16. On 2026-12-30 the wording on who sees which project was brought in line with ADR 0024 (open visibility). Parts marked **coming soon** are not in the app yet.
- **Owner:** Innovo Labs. Send corrections to your Nexus admin.

## 1. What Nexus is

Nexus shows Innovo's construction sites on one map of the UAE. From the map you open a project. From the project you open its equipment, its energy assets, or one device.

Some things to know before you start:

- **Nexus only shows data. It never controls anything.** You cannot switch a generator on or off from Nexus.
- **The data comes from DATOMS.** DATOMS is the platform that the sensors on site report to. Nexus reads DATOMS about once a minute and shows the values **as DATOMS reports them**. Nexus does not invent statuses, alarms or totals.
- **All times are Dubai time.**
- Nexus works on a computer, a tablet and a phone. It is in English only.

## 2. Signing in

1. Open the Nexus address in your browser. Innovo Labs shares the address when Nexus goes live.
2. Sign in with **your Innovo Microsoft account** (the same account you use for Outlook and Teams). Nexus has no password of its own.
3. If Microsoft says you are not allowed, you are not in a Nexus group yet. Ask your manager or a Nexus admin to add you.

To sign out, open the user menu (your name, top right) and choose **Sign out**.

> **Coming soon:** Microsoft sign-in is switched on when Nexus is deployed to Innovo's Azure. Until then Nexus runs only on the project team's computers.

## 3. What your role can see

Every signed-in user sees every project. Nexus is read-only for everyone; the one thing every role can send is a data issue report (section 11).

Your role decides which pages you can open. It comes from your Microsoft group: a Nexus admin connects each group to a role. If none of your groups has a role yet, you are a **Viewer**.

| What you can do | Admin | Leadership | Project manager | Site user | Viewer |
|---|:-:|:-:|:-:|:-:|:-:|
| Which projects you see | All | All | All | All | All |
| Portfolio map, project page, equipment, energy, device card | Yes | Yes | Yes | Yes | Yes |
| History: trend charts, past days on the status timeline | Yes | Yes | Yes | Yes | No (today only) |
| Notifications: DATOMS events and the bell | Yes | Yes | Yes | Yes | No |
| Data explorer | Yes | Yes | Yes | No | No |
| Download CSV from the data explorer | Yes | Yes | Yes | No | No |
| Report a data issue, My reports | Yes | Yes | Yes | Yes | Yes |
| Read and resolve the data issue reports of every project | Yes | Yes | Yes | No | No |
| Admin pages | Yes | No | No | No | No |

- If you open a link to a project that does not exist or has been retired, Nexus shows **"not found"**. Only admins see retired projects.
- The menus show only what your role can open.

### Quick start by role

**Leadership.** Start on the portfolio map. Use the state chips to see, for example, only Active projects. Open a project to see its equipment and energy boxes. Use the data explorer to compare a value across sites, and download CSV when you need the numbers.

**Project manager.** You see every project. Pick your project in the list, then **Open project**. The two boxes show your equipment and energy at a glance. Open **Equipment** for the full table, or click a pin to see one asset. The data explorer helps you look at any value over time.

**Site user.** Open a project from the list. Click a pin or a row in the asset list to see the asset in the side panel. It shows the latest values and today's status timeline. **Open device card** adds the nameplate. There you can also look at earlier days and at the energy trends.

**Viewer.** You can see every project, the boxes, the equipment table, the energy page and the device cards. You see **today only**: trend charts and earlier days are not available to your role.

**Admin.** You have everything above, plus the admin pages (section 14).

## 4. The portfolio map (start page)

The start page has a list of projects and a map of the UAE.

**Project markers.** Each project with a position is a square tile on the map. Its colour shows the project state:

| Colour | State |
|---|---|
| Green | Active |
| Blue | Central Store |
| Grey | Finished |
| Yellow / sand | In bid |
| Outline only (hollow) | State not set yet |

The project state and district are **entered by Nexus admins**. They are Innovo's own facts, not DATOMS data. The type and the position come from DATOMS or from an admin (section 14). Admins also enter the client, consultant and project manager; the project page shows them.

When many projects are close together, the map groups them into one round **cluster** with a number. Click the cluster to zoom in.

**Open a project.**

1. Click a marker, or click the project's row in the list. Both do the same thing.
2. The map moves to the project, and a **project card** opens over the map. It shows the name, code, state and place.
3. Click **Open project**. To close the card, press Esc or use its close button.

**Find a project.**

- **Search** by name in the box above the list.
- **State chips:** click one state, for example Active. Click it again, or **All states**, to clear it.
- **Type** and **District** lists, and **Sort**.
- **Clear filters** resets them.
- The filters change the list and the map together. The address in your browser keeps your filters, so you can send the link to a colleague. They see the same view.
- The **summary tiles** at the top count projects, districts and types. They do not change with the filters.
- A project with no position shows **"Not on map"** in the list. You can still open it from the list.

**On a phone.** The map and the list are two tabs: **Map** and **List**. The summary tiles fold into one line; tap it to open them. When you pick a project in the List tab, Nexus moves you to the Map tab with the project card. Closing the card takes you back to the list.

**Search projects** in the top header works from every page: type part of a name or code and press Enter. Nexus opens the portfolio with the matching projects. On a phone, tap the magnifying glass first, then **Search**. It searches projects only; to find equipment, open its project and search in the equipment table.

The map, the list and the tiles update by themselves every minute while the page is open.

## 5. The project page

On a computer the site map is on the left. On the right are, from the top: the panel of the selected asset, the **Equipment** box, the **Energy** box, the project's **Recent events** (not for Viewers) and the **asset list**. On a phone the page has three tabs: **Map**, **List** and **Boxes**.

Under the project's name you see its state, code and district, then the **client, consultant and project manager**. Nexus admins enter these three (they are not DATOMS data). "—" means nobody has entered one yet.

### The site map

- Switch the view with **2D**, **Satellite** or **3D**.
- Each asset with a known position is a round **pin** with an icon for its type (generator, tower crane, fuel tank, solar, mains meter, and so on). An unknown type has a plain icon.
- In 2D and Satellite, pins that are close together form a cluster. Zoom in or click the cluster to see them.
- Click a pin to open the asset's side panel.

### Pin colours

The colour comes from the **status that DATOMS reports** for the asset. The status text is always shown next to the colour in the panel and lists, so you never need to rely on colour alone.

| Pin | DATOMS status | What DATOMS means |
|---|---|---|
| Green | running | A generator that reports its engine is on |
| Green | connected | A meter, fuel tank or solar inverter that is sending readings |
| Amber | stopped | A generator that is reporting, with its engine off |
| Grey | offline | No recent reading, and all its devices are offline |
| Neutral outline | disconnected | No recent reading, but not all its devices are offline. DATOMS cannot say what the asset is doing |
| Hollow (outline only) | No status yet | DATOMS sends no status for this asset |

On the map, "disconnected" and "No status yet" look the same: a pin with an outline only. The side panel and the lists show which one it is.

Today DATOMS sends a status only for generators, fuel tanks, AC sub-meters and solar inverters. Tower cranes, construction equipment and vehicles show **"No status yet"** until DATOMS adds a status for them.

### The Equipment box (Box 2)

It counts the project's equipment **per asset type** and **per DATOMS status**, with the status text as DATOMS reports it. It also counts assets whose data is old (Stale, No data for 24 h) or that have sent nothing yet. There is no "idle" count, because DATOMS has no "idle" status.

### The Energy box (Box 3)

It counts the energy assets (generators, solar, mains meters, fuel tanks) the same way. Then, for each energy asset, it shows the energy values DATOMS reports (for example a generator's load), each with its unit, status and time.

Nexus **does not add values up**. There is no site total, no total load and no mains-to-solar ratio, because DATOMS does not report them. Click **Energy** in the menu for the full energy page.

### The asset list

It lists every asset of the project with its type, DATOMS status and data age. **"No position"** means the asset has no stored position, so it has no pin. Search by name and filter by status. Click a row to open the side panel.

### The side panel

The side panel shows the selected asset:

- type, make and model;
- DATOMS status and **"Status since"** (labelled "observed by Nexus", see section 12);
- the time of its last data, with Stale or No data for 24 h if the data is old;
- its position and when it was read (if Nexus may show it, see section 13);
- the **latest values** DATOMS sent, for every kind of asset, each with its name, unit and time. With many values, scroll inside the list;
- today's **status timeline** (the same band as on the device card, see section 7);
- the asset's recent DATOMS events (not for Viewers).

Click **Open device card** for the nameplate, status details and earlier days, or the link to the equipment page.

### Automatic updates

While the page is open, the pins, the boxes, the asset list and the side panel update by themselves every minute. The map keeps its view and your selected asset. A change in DATOMS shows within about two minutes. Updates pause while the browser tab is hidden.

If an update fails, the page keeps the last data and says **"Could not refresh; showing data as of ..."**. Nexus tries again at the next minute, or select **Try again**.

## 6. The equipment table

Open it with **Equipment** in the menu while a project is open.

- **Columns:** name (with the DATOMS ID), type, DATOMS category, make and model, serial number, kVA, DATOMS status, status since, and last data.
- **Nameplate** opens a row to show everything DATOMS knows about the asset: lifecycle status, "In DATOMS since", capacity and every nameplate field.
- **Filter** by type, category and DATOMS status, **search** by name, and **sort** by clicking a column title. The filters stay in the page address, so you can share the link.
- Click **Load more** for the next 50 rows.
- An empty value is "—". Many assets have no make or model in DATOMS yet, so they show "—".
- A deactivated asset stays in the list and shows DATOMS's word **inactive**.
- On a phone the table becomes a list of cards.
- The table updates by itself every minute while it is open. Your search, filters, sort and loaded rows stay.

Click a name to open its device card.

## 7. The device card

The device card shows one asset. Open it from the equipment table or from the side panel on the project page.

- **Status:** the DATOMS status with its colour, "status since" (observed by Nexus), when Nexus last read the status, and the time of the last data.
- **Identity and nameplate:** DATOMS ID, type, category, lifecycle status, make, model, serial number, rated kVA, capacity and every other nameplate field.
- **Location:** only when Nexus may show this asset's position (section 13).
- **Latest values:** every value DATOMS sent in the last reading, with its name, unit and time. They are grouped, so, for example, a generator's fault and warning flags are in their own group. They are shown as normal readings, exactly as reported.
- **Status timeline:** a band for one day (Dubai time). Each piece is coloured by the status Nexus saw. A **hatched** part means there is no data for that time, or the asset was then in a project that has since been retired (only admins see those times). Tap or hover over a piece to see its times. "Periods of the day" lists the same pieces as text.
  - Everyone sees **today**.
  - With the history permission (all roles except Viewer), use the **Day** picker to look at earlier days.
  - The timeline is "observed by Nexus": Nexus reads the status about once a minute, so a change that lasts less than a minute may not show.

- **Recent DATOMS events** (not for Viewers): the newest events of the last 7 days, with a link to all of them.

The status, the values and today's timeline update by themselves every minute while the card is open. If an update fails, the card keeps the last data and says so.

**Back to equipment** returns you to the table with your filters. **Show on project page** opens the project with this asset selected.

## 8. The energy page

Open it with **Energy** in the menu while a project is open. It updates by itself every minute while it is open.

- **Ribbon** (top): the number of energy assets, the count per type and per DATOMS status, and how many have old data.
- **Energy equipment table:** grouped by asset type (generators, solar, mains, fuel tanks). Each row shows the name, DATOMS status, status since, last data and one column per energy value that DATOMS reports for that type. Search, filter and sort as in the equipment table.
- **Trends:** a **Load** chart and a **Solar generation** chart. Choose **Day**, **Week**, **Month** or **Year**. You can tick up to 4 assets; each is drawn as its own line, never added together.
  - The line is the average of each time slot, and the shaded band shows the lowest to highest value in that slot.
  - A **gap** in the line means Nexus has no data to show for that time. It is never drawn as zero.
  - Under the chart, "n of m buckets with data" tells you how complete the data is.
  - **Show the numbers as a table** gives the same data as a table.
  - Viewers see "Your role can't see history".

There is no ownership (owned or hired) column, no total and no CO2 figure, because DATOMS does not report them.

## 9. The data explorer

Open it with **Data explorer** in the menu (Admin, Leadership, Project manager).

1. **Pick a site**, then **pick a device**.
2. You see a **tile** for every value the device reports, with the latest value and its time. A value with no name yet shows its raw DATOMS key, with no unit.
3. **Click a tile** to draw its chart.
4. Choose the range: **24 h**, **7 days**, **30 days** or **Custom** (choose start and end, then **Apply**). Nexus tells you the time slot size it used, for example "5 minutes buckets".
5. **+ Compare** on another tile, or **Add a series from another device**, puts up to 8 lines on the chart. Values with different units get their own axis or their own chart.
6. **Show the previous period** adds the period before as a dashed line.
7. A value that is itself a **date and time** (for example when a fuel filling started) shows the **last** one reported in each time slot, never an average. A reported 0 is not a date, so it is not drawn; the table shows it as 0.
8. Under the chart you see the lowest and highest values and how complete the data is. **Data tables** list every time slot, and every gap is written out as "a gap, not a zero".

**Download CSV** (Admin, Leadership, Project manager) saves the data of the chart as a file.

- Every download is recorded in the audit log.
- Only one download can run at a time. A very large request (more than 50,000 rows) is refused; choose a shorter range.

The page address keeps your choices, so you can share the view as a link.

## 10. Notifications

**Notifications** shows the **events DATOMS records**: faults, threshold violations, maintenance and activities (for example a generator turning on or off, or an asset going offline). They are in the tab **DATOMS events**.

- The **bell** in the header shows how many unread events you have in the last 30 days. It counts faults, violations and maintenance. The page lists every category, with filters for project, asset, category and time, and **Unread only**. It starts with the last 7 days.
- Each event is shown **exactly as DATOMS records it**: its category, start or clear, times, rule name, message and rule values. Nexus adds no severity. A condition that starts and later clears gives **two** items.
- The list and the bell update by themselves every minute. An event that DATOMS records more than a day late may be missing.
- Read and unread are per person. Select **Details** or **Mark read** to mark one event. **Mark all read** marks everything Nexus had when the list was loaded. When the list is filtered by asset or category, or shows a shorter time than the bell counts, the button is **Mark these read** and marks only the events loaded in the list.
- Recent events also appear on the device card, on the project page and in its side panel.
- For equipment whose position is hidden (section 13), Nexus also hides positions in the events, and for some types the message and the rule name.
- You see the events of every project. Viewers do not get notifications.

## 11. Report a data issue

If a value looks wrong, select **Report a data issue** next to it. It is a speech-bubble icon or button, and every role has it. You find it:

- on the device card, at the top and on each row of the latest values;
- in the asset side panel;
- on each row of the equipment table and the energy table;
- on the Equipment and Energy boxes of the project page, and on each energy value;
- on each charted value in the data explorer.

The window shows **what will be sent**: the project, the asset, the value's name and the time. The value itself is not sent. Describe what looks wrong, in up to 1,000 characters and 20 lines, and select **Send**. Do not include personal information.

- The report goes to every Admin, Leadership user and Project manager. It is an in-app message, not an email. They read and resolve it on the **Notifications** page, see below.
- Nexus does not change DATOMS data. A report is a note from you, not a DATOMS event.
- If sending fails, your text stays. If Nexus says it **may or may not** have been stored, check **My reports** before you send it again.
- If Nexus says the time may be from before the asset joined the project, select **Send without the time** to send the same report without it.
- There is a limit, normally 10 reports in an hour and 30 in a day. After that, Nexus tells you when you can try again.

**My reports** lists the reports you sent in the last 90 days, with their status (Open or Resolved) and the note of whoever resolved them. Open it from the link in the report window. Reports on a retired project are not listed.

**If you receive reports** (Admin, Leadership and Project manager), open **Notifications** and select the tab **Data issue reports**. It is a separate list from the DATOMS events, with its own number of unread reports. The bell shows that number too, in a second badge with a speech bubble. The two numbers are never added together.

- The list starts with the **open** reports of the last 30 days. Change the project, the status or the dates to see others.
- A report is marked read, for you only, when you select **Details** or **Mark read**, or when you resolve or reopen it. Scrolling past it does not.
- **Mark resolved** closes the report for everyone who receives it. You can add a note: the person who sent the report sees the note, not your name. If somebody else resolved it first, Nexus shows you their note and tells you that yours was not saved.
- **Reopen** opens it again and removes the resolution and its note.
- Resolving a report changes no data.

## 12. Reading the data

| You see | It means |
|---|---|
| **—** | DATOMS has no value for this field. Nexus never shows a guess or a zero in its place. When it applies, the time of the last reading is shown next to it. |
| **No data yet** | The asset has never sent a reading to Nexus. |
| **Stale** (greyed, with a clock) | The newest reading is older than 5 minutes. The value is still the real DATOMS value, with its time. |
| **No data for 24 h** | Nexus has had no new reading from this asset for 24 hours. The last values and their time are still shown. |
| **offline** (a DATOMS status) | This is different: it is DATOMS's own status, shown on the status chip and as a grey pin. DATOMS uses it when there has been no recent reading (about 5 minutes) and all the asset's devices are offline. |
| **No status yet** | DATOMS sends no status for this asset. |
| **observed by Nexus** | Nexus saw this status when it read DATOMS (about once a minute). It is accurate to about a minute. |
| **Not on map / No position** | There is no position Nexus may show for this project or asset. |

**Two rules to remember.**

- **Values are shown as DATOMS reports them.** A real zero is shown as 0. A missing value is "—". Nexus never fills a gap and never rounds a small value down to 0.
- **Nexus adds nothing up.** There are no totals, ratios or averages over a whole range. A chart's average is per time slot only.

The data labels (Stale, No data for 24 h) are about **how old the data is**. They never change a pin colour, a count or a status.

## 13. Location privacy

Some equipment types do not show a position, **by Innovo's decision**.

- **Cars, buses and trucks:** Nexus does not store or show their position.
- **New equipment types** that DATOMS adds later have **no position** until an Innovo admin has reviewed that type.
- In both cases the asset shows "No position" and has no pin. All its other data is shown as normal.

Ask your Nexus admin if you think a type should show its position. The decision is Innovo's.

## 14. Admin pages (Admin only)

Open **Admin** in the menu and choose a section from the list. You see only the sections your role allows. The page `/admin` lists the same sections, each with one line about what it is for.

**Users.** Three tabs:

- **Users:** search for a user. Open a user to see their roles (direct, or through a group), the groups in their last sign-in, their last visit and their project grants. Here you can grant or remove a project, remove a direct role, and activate or deactivate the user. Users are never deleted.
- **Group mappings:** connect a Microsoft group (by its ID) to a Nexus role. "Not seen in any token" means no user has signed in with that group yet. Check that the group is assigned to the Nexus app in Microsoft Entra.
- **Project access:** give a project to a user or to a group. Since every role sees every project (ADR 0024), these grants change nothing today. They are kept so that per-project access can come back later.
- Nexus always keeps at least one admin. To change the admin group, add the new mapping first, then remove the old one.
- Changes apply at the user's next action in Nexus. Changes to Microsoft group membership apply at the user's next sign-in.

**Projects.** The list shows every project you manage. Search by name or code, and filter by state, by active or retired, and by "No DATOMS site linked". Open a project to change it:

- **Details:** name, code, state, type, district, address, position, client, consultant and project manager. The position and the type say "From DATOMS" or "Set by an admin". If you change one that comes from DATOMS, DATOMS no longer updates it.
- **DATOMS sites:** the sites linked to the project, with what DATOMS says beside what the project has. Link a site, unlink it, or choose the one site that fills the position and type. Links that were removed stay listed. Nexus asks before it links: equipment of that site that was never in a project joins this project at the next catalogue check, with its earlier readings, and unlinking does not take it out again.
- **Equipment:** add equipment that is in no project yet, or move it from another project. After a move, past readings stay with the old project. If someone else moved a chosen asset in the meantime, nothing is added and Nexus asks you again.
- **Retire project** takes a project off the map and the lists. Nothing is deleted, its code stays reserved, and you can restore it. If DATOMS created the project, unlink its site first.
- Creating a project, linking a site, changing a name or code, and restoring need an admin role that covers all projects.

**Linking** (admins with all projects). DATOMS sites or assets that Nexus could not match to a project by itself. For each item you see the name and ID as DATOMS sent them, the reason, and a suggested project if Nexus found an exact name match.

- **Confirm** accepts the suggestion. The site's equipment that was never in a project joins the project at the next catalogue check (within about an hour), with its earlier readings. Unlinking later does not take it out again.
- **Dismiss** stops Nexus from linking that site by itself.
- **DATOMS sites** (second tab, shown once Nexus has read the DATOMS site list) lists every site as DATOMS gave it: name, type, position, when it was last seen and the project it is linked to.
- **Retire this site** (on that tab) is for a site that DATOMS no longer lists, but that Nexus could not retire by itself. This happens, for example, when DATOMS gives a site a new ID. The button shows only on sites tagged "Missing from the list". To see only those, choose "Missing from the list" in the filter, or follow "See the missing sites" from the warning on Integration health.
  - The site and its link retire at once. No history is deleted.
  - If Nexus created the project from this site, Nexus retires the project at least 24 hours later, unless another site or other equipment still keeps it. Nexus does not retire any other project because of this site.
  - If someone links or unlinks the site while the question is open, nothing is retired. Close it and choose "Retire this site" again to read what happens now.
  - If DATOMS gave the site a new ID, link the new ID to the project afterwards (Admin, Projects).
  - If DATOMS lists the site again, it comes back by itself. Its link comes back too, but only while the project has not retired. To bring back a retired project: unlink the site, restore the project, then link the site again.
  - Nexus may then also retire other missing sites by itself.

**Integration health.** Is DATOMS data flowing?

- One card per background job: the catalogue (asset list), the status reader, the live poll, the chart summaries, maintenance, and the DATOMS events.
- Each card shows the last run, how long it took, the last success, problems in the last 24 hours and the warnings.
- A **red alert** means no successful live poll in the last 5 minutes. Tell the Nexus team.
- The budget panel shows how many DATOMS calls and credits Nexus used.
- The page refreshes every minute.

## 15. FAQ

**I signed in, but I see no projects.**
Every signed-in user sees every project, so this is not about your role. Refresh the page. If the list is still empty, tell your Nexus admin.

**A colleague's link says "not found".**
The project has been retired, or the link is wrong. Ask your colleague or a Nexus admin.

**Why is a pin grey, but the side panel says "Stale" or "No data for 24 h"?**
They are two different things. The pin colour is the DATOMS status (grey = DATOMS says offline). The label is Nexus telling you how old the data is.

**Why does an asset show "No status yet"?**
DATOMS sends no status for that type of asset yet (today: tower cranes, construction equipment and vehicles).

**Why is there no total load or site total?**
DATOMS does not report one, and Nexus never calculates its own totals. Look at each asset's value instead.

**Why are there gaps in a chart?**
Nexus had no reading for that time, for example while a device or DATOMS was down. If the asset moved to another project, the time slot of the move is also empty. Nexus shows the gap and never fills it.

**Why does an asset have no pin?**
DATOMS sent no position, or the type's position is hidden for privacy (section 13). Find the asset in the asset list.

**The values on a page do not change.**
The portfolio map, the project page, the energy page, the latest values in the data explorer, Notifications, the equipment table and the device card update by themselves every minute. If the time next to a value is old, DATOMS has sent nothing newer.

**An asset moved to my project. Can I see its older history?**
Yes, with the history permission: you see every project, so you also see the readings from before the move. Readings from a time the asset spent in a retired project are shown only to admins.

**I cannot see earlier days on the timeline or the trend charts.**
Your role is Viewer, which shows today only. Ask an admin if you need history.

**I cannot download CSV.**
Download needs the Admin, Leadership or Project manager role. Only one download runs at a time, and very large requests are refused; choose a shorter range.

**Can I switch equipment on or off, or set an alarm?**
No. Nexus only shows data. Alarms and statuses come from DATOMS.

**Is there an Arabic version or a wall-screen mode?**
No. Nexus is in English and made for computers, tablets and phones.
