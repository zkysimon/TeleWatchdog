import { existsSync, readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { fetch, ProxyAgent, setGlobalDispatcher } from "undici";
import { runFunction, getFiles } from "../node_modules/@tgcloud/cli/src/api/endpoints.js";

const envFile = fileURLToPath(new URL("../.env.tgcloud.local", import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);
if (process.env.TGCLOUD_PROXY) setGlobalDispatcher(new ProxyAgent(process.env.TGCLOUD_PROXY));
globalThis.fetch = fetch;
if (!process.env.TGCLOUD_TOKEN) throw new Error("Set TGCLOUD_TOKEN or create .env.tgcloud.local first.");

export function localSources(dir = "tgcloud", prefix = "") {
  const sources = {};
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) Object.assign(sources, localSources(`${dir}/${entry.name}`, `${prefix}${entry.name}/`));
    else if (entry.name.endsWith(".js")) sources[`${prefix}${entry.name.slice(0, -3)}`] = readFileSync(`${dir}/${entry.name}`, "utf8");
  }
  return sources;
}

export async function runRemote(module, input, ctx, sources = localSources()) {
  return await runFunction(process.env.TGCLOUD_TOKEN, module, sources, input, ctx);
}

export async function deployedSources() {
  return await getFiles(process.env.TGCLOUD_TOKEN);
}
