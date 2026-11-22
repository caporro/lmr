import { Codex } from "./adapters/codex.js";
import { startRunner } from "./runtime.js";

await startRunner(new Codex());
