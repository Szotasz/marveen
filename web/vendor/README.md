# Libraries the dashboard loads

Unchanged files from the published npm packages, served by the dashboard itself. Do not edit them.

| File | Package | File in the package | sha256 |
|---|---|---|---|
| `xterm-5.5.0.css` | `@xterm/xterm` 5.5.0 | `css/xterm.css` | `ba8e6985669488981ccf40c0cefe3aba80722cb6c92de7ad628b0bd717faf2b6` |
| `xterm-5.5.0.js` | `@xterm/xterm` 5.5.0 | `lib/xterm.js` | `1f991ac3b4b283ebf96e60ae23a00a52765dd3a2e46fa6fdda9f1aab032f7495` |
| `addon-fit-0.10.0.js` | `@xterm/addon-fit` 0.10.0 | `lib/addon-fit.js` | `bdaefa370b1bfc42ee88d46fe6072400902a4d4b2d45cd93438dda9b23c97089` |
| `qrcode-generator-2.0.4.js` | `qrcode-generator` 2.0.4 | `dist/qrcode.js` | `79ec86f82856005b1c887905cfccfcfbec3821ca61c7fd5a952faa5f778f791c` |

All three packages are MIT licensed. The xterm licences are the `*.LICENSE.txt` files here. The `qrcode-generator`
package has no licence file; its copyright and licence stand at the top of the script.

To change a version: `npm pack <package>@<exact version>`, copy the file under a name with the new version, and update
`VENDOR_FILES` in `src/web/routes/static.ts`, `web/index.html`, this table and `ATTRIBUTIONS.md`.
`src/__tests__/dashboard-vendor-files.test.ts` compares the files with this table.
