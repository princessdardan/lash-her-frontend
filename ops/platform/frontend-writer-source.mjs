import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const hash = value => createHash("sha256").update(value).digest("hex");
const demand = ok => { if (!ok) throw new Error("FRONTEND_WRITER_INVENTORY_REFUSED"); };

function files(root, directory) {
  const path = join(root, directory);
  demand(!lstatSync(path).isSymbolicLink() && lstatSync(path).isDirectory());
  return readdirSync(path).sort().flatMap((name) => {
    const entry = join(path, name), stat = lstatSync(entry);
    demand(!stat.isSymbolicLink());
    return stat.isDirectory() ? files(root, relative(root, entry)) :
      /\.(?:[cm]?[jt]sx?)$/u.test(name) && !/\.(?:test|spec)\./u.test(name) ? [entry] : [];
  });
}

export function frontendWriterSource(root) {
  root = resolve(root);
  const inputs = [...files(root,"src"),...files(root,"scripts"),join(root,"ops/platform/vercel-config.mjs")].sort();
  const rows = inputs.map(path => {
    demand(!lstatSync(path).isSymbolicLink());
    const file = relative(root,path).split("\\").join("/");
    const bytes = readFileSync(path);
    return {file,bytes,sha256:hash(bytes)};
  });
  return {rows,sourceManifestSha256:hash(JSON.stringify(Object.fromEntries(rows.map(row=>[row.file,row.sha256]))))};
}
