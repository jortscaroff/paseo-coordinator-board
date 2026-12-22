import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gradleEvidence } from "../server/gradle-evidence";

const folders: string[] = [];
afterEach(() => {
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const suite = `<?xml version="1.0" encoding="UTF-8"?>
<testsuite name="private-name" tests="3" failures="1" skipped="1" errors="0" time="0.03">
  <testcase name="private-message"><failure>private-output</failure></testcase>
  <testcase name="second"><skipped/></testcase><testcase name="third"/>
</testsuite>`;

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "gradle-evidence-"));
  folders.push(dir);
  const start = Date.now() - 2_000;
  const runner = join(dir, "worker.mjs");
  writeFileSync(runner, gradleEvidence + "\nconsole.log(JSON.stringify(collectGradleEvidence(process.cwd()," + start + ")));");
  const write = (name: string, content = suite) => {
    const path = join(dir, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
    return path;
  };
  const run = () => JSON.parse(execFileSync("node", [runner], {
    cwd: dir, encoding: "utf8", timeout: 5000, maxBuffer: 1024 * 1024, shell: false,
  }));
  return { dir, start, write, run };
}

test("runner sums only fresh Gradle report headers and keeps relative paths", () => {
  const f = fixture();
  const root = join("build", "test-results", "test", "TEST-root.xml");
  const child = join("lib", "build", "test-results", "unit", "TEST-lib.xml");
  f.write(root);
  f.write(child);
  f.write("test-results/TEST-other.xml");
  f.write("lib/build/tmp/TEST-other.xml");
  f.write("node_modules/other/build/test-results/TEST-other.xml");
  f.write("lib/build/test-results/unit/example.xml");
  const result = f.run();
  expect(result.reports.sort()).toEqual([root, child].sort());
  expect(result.counts).toEqual({ tests: 6, failures: 2, errors: 0, skipped: 2 });
  expect(result.status).toBe("collected");
  expect(JSON.stringify(result)).not.toContain("private");
  expect(result).not.toHaveProperty("passed");
});

test("absent, reused, future-dated and linked files provide no fresh results", () => {
  const f = fixture();
  expect(f.run().status).toBe("missing");
  const old = f.write("build/test-results/TEST-reused.xml");
  utimesSync(old, 1, 1);
  const future = f.write("build/test-results/TEST-future.xml");
  utimesSync(future, Date.now() / 1000 + 600, Date.now() / 1000 + 600);
  if (process.platform !== "win32") {
    const other = f.write("other/TEST-behind.xml");
    symlinkSync(other, join(f.dir, "build/test-results/TEST-file.xml"));
    symlinkSync(dirname(other), join(f.dir, "build/test-results/link"));
    mkdirSync(join(f.dir, "child/build"), { recursive: true });
    symlinkSync(dirname(other), join(f.dir, "child/build/test-results"));
  }
  expect(f.run()).toMatchObject({ status: "stale", reports: [], stale: 2, counts: { tests: 0 } });
});

test("truncated reports, doctypes, duplicate fields and inconsistent totals are excluded", () => {
  const f = fixture();
  const invalid = [suite.slice(0, -2), "<!DOCTYPE x>" + suite, suite.replace('tests="3"', 'tests="3" tests="4"'),
    suite.replace('tests="3"', 'tests="1"'), suite.replace('errors="0"', ""), suite + suite];
  invalid.forEach((text, i) => f.write("build/test-results/test/TEST-" + i + ".xml", text));
  expect(f.run()).toMatchObject({ status: "malformed", reports: [], malformed: invalid.length, counts: { tests: 0 } });
});

test("oversized files cannot contribute partial suite counts", () => {
  const f = fixture();
  f.write("build/test-results/test/TEST-large.xml", suite + " ".repeat(1024 * 1024));
  expect(f.run()).toMatchObject({ status: "limited", limited: true, reports: [], counts: { tests: 0 } });
});

test("bounded traversal marks partial results even when the suite header is valid", () => {
  const f = fixture();
  f.write(join("build", "test-results", ...Array(25).fill("d"), "TEST-deep.xml"));
  expect(f.run()).toMatchObject({ status: "limited", limited: true, reports: [] });
});

test("valid suite totals remain available when another report is damaged", () => {
  const f = fixture();
  f.write("build/test-results/test/TEST-good.xml");
  f.write("build/test-results/test/TEST-invalid.xml", suite.replace('errors="0"', 'errors="-1"'));
  expect(f.run()).toMatchObject({
    status: "malformed", malformed: 1, reports: [join("build", "test-results", "test", "TEST-good.xml")],
    counts: { tests: 3, failures: 1, skipped: 1, errors: 0 },
  });
});
