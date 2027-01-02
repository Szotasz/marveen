#!/usr/bin/env python3
"""Calendar-invite and Drive-sharing approval gate (PreToolUse, fail-closed).

An event with attendees, a change to an existing event, an RSVP, a share or
permission change and a Drive access request all reach other people (an
invitation, a notification email, a new reader). Owner decision (Marveen
20966/20971): every such call needs a live, one-shot owner approval. Since
GCALAUTONOMY1219 a calendar call (category calendar_invite) follows that
category's autonomy level, read like email_send's (missing category or an
unreadable config: level 2; maxLevel caps it, locked keeps it at 1): level 1
denies, level 2 is the one-shot approval above, level 3 lets the call through
and writes one calendar_invite_sent action-log row, but ONLY when all hold:
the call creates a new event (CREATE_TOOLS: a change, a deletion or a reply
also notifies the event's existing guests, whom the call does not name), the
session is the main session (MARVEEN_MAIN_SESSION_ID, which only the main
launchers export, equals the install's MAIN_AGENT_ID, both trimmed; it is an
environment variable, so it marks the main session's process tree, and a
sub-agent launch unsets it), the hook payload's cwd resolves to the install
root, the call names at most 10 attendees across attendees, attendeeEmails,
addedAttendees and addedAttendeeEmails, and the row is written. Anything else
at level 3 falls back to level 2. A Drive share or permission change
(permission_change) always needs the approval, and DENIED_TOOLS, an unknown
tool and a non-[A-Za-z0-9_] key are denied at every level. The one exemption: creating an event with NO
attendees on the primary calendar (calendarId absent or exactly "primary"),
carrying only the plain event keys of EXEMPT_KEYS (no account alias, visibility,
guest flags or eventType: an outOfOffice/focusTime event auto-declines other
people's invites), from the main session only (its marker and the install-root
cwd, as for level 3), which only writes the owner's own calendar; a shared
calendar's readers would see it. With INTERNAL_APPROVALS=log the same event may
name a group calendar, with an action-log row (INTERNALAPPROVALS1222). A
sub-agent's plain event follows the level (GCALSUBNOATT1219). With several cocal
accounts "primary" is the FIRST account's primary calendar (cocal 2.8.1 build/index.js:2163-2168).

Scope is the tool name's suffix after the last `__`, so any server prefix is in
scope (mcp__google-drive__shareFile, mcp__calendar-google__create_event).
A name in neither table below is denied: a new write tool must be classified
here before it can run, never pass by default.

Three google-drive image tools upload a local image and can grant "anyone with
the link" read on it without a permission tool (PUBLIC_LINK_TOOLS,
GSHAREDFOLDERGATE1219, Marveen 105299): a call that makes the link public needs
the permission_change approval.

Every google-drive tool reaches the gate (GSHAREDFOLDERGATE1219, the matcher's
google-drive__.*) and is judged by GDRIVE_TOOLS, not by its suffix: a name not in
the table is denied, and a key outside the tool's measured key set asks for the
permission_change approval, so a server update cannot open a gap silently. A tool
that puts a new or existing file into a folder (G_PLACE) passes without an
approval only when it makes new content from the call itself and names one
folder ID, exactly, from the owner-written store/drive-allowed-folders.json or
the owner's work folder (the OWNER_DRIVE_FOLDER setting); a path, a missing
target, a local file or existing content always asks, unless the owner's
INTERNAL_APPROVALS setting is log or his DRIVE_WORK_WITHOUT_ASKING setting is on
or subfolders and internal_pass allows it, or with one exception
(DRIVELISTGZ1221, the owner's GO, Dani 48847): uploadFile of a PDF from a local
folder on store/drive-upload-sources.json into a folder on the allowed list
(not the work folder), as local_pdf_upload_ok reads it. The
drive-google server's known readers pass by name; its other tools are denied.
Tools that edit an existing file in place pass (a stated limit: the file's
sharing was decided when it was shared).

Every connectors.hu Google and iCloud calendar tool is judged by CONN_TOOLS
(GCALCONNGATE1224): its readers pass, a writer asks at level 2 and 3 alike with none
of the exemptions above (the call does not prove whose account or calendar it
writes), but for a rename and a new folder in a listed folder, which pass as on
google-drive. An unknown name or key is denied.

The approval binds the exact call: anchor = sha256 of the canonical JSON
{"op": <op>, "input": tool_input}. The owner's channel shows the approval's
DESCRIPTION, not its payload (src/web/routes/approvals.ts buildOwnerApprovalText),
so the gate generates an owner summary from the call and accepts only an
approval whose description holds that summary verbatim, and whose payload (if
the column exists) is the same canonical call. Consumption is atomic
(UPDATE ... WHERE consumed_at IS NULL, rowcount), like email-approval-gate.py.
Any input or DB problem is a deny (exit 2), never a pass.
"""
import base64
import hashlib
import json
import os
import re
import sqlite3
import stat
import sys
import threading
import time
import urllib.parse

_HERE = os.path.dirname(os.path.abspath(__file__))
_ROOT = os.path.dirname(os.path.dirname(_HERE))
# The install's own store, never one named by the environment (ENVRELAXGATE1104).
STORE_DIR = os.path.join(_ROOT, "store")
DB_PATH = os.path.join(STORE_DIR, "claudeclaw.db")
HELPER = os.path.join(_ROOT, "scripts", "marveen-api.sh")
CONFIG_PATH = os.path.join(STORE_DIR, "autonomy-config.json")
# Level 3 (GCALAUTONOMY1219): the most addresses one call may name without an approval.
MAX_ATTENDEES_L3 = 10
COUNTED_ATTENDEE_KEYS = ("attendees", "attendeeEmails", "addedAttendees", "addedAttendeeEmails")
# Same fixed window as the email gate and the dashboard (APPROVAL_WINDOW_S).
WINDOW_S = 1800
# GDECSTALECORE1218: a permission_change request lives 24 hours whatever number it is filed with (the dashboard's
# PERMISSION_CHANGE_TIMEOUT_S); the recipe prints that number so it does not read as 30 minutes. A calendar_invite
# request lives as long as the number says.
PERM_REQUEST_S = 24 * 3600
CAL_REQUEST_S = 1800
# strftime, not unixepoch(): the host python's SQLite can predate 3.38.
NOW_S = "CAST(strftime('%s','now') AS INTEGER)"

CAL = "calendar_invite"
PERM = "permission_change"
# suffix -> (op, category). camelCase = the old google-drive MCP; snake_case =
# the Google calendar / Drive MCPs.
WRITE_TOOLS = {
    "createCalendarEvent": ("gdrive.createCalendarEvent", CAL),
    "updateCalendarEvent": ("gdrive.updateCalendarEvent", CAL),
    "deleteCalendarEvent": ("gdrive.deleteCalendarEvent", CAL),
    "shareFile": ("gdrive.shareFile", PERM),
    "addPermission": ("gdrive.addPermission", PERM),
    "updatePermission": ("gdrive.updatePermission", PERM),
    "removePermission": ("gdrive.removePermission", PERM),
    "create_event": ("calendar.create_event", CAL),
    "update_event": ("calendar.update_event", CAL),
    "delete_event": ("calendar.delete_event", CAL),
    "respond_to_event": ("calendar.respond_to_event", CAL),
    "request_access": ("drive.request_access", PERM),
    # kebab-case = the catalog's @cocal/google-calendar-mcp (2.8.1); create-events is DENIED_TOOLS.
    "create-event": ("cocal.create-event", CAL),
    "update-event": ("cocal.update-event", CAL),
    "delete-event": ("cocal.delete-event", CAL),
    "respond-to-event": ("cocal.respond-to-event", CAL),
    "manage-accounts": ("cocal.manage-accounts", PERM),
}
# Denied even with an approval: every events[] item of cocal create-events may override
# calendarId, account, attendees, visibility and sendUpdates (build/index.js:5677-5720), so a
# one-level owner summary would state them falsely. One create-event per event instead.
DENIED_TOOLS = frozenset({"create-events"})
CREATE_TOOLS = frozenset({"createCalendarEvent", "create_event", "create-event"})
# Claude's own desktop control asks the user for a local app under the same suffix as Drive's request_access. It shares
# nothing, and it has its own dialog. Exact tool name and keys only: anything else still asks as a Drive request.
DESKTOP_ACCESS_TOOL = "mcp__computer-use__request_access"
DESKTOP_ACCESS_KEYS = frozenset({"apps", "reason", "clipboardRead", "clipboardWrite", "systemKeyCombos"})
# suffix -> (op, whether the call makes a public link). @piotr-agier/google-drive-mcp 2.16.0 dist/index.js:
# uploadImageToDrive grants role reader, type anyone when makePublic (:5758-5762); insertLocalImage takes makePublic,
# default false (:7772); insertSlidesLocalImage always passes makePublic true (:15056-15057); replaceSlideImage does
# with a localImagePath (:15135-15137), and with an imageUrl alone uploads nothing. Anything but an absent or false
# makePublic, or any localImagePath key, counts as public: a value the server would reject still asks.
PUBLIC_LINK_TOOLS = {
    "insertLocalImage": ("gdrive.insertLocalImage", lambda ti: ti.get("makePublic", False) is not False),
    "insertSlidesLocalImage": ("gdrive.insertSlidesLocalImage", lambda ti: True),
    "replaceSlideImage": ("gdrive.replaceSlideImage", lambda ti: "localImagePath" in ti),
}
# GSHAREDFOLDERGATE1219: every tool of @piotr-agier/google-drive-mcp 2.16.0 -> (class, its input keys). The class comes
# from the package's TOOL_META opKind (dist/index.js:15801-15941: read and admin -> G_READ, manage_accounts aside) and,
# for a write, from what it does: G_WRITE = WRITE_TOOLS (permission and calendar), G_PUBLIC = PUBLIC_LINK_TOOLS, G_PLACE = puts a file into a
# folder, G_COMMENT = a comment whose text can mention a third party, G_EDIT = edits an existing file in place, and
# G_ACCOUNT = manage_accounts (admin in TOOL_META, but add/remove/set_default change which Google account the tools act
# as: like cocal's manage-accounts, an approval; list only reads), G_DELETE = deleteItem (GDRIVEDELETEASK1220, Marveen
# 105662: it moves the item to the Drive trash, dist/index.js:4507-4531, so it asks). The keys are the inputSchema properties;
# scripts/__tests__/fixtures/google-drive-mcp-tools.json pins both (scripts/gdrive-mcp-fixture.py regenerates it).
G_READ, G_WRITE, G_PUBLIC, G_PLACE, G_COMMENT, G_EDIT, G_ACCOUNT, G_DELETE = (
    "read", "write", "public", "place", "comment", "edit", "account", "delete")
