# How to name uploads to the Forge buckets

- **For:** whoever uploads Revit models to the Autodesk Platform Services buckets that Nexus reads (`AUTODESK_OSS_BUCKETS`). One page. The rules come from ADR 0027 and Q842.
- **What Nexus does with an upload:** at its next run (every `bim.source_poll_minutes`) it finds the file, orders its conversion for the viewer once, and shows the model on the project page when the conversion is finished. Nobody does anything in Nexus.

## The two forms of a key

| Key (the object's name in the bucket) | Project | Building |
|---|---|---|
| `<job number>/<building name>/<file>.rvt` | the Nexus project whose code is the job number | the folder name |
| `<job number>/<file>.rvt` | the same | the file name without `.rvt` |

Examples (made up): `J-1234/Tower A/Tower A - Architecture.rvt` (project `J-1234`, building "Tower A"), `J-1234/Podium.rvt` (building "Podium").

## Rules

1. **The first part is the job number, exactly as the project's code in Nexus.** Same spelling and case. Spaces at its ends are ignored. Nexus never guesses a near match.
2. **One model file per building folder.** Two `.rvt` files in one folder show neither (`several_models_for_building`). Put each building in its own folder, or at the job's top with its own name.
3. **No deeper folders**, no empty parts (`a//b`), no `.` or `..` parts, and at most 400 characters. A key with no `/` names no project (`object_key_no_job_number`).
4. **Use letters, digits, spaces, `-`, `_` and `.`** in names. Other characters work, but a key with only these keeps the narrowest viewer token possible (ADR 0025 decision 7, Q847).
5. **To change a model, upload it again under the same key.** Nexus sees the new content (its sha1), keeps the old version as a retired row, and orders a new conversion that replaces the old one.
6. **To remove a model, delete the object** (the bucket's owner does this, never Nexus). Nexus retires the file after its miss rule; nothing is deleted from Nexus.
7. **Other files** (PDF, IFC) under a valid key are listed, not shown as models.

## Where to see what was not shown

`GET /v1/admin/integrations/health?sourceSystem=autodesk_oss` (the integration health page, model source "Autodesk Forge buckets"). Each line has the key and a fixed reason: `object_key_no_job_number`, `object_key_not_in_layout`, `several_models_for_building`, `bucket_not_readable`, `no_project_code_match` (no Nexus project has that job number), `translation_failed` (Autodesk's own status beside it; Nexus orders it again at most once a day). The fix is always in the bucket: rename, move or upload again.
