import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { createInstrumenter } from "istanbul-lib-instrument";
import istanbul from "istanbul-lib-coverage";
import { root, at, prepare, replace, read, write, suites, check, files, client, cleanup } from "./lab.mjs";

function python(...args) {
  const r = spawnSync("python3", ["-m", "coverage", ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, COVERAGE_FILE: at(".coverage") },
  });
  if (r.error) throw r.error;
  if (r.status !== 0) throw Error(r.stderr + r.stdout);
}
try {
  prepare();
  const map = istanbul.createCoverageMap({});
  for (const f of files) {
    const tool = createInstrumenter({
      esModules: true,
      compact: false,
      coverageGlobalScope: "globalThis",
      coverageGlobalScopeFunc: false,
    });
    replace(f, tool.instrumentSync(read(f), f));
    map.addFileCoverage(tool.lastFileCoverage());
  }
  write(
    at("save.mjs"),
    `import {writeFileSync} from "node:fs";
    process.on("exit",()=>{if(globalThis.__coverage__)writeFileSync(process.env.LAB_DATA+"/cov-"+process.pid+".json",JSON.stringify(globalThis.__coverage__))});`,
  );
  write(
    at("sitecustomize.py"),
    `import coverage, atexit, os
c=coverage.Coverage(data_file=os.environ["COVERAGE_FILE"],data_suffix=True,branch=True,include=[os.environ["LAB_DATA"]+"/${client}"],messages=False)
c.start()
@atexit.register
def end():
    c.stop()
    c.save()
`,
  );
  const failed = [];
  for (const s of suites) {
    try {
      check(s, {
        NODE_OPTIONS: "--import=" + at("save.mjs"),
        LAB_DATA: root,
        COVERAGE_FILE: at(".coverage"),
        PYTHONPATH: [root, process.env.PYTHONPATH].filter(Boolean).join(":"),
      });
    } catch (e) {
      failed.push(s);
      console.error(e.message);
    }
  }
  for (const f of fs.globSync("cov-*.json", { cwd: root })) map.merge(JSON.parse(read(at(f))));
  python("combine");
  python("json", "-o", "py.json");
  const output = {};
  for (const f of files) {
    const file = map.fileCoverageFor(f);
    const { lines, branches } = file.toSummary();
    output[f] = {
      lines,
      branches,
      miss: file.getUncoveredLines().map(Number),
      arms: Object.entries(file.b).flatMap(([k, v]) =>
        v.flatMap((n, i) =>
          n ? [] : [file.branchMap[k].locations[i]?.start.line ?? file.branchMap[k].line],
        ),
      ),
    };
  }
  const reports = JSON.parse(read(at("py.json"))).files;
  const py = reports[client] ?? reports[at(client)];
  if (!py?.summary.num_statements) throw Error("Python client coverage unavailable");
  const p = py.summary;
  output[client] = {
    lines: { covered: p.covered_lines, total: p.num_statements },
    branches: { covered: p.covered_branches, total: p.num_branches },
    miss: py.missing_lines,
    arms: py.missing_branches,
  };
  if (failed.length) {
    process.exitCode = 1;
    console.error("Incomplete coverage", failed);
  }
  write(process.argv[2], JSON.stringify(output, null, 2));
  for (const [f, x] of Object.entries(output))
    console.log(f, x.lines.covered + "/" + x.lines.total, x.branches.covered + "/" + x.branches.total);
} finally {
  cleanup();
}
