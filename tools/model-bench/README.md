# @nexus/model-bench · the model route bake-off (P2-60)

A developer tool. It shows one building two ways and measures both the same way, so the faster route can be
chosen (Ahmed, 2026-12-28). It is never deployed and is in no image.

- **Route A:** the Autodesk viewer streams the SVF2 that Autodesk made from the model.
- **Route B:** the IFC file is converted once into That Open **Fragments**, and our own viewer shows it.

The method, the fairness notes and the numbers: `docs/proposals/phase2/model-route-bakeoff.md`.

## Commands

All from the repository root. `<model>` is a sample id (`duplex-a`, `clinic-architectural`, `clinic-plumbing`)
or a path to any `.ifc` file.

| Command                                                              | What it does                                                                                       |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `pnpm --filter @nexus/model-bench models:fetch [id …]`               | Downloads the public samples into `models/` (git-ignored). Size and SHA-256 are checked.           |
| `pnpm --filter @nexus/model-bench convert <model>`                   | Route B, once: IFC to `out/models/<id>/model.frag` and `storeys.json`. Prints time, memory, sizes. |
| `pnpm --filter @nexus/model-bench aps:prepare <model>`               | Route A, once: uploads the IFC to Autodesk and starts one SVF2 conversion. Prints the URN.         |
| `pnpm --filter @nexus/model-bench aps:prepare --urn <urn> --id <id>` | Route A on a model that exists already (a Forma file version). Nothing is uploaded.                |
| `pnpm --filter @nexus/model-bench serve`                             | The bench page on http://localhost:8790, to look at both routes.                                   |
| `pnpm --filter @nexus/model-bench bench [options]`                   | The measurement. Writes `out/results/<label>.json` and `.md`.                                      |
| `pnpm --filter @nexus/model-bench smoke <model>`                     | The CI check of route B: convert, open, check the marks.                                           |

`bench` options: `--models a,b` · `--routes a,b` · `--profiles laptop,mid-phone` · `--runs 5` · `--headed` (a
visible window: the real GPU) · `--software` (CI) · `--label name` · `--urn <urn>`.

## Route A needs the APS application

`aps:prepare`, `serve` and `bench` read `APS_CLIENT_ID` and `APS_CLIENT_SECRET` from the environment of the
command. They are never read from a file, printed, logged or written. Set them in the terminal for one session
(PowerShell):

```powershell
$env:APS_CLIENT_ID = '<client id>'; $env:APS_CLIENT_SECRET = '<client secret>'
```

`src/lib/aps.ts` is the only code in the repository that may ask Autodesk for a write scope or start a
conversion (ADR 0025 decision 2, P2-41a). A conversion costs Autodesk tokens once the free tier is over.

## Rules

- No model file, and nothing made from one, is committed: `models/` and `out/` are git-ignored.
- A downloaded file is untrusted data. It is only read as bytes, in its own folder.
- The server listens on 127.0.0.1 only. The port is 8790 (`BENCH_PORT` changes it). Never 3000, 5173 or 5671 to 5673.
- CI runs route B only and has no secret.

## Layout

```
src/lib/      samples (with licences), ifc-index (the floor list), convert, aps (route A's one-time step),
              server, proxy (the slow network of the "mid phone" profile), runner, stats, report
src/cli/      one file per command
web/          the bench page: main.ts (the shared controls), cut.ts (the floor cut rule of both routes),
              route-a.ts (Autodesk viewer), route-b.ts (That Open Components and Fragments)
test/         unit tests; fake-aps.ts is the fake Autodesk
```
