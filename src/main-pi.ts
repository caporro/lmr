import { Pi } from "./adapters/pi.js";
import { startRunner } from "./runtime.js";

await startRunner(new Pi());
