# RPWDL lead filter (offline tool)

One HTML file that reads the official RPWDL ZIPs in the browser, filters them, exports CSV and saves the index file
(`rpwdl-index-RRRR-MM-DD.json.gz`) that the CRM can import; the CRM also reads the ZIPs directly. Nothing leaves the browser (`connect-src 'none'`).

```bash
python3 build.py   # writes dist/rpwdl-leadfilter.html (git-ignored) and prints its SHA-256
```

- `src/index.html` page skeleton, `src/styles.css`, `src/03-core.js` (parsing), `src/04-data.js` (store, filters, CSV,
  index file), `src/05-ui.js`, `src/dicts.json` and `src/func-tree.json` (official RPWDL dictionaries, no register records).
- The sources were recovered from the delivered v2 file: the build is byte-identical to it (294,853 bytes, SHA-256
  `fc2c90f19b3852dd105c53e24f200529a06d550b40718dcdc90d0144d553d939`). The original spec ("SPEC V2.x" in comments) and
  acceptance tests were lost.
- A change to the index file format must match `docs/CONTRACT.md` and the CRM import worker; a change to the extraction in
  `03-core.js` must be made in `app/src/features/import/register/extract.ts` too (a CRM unit test compares them).