GDRIVE_TOOLS = {
    "addComment": (G_COMMENT, "commentText documentId endIndex matchInstance startIndex tabId textToFind"),
    "addDataValidation": (G_EDIT, "conditionType range showCustomUi spreadsheetId strict values"),
    "addDimensionGroup": (G_EDIT, "dimension endIndex sheetId spreadsheetId startIndex"),
    "addDocumentTab": (G_EDIT, "documentId title"),
    "addGoogleSheetConditionalFormat": (G_EDIT, "condition format range spreadsheetId"),
    "addNamedRange": (G_EDIT, "name range spreadsheetId"),
    "addPermission": (G_WRITE, "allowFileDiscovery domain emailAddress emailMessage fileId role sendNotificationEmail type"),
    "addSheet": (G_EDIT, "spreadsheetId title"),
    "addSpreadsheetSheet": (G_EDIT, "sheetTitle spreadsheetId"),
    "appendSpreadsheetRows": (G_EDIT, "range spreadsheetId valueInputOption values"),
    "applyParagraphStyle": (G_EDIT, "alignment avoidWidowAndOrphan borderBetween borderBottom borderLeft borderRight borderTop documentId endIndex ifRevisionId indentEnd indentFirstLine indentStart indexWithinParagraph keepLinesTogether keepWithNext matchInstance namedStyleType pageBreakBefore removeBorders removeShading shading spaceAbove spaceBelow startIndex tabId textToFind"),
    "applyTextStyle": (G_EDIT, "backgroundColor baselineOffset bold documentId endIndex fontFamily fontSize foregroundColor ifRevisionId italic linkUrl matchInstance startIndex strikethrough tabId textToFind underline"),
    "authGetStatus": (G_READ, "checkApis"),
    "authListScopes": (G_READ, ""),
    "authTestFileAccess": (G_READ, "fileId"),
    "autoResizeColumns": (G_EDIT, "endColumn sheetId spreadsheetId startColumn"),
    "autoResizeRows": (G_EDIT, "endRow sheetId spreadsheetId startRow"),
    "batchUpdateGoogleSheetValues": (G_EDIT, "spreadsheetId updates valueInputOption"),
    "bulkConvertFolderPdfs": (G_PLACE, "continueOnError folderId maxResults"),
    "convertPdfToGoogleDoc": (G_PLACE, "fileId newName parentFolderId"),
    "copyFile": (G_PLACE, "fileId newName parentFolderId"),
    "createCalendarEvent": (G_WRITE, "attachments attendees calendarId conferenceType description end location recurrence sendUpdates start summary visibility"),
    "createDocFromHTML": (G_PLACE, "html name parentFolderId"),
    "createFolder": (G_PLACE, "name parent"),
    "createFootnote": (G_EDIT, "content documentId endOfSegment ifRevisionId index tabId"),
    "createGoogleDoc": (G_PLACE, "content name parentFolderId"),
    "createGoogleSheet": (G_PLACE, "data name parentFolderId valueInputOption"),
    "createGoogleSlides": (G_PLACE, "name parentFolderId slides"),
    "createGoogleSlidesShape": (G_EDIT, "backgroundColor height pageObjectId presentationId shapeType width x y"),
    "createGoogleSlidesTextBox": (G_EDIT, "bold fontSize height italic pageObjectId presentationId text width x y"),
    "createParagraphBullets": (G_EDIT, "bulletPreset documentId endIndex ifRevisionId matchInstance startIndex tabId textToFind"),
    "createShortcut": (G_PLACE, "parentFolderId shortcutName targetFileId"),
    "createTextFile": (G_PLACE, "content name parentFolderId"),
    "deleteCalendarEvent": (G_WRITE, "calendarId eventId sendUpdates"),
    "deleteComment": (G_EDIT, "commentId documentId"),
    "deleteDimensionGroup": (G_EDIT, "dimension endIndex sheetId spreadsheetId startIndex"),
    "deleteGoogleSlide": (G_EDIT, "presentationId slideObjectId"),
    "deleteItem": (G_DELETE, "itemId"),
    "deleteRange": (G_EDIT, "documentId endIndex ifRevisionId matchInstance startIndex tabId textToFind"),
    "deleteSheet": (G_EDIT, "sheetId spreadsheetId"),
    "deleteSlideElement": (G_EDIT, "objectId presentationId"),
    "describeGoogleDocRange": (G_READ, "documentId endIndex matchInstance startIndex tabId textToFind"),
    "downloadFile": (G_READ, "exportMimeType fileId localPath overwrite"),
    "duplicateSlide": (G_EDIT, "presentationId slideObjectId"),
    "editTableCell": (G_EDIT, "alignment bold columnIndex documentId fontSize ifRevisionId italic rowIndex tabId tableStartIndex textContent"),
    "exportSlideThumbnail": (G_READ, "mimeType presentationId size slideObjectId"),
    "findAndReplaceInDoc": (G_EDIT, "documentId dryRun expectedCount findText ifRevisionId matchCase replaceText tabId"),
    "formatGoogleDocParagraph": (G_EDIT, "alignment avoidWidowAndOrphan borderBetween borderBottom borderLeft borderRight borderTop documentId endIndex ifRevisionId indentEnd indentFirstLine indentStart indexWithinParagraph keepLinesTogether keepWithNext matchInstance namedStyleType pageBreakBefore removeBorders removeShading shading spaceAbove spaceBelow startIndex tabId textToFind"),
    "formatGoogleDocText": (G_EDIT, "backgroundColor baselineOffset bold documentId endIndex fontFamily fontSize foregroundColor ifRevisionId italic linkUrl matchInstance startIndex strikethrough tabId textToFind underline"),
    "formatGoogleSheetCells": (G_EDIT, "backgroundColor horizontalAlignment range spreadsheetId verticalAlignment wrapStrategy"),
    "formatGoogleSheetNumbers": (G_EDIT, "pattern range spreadsheetId type"),
    "formatGoogleSheetText": (G_EDIT, "bold fontFamily fontSize foregroundColor italic range spreadsheetId strikethrough underline"),
    "formatGoogleSlidesParagraph": (G_EDIT, "alignment bulletStyle lineSpacing objectId presentationId"),
    "formatGoogleSlidesText": (G_EDIT, "bold endIndex fontFamily fontSize foregroundColor italic objectId presentationId startIndex strikethrough underline"),
    "getCalendarEvent": (G_READ, "calendarId eventId"),
    "getCalendarEvents": (G_READ, "calendarId maxResults orderBy query singleEvents timeMax timeMin"),
    "getComment": (G_READ, "commentId documentId"),
    "getDocumentInfo": (G_READ, "documentId"),
    "getGoogleDocContent": (G_READ, "documentId includeFormatting"),
    "getGoogleDocContentPaginated": (G_READ, "documentId includeFormatting limit offset"),
    "getGoogleDocImage": (G_READ, "documentId inlineObjectId outputFormat"),
    "getGoogleDocStyleSummary": (G_READ, "documentId tabId"),
    "getGoogleSheetCells": (G_READ, "fields includeEmpty maxBytes maxCells ranges sheetMetadata spreadsheetId"),
    "getGoogleSheetContent": (G_READ, "range spreadsheetId valueRenderOption"),
    "getGoogleSlidesContent": (G_READ, "presentationId slideIndex"),
    "getGoogleSlidesSpeakerNotes": (G_READ, "presentationId slideIndex"),
    "getRevisions": (G_READ, "fileId pageSize pageToken"),
    "getSlideElementInfo": (G_READ, "presentationId slideObjectId"),
    "getSpreadsheetInfo": (G_READ, "spreadsheetId"),
    "hideSheetDimension": (G_EDIT, "dimension endIndex sheetId spreadsheetId startIndex"),
    "insertImageFromUrl": (G_EDIT, "documentId height imageUrl index width"),
    "insertLocalImage": (G_PUBLIC, "documentId height index localImagePath makePublic uploadToSameFolder width"),
    "insertSheetDimension": (G_EDIT, "dimension endIndex inheritFromBefore sheetId spreadsheetId startIndex"),
    "insertSlidesImageFromUrl": (G_EDIT, "height imageUrl pageObjectId presentationId width x y"),
    "insertSlidesLocalImage": (G_PUBLIC, "height localImagePath pageObjectId presentationId width x y"),
    "insertSmartChip": (G_EDIT, "chipType documentId ifRevisionId index personEmail tabId"),
    "insertTable": (G_EDIT, "columns documentId ifRevisionId index rows tabId"),
    "insertText": (G_EDIT, "documentId ifRevisionId index matchInstance position tabId text textToFind"),
    "listCalendars": (G_READ, "showHidden"),
    "listComments": (G_READ, "documentId includeDeleted pageSize pageToken"),
    "listDimensionGroups": (G_READ, "sheetId spreadsheetId"),
    "listDocumentTabs": (G_READ, "documentId includeContent"),
    "listFolder": (G_READ, "folderId pageSize pageToken"),
    "listGoogleDocs": (G_READ, "maxResults orderBy query"),
    "listGoogleSheets": (G_READ, "maxResults orderBy query"),
    "listPermissions": (G_READ, "fileId"),
    "listSharedDrives": (G_READ, "pageSize pageToken"),
    "listSheets": (G_READ, "spreadsheetId"),
    "lockFile": (G_EDIT, "fileId ownerRestricted reason"),
    "manage_accounts": (G_ACCOUNT, "account_id action"),
    "mergeGoogleSheetCells": (G_EDIT, "mergeType range spreadsheetId"),
    "moveItem": (G_PLACE, "destinationFolderId itemId"),
    "moveSlideElement": (G_EDIT, "height objectId presentationId width x y"),
    "protectRange": (G_EDIT, "description range spreadsheetId warningOnly"),
    "readGoogleDoc": (G_READ, "documentId format maxLength tabId"),
    "readGoogleDocPaginated": (G_READ, "documentId format limit offset tabId"),
    "readSmartChips": (G_READ, "documentId"),
    "readTextFile": (G_READ, "fileId maxLength"),
    "removePermission": (G_WRITE, "emailAddress fileId permissionId"),
    "renameDocumentTab": (G_EDIT, "documentId tabId title"),
    "renameItem": (G_EDIT, "itemId newName"),
    "renameSheet": (G_EDIT, "newTitle sheetId spreadsheetId"),
    "reorderSlides": (G_EDIT, "insertionIndex presentationId slideObjectIds"),
    "replaceAllTextInSlides": (G_EDIT, "containsText expectedCount matchCase presentationId replaceText"),
    "replaceSlideImage": (G_PUBLIC, "imageObjectId imageUrl localImagePath presentationId replaceMethod"),
    "replyToComment": (G_COMMENT, "commentId documentId replyText resolve"),
    "restoreRevision": (G_EDIT, "confirm fileId revisionId"),
    "search": (G_READ, "orderBy pageSize pageToken query rawQuery"),
    "setColumnWidth": (G_EDIT, "endColumn pixelSize sheetId spreadsheetId startColumn"),
    "setElementText": (G_EDIT, "objectId presentationId text"),
    "setElementZOrder": (G_EDIT, "operation pageElementObjectIds presentationId"),
    "setGoogleSheetBorders": (G_EDIT, "bottom color innerHorizontal innerVertical left range right spreadsheetId style top width"),
    "setGoogleSlidesBackground": (G_EDIT, "backgroundColor pageObjectIds presentationId"),
    "setRowHeight": (G_EDIT, "endRow pixelSize sheetId spreadsheetId startRow"),
    "setSlideVisibility": (G_EDIT, "presentationId skipped slideObjectIds"),
    "shareFile": (G_WRITE, "emailAddress emailMessage fileId role sendNotificationEmail"),
    "showSheetDimension": (G_EDIT, "dimension endIndex sheetId spreadsheetId startIndex"),
    "styleDocTable": (G_EDIT, "backgroundColor borderBottom borderLeft borderRight borderTop columnIndex columnIndices columnSpan columnWidth contentAlignment documentId ifRevisionId minRowHeight padding removeBackground removeBorders rowIndex rowIndices rowSpan tabId tableStartIndex"),
    "styleGoogleSlidesShape": (G_EDIT, "backgroundColor objectId outlineColor outlineDashStyle outlineWeight presentationId"),
    "unlockFile": (G_EDIT, "fileId"),
    "updateCalendarEvent": (G_WRITE, "attachments attendees calendarId description end eventId location sendUpdates start summary"),
    "updateDimensionGroup": (G_EDIT, "collapsed depth dimension endIndex sheetId spreadsheetId startIndex"),
    "updateGoogleDoc": (G_EDIT, "content documentId ifRevisionId tabId"),
    "updateGoogleSheet": (G_EDIT, "data range spreadsheetId valueInputOption"),
    "updateGoogleSheetIfUnchanged": (G_EDIT, "dryRun expectedFingerprint guardRanges maxBytes maxCells spreadsheetId updates valueInputOption"),
    "updateGoogleSlides": (G_EDIT, "presentationId slides"),
    "updateGoogleSlidesSpeakerNotes": (G_EDIT, "notes presentationId slideIndex"),
    "updatePermission": (G_WRITE, "fileId permissionId role"),
    "updateTextFile": (G_EDIT, "content fileId name"),
    "uploadFile": (G_PLACE, "contentBase64 convertToGoogleFormat fileId localPath mimeType name parentFolderId"),
    "uploadPdfWithSplit": (G_PLACE, "localPath maxPagesPerChunk namePrefix parentFolderId split"),
}
GDRIVE_RX = re.compile(r"mcp__(?:.*[-_])?google-drive__.+")
# G_PLACE tool -> the key naming its target folder. A missing target is the server's own default (the root, or for
# copyFile the source's folder), which the gate cannot see.
PLACE_TARGET = {
    "createTextFile": "parentFolderId", "createFolder": "parent", "moveItem": "destinationFolderId",
    "copyFile": "parentFolderId", "uploadFile": "parentFolderId", "convertPdfToGoogleDoc": "parentFolderId",
    "bulkConvertFolderPdfs": "folderId", "uploadPdfWithSplit": "parentFolderId", "createShortcut": "parentFolderId",
    "createGoogleDoc": "parentFolderId", "createDocFromHTML": "parentFolderId", "createGoogleSheet": "parentFolderId",
    "createGoogleSlides": "parentFolderId",
}
# They place content that already exists (a file, a folder's PDFs, a shortcut to a file): always the approval (D6).
PLACE_EXISTING = frozenset({"moveItem", "copyFile", "convertPdfToGoogleDoc", "bulkConvertFolderPdfs", "createShortcut"})
# A local file's bytes are not in the anchor, only its path: an upload always asks (D5, GDRIVELOCALPATHSECRET1219).
LOCAL_FILE_KEYS = ("localPath", "localImagePath")
# Dani 6428393478 (2): the anchor binds the path, not the bytes, so the note says which file goes up.
LOCAL_UPLOAD_NOTE = "ok: helyi fajl feltoltese a Drive-ra (a hivas pillanataban az uton allo fajl megy fel)"
# Content the anchor binds in full; the owner summary shows its length and sha256, not the raw text.
CONTENT_KEYS = ("content", "contentBase64", "html", "data", "slides")
COMMENT_TEXT_KEYS = ("commentText", "replyText")
# The server adds an "account" key to every tool but its admin ones (2.16.0 dist withAccountParam, ADMIN_TOOLS = the
# TOOL_META "admin" tools). Dani 6428419843: it is a known key only as a string of the server's alias form
# (ALIAS_PATTERN); it picks a stored account, a new one comes only by manage_accounts add, which asks. Any other value
# (an array fans out on a read tool) is a key outside the table and asks.
GDRIVE_ADMIN_TOOLS = frozenset({"authGetStatus", "authListScopes", "authTestFileAccess", "manage_accounts"})
ACCOUNT_ALIAS_RX = re.compile(r"[a-z0-9][a-z0-9_-]{0,31}")  # fullmatch
# An address or a +name / @name mention in a comment notifies that person (D8, Marveen 105388; not measured live).
MENTION_RX = re.compile(r"[^\s@]+@[^\s@]+\.[^\s@]+|(?:^|\s)[+@]\S")
FOLDER_ID_RX = re.compile(r"[A-Za-z0-9_-]{10,100}")  # fullmatch
ALLOWED_FOLDERS_PATH = os.path.join(STORE_DIR, "drive-allowed-folders.json")
UPLOAD_SOURCES_PATH = os.path.join(STORE_DIR, "drive-upload-sources.json")
OVERRIDES_PATH = os.path.join(STORE_DIR, "config-overrides.json")
# drive_subfolder_of: over the server's own limit (drive-subfolder.ts DRIVE_SUBFOLDER_BUDGET_MS), under the hook's 10 s.
SUBFOLDER_WAIT_S = 7
# drive-google's measured readers, by name on that server only: the shared READ_ONLY suffix table mixes servers, so a
# drive-google writer named like another server's reader would pass there (Dani 47484). Anything else but
# request_access is denied: its write schemas are not inventoried, so no faithful owner summary exists (D4).
DRIVE_GOOGLE_RX = re.compile(r"mcp__(?:.*[-_])?drive-google__.+")
DRIVE_GOOGLE_READ = frozenset({
    "download_file_content", "get_file_metadata", "get_file_permissions", "get_shared_drive_metadata",
    "list_file_revisions", "list_recent_files", "list_shared_drives", "read_file_content", "search_files",
})
# GSHAREDFOLDERGATE1219: op -> category, for --render-block (the dashboard files an {op, input} payload, not a tool
# name): the WRITE_TOOLS ops, and every google-drive tool the hook asks about by its GDRIVE_TOOLS class (its op is
# "gdrive.<name>", permission_change). GDRIVE_ASK_OPS: those google-drive ops, op -> tool name; their block takes the
# notes gdrive_verdict gives, exactly as the hook's.
GDRIVE_ASK_OPS = {f"gdrive.{name}": name for name, (cls, _) in GDRIVE_TOOLS.items() if cls != G_WRITE}
# GCALCONNGATE1224: the connectors.hu tools, <connector>_<tool> on the shared endpoint whatever the server is called:
# connector -> tool -> (class, its input keys). C_READ reads; C_MAIL is judged by the mail gates; C_CAL asks as
# calendar_invite; the rest changes Drive and asks as permission_change, but for C_RENAME (as renameItem) and a C_FOLDER
# put into a listed folder (as createFolder). A name or, on a writer, a key outside the table is denied: the connector
# drops an unknown key without a word, so the owner would approve something that does not happen. On the endpoint of one
# connector the tools carry no connector name: the writers are known there by their own names (CONN_BARE).
C_READ, C_MAIL, C_CAL, C_SHARE, C_UPLOAD, C_CONTENT, C_FOLDER, C_MOVE, C_RENAME, C_TRASH = (
    "read", "mail", "calendar", "share", "upload", "content", "folder", "move", "rename", "trash")
