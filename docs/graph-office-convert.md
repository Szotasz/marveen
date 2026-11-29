# Download an existing Office item as PDF

This standalone Node 22 helper converts an existing OneDrive or SharePoint
drive item through Microsoft Graph and saves a local PDF. It does not require
desktop Office, upload a document, delete cloud items, or change permissions.
It is independent of the proposed `graph-files` CLI in PR #2983.

```sh
node scripts/graph-office-convert.mjs --drive-id DRIVE_ID --item-id ITEM_ID --out ./result.pdf
node scripts/graph-office-convert.mjs --drive-id DRIVE_ID --path 'Documents/report.docx' --out ./result.pdf
node scripts/graph-office-convert.mjs --help
```

Pass a drive ID and exactly one item ID or literal drive-relative path.
Encode nothing yourself: the helper escapes each path segment, including
spaces and non-ASCII characters. Path mode accepts `doc`, `docx`, `dot`,
`dotx`, `dotm`, `xls`, `xlsx`, `xlsm`, `ppt`, `pptx`, `pps`, `ppsx`, `rtf`,
`odt`, `ods`, and `odp`, case insensitively. Item-ID mode leaves format
eligibility to Graph. The source must already exist in a drive the app can
access. This helper has no local-input upload mode.

Set these environment variables in the caller's environment:

| Variable | Purpose |
| --- | --- |
| `GRAPH_TENANT_ID` | Directory tenant identifier |
| `GRAPH_CLIENT_ID` | Application identifier |
| `GRAPH_CLIENT_SECRET_FILE` | UTF-8 file containing only the raw client secret |

Keep the secret file readable only by its operator, for example mode `0600`.
There is no automatic environment-file loading or mailbox-credential fallback.
Never pass a client secret or access token on the command line. The helper
uses the [app-only client-credentials flow](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-client-creds-grant-flow)
with the Graph `.default` scope. An administrator must provision the app's
permissions and any selected-site grant separately; this command grants nothing.

The [conversion endpoint](https://learn.microsoft.com/en-us/graph/api/driveitem-get-content-format?view=graph-rest-1.0)
uses `format=pdf` and normally returns a redirect to a short-lived,
preauthenticated download URL. The helper follows it without forwarding the
Graph Bearer header or cookies. It accepts an immediate PDF response too,
checks the PDF header, and preserves the downloaded bytes. HTTPS download
redirects are bounded to five hops. Requests have a 60-second timeout each;
there are no automatic retries. Error output contains fixed diagnostics and
HTTP statuses, never API bodies, credentials, or signed download URLs.

The output directory must already exist. A completed download is written to
an exclusive mode-`0600` temporary sibling and then atomically renamed over
the requested output. Existing output survives conversion/download/output
errors. Directory and symlink destinations and the secret-file path are
refused. A normal failure removes the invocation's temporary file; a forced
process kill can leave that local temporary file behind.

| Exit | Meaning |
| --- | --- |
| 0 | PDF written, or help displayed |
| 2 | Invalid arguments, configuration, path format, or local output preflight |
| 3 | Token acquisition failed |
| 4 | Conversion, download, response validation, or output write failed |

HTTP 403 identifies denied access and suggests checking app permissions and
the site grant; 404 identifies a missing item; 406/415 identify an unsupported
requested conversion format. A 400 response may indicate an unsupported source
format or another rejected request. Inspect app/site configuration separately;
this command does not dump potentially sensitive service error bodies.

Microsoft's conversion documentation still states a **2 MB** limit. This
helper does not impose that limit locally. A previously reported experiment
with an app-only selected-site grant converted 37 KB, 1.08 MB, and 3.04 MB
DOCX inputs in about 1.5 seconds each. That is a reported observation, not a
universal service guarantee or a result of this helper's mocked tests.
Service conversion can recompress embedded PNG images as JPEG and can change
layout or PDF title metadata. Compare important documents with their source;
desktop Word remains a separate manual fallback. No automatic fallback runs.

Tests use synthetic PDFs and mocked HTTP only. They establish request shape,
redirect handling, error handling, and local file behavior, rather than actual
tenant authorization or Word-to-PDF rendering fidelity.
