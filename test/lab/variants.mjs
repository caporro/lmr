import { spawnSync } from "node:child_process";
import { root, at, write, read, replace } from "./lab.mjs";

// Activate one comparison at a time in the temporary build. Operands are evaluated once.
export function activate(sites, probes) {
  for (const [f, source] of Object.entries(probes)) {
    if (!f.endsWith(".js")) continue;
    let code = source;
    for (const s of sites.filter((s) => s.f === f)) {
      const pos = code.indexOf('"' + s.key + ' "');
      const index = code.indexOf("return a" + s.op + "b}", pos);
      if (pos === -1 || index === -1) throw Error(s.key);
      code =
        code.slice(0, index) +
        "if(globalThis.__lrpId===" +
        s.id +
        ")return a" +
        s.change +
        "b;" +
        code.slice(index);
    }
    replace(f, code);
  }
  write(
    at("report.mjs"),
    `export default async function* (stream) {
    for await(const {type,data} of stream)if(type==='test:pass'||type==='test:fail'){
      const e=data.details?.error;
      yield JSON.stringify({type,name:data.name,nesting:data.nesting,skip:data.skip,code:e?.cause?.code,message:e?.cause?.message?.slice(0,120),reason:e?.failureType})+'\\n'
    }
  }`,
  );
}

export function batch(file, pattern, ids, sites) {
  const groups = [0, ...ids, -1];
  // Controls bookend each batch. Run the unmodified node:test cases in declaration order.
  write(
    at("batch.mjs"),
    `import {describe,before,after} from 'node:test';
      import {appendFileSync} from 'node:fs';
      for(const id of ${JSON.stringify(groups)}) {
        describe('variant-'+id,{concurrency:false},async()=>{
          before(()=>{globalThis.__lrpId=id; globalThis.__lrpProbes=new Set();});
          after(()=>appendFileSync('executed',JSON.stringify({id,hits:[...globalThis.__lrpProbes]})+'\\n'));
          await import('./${file}?case='+id);
        })
      }`,
  );
  write(at("executed"), "");
  const r = spawnSync(
    process.execPath,
    [
      "--test",
      "--test-isolation=none",
      "--test-reporter=./report.mjs",
      "--test-name-pattern=" + pattern,
      "batch.mjs",
    ],
    {
      cwd: root,
      env: { PATH: process.env.PATH, HOME: at("home"), TMPDIR: at("home") },
      encoding: "utf8",
      timeout: 240000,
    },
  );
  if (!r.stdout.trim() || r.error) throw Error(r.error?.message || r.stderr || "Empty batch");
  const runs = read(at("executed"))
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  const cases = r.stdout
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  const parts = [];
  let part = [];
  for (const c of cases) {
    if (c.nesting === 0) {
      parts.push({ children: part, ...c });
      part = [];
    } else if (!c.skip) part.push(c);
  }
  if (
    parts.length !== groups.length ||
    parts.some((p, i) => p.name !== "variant-" + groups[i] || !p.children.length) ||
    [parts[0], parts.at(-1)].some((p) => p.type !== "test:pass")
  )
    throw Error(r.stdout.slice(0, 1600) + r.stderr);
  return groups.slice(1, -1).map((id, i) => {
    const s = sites[id - 1],
      p = parts[i + 1],
      hit = runs.find((x) => x.id === id)?.hits.some((h) => h.startsWith(s.key + " "));
    const failures = p.children.filter((c) => c.type === "test:fail");
    const result = !hit
      ? "uncovered"
      : p.type === "test:pass"
        ? "survived"
        : failures.some(
              (c) =>
                /timed out|did not reach|timeout of|due to timeout|deadline exceeded|ENOSPC|EACCES|EADDRINUSE|ECONNREFUSED|EAGAIN|EMFILE|EPERM/i.test(
                  c.message,
                ) || c.reason === "testTimeoutFailure",
            )
          ? "timeout"
          : failures.some((c) =>
                [
                  "ERR_ASSERTION",
                  "invalid_package",
                  "package_too_large",
                  "invalid_schedule",
                  "capacity",
                  "suspended",
                  "missing_variable",
                ].includes(c.code),
              )
            ? "killed"
            : "error";
    console.log(
      id,
      file,
      result,
      failures.map((c) => c.message),
    );
    return { ...s, result, file };
  });
}
