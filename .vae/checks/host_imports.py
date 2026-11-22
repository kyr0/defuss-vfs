"""The shared core must run in browsers: only src/host.node.ts may load Node built-ins or read Node globals.

Fails, printing each offending file and the fix, when a src/*.ts module other than host.node.ts
  - value-imports a node: module (type-only imports are erased and allowed),
  - reads the `process` global, or
  - calls a Buffer static without importing Buffer from '#host' (browsers have no global Buffer).
"""
import pathlib
import re
import sys

IMPORT = re.compile(r"^import\s+(type\s+)?[^;]*?from\s+'(node:[^']+)'", re.M | re.S)
DYNAMIC = re.compile(r"(?<!typeof )import\(\s*'node:")  # typeof import(...) is a type, erased
PROCESS = re.compile(r"(?<![\w.])process\.")
BUFFER_CALL = re.compile(r"(?<![\w.])Buffer\.(from|alloc|allocUnsafe|concat|isBuffer|compare|byteLength)\(")
HOST_BUFFER = re.compile(r"import\s*\{[^}]*\bBuffer\b[^}]*\}\s*from\s*'#host'", re.S)
COMMENT = re.compile(r"//[^\n]*|/\*.*?\*/", re.S)

problems = []
for path in sorted(pathlib.Path("src").glob("*.ts")):
    if path.name in ("host.node.ts",) or path.name.endswith(".d.ts"):
        continue
    text = COMMENT.sub("", path.read_text("utf-8"))
    for m in IMPORT.finditer(text):
        if not m.group(1):
            problems.append(f"{path}: value import of {m.group(2)}; move it into src/host.node.ts and export it from both hosts")
    if DYNAMIC.search(text):
        problems.append(f"{path}: dynamic import of a node: module; route it through src/host.node.ts")
    if PROCESS.search(text):
        problems.append(f"{path}: reads process; expose the value from src/host.node.ts and src/host.browser.ts")
    if BUFFER_CALL.search(text) and not path.name.startswith("host.") and not HOST_BUFFER.search(text):
        problems.append(f"{path}: calls Buffer without `import {{ Buffer }} from '#host'`")
for p in problems:
    print(p)
sys.exit(1 if problems else 0)
