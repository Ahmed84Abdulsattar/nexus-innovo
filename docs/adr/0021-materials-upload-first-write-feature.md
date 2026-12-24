# 0021 · Materials: an admin upload of the site store's list, the first write feature

- **Status:** Proposed. Revised 2026-12-22 after the plan review (orchestrator answers S3, S23).
- **Amended by ADR 0026 (accepted 2026-12-24, "automation first"):** **this ADR is paused and needs no acceptance now.** Nobody uploads the materials list; it comes from a system that Ahmed will name (P2-49). No history, status colour or import record is kept unless the source gives it.
- **Date:** 2026-12-22
- **Deciders:** Ahmed
- **Amends:** the "read-only" line in CLAUDE.md and `docs/01-product-vision.md` (wording in `05` section 16). ADR 0008 stands: Microsoft Graph is still not used.
- **Details:** `docs/proposals/phase2/03-data-sources-skadai-hikvision-biometric-materials.md`, `04-security-and-privacy.md`, `05-architecture.md` sections 7.5, 8.7, 9.8, 10.2, 11.7, 12.6.

## Context

- Management asked for tracking of long-lead materials, starting with a trial at one site store. The design is per project, for every Innovo project.
- The store keeps the list in a spreadsheet. There is no API. An ERP may hold purchase orders, but nobody has confirmed it.
- Nexus is read-only: until now users write nothing but admin set-up. A user putting business data into Nexus is new.
- The obvious automatic route is to read the sheet from SharePoint. That needs Microsoft Graph, which ADR 0008 keeps out of Nexus.
- Hard rule 1: Nexus shows what the source says and never works out a status.

## Decision

1. **Step 1 is an upload.** An admin uploads the store's list (`.xlsx` or `.csv`), per project. This is the **first write feature** of Nexus. It needs `admin.projects.manage` and is project scoped. Viewers read.
2. **The column map is a setting**, `materials.column_map.<source>`. It says which of the store's own column names holds each field. So the store keeps its list as it is. An admin sets the map once through the API; each change is versioned and audited. A default map matches the template file Nexus offers. A column of the file that is neither mapped nor listed as ignored makes the import fail.
2a. **No form entry.** Nexus has no screen to type or edit a material. The sheet stays the store's record, and Nexus shows it.
3. **One upload is the whole picture of a project.** Rows are matched by serial number. New rows are created, changed rows are updated, and rows missing from the file are retired (`retired_at`), never deleted. A row that comes back is restored.
4. **All or nothing.** The whole file is checked before anything is written. One bad row rejects the file, and the answer lists the bad rows by fixed codes, never by cell text.
5. **One transaction.** The rows, their history (`materials.package_history`), the import record (`materials.import`) and the audit row (`materials.imported`) commit together.
5a. **`materials.import` holds applied imports only.** A rejected file writes only a `materials.import_rejected` audit row. A dry run, an unchanged file and a refused import (decision 7) write nothing at all. The API answer's `status` is `preview`, `applied` or `unchanged`; a rejected file is a 422 and a refused one a 409.
6. **Safe to send twice.** The file's SHA-256 is stored. The same file again answers `unchanged` and writes nothing.
7. **A guard against the wrong file.** If an import would retire more than 30 % of the live rows, the API answers 409 and the admin must confirm.
8. **Status is the store's own word**, stored as text. Nexus never compares dates to decide "delayed". An admin may pick a display tone for each word in `materials.status_label`, as `telemetry.status_map` does for equipment. An unmapped word is shown hollow.
9. **The file is parsed in the API, in a worker thread with time and memory limits**, by the `packages/connectors/materials-sheet` package. Limits: 5 MiB, 20,000 rows, 1,000 characters a cell, no macros, no unmapped columns. The file itself is not kept, only its hash, name and counts.
10. **Later sources replace the upload, not the tables.** A SharePoint read (needs a new ADR that amends 0008) or an ERP connector would write the same tables through the same import step.

## Options considered

| Option | Why not, or why |
|---|---|
| **Admin upload, read through a column map** | **Chosen.** Works now, needs nobody's API, one audited door, and the store changes nothing. |
| A fixed template the store must fill | The store would have to keep a second list for Nexus, or change its own. |
| Read the sheet from SharePoint with Graph | Breaks ADR 0008, needs an app permission to a site, and the store's sheet layout is not known yet. A later step. |
| A form in Nexus to add and edit materials | Makes Nexus a system of record with its own truth, edit rights, validation and conflicts. Out of scope. |
| Wait for an ERP connector | No ERP is confirmed. The trial would not start. |
| Accept any sheet layout and guess the columns | Guessing is how wrong data gets in quietly. A map set by a person and a clear refusal are safer. |
| Parse in the worker | The worker's database role cannot write the audit log, and the audit must be in the same transaction as the change. |
| Accept the good rows and skip the bad ones | The picture would be partly new and partly old, and rows missing by mistake would be retired. |

## Consequences

- New schema `materials`, migration `0029_materials`, a source system `materials_sheet`.
- New API module `materials` and the package `packages/connectors/materials-sheet` (column map, template and parser, no network).
- CLAUDE.md gains hard rule 16: the only user writes are admin set-up and the audited admin actions of ADR 0018 and this ADR.
- A spreadsheet parser is a new dependency with a real attack surface (zip bombs, formulas). It is chosen and pinned in task P2-11 (candidates: `exceljs` for `.xlsx` and `csv-parse` for `.csv`; the npm `xlsx` package is no longer updated there), with a size guard, runs in a limited thread, and gets a security review.
- Text cells are stored as text and escaped on any export, so a formula in a cell cannot run later.
- If the store renames a column, the next import fails with `missing_column` until an admin updates the map. That is the wanted behaviour.
- The module's freshness is "last import". It is a static feed and never makes a pin blink.
