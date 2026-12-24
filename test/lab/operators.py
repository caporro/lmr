"""Enumerate the client's ordering comparisons. Probe each evaluated operand pair once."""
import ast
import json
import sys
import re

code = open(sys.argv[1], encoding="utf8").read()
ops = {"<": ("<=", ">="), "<=": ("<", ">"), ">": (">=", "<="), ">=": (">", "<")}
sites, probes = [], []
positions = [0]
for line in code.splitlines(True):
    positions.append(positions[-1] + len(line))
for node in ast.walk(ast.parse(code)):
    if not isinstance(node, ast.Compare) or not all(isinstance(op, (ast.Lt, ast.Gt, ast.LtE, ast.GtE)) for op in node.ops):
        continue
    assert node.lineno == node.end_lineno
    start, end = positions[node.lineno-1]+node.col_offset, positions[node.lineno-1]+node.end_col_offset
    source = code[start:end]
    atoms = re.split(r"\s+(<=?|>=?)\s+", source)
    assert len(atoms) == len(node.ops)*2+1
    parts, offset = [], start
    for i, op in enumerate(atoms[1::2]):
        offset = code.index(op,offset,end)
        key = f"py:{offset}"
        for change in ops[op]:
            sites.append(dict(key=key, line=node.lineno, pos=offset, op=op, change=change))
        # The only chained comparisons have a side-effect-free middle expression.
        parts.append(f'_lab({key!r}, {op!r}, {atoms[2*i]}, {atoms[2*i+2]})')
        offset += len(op)
    probes.append((start,end,"("+" and ".join(parts)+")"))
for start,end,fragment in sorted(probes, reverse=True):
    code = code[:start] + fragment + code[end:]
prefix = """
def _lab(key, op, left, right):
    value = {"<": left<right, "<=": left<=right, ">": left>right, ">=": left>=right}
    with open(os.environ["LAB_TRACE"], "a") as out:
        print(key, int(left==right), file=out)
    return value[op]
"""
print(json.dumps(dict(sites=sites, probe=prefix+code)))
