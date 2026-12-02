// Keeps the CI workflow's pinned block/buzz-app commit in step with NOTES.md.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const workflow = readFileSync(join(root, ".github", "workflows", "ci.yml"), "utf8");
const notes = readFileSync(join(root, "NOTES.md"), "utf8");

test("the workflow pins one full 40-character block/buzz-app commit", () => {
  const definitions = [...workflow.matchAll(/^ {2}BUZZ_APP_REF: (\S+)(?: .*)?$/gm)];
  assert.equal(definitions.length, 1, "defined once");
  assert.match(definitions[0][1], /^[0-9a-f]{40}$/, "40-character commit SHA");
  assert.match(workflow, /^ {10}ref: \$\{\{ env\.BUZZ_APP_REF \}\}$/m, "checked out at BUZZ_APP_REF");
});

test("NOTES.md names the same block/buzz-app commit as CI", () => {
  const commit = workflow.match(/^ {2}BUZZ_APP_REF: ([0-9a-f]{40})/m)[1];
  const tested = notes.split("\n").filter((line) => line.startsWith("**Tested against**"));
  assert.equal(tested.length, 1, "NOTES.md has one 'Tested against' line");
  assert.ok(tested[0].includes(`block/buzz-app \`${commit}\``), `expected NOTES.md to cite ${commit}`);
});
