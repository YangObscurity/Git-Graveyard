/**
 * WP-UXD-D: Tomb autopsy & Death Certificate layout fixes.
 *
 * Focused coverage for the behavioural changes in this package:
 * - B01: the Autopsy card states each fact once (no eyebrow, no second
 *   "Grimoire Rules Checked", disclaimer as one muted sentence).
 * - B02: only rules with signals render a group/plaque; the empties fold into
 *   one muted summary line.
 * - B03: the stats render as a single definition row, not four bordered cards.
 * - C01/C02: the run log is a collapsed disclosure; the install banner is the
 *   one failure statement and the digest is a full-hash copy row.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  TombstoneView,
  stripDisclaimerTrailer,
} from "@/components/TombstoneView";
import {
  SignalRuleGroups,
  compressRuleIds,
} from "@/components/SignalRuleGroups";
import { RunLogDisclosure, ExhumeView } from "@/components/ExhumeView";
import { DeathCertificateView } from "@/components/DeathCertificateView";
import { DISCLAIMER } from "@/lib/grimoire/autopsy";
import type { AutopsyResult } from "@/lib/grimoire/autopsy";
import type { DeathCertificate } from "@/lib/exhume/death-certificate";

function render(el: React.ReactElement): string {
  return renderToStaticMarkup(el);
}

const RULES = ["M1", "M2", "M3", "M4", "M5", "M6"];

function makeAutopsy(overrides: Record<string, unknown> = {}): AutopsyResult {
  const emptyByRule: Record<string, unknown[]> = {};
  for (const ruleId of RULES) emptyByRule[ruleId] = [];
  const base = {
    status: "dead",
    reasons: ["archived"],
    deadReasons: ["archived"],
    cause: `Repository is archived. ${DISCLAIMER}`,
    lastWords: "final commit",
    lastWordsRaw: "final commit",
    lastWordsEscaped: "final commit",
    escapedLastWords: "final commit",
    lifespanYears: 3,
    yearsDead: 1,
    asOf: "2024-11-15T12:00:00.000Z",
    receipts: [],
    signalChips: emptyByRule,
    chipsByRule: emptyByRule,
    chips: [],
    groupedChips: [],
    fullName: "octocat/legacy",
    full_name: "octocat/legacy",
    defaultBranch: "main",
    default_branch: "main",
    sha: "abcdef1234567",
    stars: 10,
    forks: 2,
    languages: ["JavaScript"],
    disclaimer: DISCLAIMER,
    verdict: {
      status: "dead",
      deadReasons: ["archived"],
      reasons: ["archived"],
      lifespanYears: 3,
      yearsDead: 1,
      asOf: "2024-11-15T12:00:00.000Z",
    },
  };
  return { ...base, ...overrides } as unknown as AutopsyResult;
}

function makeCert(overrides: Partial<DeathCertificate> = {}): DeathCertificate {
  const base = {
    schemaVersion: "v1",
    baseSha: "abcdef1234567890",
    primaryLanguage: "node",
    packageManager: "npm",
    createdAt: new Date().toISOString(),
    healthy: false,
    rows: [],
    runtimes: [],
    install: {
      step: "install",
      command: "npm install",
      status: "passed",
      exitCode: 0,
    },
    build: {
      step: "build",
      command: "npm run build",
      status: "passed",
      exitCode: 0,
    },
    test: { step: "test", command: "npm test", status: "passed", exitCode: 0 },
    failureClasses: [],
    failures: [],
    sha256: "a".repeat(64),
  };
  return { ...base, ...overrides } as unknown as DeathCertificate;
}

function chipsByRuleWith(
  signals: { ruleId: string; file: string; line: number }[]
) {
  const byRule: Record<string, unknown[]> = {};
  for (const ruleId of RULES) byRule[ruleId] = [];
  for (const signal of signals) byRule[signal.ruleId].push(signal);
  return byRule;
}

function autopsyWithOneSignal(): AutopsyResult {
  const byRule = chipsByRuleWith([{ ruleId: "M3", file: "index.js", line: 3 }]);
  return makeAutopsy({
    signalChips: byRule,
    chipsByRule: byRule,
    chips: [{ ruleId: "M3", file: "index.js", line: 3 }],
  });
}

describe("WP-UXD-D B01: Autopsy card states each fact once", () => {
  const html = render(
    <TombstoneView
      owner="octocat"
      repo="legacy"
      initialAutopsy={autopsyWithOneSignal()}
    />
  );

  it("drops the 'Section A: Instant Diagnosis' eyebrow", () => {
    assert.ok(!html.includes("Section A: Instant Diagnosis"));
  });

  it("states the rules-checked fact once, in the hero", () => {
    // The hero keeps it; the card's right-aligned duplicate is gone. The hero
    // splits "Grimoire" into a glossed span, so match the trailing phrase.
    const occurrences = html.match(/Rules Checked/g)?.length ?? 0;
    assert.equal(occurrences, 1);
  });

  it("renders the disclaimer once as muted text, not an amber notice", () => {
    assert.ok(html.includes('data-testid="grimoire-disclaimer"'));
    const tag = html.match(/<p[^>]*data-testid="grimoire-disclaimer"[^>]*>/)?.[0];
    assert.ok(tag, "the disclaimer is a paragraph");
    assert.ok(!tag.includes("crypt-notice"));
    // "has not run your code" (apostrophe-free substring of the disclaimer)
    // appears exactly once in the whole card.
    const mentions = html.match(/has not run your code/g)?.length ?? 0;
    assert.equal(mentions, 1);
  });

  it("strips the disclaimer trailer from the cause text", () => {
    assert.equal(
      stripDisclaimerTrailer(`Repository is archived. ${DISCLAIMER}`),
      "Repository is archived."
    );
    assert.equal(stripDisclaimerTrailer(""), "");
  });
});

describe("WP-UXD-D B03: stats render as one definition row", () => {
  const html = render(
    <TombstoneView
      owner="octocat"
      repo="legacy"
      initialAutopsy={makeAutopsy()}
    />
  );

  it("uses a <dl> with 12px sans labels and 20px values", () => {
    assert.ok(
      /<dl[^>]*class="[^"]*grid/.test(html),
      "stats render in a definition list"
    );
    assert.match(html, /<dt class="[^"]*text-xs font-sans/);
    assert.match(
      html,
      /<dd[^>]*data-testid="autopsy-lifespan"[^>]*class="[^"]*text-xl/
    );
  });

  it("no longer wraps each stat in a bordered well", () => {
    const statsBlock = html.slice(
      html.indexOf("<dl"),
      html.indexOf("</dl>") + 5
    );
    assert.ok(!statsBlock.includes("crypt-well"));
  });
});

describe("WP-UXD-D B02: empty rule states collapse to one line", () => {
  it("compressRuleIds compresses consecutive runs and lists the rest", () => {
    assert.equal(
      compressRuleIds(["M1", "M2", "M4", "M5", "M6"]),
      "M1–M2, M4–M6"
    );
    assert.equal(compressRuleIds(["M1"]), "M1");
    assert.equal(compressRuleIds([]), "");
  });

  it("only rules with signals render plaques and groups", () => {
    const html = render(
      <TombstoneView
        owner="octocat"
        repo="legacy"
        initialAutopsy={autopsyWithOneSignal()}
      />
    );
    assert.ok(html.includes('data-testid="rule-plaque-M3"'));
    assert.ok(!html.includes('data-testid="rule-plaque-M1"'));
    assert.ok(!html.includes("None recorded"));
    assert.ok(html.includes('data-testid="rule-groups-empty"'));
    assert.ok(html.includes("M1–M2, M4–M6: no signals detected"));
  });

  it("keeps non-empty rule groups expandable", () => {
    const html = render(
      <SignalRuleGroups
        chipsByRule={{ M1: [{ ruleId: "M1", file: "a.js", line: 1 }] }}
        ruleIds={["M1", "M2"]}
      />
    );
    assert.ok(
      html.includes('data-testid="rule-group-toggle-M1" aria-expanded="true"')
    );
    assert.ok(html.includes("M2: no signals detected"));
  });
});

describe("WP-UXD-D C01: the run log is a collapsed disclosure", () => {
  const rows = [
    { id: "1", step: "install", command: "npm ci", status: "passed" },
    { id: "2", step: "build", command: "npm run build", status: "passed" },
    { id: "3", step: "test", command: "npm test", status: "passed" },
    { id: "4", step: "report", command: "echo done", status: "passed" },
  ];

  it("is collapsed by default and labels the step count", () => {
    const html = render(<RunLogDisclosure rows={rows} />);
    assert.ok(html.includes('data-testid="exhume-recorded-commands"'));
    assert.ok(html.includes("Run log (4 steps)"));
    const toggle = html.match(
      /<button[^>]*data-testid="exhume-run-log-toggle"[^>]*>/
    );
    assert.ok(toggle, "the run log toggle renders");
    assert.ok(/aria-expanded="false"/.test(toggle![0]), "collapsed by default");
    assert.match(html, /data-open="false"/);
  });

  it("uses the singular label for a single step", () => {
    const html = render(<RunLogDisclosure rows={[rows[0]]} />);
    assert.ok(html.includes("Run log (1 step)"));
  });
});

describe("WP-UXD-D C02: certificate becomes the card, digest is full+copyable", () => {
  it("renders the full SHA-256 digest in a copy row with the view anchor", () => {
    const html = render(
      <DeathCertificateView certificate={makeCert()} runId="run-1" />
    );
    assert.ok(html.includes('data-testid="death-certificate-sha256"'));
    assert.ok(html.includes("a".repeat(64)), "the full digest is shown");
    assert.ok(
      !html.includes("aaaaaaaaaaaaaaaa..."),
      "the digest is not truncated"
    );
    assert.ok(html.includes("Copy certificate digest"));
    assert.ok(html.includes('id="death-certificate-view"'));
    assert.ok(html.includes("scroll-mt-20"));
  });
});

describe("WP-UXD-D C01: install failure is one statement with folded chips", () => {
  it("folds failure-class chips into the banner and drops the duplicate block", () => {
    const html = render(
      <DeathCertificateView
        certificate={makeCert({
          healthy: false,
          install: {
            step: "install",
            command: "npm ci",
            status: "failed",
            exitCode: 1,
            reason: "network unreachable",
          },
          build: { step: "build", command: "npm run build", status: "not run" },
          test: { step: "test", command: "npm test", status: "not run" },
          failureClasses: ["install_failed"],
          failures: [
            {
              step: "install",
              class: "network_error",
              message: "ENOTFOUND registry",
              ref: "log:1",
              excerpt: ["1", "2", "3", "4", "5", "6", "7", "8", "9"].join(
                "\n"
              ),
            },
          ],
        })}
        runId="run-1"
      />
    );
    const bannerIdx = html.indexOf('data-testid="install-failure-primary"');
    assert.ok(bannerIdx >= 0, "the install-failure banner renders");
    const bannerOpenStart = html.lastIndexOf("<div", bannerIdx);
    assert.ok(bannerOpenStart >= 0);
    let depth = 0;
    let bannerCloseIdx = -1;
    const divRe = /<\/?div\b/g;
    divRe.lastIndex = bannerOpenStart;
    let divMatch: RegExpExecArray | null;
    while ((divMatch = divRe.exec(html)) !== null) {
      if (divMatch[0] === "<div") depth += 1;
      else depth -= 1;
      if (depth === 0) {
        bannerCloseIdx = divMatch.index;
        break;
      }
    }
    assert.ok(bannerCloseIdx > bannerIdx, "found matching closing </div> for install-failure-primary");
    const chipIdx = html.indexOf('data-testid="failure-class-chip"');
    assert.ok(
      chipIdx > bannerIdx && chipIdx < bannerCloseIdx,
      "failure-class chips render strictly inside the install-failure-primary banner"
    );
    assert.ok(!html.includes("Diagnosed Failure Classes"));
    assert.ok(html.includes("Show captured excerpt"));
  });

  it("still shows failure classes for non-install failures", () => {
    const html = render(
      <DeathCertificateView
        certificate={makeCert({
          healthy: false,
          build: {
            step: "build",
            command: "npm run build",
            status: "failed",
            exitCode: 2,
          },
          failureClasses: ["build_failed"],
          failures: [
            {
              step: "build",
              class: "syntax_error",
              message: "Unexpected token",
              excerpt: "SyntaxError: Unexpected token",
            },
          ],
        })}
        runId="run-1"
      />
    );
    assert.ok(html.includes("Diagnosed Failure Classes"));
    assert.ok(html.includes('data-testid="failure-class-chip"'));
  });
});

describe("WP-UXD-D C02: ExhumeView makes the certificate the card", () => {
  const html = render(
    <ExhumeView
      repoUrl="https://github.com/octocat/legacy"
      sha="abcdef1"
      initialCertificate={makeCert()}
    />
  );

  it("drops the outer 'Live Exhume & Death Certificate' title after completion", () => {
    assert.ok(!html.includes("Live Exhume &amp; Death Certificate"));
    assert.ok(!html.includes("Live Exhume & Death Certificate"));
    assert.ok(!html.includes("crypt-panel p-6"));
  });

  it("shows a certificate-ready cue that anchors to the certificate heading", () => {
    assert.ok(html.includes('data-testid="certificate-ready-pill"'));
    assert.ok(html.includes('href="#death-certificate-view"'));
    assert.ok(html.includes('id="death-certificate-view"'));
  });
});

describe("WP-PR86-FIX2: install banner favors the final retry failure", () => {
  it("shows the retry failure excerpt in install-failure-primary when both install and retry fail", () => {
    const html = render(
      <DeathCertificateView
        certificate={makeCert({
          healthy: false,
          install: {
            step: "install",
            command: "npm ci",
            status: "failed",
            exitCode: 1,
            errorExcerpt:
              "npm ERR! code ENOTFOUND\ngetaddrinfo ENOTFOUND registry.npmjs.org",
          },
          retry: {
            step: "retry",
            command: "npm install",
            status: "failed",
            exitCode: 1,
            errorExcerpt:
              "EACCES: permission denied, open '/usr/lib/node_modules/.cache'",
          },
          build: { step: "build", command: "npm run build", status: "not run" },
          test: { step: "test", command: "npm test", status: "not run" },
          failureClasses: ["install_failed", "install_retry_failed"],
          failures: [
            {
              step: "install",
              class: "install_failed",
              message: "ENOTFOUND registry.npmjs.org",
              excerpt:
                "npm ERR! code ENOTFOUND\ngetaddrinfo ENOTFOUND registry.npmjs.org",
            },
            {
              step: "retry",
              class: "install_retry_failed",
              message: "EACCES permission denied",
              excerpt:
                "EACCES: permission denied, open '/usr/lib/node_modules/.cache'",
            },
          ],
        })}
        runId="run-1"
      />
    );

    const bannerIdx = html.indexOf('data-testid="install-failure-primary"');
    assert.ok(bannerIdx >= 0, "the install-failure banner renders");
    const bannerOpenStart = html.lastIndexOf("<div", bannerIdx);
    assert.ok(bannerOpenStart >= 0);
    let depth = 0;
    let bannerCloseIdx = -1;
    const divRe = /<\/?div\b/g;
    divRe.lastIndex = bannerOpenStart;
    let divMatch: RegExpExecArray | null;
    while ((divMatch = divRe.exec(html)) !== null) {
      if (divMatch[0] === "<div") depth += 1;
      else depth -= 1;
      if (depth === 0) {
        bannerCloseIdx = divMatch.index;
        break;
      }
    }
    assert.ok(bannerCloseIdx > bannerIdx);
    const bannerHtml = html.slice(bannerOpenStart, bannerCloseIdx);
    assert.ok(
      bannerHtml.includes("EACCES: permission denied"),
      "the final retry failure excerpt is shown in the primary banner"
    );
    assert.ok(
      !bannerHtml.includes("ENOTFOUND registry.npmjs.org"),
      "the first install failure excerpt is not shown as the primary excerpt"
    );
  });
});

describe("WP-CENTER-FIX: inner max-width containers center inside PageShell", () => {
  const repoRoot = process.cwd();
  const tombPage = fs.readFileSync(
    path.join(repoRoot, "app", "tomb", "[owner]", "[repo]", "page.tsx"),
    "utf8"
  );
  const runPage = fs.readFileSync(
    path.join(repoRoot, "app", "runs", "[runId]", "page.tsx"),
    "utf8"
  );

  it("centers the tomb max-w-4xl container with mx-auto", () => {
    assert.ok(
      /<div className="mx-auto max-w-4xl space-y-8">/.test(tombPage),
      "tomb page max-w-4xl container carries mx-auto"
    );
  });

  it("centers the run entry max-w-2xl container with mx-auto", () => {
    assert.ok(
      /<div className="mx-auto w-full max-w-2xl">/.test(runPage),
      "run entry page max-w-2xl container carries mx-auto"
    );
  });
});

