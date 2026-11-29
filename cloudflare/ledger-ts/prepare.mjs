import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const [site, directory] = process.argv.slice(2);
if (!["staging", "rehearsal", "production"].includes(site) || !directory || process.argv.length !== 4) {
  throw new Error("用法：node prepare.mjs staging|rehearsal|production 新目录");
}
const source = fileURLToPath(new URL(".", import.meta.url));
const config = JSON.parse(await readFile(resolve(source, "wrangler.jsonc"), "utf8"));
config.main = "index.mjs";
config.name = "stockmock-ledger-ts-" + site;
if (site === "production") {
  config.services[0].service = "stockmock-marketdata";
  config.r2_buckets[0].bucket_name = "stockmock-backups-production";
}
if (site === "rehearsal") {
  config.name += "-" + randomBytes(6).toString("hex");
  config.vars = { DAILY_BACKUP: "off" };
  delete config.r2_buckets;
}
const target = resolve(directory);
await mkdir(target, { mode: 0o700 });
await build({
  entryPoints: [resolve(source, "index.ts")],
  outfile: resolve(target, config.main),
  bundle: true,
  target: "es2023",
  format: "esm",
  external: ["cloudflare:workers"],
});
await writeFile(resolve(target, "wrangler.jsonc"), JSON.stringify(config, null, 2) + "\n", {
  mode: 0o600,
  flag: "wx",
});
console.log("已组装私有账本", config.name, target);
