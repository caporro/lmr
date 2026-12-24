import { parse } from "@babel/parser";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { files, read, client } from "./lab.mjs";

const boundary = { "<": "<=", ">": ">=", "<=": "<", ">=": ">" };
const negate = { "<": ">=", ">": "<=", "<=": ">", ">=": "<", "===": "!==", "!==": "===" };
export function enumerate() {
  const sites = [],
    probes = {};
  for (const f of files) {
    const source = read(f),
      edits = [];
    function walk(node, loop = false) {
      if (!node || typeof node !== "object") return;
      if (node.type === "BinaryExpression") {
        const { operator: op, left, right, start, end } = node;
        const state =
          /^(state|status|scope|disposition|code)$/.test(left.name ?? left.property?.name) &&
          ["StringLiteral", "NumericLiteral"].includes(right.type);
        if (boundary[op] || (state && ["===", "!=="].includes(op))) {
          const pos = source.indexOf(op, left.end);
          if (pos < 0 || pos >= right.start) throw Error("Operator location");
          const key = f + ":" + pos;
          const changes = [boundary[op], !loop && negate[op]].filter(Boolean);
          for (const change of changes) sites.push({ f, key, line: node.loc.start.line, pos, op, change });
          const a = source.slice(start, pos),
            b = source.slice(pos + op.length, end);
          // Keep the original grouping in each argument, including assignment expressions.
          edits.push([
            start,
            end,
            `((a,b)=>{(globalThis.__lrpProbes??=new Set()).add("${key} "+Number(a===b));return a${op}b})(${a},${b})`,
          ]);
        }
      }
      for (const [name, value] of Object.entries(node)) {
        if (typeof value === "object")
          walk(
            value,
            loop ||
              (name === "test" && ["ForStatement", "WhileStatement", "DoWhileStatement"].includes(node.type)),
          );
      }
    }
    walk(parse(source, { sourceType: "module" }));
    if (!edits.length) continue;
    let code = source,
      previous = Infinity;
    for (const [start, end, expr] of edits.reverse()) {
      if (end > previous) throw Error("Nested comparison requires explicit support");
      code = code.slice(0, start) + expr + code.slice(end);
      previous = start;
    }
    parse(code, { sourceType: "module" });
    probes[f] = code;
  }
  const py = JSON.parse(execFileSync("python3", [join(import.meta.dirname, "operators.py"), client]));
  probes[client] = py.probe;
  for (const s of py.sites) sites.push({ ...s, f: client });
  return { sites: sites.map((s, i) => ({ ...s, id: i + 1, boundary: s.change === boundary[s.op] })), probes };
}