CONN_TOOLS = {
    "google_workspace": {
        **{name: (C_READ, None) for name in (
            "list_accounts", "list_drive_files", "search_drive_files", "get_drive_file", "get_drive_file_content",
            "get_drive_file_export", "list_calendars", "list_calendar_events", "get_calendar_event", "get_calendar_freebusy",
            "list_gmail_messages", "search_gmail_messages", "get_gmail_message", "list_gmail_labels",
            "list_gmail_attachments", "get_gmail_attachment")},
        "send_gmail_message": (C_MAIL, None),
        "create_calendar_event": (C_CAL, "account summary description location start end attendees calendarId"),
        "update_calendar_event": (C_CAL, "account eventId summary description location start end calendarId"),
        "delete_calendar_event": (C_CAL, "account eventId calendarId"),
        "share_drive_file": (C_SHARE, "account fileId email role type domain"),
        "create_drive_folder": (C_FOLDER, "account name parentId"),
        "upload_drive_file": (C_UPLOAD, "account name mimeType content contentEncoding parentId convertTo"),
        "update_drive_file_content": (C_CONTENT, "account fileId mimeType content contentEncoding newName"),
        "move_drive_file": (C_MOVE, "account fileId newParentId"),
        "rename_drive_file": (C_RENAME, "account fileId newName"),
        "delete_drive_file": (C_TRASH, "account fileId permanent"),
    },
    "icloud_calendar": {
        **{name: (C_READ, None) for name in ("list_calendars", "list_events", "get_event", "get_free_slots")},
        "create_event": (C_CAL, "calendar_href summary start end description location all_day uid"),
    },
}
CONN_RX = re.compile(r"mcp__.+?__(" + "|".join(CONN_TOOLS) + r")_(.+)")
CONN_BARE = frozenset(n for n, (cls, _) in CONN_TOOLS["google_workspace"].items() if cls not in (C_READ, C_MAIL))
# op -> (connector, tool), for --render-block
CONN_ASK_OPS = {f"connectors.{c}_{n}": (c, n) for c, tools in CONN_TOOLS.items()
                for n, (cls, _) in tools.items() if cls not in (C_READ, C_MAIL, C_RENAME)}
