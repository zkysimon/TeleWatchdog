import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { fetch, ProxyAgent, setGlobalDispatcher } from "undici";

const localEnv = fileURLToPath(new URL("../.env.tgcloud.local", import.meta.url));
if (existsSync(localEnv)) process.loadEnvFile(localEnv);
if (process.env.TGCLOUD_PROXY) {
  setGlobalDispatcher(new ProxyAgent(process.env.TGCLOUD_PROXY));
}
globalThis.fetch = fetch;

await import("../node_modules/@tgcloud/cli/bin/tgcloud.js");
