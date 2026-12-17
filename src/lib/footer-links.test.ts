import assert from "node:assert/strict";
import test from "node:test";
import { isDirectFooterLink } from "./footer-links";

test("direct footer links support the free course, fragments and query URLs", () => {
  for (const href of [
    "/",
    "/courses/free-mini-course",
    "#contact",
    "/shop?next=https://lashher.com/",
  ]) {
    assert.equal(isDirectFooterLink(href), true, href);
  }
});

test("direct footer links reject pasted URLs and host overrides", () => {
  for (const href of [
    "/https://lashher.com/courses/free-mini-course",
    "/HTTP://example.org",
    "https://example.org",
    "//example.org",
    "/\\example.org",
    "/\t/example.org",
    "javascript:alert(1)",
    "",
  ]) {
    assert.equal(isDirectFooterLink(href), false, href);
  }
});