# Exactly one identifier, so the call is the one the owner reads; anything else is denied.
CONN_ID_KEYS = {"fileId": FOLDER_ID_RX, "newParentId": FOLDER_ID_RX, "eventId": re.compile(r"[A-Za-z0-9_-]{1,1024}")}
CONN_ROLES = frozenset({"reader", "commenter", "writer", "owner"})
# The connector never asks for a notification, so Google's default holds (googleapis 191.0.0, the calendar_v3 and
# drive_v3 parameter notes: sendUpdates, sendNotificationEmail).
CONN_CAL_NOTIFY = "a connector nem ker ertesitest; a Google alapertelme: nem kuld, de nehany level igy is kimehet"
CONN_SHARE_NOTIFY = "a Google ertesito levelet kuld a cimzettnek, a connector ezt nem tudja kikapcsolni"
CONN_PAYLOAD_MAX = 32 * 1024  # the dashboard files no larger call (src/web/gate-block-render.ts GATE_PAYLOAD_MAX_BYTES)
GATE_OPS = {**{op: cat for op, cat in WRITE_TOOLS.values()}, **{op: PERM for op in GDRIVE_ASK_OPS},
            **{op: CAL if CONN_TOOLS[c][n][0] == C_CAL else PERM for op, (c, n) in CONN_ASK_OPS.items()}}
# readOnlyHint tools of the measured schemas, plus the old MCP's calendar/permission reads.
READ_ONLY = frozenset({
    "list_events", "get_event", "list_calendars", "suggest_time", "search_events",
    "download_file_content", "get_file_metadata", "get_file_permissions",
    "get_shared_drive_metadata", "list_file_revisions", "list_recent_files",
    "list_shared_drives", "read_file_content", "search_files",
    "getCalendarEvent", "getCalendarEvents", "listCalendars", "listPermissions",
    "list-events", "get-event", "search-events", "get-freebusy", "list-calendars", "list-colors",
    "get-current-time",
})
# A top-level key is printed raw as a summary label: anything else could forge a line.
KEY_RE = re.compile(r"[A-Za-z0-9_]+")  # used with fullmatch: `$` also matches before a final \n
ATTENDEE_KEYS = ("attendees", "attendeeEmails")
# The only keys an approval-free create may carry: anything else (eventType outOfOffice/focusTime
# auto-declines other people's invites, conferenceData, guest flags...) can reach a third party.
EXEMPT_KEYS = frozenset(ATTENDEE_KEYS) | {"summary", "description", "location", "start", "end", "startTime",
                                           "endTime", "timeZone", "colorId", "reminders", "transparency",
                                           "calendarId"}
# Notification default of EVERY write op, from the schema the server really parses, shown when
# the call omits the field; None = no default there (or no notification field). The test requires
# one entry per WRITE_TOOLS op. Sources: google-drive MCP tool schemas (sendUpdates "default:
# none"); the Google calendar MCP schema (notificationLevel "Default: ALL" / "EXTERNAL_ONLY");
# @cocal/google-calendar-mcp 2.8.1 build/index.js (update-event :5759 and delete-event :5839
# .default("all"), respond-to-event :5884 "Default is 'none'", create-event optional, no default);
# google-drive 2.13.0 dist/index.js zod schemas, which the advertised inputSchema does not show:
# ShareFileSchema :3228 sendNotificationEmail .default(true), AddPermissionSchema :3191 .default(false).
NOTIFY_DEFAULT = {
    "gdrive.createCalendarEvent": "none", "gdrive.updateCalendarEvent": "none",
    "gdrive.deleteCalendarEvent": "none", "gdrive.shareFile": "true", "gdrive.addPermission": "false",
    "gdrive.updatePermission": None, "gdrive.removePermission": None,
    "calendar.create_event": "ALL", "calendar.update_event": "ALL", "calendar.delete_event": "ALL",
    "calendar.respond_to_event": "EXTERNAL_ONLY", "drive.request_access": None,
    "cocal.create-event": None, "cocal.update-event": "all",
    "cocal.delete-event": "all", "cocal.respond-to-event": "none", "cocal.manage-accounts": None,
}

# Keys summary_block prints under their own label (start/startTime aside).
SHOWN_KEYS = ("calendarId", "eventId", "fileId", "permissionId", "summary", "attendees",
              "attendeeEmails", "addedAttendees", "addedAttendeeEmails", "removedAttendeeEmails",
              "emailAddress", "domain", "sendUpdates", "notificationLevel", "sendNotificationEmail",
              "role", "type", "responseStatus", "emailMessage")

BLOCK_START = "[NAPTAR-KAPU OSSZEFOGLALO]"
BLOCK_END = "[/NAPTAR-KAPU OSSZEFOGLALO]"


def deny(msg):
    sys.stderr.write(f"NAPTAR/MEGOSZTAS JOVAHAGYASI KAPU: TILTVA.\n{msg}\n")
    sys.exit(2)


def _empty(v):
    return v is None or (isinstance(v, (list, str, dict)) and len(v) == 0)


def canonical(op, tool_input):
    return json.dumps({"op": op, "input": tool_input}, ensure_ascii=False,
                      sort_keys=True, separators=(",", ":"))


def _show(v):
    # JSON-quoted and ASCII-escaped, so no newline or U+2028/U+2029/U+0085 in a
    # value can forge a summary line; the anchor (canonical) is not affected.
    # Sorted keys: the dashboard renders the filed (sorted canonical) payload, so a nested object must read the same
    # whatever key order the call used (GSHAREDFOLDERGATE1219).
    return json.dumps(v, ensure_ascii=True, sort_keys=True)


def _addresses(v):
    # The whole attendee object: displayName, comment, additionalGuests reach the invitee too.
    if not isinstance(v, list) or not v:
        return _show(v)  # an empty list stays visible as []
    return ", ".join(_show(a) for a in v)


