import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { prepareMigrationFixtureSource } from "./migration-fixture-source.mjs";

test("the migration fixture retains all code and excludes stylesheet bytes from its actual mount", t => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(),"owned-migration-projection-")));
  t.after(() => rmSync(scratch,{recursive:true,force:true}));
  const checkout = join(scratch,"source");
  mkdirSync(join(checkout,"src","app"),{recursive:true});
  const git = (...args) => execFileSync("git",["-c","user.name=Fixture","-c","user.email=fixture@example.invalid",
    "-c","commit.gpgsign=false","-c","core.hooksPath=/dev/null",...args],{cwd:checkout,encoding:"utf8",stdio:["ignore","pipe","pipe"]}).trim();
  git("init","-q");
  writeFileSync(join(checkout,"src","base.css"),"body{}\n");
  writeFileSync(join(checkout,"src","app","entry.css"),".entry{}\n");
  writeFileSync(join(checkout,"src","app","entry.ts"),"export const route = 1;\n");
  git("add",".");
  git("commit","-qm","projection inputs");
  const fixture = prepareMigrationFixtureSource(checkout,git("rev-parse","HEAD"),scratch);
  assert.equal(readFileSync(join(fixture,"app","entry.ts"),"utf8"),"export const route = 1;\n");
  assert.equal(existsSync(join(fixture,"base.css")),false);
  assert.equal(existsSync(join(fixture,"app","entry.css")),false);
  symlinkSync("entry.ts",join(checkout,"src","app","alias.ts"));
  git("add",".");
  git("commit","-qm","unsupported symlink");
  assert.throws(() => prepareMigrationFixtureSource(checkout,git("rev-parse","HEAD"),scratch),/Unsupported fixture source entry/u);
});
