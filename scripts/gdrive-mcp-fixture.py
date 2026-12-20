#!/usr/bin/env python3
"""Compare an installed @piotr-agier/google-drive-mcp with the gate's pinned tool fixture (GSHAREDFOLDERGATE1219).

calendar-invite-gate.py classifies every google-drive tool by its table (GDRIVE_TOOLS), and the suite binds that table
to scripts/__tests__/fixtures/google-drive-mcp-tools.json. The server runs unpinned (npx), so an update can add a tool
or a key. Live, the gate then denies the new tool and asks for an approval on the new key: friction, not a silent gap.
This script shows the difference before that happens. It reads the package's dist/index.js as text (the TOOL_META
opKind table and each tool's inputSchema properties, a schema held in a variable resolved, plus the "account" key the
server adds to every non-admin tool at registration) and never runs it.

Run: python3 -I scripts/gdrive-mcp-fixture.py <path to the package's dist/index.js> [--write]
Exit 0 = the same tools and keys; 1 = a difference (printed); 2 = the file could not be read or parsed.
--write rewrites the fixture from the package (its version from package.json); the gate's table must then follow,
reviewed by hand: a new tool is classified, never added by default.
"""
import json
import os
import re
import sys

FIXTURE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "__tests__", "fixtures", "google-drive-mcp-tools.json")


def parse(index_js):
    lines = open(index_js, encoding="utf-8").read().split("\n")
    start = next(i for i, l in enumerate(lines) if l.startswith("var TOOL_META = {"))
    meta = {}
    for l in lines[start + 1:]:
        if l.startswith("};"):
            break
        m = re.match(r"\s*([A-Za-z0-9_]+): (read|write|admin)\b", l)
        if m:
            meta[m.group(1)] = m.group(2)
    tools = {}
    for i, l in enumerate(lines):
        m = re.match(r'^(\s*)name: "([A-Za-z0-9_]+)",$', l)
        if not m or m.group(2) not in meta or not any("inputSchema" in x for x in lines[i + 1:i + 4]):
            continue
        ind, keys = len(m.group(1)), []
        ref = next((r.group(1) for x in lines[i + 1:i + 4] for r in [re.match(r"^\s*inputSchema: ([A-Za-z0-9_$]+),?$", x)] if r),
                   None)
        if ref is not None:  # the schema is a variable (Samu 105647 1): its own top-level block, keys one level in
            at = next((j for j, x in enumerate(lines) if x == f"var {ref} = {{"), None)
            if at is None:
                raise ValueError(f"{m.group(2)}: inputSchema {ref} has no top-level var block")
            # Only the block's own properties (Dani 105667): a second object in it, additionalProperties or the like,
            # must never add a key, since a key on the fixture is one the gate takes as known.
            props = next((j for j in range(at + 1, len(lines)) if lines[j].startswith("};") or lines[j] == "  properties: {"),
                         None)
            if props is None or lines[props] != "  properties: {":
                raise ValueError(f"{m.group(2)}: inputSchema {ref} has no properties block")
            for x in lines[props + 1:]:
                if re.match(r"^\s{2}\}", x):  # the properties block's own closing brace
                    break
                k = re.match(r"^\s{4}([A-Za-z0-9_]+): ", x)
                if k:
                    keys.append(k.group(1))
        else:
            for x in lines[i + 1:]:
                if re.match(r"^\s{%d}\}" % (ind - 2), x):  # the tool object's own closing brace
                    break
                k = re.match(r"^\s{%d}([A-Za-z0-9_]+): " % (ind + 4), x)
                if k:
                    keys.append(k.group(1))
        if not keys and not any("properties: {}" in x for x in lines[i + 1:i + 4]):
            raise ValueError(f"{m.group(2)}: no input key found, and its schema is not an empty properties literal")
        if meta[m.group(2)] != "admin":  # withAccountParam: the server adds "account" to every non-admin tool
            keys.append("account")
        tools[m.group(2)] = {"opKind": meta[m.group(2)], "keys": sorted(set(keys))}
    missing = sorted(set(meta) - set(tools))
    if missing:
        raise ValueError(f"no inputSchema found for {missing[:5]}")
    return dict(sorted(tools.items()))


def main(argv):
    if len(argv) < 2:
        print(__doc__.strip().split("\n\n")[-2], file=sys.stderr)
        return 2
    index_js = argv[1]
    try:
        tools = parse(index_js)
        with open(FIXTURE, encoding="utf-8") as fh:
            fx = json.load(fh)
    except Exception as exc:  # noqa: BLE001
        print(f"cannot read: {exc!r}", file=sys.stderr)
        return 2
    old = fx["tools"]
    diff = [f"new tool: {n} {tools[n]}" for n in tools if n not in old]
    diff += [f"gone tool: {n}" for n in old if n not in tools]
    diff += [f"changed: {n} {old[n]} -> {tools[n]}" for n in tools if n in old and tools[n] != old[n]]
    for d in diff:
        print(d)
    if "--write" in argv[2:]:
        pkg = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(index_js))), "package.json")
        with open(pkg, encoding="utf-8") as fh:
            fx["version"] = json.load(fh)["version"]
        out = ["{", ' "_comment": ' + json.dumps(fx["_comment"]) + ",", ' "package": ' + json.dumps(fx["package"]) + ",",
               ' "version": ' + json.dumps(fx["version"]) + ",", ' "tools": {']
        items = list(tools.items())
        for i, (n, v) in enumerate(items):
            out.append("  " + json.dumps(n) + ": " + json.dumps(v) + ("," if i < len(items) - 1 else ""))
        with open(FIXTURE, "w", encoding="utf-8") as fh:
            fh.write("\n".join(out + [" }", "}"]) + "\n")
    print(f"{len(tools)} tools, {len(diff)} differences")
    return 1 if diff else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
