import { createHash } from "node:crypto";
import { readFileSync, createWriteStream } from "node:fs";
import { Transform, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { execFileSync } from "node:child_process";
import { unlink } from "node:fs/promises";
const releases = JSON.parse(
  readFileSync(new URL("./antigravity-releases.json", import.meta.url)),
);
const release = releases[process.argv[2]];
if (!release) throw new Error("Unsupported Antigravity architecture");
const response = await fetch(release.url);
if (!response.ok || !response.body)
  throw new Error(
    "Unable to fetch the pinned Antigravity release: " + response.status,
  );
const sum = createHash("sha512");
const file = "/tmp/agy.tar.gz";
await pipeline(
  Readable.fromWeb(response.body),
  new Transform({
    transform(chunk, _encoding, done) {
      sum.update(chunk);
      done(null, chunk);
    },
  }),
  createWriteStream(file),
);
if (sum.digest("hex") !== release.sha512)
  throw new Error("Antigravity archive checksum mismatch");
execFileSync("tar", ["-xzf", file, "-C", "/tmp", "antigravity"]);
execFileSync("install", [
  "-m",
  "0755",
  "/tmp/antigravity",
  "/usr/local/bin/agy",
]);
await unlink(file);
await unlink("/tmp/antigravity");
