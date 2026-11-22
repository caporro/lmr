import { ClaudeCode } from "./adapters/claude-code.js";
import { startRunner } from "./runtime.js";

await startRunner(new ClaudeCode());
