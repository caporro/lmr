import { Copilot } from "./adapters/copilot.js";
import { startRunner } from "./runtime.js";

await startRunner(new Copilot());
