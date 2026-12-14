# 0017 · Phase 1 live updates: a 60 s refresh from Nexus's database; Web PubSub push deferred

- **Status:** accepted
- **Date:** 2026-12-14
- **Deciders:** Ahmed
- **Amends:** ADR 0008 item 5 (live push through Azure Web PubSub) for phase 1.

## Context
- ADR 0008 item 5 chose Azure Web PubSub for live updates: slim messages, server-side joins, and connections closed when access changes. Backlog S4-02 (2 days) and S4-06 (1 day) were to build it.
- The build plan (`docs/proposals/live-push-plan.md`, 2026-12-14) found that doing this safely takes about 21 days, not 3. It needs a proof that a caller owns a connection, a revocation outbox (a new table) so that removed access closes connections at once, an idle close for people disabled in Entra, a local test hub because there is no Azure yet, and three amendments to ADR 0008.
- The data changes slowly. Status and position come from the asset-state job every 60 s (Q54), and values from the 60 s bulk poll (ADR 0010). Push would show a change within seconds of the worker's write; a 60 s refresh shows it within about two minutes of DATOMS reporting it. R-22 asks for a change on screen within about two poll intervals.
- Phase 1 has fewer than 500 users. A 60 s refresh of a few small reads per open project page is well within the API's budget (`docs/12`), and it never changes DATOMS call volume (hard rule 4): every read is from Nexus's database.
- Other pages already refresh every 60 s: energy, notifications, the explorer's latest values and integration health. The project page's pins and boxes do not refresh at all today.

## Decision
1. **Phase 1 uses the `LIVE_MODE=poll` path only.** While a project page or the portfolio map is open and visible, its status, position and box reads refetch every 60 s from the API (TanStack Query `refetchInterval`, paused when the tab is hidden). No Web PubSub resource, token endpoint, subscription endpoint or worker publisher is built in phase 1.
2. **S4-02 (push) is deferred.** Its plan and ADR draft are kept in `docs/proposals/`. Build it before the user count or the refresh load needs it (`docs/12`), or in phase 2.
3. **S4-06 becomes "Live refresh of pins and boxes"**: the map pins and the info boxes update without a reload, within about two minutes of DATOMS reporting a change.
4. **Access changes** work as for every REST read: the next refresh goes through the scope check, so a user whose access is removed stops getting that project's data at the next refresh (at most 60 s, plus the 5-minute access cache of `docs/08` §2a).
5. **Infrastructure** may still create the Web PubSub resource (S0-02) so that push can be added later without an infrastructure change. Nothing uses it in phase 1.

## Consequences
- A change shows within about two minutes instead of seconds. The UI keeps showing "as of" times, so nothing looks more current than it is.
- Reads grow with open pages: about one small request per open page per 60 s per refreshed query. At 500 users this is a few requests per second; at the 5,000-user design target push becomes worth building.
- Less to build, secure and run in phase 1: no connection proof, no revocation table, no WebSocket egress question for Innovo's networks.
- `docs/10`'s live endpoints and message formats stay documented as the future design but are marked "not built in phase 1".

## How to reverse
Build push from `docs/proposals/live-push-plan.md` under a new ADR. The refresh stays as its fallback (`LIVE_MODE=poll`), as the plan already intends.
