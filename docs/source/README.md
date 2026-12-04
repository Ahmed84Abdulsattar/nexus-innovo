# docs/source: client and vendor inputs (read-only)

These files are inputs. Nexus docs and code follow them. Agents read the markdown copies; the originals stay as delivered.

| Input | Original | Markdown copy (read this) | Status |
|---|---|---|---|
| DATOMS Public API reference | `datoms-api-v4-2026-10-21.pdf` ("Last updated: 21 Oct 2026", 33 pages, received 2026-12-04) | `datoms-api-v4.md` | **Current.** Gap analysis: `docs/scope/datoms-api-2026-10-21-gap.md` |
| DATOMS Public API reference (older) | `datoms-api-v4.pdf` (cover: "Last updated: 16 Sep 2026") | none | **Superseded** by the 21 Oct 2026 file. Kept for history. Do not use for new work |
| DATOMS parameter list | `datoms-parameters.xlsx` (12 Oct 2026) | `datoms-parameters.md` | Current. Appendix A of the 21 Oct reference lists the same keys (gap analysis section 9) |
| Client brief | `Nexus_by_Innovo.docx` | `brief.md` | Current |
| Structure sheet | `Nexus_Structure.xlsx` | `structure.md` | Current |
| Sprint plan | `Nexus_Phase1_Sprint_Plan.xlsx` | `backlog.md` | Current |

When DATOMS sends a newer reference, add it next to these files as `datoms-api-v4-<yyyy-mm-dd>.pdf`, keep the older ones, rewrite `datoms-api-v4.md` from the new PDF, update this table, and write a new gap analysis in `docs/scope/`.
