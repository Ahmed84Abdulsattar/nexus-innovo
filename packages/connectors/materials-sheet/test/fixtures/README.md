# Fixtures

Every other test file is made in the test run (`../helpers.ts`). This folder holds the two files that cannot be:

- `saved-by-excel.xlsx`: a **synthetic** materials list, written and saved by Microsoft Excel 16.0 (build 20625)
  on 2026-12-23 through automation, with "remove personal information" on. Its document properties hold no
  name and no company. It has what a store's file has and a hand-made file does not: a theme, docProps, a
  calculation chain, shared strings, Excel's own styles, a merged title row above the header, formulas with
  stored values, a date with a time, a text column typed as text (`007`), a drop-down over a whole column, a
  frozen pane, a hidden row and a hidden lookup sheet.
- `template-filled-in-excel.xlsx`: the default template of this package (`buildMaterialsTemplate`), opened in
  the same Excel on 2026-12-24, with one synthetic row typed in (`007`, `1E5`, a date) and saved the same way.
  It shows that Excel opens the hand-written template and keeps its text columns as text.

No real list of a store is ever stored here.