def _digest(v):
    text = v if isinstance(v, str) else json.dumps(v, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return f"{len(text)} karakter, sha256 {hashlib.sha256(text.encode('utf-8')).hexdigest()}"


def summary_block(op, ti, anchor, notes=(), gdrive=False, notify_line=None):
    lines = [BLOCK_START, f"muvelet: {op}", *notes]
    for key, label in (("calendarId", "naptar"), ("eventId", "esemeny"), ("fileId", "fajl"),
                       ("permissionId", "jogosultsag"), ("summary", "cim")):
        if key in ti:
            lines.append(f"{label}: {_show(ti[key])}")
    start = ti.get("startTime", ti.get("start"))
    if start is not None:
        lines.append(f"kezdes: {_show(start)}")
    for key, label in (("attendees", "resztvevok"), ("attendeeEmails", "resztvevok"),
                       ("addedAttendees", "uj resztvevok"), ("addedAttendeeEmails", "uj resztvevok"),
                       ("removedAttendeeEmails", "eltavolitott resztvevok"),
                       ("emailAddress", "cimzett"), ("domain", "domain")):
        if key in ti:  # an empty list on an update removes every guest and notifies them
            lines.append(f"{label}: {_addresses(ti[key])}")
    notify = [k for k in ("sendUpdates", "notificationLevel", "sendNotificationEmail") if k in ti]
    if notify_line is not None:  # a connectors.hu call: conn_verdict says who is notified
        lines.append(f"ertesites: {notify_line}")
    elif notify:
        lines.append("ertesites: " + ", ".join(f"{k}={_show(ti[k])}" for k in notify))
    elif NOTIFY_DEFAULT.get(op) is not None:
        lines.append(f"ertesites: (nincs megadva, alapertek: {NOTIFY_DEFAULT[op]})")
    else:
        lines.append("ertesites: (nincs megadva, nincs a semaban)")
    for key, label in (("role", "szerep"), ("type", "tipus"), ("responseStatus", "valasz"),
                       ("emailMessage", "uzenet")):
        if key in ti:
            lines.append(f"{label}: {_show(ti[key])}")
    if str(ti.get("type", "")).lower() in ("anyone", "domain") or str(ti.get("visibility", "")).lower() == "public":
        lines.append("NYILVANOS")
    # Every other field (description, responseComment, location, endTime...) is
    # outgoing content the anchor binds, so the owner must see it too.
    shown = set(SHOWN_KEYS) | {"startTime" if "startTime" in ti else "start"}
    if gdrive:  # a google-drive tool the gate asks about by its class: on any other op these stay mezo lines
        if "account" in ti:  # the account the call acts as (Dani 6428419843 (2)); no line without the key
            lines.append(f"fiok: {_show(ti['account'])}")
            shown.add("account")
        for key in LOCAL_FILE_KEYS:
            if key in ti:
                lines.append(f"helyi fajl: {_show(ti[key])}")
                shown.add(key)
        for key in CONTENT_KEYS:
            if key in ti:
                lines.append(f"tartalom.{key}: {_digest(ti[key])}")
                shown.add(key)
    for key in sorted(k for k in ti if k not in shown):
        lines.append(f"mezo.{key}: {_show(ti[key])}")  # prefixed: a key named like a label is not a gate line
    lines += [f"horgony: {anchor}", BLOCK_END]
    return "\n".join(lines)


def recipe(op, ti, notes=(), gdrive=False, notify_line=None):
    """(canonical JSON, anchor, owner summary block) of one call. The hook's deny recipe and --render-block both take
    it from here, so the dashboard checks a filed request against the very block this gate will look for."""
    canon = canonical(op, ti)
    anchor = hashlib.sha256(canon.encode("utf-8")).hexdigest()
    return canon, anchor, summary_block(op, ti, anchor, notes, gdrive, notify_line)


def is_public(block):
    """Whether the block has a NYILVANOS line (an anyone/domain share, a public visibility, an image upload with a public
    link): read from the block itself, so the card's warning and the block the owner reads cannot part. Only the gate
    writes a line that starts so: a field's value is a JSON-quoted mezo line."""
    return any(line == "NYILVANOS" or line.startswith("NYILVANOS:") for line in block.split("\n"))


def _no_constant(name):
    raise ValueError(f"non-finite number literal {name}")


def _unique_pairs(pairs):
    out = {}
    for k, v in pairs:
        if k in out:
            raise ValueError(f"duplicate key {k!r}")
        out[k] = v
    return out


def render_block(raw):
    """--render-block (GSHAREDFOLDERGATE1219): the dashboard's check of a filed request. `raw` is the request's stored
    action_payload, byte for byte. Returns {"ok": true, category, anchor, block, canon, public} or {"ok": false, code,
    detail}; code is one of bad_payload, unknown_op, bad_key, not_gated, internal. Reads no DB and no level; the files it
    may read are the allowed-folder list and the owner's work folder (read_allowed_folders, read_owner_work_folder), for
    a placement, as the hook does."""
    def no(code, detail):
        return {"ok": False, "code": code, "detail": detail}
    try:
        # NaN/Infinity and a repeated key are refused, so the JS and the python reading cannot part (Dani 47607 K2).
        p = json.loads(raw.decode("utf-8"), parse_constant=_no_constant, object_pairs_hook=_unique_pairs)
    except (UnicodeDecodeError, ValueError) as exc:
        return no("bad_payload", f"not a JSON object: {exc}")
    if not isinstance(p, dict) or set(p) != {"op", "input"}:
        return no("bad_payload", "the payload is not exactly {op, input}")
    op, ti = p["op"], p["input"]
    if not isinstance(op, str) or not isinstance(ti, dict):
        return no("bad_payload", "op is not a string or input is not an object")
    if op not in GATE_OPS:
        return no("unknown_op", f"not an op of this gate: {_show(op)}")
    bad_keys = [k for k in ti if not KEY_RE.fullmatch(k)]
    if bad_keys:
        return no("bad_key", f"an input key is not [A-Za-z0-9_]: {_show(bad_keys[:3])}")
    category, notes, gdrive, notify_line = GATE_OPS[op], (), False, None
    if op in CONN_ASK_OPS:
        verdict = conn_verdict(*CONN_ASK_OPS[op], ti)
        if verdict[0] == "deny":
            return no("unknown_op", f"the gate denies this call even with an approval: {verdict[1]}")
        if verdict[0] != "ask":
            return no("not_gated", "the gate lets this call through without an approval (an allowed folder)")
        notes, gdrive, notify_line = verdict[1], True, verdict[2]
    if op in GDRIVE_ASK_OPS:  # the hook's own verdict on the call: "ask" with its notes, else no approval is needed
        verdict = gdrive_verdict(GDRIVE_ASK_OPS[op], ti)
        if verdict[0] != "ask":
            return no("not_gated", "the gate lets this call through without an approval (no public link, an allowed "
                      "folder, or a reading call)")
        notes, gdrive = verdict[1], True
    try:
        canon, anchor, block = recipe(op, ti, notes, gdrive, notify_line)
    except UnicodeEncodeError as exc:  # a lone surrogate: the hook could never hash this call either
        return no("bad_payload", f"not encodable as UTF-8: {exc.reason}")
    return {"ok": True, "category": category, "anchor": anchor, "block": block, "canon": canon,
            "public": is_public(block)}


def render_main():
    """Exactly one ASCII JSON line on stdout and exit 0, whatever happens: the dashboard reads anything else as a
    broken renderer."""
    try:
        out = render_block(sys.stdin.buffer.read())
    except Exception as exc:  # noqa: BLE001
        out = {"ok": False, "code": "internal", "detail": repr(exc)[:200]}
    sys.stdout.write(json.dumps(out, ensure_ascii=True) + "\n")
    sys.stdout.flush()
    return 0


def _payload_matches(raw, expected):
    try:
        p = json.loads(raw)
    except (TypeError, ValueError):
        return False
    return isinstance(p, dict) and json.dumps(p, ensure_ascii=False, sort_keys=True,
                                              separators=(",", ":")) == expected


def find_and_consume(category, anchor, block, canon):
    """(verdict, detail): allowed | mismatch | race | pending | consumed |
    expired | none. Raises on any DB problem (the caller denies)."""
    if not os.path.exists(DB_PATH):
        raise OSError(f"approvals DB hianyzik ({DB_PATH})")
    con = sqlite3.connect(DB_PATH, timeout=5)
    try:
        con.execute("PRAGMA busy_timeout=5000")
        cols = {r[1] for r in con.execute("PRAGMA table_info(approvals)")}
        payload_col = "action_payload" if "action_payload" in cols else "NULL"
        rows = con.execute(
            f"SELECT id, action_description, {payload_col} FROM approvals"
            " WHERE category=? AND status='approved' AND content_hash=? AND consumed_at IS NULL"
            f" AND resolved_at >= {NOW_S}-? ORDER BY resolved_at DESC",
            (category, anchor, WINDOW_S)).fetchall()
        for rid, desc, payload in rows:
            if block not in (desc or ""):
                continue
            if payload_col != "NULL" and not _payload_matches(payload, canon):
                continue
            # status again: an owner who revokes between the SELECT and here must win
            cur = con.execute(f"UPDATE approvals SET consumed_at={NOW_S}"
                              " WHERE id=? AND status='approved' AND consumed_at IS NULL", (rid,))
            con.commit()
            return ("allowed", rid) if cur.rowcount > 0 else ("race", rid)
        if rows:
            return ("mismatch", rows[0][0])
        for verdict, cond in (
            ("pending", "status='pending'"),
            ("consumed", "status='approved' AND consumed_at IS NOT NULL"),
            ("expired", f"status='approved' AND consumed_at IS NULL AND resolved_at < {NOW_S}-{int(WINDOW_S)}"),
        ):
            hit = con.execute(f"SELECT id FROM approvals WHERE category=? AND content_hash=? AND {cond} LIMIT 1",
                              (category, anchor)).fetchone()
            if hit:
                return (verdict, hit[0])
        return ("none", None)
    finally:
        con.close()


def read_allowed_folders():
    """The owner-written folder IDs of store/drive-allowed-folders.json, {"folders": [{"id": ..., "note": ...}]}.
    Empty on any problem with the file (missing, unreadable, another shape, an extra key, a non-ID or a repeated
    id): fail-closed, every placement then asks. No tool or script writes it (db-write-gate PROTECTED_INSTALL_PATHS)."""
    try:
        with open(ALLOWED_FOLDERS_PATH, encoding="utf-8") as fh:
            data = json.load(fh)
        if not isinstance(data, dict) or set(data) != {"folders"} or not isinstance(data["folders"], list):
            return frozenset()
        ids = []
        for e in data["folders"]:
            if not isinstance(e, dict) or "id" not in e or not set(e) <= {"id", "note"}:
                return frozenset()
            fid = e["id"]
            if not isinstance(fid, str) or not FOLDER_ID_RX.fullmatch(fid) or fid in ids:
                return frozenset()
            if not isinstance(e.get("note", ""), str):
                return frozenset()
            ids.append(fid)
        return frozenset(ids)
    except Exception:  # noqa: BLE001 -- an unreadable list is the empty list
        return frozenset()


def read_upload_sources():
    """DRIVELISTGZ1221: the local folders of store/drive-upload-sources.json, {"sources": [{"path": ..., "note": ...}]},
    each as its real path. Empty on any problem with the file (missing, unreadable, another shape, an extra key, a path
    that is not absolute, a repeated path): fail-closed, every local file then asks. A row whose stored path is no
    longer its own real path (a folder replaced by a link since) does not count. Written by the server on the owner's
    Gromzo approval (src/web/drive-folder-allow-approval.ts); no tool or script writes it (db-write-gate)."""
    try:
        with open(UPLOAD_SOURCES_PATH, encoding="utf-8") as fh:
            data = json.load(fh)
        if not isinstance(data, dict) or set(data) != {"sources"} or not isinstance(data["sources"], list):
            return ()
        paths = []
        for e in data["sources"]:
            if not isinstance(e, dict) or "path" not in e or not set(e) <= {"path", "note"}:
                return ()
            p = e["path"]
            if not isinstance(p, str) or not p.startswith("/") or "\0" in p or p in paths:
                return ()
            if not isinstance(e.get("note", ""), str):
                return ()
            paths.append(p)
        return tuple(p for p in paths if os.path.realpath(p) == p and os.path.isdir(p))
    except Exception:  # noqa: BLE001 -- an unreadable list is the empty list
        return ()


# DRIVELISTGZ1221: the only keys an uploadFile from a source folder may carry (Dani 48847: no fileId, no contentBase64,
# no account, no convertToGoogleFormat; a mimeType only as "application/pdf").
LOCAL_PDF_KEYS = frozenset({"localPath", "parentFolderId", "name", "mimeType"})


def local_pdf_upload_ok(name, ti):
    """DRIVELISTGZ1221 (the owner's GO, Marveen 48754; the shape: Geri 48834, Dani 48847): True only for uploadFile of a
    PDF from a listed source folder into a listed target folder, all of:
      - the keys are a subset of LOCAL_PDF_KEYS, with localPath and parentFolderId; mimeType absent or "application/pdf";
      - parentFolderId is a folder ID on store/drive-allowed-folders.json (the owner's work folder does not count);
      - localPath is absolute, and its real path is under a folder of store/drive-upload-sources.json;
      - the name the file gets on Drive (`name`), when given, is a string ending in .pdf (any case);
      - the real path's name ends in .pdf (any case), and the file, opened with O_NOFOLLOW | O_NONBLOCK, is a regular
        file (fstat of the open descriptor) whose first five bytes, read from that descriptor, are %PDF-.
    Anything else, and any error, is False (the call asks). Stated limits: the gate sees the path and the first bytes,
    not the bytes the server uploads (the file can change in between, as for every local upload); %PDF- is a type
    filter, not a content check; a hard link is not resolved by realpath. The ban on secret sources (db-write-gate)
    runs on its own and is not loosened here."""
    try:
        if name != "uploadFile" or not set(ti) <= LOCAL_PDF_KEYS or "localPath" not in ti or "parentFolderId" not in ti:
            return False
        if "mimeType" in ti and ti["mimeType"] != "application/pdf":
            return False
        if "name" in ti and (not isinstance(ti["name"], str) or not ti["name"].lower().endswith(".pdf")):
            return False
        target = ti["parentFolderId"]
        if not isinstance(target, str) or not FOLDER_ID_RX.fullmatch(target) or target not in read_allowed_folders():
            return False
        lp = ti["localPath"]
        if not isinstance(lp, str) or not lp.startswith("/") or "\0" in lp:
            return False
        real = os.path.realpath(lp)
        if not any(os.path.commonpath([real, src]) == src for src in read_upload_sources()):
            return False
        if not os.path.basename(real).lower().endswith(".pdf"):
            return False
        fd = os.open(real, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
        try:
            if not stat.S_ISREG(os.fstat(fd).st_mode):
                return False
            return os.read(fd, 5) == b"%PDF-"
        finally:
            os.close(fd)
    except Exception:  # noqa: BLE001 -- any doubt asks
        return False


def read_owner_work_folder():
    """GSHAREDFOLDERGATE1219 D2 (the owner, 2026-12-20: the work folder is an exception already): the OWNER_DRIVE_FOLDER
    folder ID as store/config-overrides.json holds it, or None. The key is overrides-only (its registry `loosens`,
    src/config-registry.ts): only an owner session sets it through the Settings route (src/web/routes/settings.ts), or
    the server after the owner approved a setting_change in the Gromzo app (src/web/setting-change-approval.ts,
    GSETTINGGROMZO1220); no tool or script writes the file (db-write-gate PROTECTED_INSTALL_PATHS), and a .env line never counts, so none is
    read here. Any problem (missing or unreadable file, another shape, a value that is not one folder ID): None, the
    placement asks. Read apart from the list, so a damaged list does not drop the work folder, nor the other way round."""
    try:
        with open(OVERRIDES_PATH, encoding="utf-8") as fh:
            data = json.load(fh)
        v = data.get("OWNER_DRIVE_FOLDER") if isinstance(data, dict) else None
        if isinstance(v, str) and FOLDER_ID_RX.fullmatch(v.strip()):
            return v.strip()
    except Exception:  # noqa: BLE001 -- an unreadable setting is no exception
        pass
    return None


def gdrive_verdict(name, ti):
    """A google-drive tool by its GDRIVE_TOOLS class: None (not in the table), ("pass",), ("write",) for the
    WRITE_TOOLS path, or ("ask", notes) for the permission_change approval, the notes saying why."""
    entry = GDRIVE_TOOLS.get(name)
    if entry is None:
        return None
    cls, keys = entry
    if cls == G_WRITE:
        return ("write",)
    extra = sorted(k for k in ti if k not in keys.split() and not (
        k == "account" and name not in GDRIVE_ADMIN_TOOLS and isinstance(ti[k], str) and ACCOUNT_ALIAS_RX.fullmatch(ti[k])))
    if extra:
        return ("ask", [f"ok: a {name} hivasaban a kapu tablajan kivuli kulcs all ({_show(extra[:5])}): "
                        "a szerver ujabb lehet, mint a kapu meresei"])
    if cls == G_PUBLIC:
        if PUBLIC_LINK_TOOLS[name][1](ti):
            return ("ask", ['NYILVANOS: a feltoltott kep "barki, akinek megvan a link" olvasasi jogot kap'])
        if "localImagePath" in ti:
            return ("ask", [LOCAL_UPLOAD_NOTE])
        return ("pass",)
    if cls == G_ACCOUNT:
        if ti.get("action") == "list":
            return ("pass",)
        return ("ask", ["ok: Google-fiok hozzaadasa, eltavolitasa vagy alapertelmezett fiok valtasa"])
    if cls == G_DELETE:
        return ("ask", ["ok: torles: az elem (fajl vagy mappa) a Drive lomtarba kerul, onnan visszaallithato"])
    if cls == G_COMMENT:
        texts = [ti[k] for k in COMMENT_TEXT_KEYS if k in ti]
        if any(not isinstance(t, str) or MENTION_RX.search(t) for t in texts):
            return ("ask", ["ok: a megjegyzesben cim vagy +/@ emlites all, ami harmadik felet ertesithet"])
        return ("pass",)
    if cls != G_PLACE:
        return ("pass",)  # G_READ; G_EDIT writes a file that already sits where it is (a stated limit)
    key = PLACE_TARGET[name]
    target = ti.get(key)
    present = not _empty(target)
    tline = f"cel ({key}): " + (_show(target) if present else "(nincs megadva, a szerver alapertelmezett helye)")
    if any(k in ti for k in LOCAL_FILE_KEYS):
        if local_pdf_upload_ok(name, ti):
            return ("pass",)
        return ("ask", [tline, LOCAL_UPLOAD_NOTE])
    if name in PLACE_EXISTING:
        return ("ask", [tline, "ok: meglevo tartalom kerul a celmappaba"])
    fid = ti.get("fileId")
    if (name == "uploadFile" and key not in ti and "convertToGoogleFormat" not in ti
            and isinstance(fid, str) and fid.strip()):
        return ("pass",)  # a new version of an existing file, which stays where it is
    if not present:
        return ("ask", [tline, "ok: nincs celmappa megadva"])
    if not isinstance(target, str) or not FOLDER_ID_RX.fullmatch(target):
        notes = [tline, "ok: a cel nem mappa-ID (ut, URL, root vagy mas alak)"]
        if isinstance(target, str) and "/" in target:
            notes.append("UT: a szerver a hianyzo mappakat letre is hozhatja")
        return ("ask", notes)
    if target in read_allowed_folders() or target == read_owner_work_folder():
        return ("pass",)
    return ("ask", [tline, "ok: a celmappa nincs az engedett listan (store/drive-allowed-folders.json),"
                           " es nem a gazda munkamappaja (OWNER_DRIVE_FOLDER)"])


def _sent_bytes(ti):
    """The bytes the connector uploads for content and contentEncoding, or None when the gate cannot tell them (its
    atob() skips ASCII whitespace and takes a missing padding)."""
    text, enc = ti.get("content"), ti.get("contentEncoding")
    if not isinstance(text, str) or enc not in (None, "utf8", "base64"):
        return None
    try:
        if enc != "base64":
            return text.encode("utf-8")
        text = re.sub(r"[\t\n\f\r ]", "", text)
        return base64.b64decode(text + "=" * (-len(text) % 4 if not text.endswith("=") else 0), validate=True)
    except ValueError:  # UnicodeEncodeError and binascii.Error too
        return None


def conn_verdict(connector, name, ti):
    """A connectors.hu tool by its CONN_TOOLS class: ("pass",), ("deny", why: also with an approval), or ("ask", notes,
    who is notified) for the owner's approval in the op's GATE_OPS category."""
    entry = CONN_TOOLS[connector].get(name)
    if entry is None:
        return ("deny", "ismeretlen connectors.hu eszkoz, nincs a kapu tablajaban (CONN_TOOLS)")
    cls, keys = entry
    if cls in (C_READ, C_MAIL):
        return ("pass",)
    extra = sorted(k for k in ti if k not in keys.split())
    if extra:
        return ("deny", f"a hivasban a kapu tablajan kivuli kulcs all ({_show(extra[:5])}), amit a connector eldobna")
    for key, rx in CONN_ID_KEYS.items():
        if key in keys.split() and not (isinstance(ti.get(key), str) and rx.fullmatch(ti[key])):
            return ("deny", f"a(z) {key} hianyzik vagy nem azonosito alaku ({_show(ti.get(key))[:200]})")
    if cls == C_RENAME:
        return ("pass",)
    notes = []
    if "account" in keys.split() and _empty(ti.get("account")):
        notes.append("fiok-valasztas: (nincs megadva: az egyetlen csatlakoztatott fiok; tobb fioknal a szerver hibat ad)")
    if cls == C_CAL:
        if connector == "icloud_calendar":
            notes.append(f"naptar: {_show(ti.get('calendar_href'))}")
        elif ti.get("calendarId") is None:
            notes.append("naptar: (nincs megadva, alapertek: primary)")
        if name == "create_calendar_event" and _empty(ti.get("attendees")):
            notes.append("resztvevok: (nincs)")
        if connector == "icloud_calendar":
            return ("ask", notes, "(a hivasnak nincs resztvevo- es ertesites-mezoje)")
        return ("ask", notes, CONN_CAL_NOTIFY)
    if cls == C_SHARE:
        email, domain, role = ti.get("email"), ti.get("domain"), ti.get("role")
        if any(v is not None and not isinstance(v, str) for v in (email, domain)):
            return ("deny", "az email vagy a domain nem szoveg")
        # the connector's own rule: role ?? 'reader', type ?? (email ? 'user' : 'anyone')
        role = "reader" if role is None else role
        kind = ti.get("type")
        kind = ("user" if email else "anyone") if kind is None else kind
        if not isinstance(role, str) or role not in CONN_ROLES:
            return ("deny", f"ismeretlen szerepkor ({_show(role)})")
        if kind not in ("user", "domain", "anyone"):
            return ("deny", f"ismeretlen megosztas-tipus ({_show(kind)})")
        if (kind == "user" and not email) or (kind == "domain" and not domain):
            return ("deny", f"a {kind} tipusu megosztasnak nincs cimzettje")
        notes.append(f"megosztas: tipus {kind}, szerep {role}, cimzett "
                     + (_show(email) if kind == "user" else _show(domain) if kind == "domain" else "(barki)"))
        if role == "owner":
            notes.append("TULAJDONJOG: a hivas a fajl tulajdonjogat adna at")
        if kind != "user":
            notes.append("NYILVANOS: " + ("barki megnyithatja, akinel a link van" if kind == "anyone" else "az egesz domain megnyithatja"))
        return ("ask", notes, CONN_SHARE_NOTIFY if kind == "user" else "(ennel a tipusnal a Google nem kuld levelet)")
    if cls == C_TRASH:
        if "permanent" in ti and ti["permanent"] is not False:
            return ("deny", "a vegleges torles jovahagyassal sem mehet: hagyd el a permanent kulcsot, igy a fajl a lomtarba kerul")
        return ("ask", notes + ["ok: torles: az elem (fajl vagy mappa) a Drive lomtarba kerul, onnan visszaallithato"], "(nincs)")
    if cls in (C_UPLOAD, C_CONTENT):
        data = _sent_bytes(ti)
        if data is None:
            return ("deny", "a content nem szoveg, a contentEncoding nem utf8 vagy base64, vagy a tartalom nem bonthato ki")
        notes.append(f"feltoltott tartalom: {len(data)} bajt, sha256 {hashlib.sha256(data).hexdigest()}")
        notes.append("ok: a tartalmat a kapu NEM VIZSGALTA")
        if cls == C_CONTENT:
            notes.append("FELULIRAS: a fajl regi tartalma elvesz; a kapu nem tudja, kivel van megosztva a fajl")
            return ("ask", notes, "(nincs)")
    if cls == C_MOVE:
        return ("ask", notes + [f"cel (newParentId): {_show(ti['newParentId'])}", "ok: meglevo tartalom kerul a celmappaba"], "(nincs)")
    target = ti.get("parentId")  # C_UPLOAD and C_FOLDER
    if _empty(target):
        return ("ask", notes + ["cel (parentId): (nincs megadva, a Drive gyokere)"], "(nincs)")
    if not isinstance(target, str) or not FOLDER_ID_RX.fullmatch(target):
        return ("deny", f"a parentId nem mappa-ID ({_show(target)[:200]})")
    listed = target in read_allowed_folders() or target == read_owner_work_folder()
    if listed and cls == C_FOLDER:
        return ("pass",)
    return ("ask", notes + [f"cel (parentId): {_show(target)}", "ok: a celmappa " + (
        "az engedett listan van, de a feltoltes mindig kerdez" if listed else
        "nincs az engedett listan (store/drive-allowed-folders.json), es nem a gazda munkamappaja (OWNER_DRIVE_FOLDER)")], "(nincs)")


def read_calendar_level():
    """(level, note), like email-approval-gate.py read_email_level. Missing category or an
    unreadable config: level 2 (today's approval, fail-closed but recoverable). maxLevel caps
    the level; locked keeps it at 1 (the dashboard's rule, src/web/routes/autonomy.ts)."""
    try:
        with open(CONFIG_PATH, encoding="utf-8") as fh:
            cfg = json.load(fh)
        for cat in cfg.get("categories") or []:
            if cat.get("key") == CAL:
                level = int(cat.get("level"))
                mx = cat.get("maxLevel")
                if isinstance(mx, int):
                    level = min(level, mx)
                if cat.get("locked") is True:
                    level = min(level, 1)
                return max(1, min(3, level)), None
        return 2, "a calendar_invite kategoria hianyzik az autonomy-configbol -> 2-es szint"
    except Exception as exc:  # noqa: BLE001 -- unreadable config is a fail-closed input
        return 2, f"az autonomy-config nem olvashato ({exc!r}) -> 2-es szint"


def configured_main_id():
    """The install's MAIN_AGENT_ID from <root>/.env, trimmed; unset or empty is marveen, as the
    launchers do. Never os.environ: a sub-agent's environment must not name the main agent."""
    try:
        with open(os.path.join(_ROOT, ".env"), encoding="utf-8") as fh:
            for line in fh:
                if line.startswith("MAIN_AGENT_ID="):
                    val = line.split("=", 1)[1].strip()
                    return val or "marveen"
    except OSError:
        pass
    return "marveen"


def _attendee_count(ti):
    """Addresses across COUNTED_ATTENDEE_KEYS; None when a present value is not a list (not countable)."""
    n = 0
    for key in COUNTED_ATTENDEE_KEYS:
        v = ti.get(key)
        if v is None:
            continue
        if not isinstance(v, list):
            return None
        n += len(v)
    return n


def main_session_refusal(payload):
    """None when the call comes from the main session (its marker and the install-root cwd), else why not."""
    marker = (os.environ.get("MARVEEN_MAIN_SESSION_ID") or "").strip()
    if not marker:
        return "nem a fo session (MARVEEN_MAIN_SESSION_ID hianyzik vagy ures)"
    if marker != configured_main_id():
        return "nem a fo session (MARVEEN_MAIN_SESSION_ID nem a beallitott fo azonosito)"
    cwd = payload.get("cwd")
    if not isinstance(cwd, str) or not cwd or os.path.realpath(cwd) != os.path.realpath(_ROOT):
        return "a hivas munkakonyvtara nem a telepites gyokere"
    return None


def level3_refusal(payload, ti):
    """None when level 3 may let this calendar call through, else why it falls back to level 2."""
    refusal = main_session_refusal(payload)
    if refusal is not None:
        return refusal
    n = _attendee_count(ti)
    if n is None:
        return "a resztvevo-mezo nem lista, nem megszamolhato"
    if n > MAX_ATTENDEES_L3:
        return f"{n} resztvevo, a 3-as szint legfeljebb {MAX_ATTENDEES_L3}-et enged"
    return None


def _address_of(a):
    if isinstance(a, dict):
        a = a.get("email")
    return a if isinstance(a, str) else ""


def record_invite(op, ti, agent, **extra):
    """One calendar_invite_sent action-log row, the mail_sent pattern (sender_check.py record_sent):
    no address in the clear, only the count and the domains. Returns whether the row was written."""
    try:
        domains = []
        for key in COUNTED_ATTENDEE_KEYS:
            for a in ti.get(key) or []:
                addr = _address_of(a).strip().lower()
                d = addr.rpartition("@")[2] if "@" in addr else "?"
                if d not in domains:
                    domains.append(d)
        start = ti.get("startTime", ti.get("start"))
        keys = {"op": op, "attendee_count": _attendee_count(ti), "attendee_domains": ", ".join(domains),
                "start": start if isinstance(start, (str, dict)) else None, **extra}
        _insert_action("calendar_invite_sent", agent, keys, f"calendar {op} to {keys['attendee_domains'] or 'no attendee'}")
        return True
    except Exception as exc:  # noqa: BLE001 -- no row, no level-3 pass: the caller falls back to level 2
        sys.stderr.write(f"action-log: calendar_invite_sent row not written ({exc!r})\n")
        return False


def _insert_action(kind, agent, keys, summary):
    # mode=rw: a missing database is an error here, never created
    con = sqlite3.connect("file:" + urllib.parse.quote(DB_PATH) + "?mode=rw", uri=True, timeout=5)
    try:
        with con:
            con.execute("INSERT INTO action_log (created_at, type, agent_id, keys, summary) VALUES (?, ?, ?, ?, ?)",
                        (int(time.time()), kind, agent, json.dumps(keys, ensure_ascii=False), summary))
    finally:
        con.close()


def _override_is(key, value):
    """True only when the owner's override of key is value (trimmed, any case). Overrides-only, like OWNER_DRIVE_FOLDER:
    a .env line never counts. Any problem is False: the approval stays."""
    try:
        with open(OVERRIDES_PATH, encoding="utf-8") as fh:
            data = json.load(fh)
        v = data.get(key) if isinstance(data, dict) else None
        return isinstance(v, str) and v.strip().lower() == value
    except Exception:  # noqa: BLE001 -- an unreadable setting keeps the approval
        return False


def internal_approvals_log():
    """INTERNALAPPROVALS1222: src/web/internal-approvals.ts reads the same key."""
    return _override_is("INTERNAL_APPROVALS", "log")


def drive_work_without_asking():
    """DRIVEALTALANOS1229: the owner's standing yes to work in his own Drive folders, given in the Gromzo app
    (src/web/setting-change-approval.ts) or on the Settings page. subfolders is on, and their subfolders too."""
    return _override_is("DRIVE_WORK_WITHOUT_ASKING", "on") or drive_work_in_subfolders()


def drive_work_in_subfolders():
    """DRIVEALTALANOS1229, step 2: that yes covers the folders inside the allowed ones too."""
    return _override_is("DRIVE_WORK_WITHOUT_ASKING", "subfolders")


def _web_port():
    """WEB_PORT of <root>/.env, never os.environ: an agent's environment must not say who answers the gate."""
    try:
        with open(os.path.join(_ROOT, ".env"), encoding="utf-8") as fh:
            for line in fh:
                if line.startswith("WEB_PORT=") and line.split("=", 1)[1].strip().isdigit():
                    return line.split("=", 1)[1].strip()
    except OSError:
        pass
    return "3420"


def drive_subfolder_of(target):
    """The allowed folder that target is inside of, or None. The server finds it out from Google (src/web/drive-subfolder.ts),
    never from the call; the folder it names must be one this gate allows itself. None on anything else: an error, a
    redirect, no answer within SUBFOLDER_WAIT_S. The wait covers the whole exchange (urlopen's timeout is per network
    step) and ends before the hook's own 10 seconds, so a slow answer asks the owner instead of denying the call."""
    found = []

    def ask():
        try:
            import urllib.request

            class NoRedirect(urllib.request.HTTPRedirectHandler):
                def redirect_request(self, *args, **kwargs):
                    return None  # the dashboard token goes to the dashboard only

            with open(os.path.join(STORE_DIR, ".dashboard-token"), encoding="utf-8") as fh:
                token = fh.read().strip()
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
            req = urllib.request.Request(f"http://127.0.0.1:{_web_port()}/api/drive-subfolder?id={target}",
                                         headers={"Authorization": "Bearer " + token})
            with opener.open(req, timeout=SUBFOLDER_WAIT_S) as resp:
                found.append(json.loads(resp.read(4096).decode("utf-8")))
        except Exception:  # noqa: BLE001 -- no answer is no
            pass

    worker = threading.Thread(target=ask, daemon=True)
    worker.start()
    worker.join(SUBFOLDER_WAIT_S)
    answer = found[0] if found else None
    if not isinstance(answer, dict) or answer.get("inside") is not True:
        return None
    above = answer.get("allowed")
    return above if isinstance(above, str) and (above in read_allowed_folders() or above == read_owner_work_folder()) else None


def internal_pass(name, ti, payload):
    """May a google-drive call that asks run without the button? The setting that lets it, or None. Only what stays in the
    owner's Drive: a file placed into a listed folder or the work folder (either setting) or, with
    DRIVE_WORK_WITHOUT_ASKING=subfolders alone, into a folder inside one of them; and with INTERNAL_APPROVALS=log alone
    an item to the trash (restorable) or, from the main session, a permission taken away. A share, a public link, a
    mention, an account change, a key outside the table, another account and any other folder still ask."""
    cls, keys = GDRIVE_TOOLS[name]
    takes_away = name == "removePermission" and main_session_refusal(payload) is None
    if not (takes_away or cls in (G_PLACE, G_DELETE)) or not set(ti) <= set(keys.split()):
        return None
    by = ("INTERNAL_APPROVALS=log" if internal_approvals_log()
          else "DRIVE_WORK_WITHOUT_ASKING=" + ("subfolders" if drive_work_in_subfolders() else "on")
          if cls == G_PLACE and drive_work_without_asking() else None)
    if by is None or takes_away:
        return by
    if name == "uploadFile" and "fileId" in ti:
        return None  # it would replace an existing file, wherever that is; only the server refuses the pair
    target = ti.get("itemId" if cls == G_DELETE else PLACE_TARGET[name])
    if not isinstance(target, str) or not FOLDER_ID_RX.fullmatch(target):
        return None
    if cls == G_DELETE or target in read_allowed_folders() or target == read_owner_work_folder():
        return by
    above = drive_subfolder_of(target) if drive_work_in_subfolders() else None
    return f"DRIVE_WORK_WITHOUT_ASKING=subfolders, inside {above}" if above else None


def record_internal(op, ti, payload, by):
    """The drive_internal action-log row of an internal_pass call: who (<name> of agents/<name>/..., outside it the folder's
    path), what, when; content only as its length and sha256. Returns whether it was written; without the row the call asks."""
    try:
        cwd = payload.get("cwd")
        agent = os.path.realpath(cwd) if isinstance(cwd, str) and cwd else "unknown"
        agents_root = os.path.join(os.path.realpath(_ROOT), "agents") + os.sep
        if agent.startswith(agents_root):
            agent = agent[len(agents_root):].split(os.sep)[0]
        if main_session_refusal(payload) is None:
            agent = configured_main_id()
        keys = {k: (_digest(v) if k in CONTENT_KEYS else v) for k, v in ti.items()}
        _insert_action("drive_internal", agent, dict(keys, op=op), f"{op} without the owner's button ({by})")
        return True
    except Exception as exc:  # noqa: BLE001 -- no row, no pass: the caller asks
        sys.stderr.write(f"action-log: drive_internal row not written ({exc!r})\n")
        return False


def main():
    try:
        payload = json.load(sys.stdin)
    except Exception:
        deny("A hook-payload nem ertelmezheto (nem-JSON stdin) -- fail-closed, mert ez a kapu ENGEDELYEZ.")
    if not isinstance(payload, dict):
        deny("A hook-payload nem objektum -- fail-closed.")
    tool = payload.get("tool_name")
    if not isinstance(tool, str) or not tool:
        deny("Hianyzik a tool_name -- fail-closed.")
    tool_input = payload.get("tool_input")
    if not isinstance(tool_input, dict):
        deny(f"{tool}: a tool_input nem objektum -- fail-closed.")
    if tool == DESKTOP_ACCESS_TOOL and "apps" in tool_input and set(tool_input) <= DESKTOP_ACCESS_KEYS:
        sys.exit(0)
    suffix = tool.rsplit("__", 1)[-1]
    notes, gdrive, notify_line = (), False, None
    conn = CONN_RX.fullmatch(tool)
    server_known = GDRIVE_RX.fullmatch(tool) or DRIVE_GOOGLE_RX.fullmatch(tool)
    conn = conn.groups() if conn else ("google_workspace", suffix) if suffix in CONN_BARE and not server_known else None
    if conn:  # a connectors.hu tool: its own table, and none of the approval-free branches below
        verdict = conn_verdict(*conn, tool_input)
        if verdict[0] == "deny":
            deny(f"{tool}: {verdict[1]}. Ez a hivas jovahagyassal sem mehet.")
        if verdict[0] == "pass":
            sys.exit(0)
        op, notes, gdrive, notify_line = "connectors.%s_%s" % conn, verdict[1], True, verdict[2]
        category = GATE_OPS[op]
    elif GDRIVE_RX.fullmatch(tool):  # the google-drive server: its own table, never the shared suffix tables
        verdict = gdrive_verdict(suffix, tool_input)
        if verdict is None:
            deny(f"{tool}: ismeretlen eszkoz, nincs a google-drive MCP kapu-tablajaban (GDRIVE_TOOLS). Fail-closed: "
                 "egy szerver-frissites uj eszkozet elobb a kapuba (scripts/hooks/calendar-invite-gate.py) kell besorolni.")
        if verdict[0] == "pass":
            sys.exit(0)
        op = f"gdrive.{suffix}"
        by = internal_pass(suffix, tool_input, payload)
        if by and record_internal(op, tool_input, payload, by):
            msg = f"calendar-invite-gate: {op} a sajat Drive-on belul marad ({by}), jovahagyas nelkul mehet, naplozva."
            print(json.dumps({"systemMessage": msg, "hookSpecificOutput": {
                "hookEventName": "PreToolUse", "additionalContext": msg}}))
            sys.exit(0)
        if verdict[0] == "ask":
            category, notes, gdrive = PERM, verdict[1], True
    elif DRIVE_GOOGLE_RX.fullmatch(tool) and suffix != "request_access":
        if suffix in DRIVE_GOOGLE_READ:
            sys.exit(0)
        deny(f"{tool}: ismeretlen eszkoz a drive-google szerveren: az iro eszkozei nincsenek felmerve, ezert "
             "jovahagyassal sem mehetnek. Ha kell, elobb a kapuba kell besorolni.")
    if not gdrive:
        if suffix in READ_ONLY:
            sys.exit(0)
        if suffix in DENIED_TOOLS:
            deny(f"{tool}: a kotegelt letrehozas jovahagyassal sem mehet: az events[] elemei felulirhatjak a "
                 "naptarat, a fiokot, a resztvevoket, a lathatosagot es az ertesitest, amit a gazda-osszefoglalo "
                 "nem mutatna. Esemenyenkent a create-event eszkozt hasznald.")
        if suffix not in WRITE_TOOLS:
            deny(f"{tool}: ismeretlen eszkoz a naptar/megosztas kapu hatokoreben. Fail-closed: "
                 "uj iro eszkozt elobb a kapuba (scripts/hooks/calendar-invite-gate.py) kell besorolni.")
        op, category = WRITE_TOOLS[suffix]
    bad_keys = [k for k in tool_input if not KEY_RE.fullmatch(k)]
    if bad_keys:
        deny(f"{tool}: a tool_input kulcsa nem [A-Za-z0-9_] ({_show(bad_keys[:3])}) -- "
             "egy ilyen kulcs hamis sort irhatna a gazda-osszefoglaloba, fail-closed.")
    if (not conn and suffix in CREATE_TOOLS and set(tool_input) <= EXEMPT_KEYS  # no account, visibility, eventType...
            and all(_empty(tool_input.get(k)) for k in ATTENDEE_KEYS)
            and main_session_refusal(payload) is None
            and (tool_input.get("calendarId", "primary") == "primary"
                 # INTERNALAPPROVALS1222: a group calendar on "log", with its row; no guest is notified. An address as the
                 # calendar is another person's own calendar: in effect an invite, so it asks.
                 or (str(tool_input["calendarId"]).endswith("@group.calendar.google.com")
                     and internal_approvals_log()
                     and record_invite(op, tool_input, configured_main_id(), calendar=_show(tool_input["calendarId"]))))):
        # Plain event, no attendee, primary calendar of the default account, from the main session: only the owner's
        # calendar. A sub-agent's plain event follows the calendar_invite level like any other write (GCALSUBNOATT1219,
        # Marveen 105103): a sub-agent's test event landed in the owner's calendar unasked on 2026-12-19.
        sys.exit(0)

    level_note = None
    if category == CAL:  # permission_change never follows a level: always the approval below
        level, level_note = read_calendar_level()
        if level == 1:
            deny(f"{tool} ({category}): a calendar_invite autonomia-szintje 1 (csak jelez), a hivas nem mehet. "
                 "Jelezd a fo ugynoknek, mit akartal kuldeni.")
        if level == 3:
            # Only a new event: a change, a deletion or a reply also notifies the event's existing guests,
            # whom the call does not name, so neither the limit nor the log row would count them.
            level_note = ("connectors.hu eszkoz: a fiokot es a naptarat a hivas nem bizonyitja" if conn
                          else level3_refusal(payload, tool_input) if suffix in CREATE_TOOLS
                          else "nem uj esemeny (modositas, torles vagy valasz a meglevo vendegeket is ertesiti)")
            if level_note is None:
                if record_invite(op, tool_input, configured_main_id()):
                    msg = (f"calendar-invite-gate: calendar_invite 3-as szint, a fo session hivasa "
                           f"({_attendee_count(tool_input)} resztvevo) jovahagyas nelkul mehet, naplozva.")
                    print(json.dumps({"systemMessage": msg, "hookSpecificOutput": {
                        "hookEventName": "PreToolUse", "additionalContext": msg}}))
                    sys.exit(0)
                level_note = "a naplosor nem irodott ki"
            level_note = "3-as szint, de " + level_note + " -> 2-es szint (jovahagyas)"
    if conn:  # the content travels in the call: measured as marveen-api.sh files it, so nobody asks for a refused approval
        size = len(json.dumps({"op": op, "input": tool_input}, ensure_ascii=False).encode("utf-8", "surrogatepass"))
        if size > CONN_PAYLOAD_MAX:
            deny(f"{tool}: ez a hivas a merete miatt nem hagyhato jova: {size} bajt, egy jovahagyas-keres legfeljebb "
                 f"{CONN_PAYLOAD_MAX} bajt lehet. Kisebb tartalommal kuldd, vagy kerd meg a gazdat, hogy o toltse fel.")
    canon, anchor, block = recipe(op, tool_input, notes, gdrive, notify_line)
    try:
        verdict, detail = find_and_consume(category, anchor, block, canon)
    except Exception as exc:  # noqa: BLE001 -- DB unreachable is fail-closed
        deny(f"A jovahagyasok nem elerheto(k) ({exc!r}) -- nem-eldontheto, ezert fail-closed TILTVA.")
    if verdict == "allowed":
        msg = f"calendar-invite-gate: jovahagyas {detail} felhasznalva (egyszer-hasznalatos), a hivas mehet."
        print(json.dumps({"systemMessage": msg, "hookSpecificOutput": {
            "hookEventName": "PreToolUse", "additionalContext": msg}}))
        sys.exit(0)
    reasons = {
        "pending": f"A(z) {detail} jovahagyas meg FUGGOBEN van -- varj a gazda donteseig, aztan kuldd ujra.",
        "consumed": f"A(z) {detail} jovahagyas MAR FEL LETT HASZNALVA (egyszer-hasznalatos) -- uj jovahagyas kell.",
        "expired": f"A(z) {detail} jovahagyas IDOABLAKA lejart ({WINDOW_S // 60} perc) -- uj jovahagyas kell.",
        "race": "A jovahagyast kozben egy parhuzamos hivas felhasznalta, vagy a gazda visszavonta -- uj jovahagyas kell.",
        "mismatch": (f"A(z) {detail} jovahagyas leirasa nem tartalmazza szo szerint az alabbi osszefoglalot, "
                     "vagy a payloadja nem ez a hivas -- a gazda nem azt latta, amit a horgony kot. Uj jovahagyas kell."),
        "none": "Ehhez a hivashoz NINCS jovahagyas.",
    }
    deny(f"{tool} ({category}): {reasons[verdict]}\n"
         + (f"Szint: {level_note}\n" if level_note else "")
         + f"Horgony (sha256 a kanonikus {{op, input}} JSON-ra): {anchor}\n"
         f"Gazda-osszefoglalo (a leirasba SZO SZERINT, valtoztatas nelkul):\n{block}\n"
         f"Kanonikus JSON (a payload-fajlba pontosan ez):\n{canon}\n"
         "Jovahagyas kerese:\n"
         f"  bash {HELPER} approval-request <agent> {category} {PERM_REQUEST_S if category == PERM else CAL_REQUEST_S} <leiras-fajl> "
         f"--content-hash {anchor} --payload-file <payload-fajl>\n"
         + "A --payload-file KOTELEZO: nelkule a keres nem jelenik meg a gazda Gromzo-appjaban "
         "(GPERMCHGSILENT1218, GCALGROMZOKIND1219).\n"
         + "Jovahagyas UTAN PONTOSAN ugyanezt a hivast kuldd ujra: a horgony csak azonos bemenetre egyezik, "
         f"a jovahagyas egyszer hasznalhato, a MEGADASA UTAN {WINDOW_S // 60} percig.")


if __name__ == "__main__":
    # --render-block is the dashboard's check, not a hook run through the launcher: it leaves no verdict mark
    if sys.argv[1:] == ["--render-block"]:
        sys.exit(render_main())
    # HOOKVERDICT1202 (GCALGATEVERDICT1220): the main branch ran. The launcher lets an exit 0 through only with this
    # mark. The own (protected) hooks dir goes to the END of sys.path, so it shadows nothing the gate imports.
    # A missing helper leaves no mark (the launcher then denies); it never breaks the gate itself.
    sys.path.append(os.path.dirname(os.path.realpath(__file__)))
    try:
        import gate_verdict
        gate_verdict.mark_entered()
    except Exception:  # noqa: BLE001
        pass
    try:
        main()
    except SystemExit:
        raise
    except Exception as exc:  # noqa: BLE001 -- exit 1 would be non-blocking
        sys.stderr.write(f"NAPTAR/MEGOSZTAS JOVAHAGYASI KAPU: TILTVA, belso hiba ({exc!r}). Fail-closed.\n")
        sys.exit(2)
