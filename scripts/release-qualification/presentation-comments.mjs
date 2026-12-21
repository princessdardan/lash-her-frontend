import assert from "node:assert/strict";

// Accept only whole-line, empty JSX comment expressions inside presentation
// elements. Verify compiler output as well, including JSX whitespace semantics.
export function omitStandaloneJsxComments(ts, file, source, { ordinaryOnly = false } = {}) {
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  assert.equal(parsed.parseDiagnostics.length, 0, "Presentation source could not be parsed");
  const removals = [];
  function visit(node) {
    if (ts.isJsxExpression(node) && !node.expression && node.parent.children?.includes(node) &&
        (ts.isJsxFragment(node.parent) || ts.isJsxElement(node.parent))) {
      const start = node.getStart(parsed);
      const lineStart = source.lastIndexOf("\n", start - 1) + 1;
      const end = source.indexOf("\n", node.end);
      const comment = source.slice(start, node.end);
      if (end >= 0 && /^[ \t]*$/u.test(source.slice(lineStart, start)) &&
          /^\{\/\*[^\r\n]*\*\/\}$/u.test(comment) &&
          /^[ \t\r]*$/u.test(source.slice(node.end, end))) {
        if (ordinaryOnly) assert.doesNotMatch(comment,
          /[@#]|\b(?:eslint|global|globals|exported|prettier|biome|istanbul|c8|v8|webpack|oxlint)\b/iu,
          "Comment may contain a tool directive");
        removals.push([lineStart, end + 1]);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(parsed);
  const stripped = removals.reverse().reduce((text, [start, end]) => text.slice(0, start) + text.slice(end), source);
  const emit = input => ts.transpileModule(input, {fileName: file, compilerOptions: {removeComments: true,
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.ReactJSX}}).outputText;
  assert.equal(emit(stripped), emit(source), "JSX normalization would change compiled behavior");
  return stripped;
}
