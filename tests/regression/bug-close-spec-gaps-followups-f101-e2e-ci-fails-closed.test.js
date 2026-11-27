import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

/**
 * close-spec-gaps-followups:F101: the e2e CI could go green with nothing tested.
 *
 * Root cause: the e2e-summary step "Check E2E test results" failed only on a `failure`
 * result; a cancelled e2e-tests job exited 0 with a warning, and a cancelled or skipped
 * gate, or a failed setup, fell through to "All E2E tests passed!". `run-tests.sh` only
 * printed a warning when gnome-shell had crashed during the run and never checked that the
 * image ran the GNOME major its Fedora maps to. `make e2e-test-all` swallowed every failed
 * version (`|| echo`) and exited 0.
 *
 * Fix: the step fails on any job result other than `success` (a draft PR, whose lanes
 * never run, exits 0); `lib.sh` gains `check_gnome_major` (called after `wait_for_shell`)
 * and `check_shell_alive` (its failure sets TEST_EXIT=1); the image carries
 * FORGE_FEDORA_VERSION; `e2e-test-all` lists the failed versions and exits 1.
 *
 * These tests run the real workflow step (sliced out of the YAML), the real `lib.sh`
 * functions and the real Makefile target, with the shell and the lanes stubbed.
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const JOBS = ["setup", "e2e-tests", "e2e-keybinding-gate", "e2e-multimonitor-gate"];

function verdictStep() {
  const lines = readFileSync(join(ROOT, ".github/workflows/e2e-testing.yml"), "utf8").split("\n");
  const start = lines.findIndex((l) => l.trim() === "- name: Check E2E test results");
  expect(start).toBeGreaterThan(-1);
  const stepIndent = lines[start].indexOf("-");
  const runAt = lines.findIndex((l, i) => i > start && l.trim() === "run: |");
  const body = [];
  for (let i = runAt + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() !== "" && line.search(/\S/) <= stepIndent) break;
    body.push(line);
  }
  const indent = Math.min(...body.filter((l) => l.trim()).map((l) => l.search(/\S/)));
  return body.map((l) => l.slice(indent)).join("\n");
}

function runVerdict(results, draft = "") {
  let script = verdictStep();
  for (const job of JOBS) {
    script = script.replaceAll(`\${{ needs.${job}.result }}`, results[job] ?? "");
  }
  return spawnSync("bash", ["-e", "-c", script], {
    encoding: "utf8",
    env: { ...process.env, DRAFT: draft },
  });
}

const allSuccess = Object.fromEntries(JOBS.map((j) => [j, "success"]));

function runLib(body, env = {}) {
  return spawnSync("bash", ["-c", `source docker/scripts/lib.sh\n${body}`], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, TEST_DIR: join(ROOT, "tests/e2e"), ...env },
  });
}

describe("close-spec-gaps-followups:F101: the e2e CI fails when it tested nothing", () => {
  describe("the e2e-summary verdict", () => {
    it("passes when every job succeeded", () => {
      const r = runVerdict(allSuccess);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("All E2E lanes passed");
    });

    for (const job of JOBS) {
      for (const result of ["failure", "cancelled", "skipped", ""]) {
        it(`fails when ${job} is '${result}'`, () => {
          const r = runVerdict({ ...allSuccess, [job]: result });
          expect(r.status).toBe(1);
          expect(r.stdout).toContain(`::error::${job} result: ${result}`);
        });
      }
    }

    it("names every job that did not succeed", () => {
      const r = runVerdict({ ...allSuccess, "e2e-tests": "cancelled", setup: "failure" });
      expect(r.status).toBe(1);
      expect(r.stdout).toContain("::error::setup result: failure");
      expect(r.stdout).toContain("::error::e2e-tests result: cancelled");
    });

    it("lets a draft PR through, whose lanes never run", () => {
      const skipped = Object.fromEntries(JOBS.map((j) => [j, "skipped"]));
      const r = runVerdict({ ...skipped, setup: "success" }, "true");
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("Draft PR: E2E lanes skipped");
    });
  });

  describe("check_gnome_major in lib.sh", () => {
    const stub = (version) => `get_gnome_version() { echo ${version}; }\ncheck_gnome_major`;

    it("passes and says so when the major matches the lane's Fedora", () => {
      const r = runLib(stub("49.10"), { FORGE_FEDORA_VERSION: "43" });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("GNOME version check: Fedora 43 runs GNOME 49.10 (expected 49)");
    });

    it("fails when the image runs another major", () => {
      const r = runLib(stub("48.8"), { FORGE_FEDORA_VERSION: "43" });
      expect(r.status).toBe(1);
      expect(r.stdout).toContain("ERROR: Fedora 43 should run GNOME 49, got '48.8'");
    });

    it("says it skipped when the Fedora has no expected major", () => {
      const r = runLib(stub("49.10"), { FORGE_FEDORA_VERSION: "" });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("GNOME version check skipped (no expected version for Fedora '')");
    });
  });

  describe("check_shell_alive in lib.sh", () => {
    it("passes while the shell answers", () => {
      const r = runLib(`gdbus() { echo "(true, '2')"; }\ncheck_shell_alive`);
      expect(r.status).toBe(0);
    });

    it("fails and says so when the shell is gone", () => {
      const r = runLib(`gdbus() { return 1; }\ncheck_shell_alive`);
      expect(r.status).toBe(1);
      expect(r.stdout).toContain("ERROR: gnome-shell crashed during tests!");
    });
  });

  describe("make e2e-test-all", () => {
    const make = (stub) =>
      spawnSync("make", ["-s", "e2e-test-all", "SUPPORTED_FEDORA_VERSIONS=39 40", `MAKE=${stub}`], {
        cwd: ROOT,
        encoding: "utf8",
      });

    it("fails and lists every version that failed", () => {
      const r = make("false");
      expect(r.status).not.toBe(0);
      expect(r.stdout).toContain("E2E tests failed for Fedora: 39 40");
    });

    it("passes when every version passed", () => {
      expect(make("true").status).toBe(0);
    });
  });
});
