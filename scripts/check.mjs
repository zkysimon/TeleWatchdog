import { readdir, readFile } from "node:fs/promises";
import { build, transform } from "esbuild";

async function files(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  return (await Promise.all(entries.map((e) => e.isDirectory() ? files(`${dir}/${e.name}`) : `${dir}/${e.name}`))).flat();
}

const modules = (await files("tgcloud")).filter((p) => p.endsWith(".js"));
await build({
  entryPoints: modules,
  bundle: true,
  write: false,
  outdir: "check-output",
  external: ["sdk", "sdk/*"],
  format: "esm",
  platform: "neutral",
  target: "es2022",
  logLevel: "warning",
});
for (const file of (await files("web")).filter((p) => p.endsWith(".js"))) {
  await transform(await readFile(file, "utf8"), { loader: "js", target: "es2022" });
}
console.log(`Validated ${modules.length} server modules and Mini App JavaScript.`);
