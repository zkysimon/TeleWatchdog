import { readFileSync } from "node:fs";
import { localSources, runRemote } from "./cloud.mjs";

const [, , bot, target = "status"] = process.argv;
if (!bot || !["status", "gemini-decision-1", "gemini-decision-2"].includes(target)) {
  throw new Error("Usage: node scripts/decision-model.mjs BOT_USERNAME [status|gemini-decision-1|gemini-decision-2]");
}
const name = "endpoints/decisionModelLocal";
const sources = localSources();
sources[name] = readFileSync(new URL("./decision-model.remote.js", import.meta.url), "utf8");
try {
  const { result } = await runRemote(name, { bot, target }, {}, sources);
  console.log(JSON.stringify(result));
} catch {
  console.error("Could not confirm model. Check bot name, Gemini setup and current status before retrying.");
  process.exitCode = 1;
}
