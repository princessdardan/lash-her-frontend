import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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
  writeFileSync(join(checkout,"src","app","readable-tool.sh"),"#!/bin/sh\n");
  chmodSync(join(checkout,"src","app","readable-tool.sh"),0o755);
  git("add",".");
  git("commit","-qm","projection inputs");
  const previousMask = process.umask(0o077);
  let fixture;
  try { fixture = prepareMigrationFixtureSource(checkout,git("rev-parse","HEAD"),scratch); }
  finally { process.umask(previousMask); }
  const mode = path => statSync(path).mode & 0o777;
  assert.equal(mode(dirname(fixture)),0o700);
  for (const path of [fixture,join(fixture,"app")]) assert.equal(mode(path),0o755);
  assert.equal(mode(join(fixture,"app","entry.ts")),0o644);
  assert.equal(mode(join(fixture,"app","readable-tool.sh")),0o755);
  assert.equal(readFileSync(join(fixture,"app","entry.ts"),"utf8"),"export const route = 1;\n");
  assert.equal(existsSync(join(fixture,"base.css")),false);
  assert.equal(existsSync(join(fixture,"app","entry.css")),false);
  symlinkSync("entry.ts",join(checkout,"src","app","alias.ts"));
  git("add",".");
  git("commit","-qm","unsupported symlink");
  assert.throws(() => prepareMigrationFixtureSource(checkout,git("rev-parse","HEAD"),scratch),/Unsupported fixture source entry/u);
});
