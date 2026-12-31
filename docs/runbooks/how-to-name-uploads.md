# How to name uploads to the Forge buckets

- **For:** whoever uploads models (Revit `.rvt` or `.ifc`) to the Autodesk Platform Services buckets that Nexus reads (`AUTODESK_OSS_BUCKETS`). One page. The rules come from ADR 0027 and Q842.
- **What Nexus does with an upload:** at its next run (every `bim.source_poll_minutes`) it finds the file, orders its conversion for the viewer once, and shows the model on the project page when the conversion is finished. Nobody does anything in Nexus.

## The two forms of a key

| Key (the object's name in the bucket) | Project | Building |
|---|---|---|
| `<job number>/<building name>/<file>.rvt` (or `.ifc`) | the Nexus project whose code is the job number | the folder name |
| `<job number>/<file>.rvt` (or `.ifc`) | the same | the file name without its extension |

Examples (made up): `J-1234/Tower-A/Tower-A_Architecture.rvt` (project `J-1234`, building "Tower-A"), `J-1234/Podium.rvt` (building "Podium"), `J-1234/Annex.ifc` (building "Annex").

## Rules

1. **The first part is the job number, exactly as the project's code in Nexus.** Same spelling and case. Nexus never guesses a near match.
2. **One model file per building folder.** Two model files in one folder (two `.rvt`, or an `.rvt` and an `.ifc` of the same building) show neither (`several_models_for_building`). Put each building in its own folder, or at the job's top with its own name.
3. **No deeper folders**, no empty parts (`a//b`), no `.` or `..` parts (`object_key_not_in_layout`). A key with no `/` names no project (`object_key_no_job_number`).
4. **Use only letters `A-Z a-z`, digits, `-`, `_` and `.` in names, with `/` between the parts, and at most 300 characters.** No spaces (use `-` or `_`), no accents, no other signs. Nexus must name the file in the viewer's one-file token, where a space or another sign breaks it; such a key is not shown (`object_key_not_scopable`, review M3, Q847).
5. **To change a model, upload it again under the same key.** Nexus sees the new content (its sha1), keeps the old version as a retired row, and orders a new conversion that replaces the old one.
6. **To remove a model, delete the object** (the bucket's owner does this, never Nexus). Nexus retires the file after its miss rule; nothing is deleted from Nexus.
7. **Revit and IFC files are models**, each converted to SVF2 by Autodesk for the viewer. Which of the two Innovo keeps in the buckets follows the model route bake-off (P2-60, `docs/proposals/phase2/model-route-bakeoff.md`): upload the IFC when you want both routes testable (route B, Nexus's own IFC viewer, would read the same IFC from the bucket; not built yet, ADR 0027). Other files (PDF) under a valid key are listed, not shown as models.

## Where to see what was not shown

`GET /v1/admin/integrations/health?sourceSystem=autodesk_oss` (the integration health page, model source "Autodesk Forge buckets"). Each line has the key and a fixed reason: `object_key_no_job_number`, `object_key_not_in_layout`, `object_key_not_scopable`, `several_models_for_building`, `bucket_not_readable`, `no_project_code_match` (no Nexus project has that job number), `translation_failed` (Autodesk's own status beside it, or `http_<status>` when Autodesk refused the order; Nexus orders it again after 1, 2 and 4 days, then stops until a new upload). The fix is always in the bucket: rename, move or upload again.
