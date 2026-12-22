#!/usr/bin/env python3
"""GDRIVEDELETEASK1220 (Dani 105667): scripts/gdrive-mcp-fixture.py reads a variable schema's keys only from its own
properties block. A second object in the var block (additionalProperties, a $defs-like block) must never add keys to
the fixture: the gate takes a key on the fixture as known, which is the loosening direction.

Run: python3 <thisfile>   Exit 0 = all pass.
"""
import importlib.util
import os
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("fixture", os.path.join(os.path.dirname(HERE), "gdrive-mcp-fixture.py"))
fixture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixture)

failed = []


def check(name, ok, detail=""):
    print(f"  [{'PASS' if ok else 'FAIL'}] {name}" + (f" -- {detail}" if detail and not ok else ""))
    if not ok:
        failed.append(name)


# The 2.16.0 dist's shapes: a TOOL_META table, a tool with an inline schema, a tool whose schema is a top-level var.
INDEX_JS = """var TOOL_META = {
  inlineTool: write,
  varTool: write
};
var varToolInputSchema = {
  type: "object",
  properties: {
    documentId: { type: "string", description: "The document ID" },
    startIndex: { type: "number", description: "Start" }
  },
  additionalProperties: {
    sneaky: { type: "string" }
  },
  required: ["documentId"]
};
var tools = [
  {
    name: "inlineTool",
    description: "x",
    inputSchema: {
      type: "object",
      properties: {
        fileId: { type: "string" }
      }
    }
  },
  {
    name: "varTool",
    description: "y",
    inputSchema: varToolInputSchema
  }
];
"""


def parse(text):
    with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False, encoding="utf-8") as fh:
        fh.write(text)
    try:
        return fixture.parse(fh.name)
    finally:
        os.unlink(fh.name)


tools = parse(INDEX_JS)
check("a var schema's keys come from its properties block only (no additionalProperties key)",
      tools["varTool"]["keys"] == ["account", "documentId", "startIndex"], f"{tools['varTool']['keys']}")
check("an inline schema is unchanged", tools["inlineTool"]["keys"] == ["account", "fileId"], f"{tools['inlineTool']['keys']}")

NO_PROPS = INDEX_JS.replace("  properties: {\n    documentId", "  props: {\n    documentId")
try:
    parse(NO_PROPS)
    check("a var block without a properties block is refused", False, "no error raised")
except ValueError as e:
    check("a var block without a properties block is refused", "properties" in str(e), str(e))

if failed:
    print(f"\n{len(failed)} gdrive-mcp-fixture test(s) failed")
    sys.exit(1)
print("\nAll gdrive-mcp-fixture tests passed.")
