# Download an existing Office item as PDF (`graph-files get --pdf`)

PDF conversion is part of the existing `graph-files` files integration, not a
separate tool. The command downloads an existing OneDrive or SharePoint drive
item through Microsoft Graph's format=pdf conversion and saves a local PDF. It
does not require desktop Office, upload a document, delete cloud items, or
change permissions.

```sh
tsx scripts/graph-files.ts get 'Jelentesek/riport.docx' --pdf
tsx scripts/graph-files.ts get 'Jelentesek/riport.docx' --pdf --sharepoint
tsx scripts/graph-files.ts get --pdf -- '-furcsa-nev.docx'   # name starting with '-'; options go BEFORE --, everything after -- is a literal path
```

The remote path is addressed exactly like every other `graph-files get`:
percent-encoded segment by segment (spaces and accented characters included),
and — with `SHAREPOINT_FOLDERS` set — through the configured folder item ids.
A path outside the configured folders is refused locally before any network
call. There is no arbitrary drive-id or item-id entry point and no `--out`
path: the PDF lands in the download directory (`GRAPH_FILES_DOWNLOAD_DIR`,
default `store/graph-downloads`) as `<source-name>.pdf` (the final source
extension is replaced; `doc`, `docx`, `xls`, `xlsx`, `ppt`, `pptx`, `rtf`,
`odt` and the rest of the documented conversion sources are Graph's business,
not a local whitelist).

Credentials come from the existing shared gitignored `KEY=value` credentials
file (path: `MARVEEN_MAIL_CREDS`) with `TENANT_ID` / `CLIENT_ID` /
`CLIENT_SECRET` / optional `SHAREPOINT_SITE` / `SHAREPOINT_DRIVE_ID` /
`SHAREPOINT_FOLDERS` — the same file and app registration the mail, calendar
and files commands use. There is no second set of `GRAPH_TENANT_ID` /
`GRAPH_CLIENT_ID` / `GRAPH_CLIENT_SECRET_FILE` variables. Keep the file
readable only by its operator. Never pass a client secret or access token on
the command line. An administrator must provision the app's permissions and
any selected-site grant separately; this command grants nothing.

## Permissions (documented minimum vs. one measured case)

The [conversion endpoint](https://learn.microsoft.com/en-us/graph/api/driveitem-get-content-format?view=graph-rest-1.0)
(`GET .../content?format=pdf`) still documents **Files.ReadWrite.All** as the
least-privileged *application* permission (Sites.ReadWrite.All is higher); the
minimum *delegated* work-account permission is Files.Read. That documented
table is the broad app minimum; do not assume that `Files.Read.All` — or a
Sites.Selected *read* role alone — is a documented conversion permission.
[Selected scopes](https://learn.microsoft.com/en-us/graph/permissions-selected-overview)
need an explicit per-resource grant.

**One narrowly measured case (2026-12-02).** A dedicated synthetic DOCX
(8105 bytes) was converted on a test tenant whose app token had exactly the
`Sites.Selected` roles, with a read grant on the site provisioned by the
operator:

| Request | Result |
| --- | --- |
| Item metadata | 200 |
| Raw content (`/content`) | 302, then 200 |
| Item on a site outside the grant | 403 |
| PDF (`/content?format=pdf`) | 302, then 200, `application/pdf`, 92347 bytes, body starts with `%PDF-` |

Enumerating the app's grants returned 403, so the inventory above comes from
the operator's attestation, not from the app itself. This is a single
measurement: nothing was measured with `Files.SelectedOperations.Selected`,
and it is no guarantee for other tenants, other site grants, or other source
formats. Use the app registration the owner's administrator has already
scoped and verified, without broadening it or relying on automatic consent:
this command never requests a broader permission.

## Network behavior

The conversion request goes through the shared Graph client with the Bearer
token and `Accept: application/pdf`, with redirects followed manually: all
301/302/303/307/308 hops (up to five) are handled, and the preauthenticated
download URL is fetched fresh and unauthenticated — no Bearer header, no
cookies. An immediate 200 PDF response is accepted too. The first 1024 bytes
must contain the `%PDF-` header, and the received bytes are written exactly.
Each request and the body read are time-bounded. Error output is status-only;
it never contains API bodies, credentials, or signed download URLs. HTTP 403
means denied access (check app permissions and the site grant), 404 a missing
item, 406/415 an unsupported conversion format, and 400 a rejected request or
unsupported source format. A failed request or body read (network error,
timeout, abort) is reported as one fixed message, either the timeout/abort
one or a generic failure; the underlying error's text and code are not
shown. Microsoft's documentation still states a **2 MB**
source-size limit for conversion; no fallback behavior beyond the documented
endpoint exists here, and the limit itself was not measured.

## Output

The PDF is written only after the download is complete and validated: to an
exclusive mode-`0600` temporary sibling inside the download directory, then
atomically renamed to the final name. Directory and symlink destinations are
refused, output stays inside the download directory (realpath-checked), and
an existing file survives any conversion, download, validation, or write
failure. A normal failure removes the invocation's temporary file. Non-PDF
`get` behavior is unchanged.

Tests use synthetic PDFs and mocked HTTP only. They establish request shape,
redirect handling, error handling, and local file behavior. The single live
measurement above establishes that the conversion endpoint answered for that
one setup; it does not make the mock tests evidence of tenant authorization,
and neither proves Word-to-PDF rendering fidelity.
