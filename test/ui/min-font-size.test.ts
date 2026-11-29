import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

// Requirement: 12px is the smallest type size anywhere in the UI (readable in a
// recorded demo video). Arbitrary Tailwind sizes below 12px are not allowed.
const ROOTS = ["components", "app"];
const SMALL = /text-\[(\d+(?:\.\d+)?)px\]/g;

function walk(dir: string, out: string[]): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(tsx|ts)$/.test(entry.name)) out.push(full);
  }
}

describe("minimum font size", () => {
  it("uses no arbitrary text size below 12px in components or app", () => {
    const files: string[] = [];
    for (const root of ROOTS) walk(root, files);
    const offenders: string[] = [];
    for (const file of files) {
      const text = fs.readFileSync(file, "utf8");
      for (const match of text.matchAll(SMALL)) {
        if (Number(match[1]) < 12) offenders.push(`${file}: ${match[0]}`);
      }
    }
    assert.deepEqual(offenders, []);
  });
});
