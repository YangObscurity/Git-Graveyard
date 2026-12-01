"use client";

import React, { useEffect, useId, useRef, useState } from "react";
import { StateGlyph } from "@/components/ui/StateGlyph";
import { StatusPill } from "@/components/ui/StatusPill";
import { describeOutcome } from "@/lib/ui/run-routes";
import type {
  EvidenceAgent,
  EvidenceBundle,
  EvidenceCommitLink,
  EvidenceHook,
  EvidenceSteering,
  KiroEvidenceDoc,
  PublishedRunEvidence,
} from "@/lib/evidence/evidence-service";

const COMMIT_COPY_RESET_MS = 2000;

async function copyCommitShaValue(value: string): Promise<"copied" | "failed"> {
  if (typeof navigator === "undefined" || !navigator.clipboard) {
    return "failed";
  }
  try {
    await navigator.clipboard.writeText(value);
    return "copied";
  } catch {
    return "failed";
  }
}

export interface BuiltWithKiroEvidenceProps {
  bundle?: EvidenceBundle;
  build?: KiroEvidenceDoc;
  recentRuns?: PublishedRunEvidence[];
}

const NONE_FOUND = "None found";

function SectionHeading({ index, title }: { index: string; title: string }): React.ReactElement {
  return (
    <h3 className="text-xs font-semibold text-bone uppercase tracking-[0.16em]">
      {index} · {title}
    </h3>
  );
}

function EmptyLine({ label }: { label: string }): React.ReactElement {
  return (
    <p className="text-xs text-dust font-mono" data-testid={`evidence-empty-${label}`}>
      {NONE_FOUND}
    </p>
  );
}

function SpecsSection({ build }: { build: KiroEvidenceDoc }): React.ReactElement {
  const seen = new Set<string>();
  const specs = build.specs.filter((s) => {
    if (seen.has(s.name)) return false;
    seen.add(s.name);
    return true;
  });
  return (
    <section className="crypt-panel crypt-kiro-rim crypt-reveal rounded-2xl p-6 space-y-3" data-testid="evidence-specs">
      <SectionHeading index="01" title="Specs (.kiro/specs)" />
      {specs.length === 0 ? (
        <EmptyLine label="specs" />
      ) : (
        <ul className="list-disc list-inside space-y-1.5 text-xs font-mono text-parchment">
          {specs.map((s) => (
            <li key={s.path} data-testid="evidence-spec-item">
              <span className="text-[var(--state-risen-fg)]">{s.name}</span>{" "}
              <span className="text-dust">— {s.path}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function SteeringSection({ build }: { build: KiroEvidenceDoc }): React.ReactElement {
  return (
    <section className="crypt-panel crypt-kiro-rim crypt-reveal rounded-2xl p-6 space-y-3" data-testid="evidence-steering">
      <SectionHeading index="02" title="Steering files (.kiro/steering)" />
      {build.steering.length === 0 ? (
        <EmptyLine label="steering" />
      ) : (
        <ul className="space-y-2 text-xs font-mono text-parchment">
          {build.steering.map((s: EvidenceSteering) => (
            <li
              key={s.path}
              className="flex flex-wrap items-center gap-2"
              data-testid="evidence-steering-item"
            >
              <span className="text-[var(--state-risen-fg)]">{s.name}</span>
              <span className="crypt-well rounded-md px-2 py-0.5 text-xs text-[var(--state-wait-fg)]">
                inclusion: {s.inclusion}
              </span>
              <span className="text-dust">{s.path}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function HooksSection({ build }: { build: KiroEvidenceDoc }): React.ReactElement {
  return (
    <section className="crypt-panel crypt-kiro-rim crypt-reveal rounded-2xl p-6 space-y-3" data-testid="evidence-hooks">
      <SectionHeading index="03" title="Build hooks (.kiro/hooks)" />
      {build.hooks.length === 0 ? (
        <EmptyLine label="hooks" />
      ) : (
        <ul className="space-y-2.5 text-xs font-mono text-parchment">
          {build.hooks.map((h: EvidenceHook, i) => (
            <li key={`${h.name}-${i}`} className="space-y-1" data-testid="evidence-hook-item">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[var(--state-risen-fg)]">{h.name}</span>
                <span className="crypt-kiro">
                  <StateGlyph family="kiro" variant="spec" />
                  <span>{h.trigger}</span>
                </span>
                {h.matcher && <span className="text-dust">match {h.matcher}</span>}
              </div>
              {h.command && <div className="text-dust pl-4">→ {h.command}</div>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function AgentsSection({ build }: { build: KiroEvidenceDoc }): React.ReactElement {
  return (
    <section className="crypt-panel crypt-kiro-rim crypt-reveal rounded-2xl p-6 space-y-4" data-testid="evidence-agents">
      <SectionHeading index="04" title="Role agent templates (lib/agents/templates)" />
      {build.agents.length === 0 ? (
        <EmptyLine label="agents" />
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {build.agents.map((a: EvidenceAgent) => (
            <div
              key={a.path}
              className="crypt-well rounded-xl p-4 space-y-2.5"
              data-testid="evidence-agent-item"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-semibold text-[var(--state-risen-fg)]">{a.name}</span>
                {a.modelTier && <span className="text-xs text-[var(--state-wait-fg)]">{a.modelTier}</span>}
              </div>
              {a.description && (
                <p className="text-xs text-ash leading-snug">{a.description}</p>
              )}
              <div className="text-xs font-mono space-y-1.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-dust">tools: </span>
                  {a.tools.length > 0 ? (
                    a.tools.map((t) => (
                      <span key={t} className="tool-chip">
                        {t}
                      </span>
                    ))
                  ) : (
                    <span className="text-parchment">{NONE_FOUND}</span>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-dust">excluded: </span>
                  {a.excludedTools.length > 0 ? (
                    a.excludedTools.map((t) => (
                      <span key={t} className="tool-chip tool-chip--off">
                        {t}
                      </span>
                    ))
                  ) : (
                    <span className="text-parchment">{NONE_FOUND}</span>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-dust">permissions: </span>
                  {a.permissions.length > 0 ? (
                    a.permissions.map((p, idx) => (
                      <StatusPill
                        key={`${p.capability}-${idx}`}
                        tone={p.effect.toLowerCase() === "allow" ? "emerald" : "crimson"}
                        label={`${p.capability}:${p.effect}`}
                      />
                    ))
                  ) : (
                    <span className="text-parchment">{NONE_FOUND}</span>
                  )}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function RuntimeRunsSection({ runs }: { runs: PublishedRunEvidence[] }): React.ReactElement {
  return (
    <section className="crypt-panel crypt-kiro-rim crypt-reveal rounded-2xl p-6 space-y-4" data-testid="evidence-runtime-runs">
      <SectionHeading index="05" title="Recent published runs (runtime Skeleton records)" />
      {runs.length === 0 ? (
        <EmptyLine label="runtime-runs" />
      ) : (
        <div className="space-y-4">
          {runs.map((run) => {
            const outcomeInfo = run.outcome ? describeOutcome(run.outcome) : null;
            return (
              <div
                key={run.runId || run.date}
                className="crypt-well rounded-xl p-4 space-y-3"
                data-testid="evidence-run-item"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-sm font-semibold text-bone">
                    {run.repository || run.runId || "unknown run"}
                  </span>
                  {outcomeInfo && (
                    <StatusPill
                      tone={outcomeInfo.tone}
                      label={outcomeInfo.label}
                      className="text-xs px-2.5 py-0.5"
                    />
                  )}
                </div>
                {run.skeletons.length === 0 ? (
                  <EmptyLine label={`skeletons-${run.runId || "run"}`} />
                ) : (
                  <div className="overflow-x-auto">
                    <table className="crypt-table w-full text-xs font-mono text-parchment">
                      <thead>
                        <tr className="text-left text-dust">
                          <th className="pr-3 py-1.5 font-semibold">Role</th>
                          <th className="pr-3 py-1.5 font-semibold">Agent</th>
                          <th className="pr-3 py-1.5 font-semibold">Model</th>
                          <th className="pr-3 py-1.5 font-semibold">Kiro CLI</th>
                          <th className="pr-3 py-1.5 font-semibold">Session</th>
                          <th className="py-1.5 font-semibold">Timestamp</th>
                        </tr>
                      </thead>
                      <tbody>
                        {run.skeletons.map((sk, i) => (
                          <tr key={`${sk.sessionId || sk.role}-${i}`} data-testid="evidence-skeleton-row">
                            <td className="pr-3 py-1.5 text-[var(--state-risen-fg)]">{sk.role || NONE_FOUND}</td>
                            <td className="pr-3 py-1.5">{sk.agentName || NONE_FOUND}</td>
                            <td className="pr-3 py-1.5">{sk.modelId || NONE_FOUND}</td>
                            <td className="pr-3 py-1.5">{sk.kiroCliVersion || NONE_FOUND}</td>
                            <td className="pr-3 py-1.5">{sk.sessionId || NONE_FOUND}</td>
                            <td className="py-1.5 text-dust">
                              {sk.timestamp > 0 ? new Date(sk.timestamp).toISOString() : NONE_FOUND}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

function CommitLinksSection({ commits }: { commits: EvidenceCommitLink[] }): React.ReactElement {
  const [showAll, setShowAll] = useState(false);
  const [copyStatusBySha, setCopyStatusBySha] = useState<Record<string, "copied" | "failed">>({});
  const [statusMessage, setStatusMessage] = useState<string>("");
  const timersRef = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const announceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isMountedRef = useRef<boolean>(true);
  const listId = useId();
  const visible = showAll ? commits : commits.slice(0, 8);

  useEffect(() => {
    isMountedRef.current = true;
    const timers = timersRef.current;
    return () => {
      isMountedRef.current = false;
      if (announceTimerRef.current) clearTimeout(announceTimerRef.current);
      for (const timer of Object.values(timers)) {
        clearTimeout(timer);
      }
    };
  }, []);

  async function handleCopyCommitSha(shaKey: string, fullSha: string) {
    const result = await copyCommitShaValue(fullSha);
    if (!isMountedRef.current) return;
    if (timersRef.current[shaKey]) {
      clearTimeout(timersRef.current[shaKey]);
    }
    if (announceTimerRef.current) {
      clearTimeout(announceTimerRef.current);
    }
    setCopyStatusBySha((prev) => ({ ...prev, [shaKey]: result }));
    const announcement =
      result === "copied"
        ? `Copied commit SHA ${fullSha}.`
        : `Could not copy commit SHA ${fullSha} to the clipboard.`;
    setStatusMessage("");
    announceTimerRef.current = setTimeout(() => {
      announceTimerRef.current = null;
      if (isMountedRef.current) setStatusMessage(announcement);
    }, 10);
    timersRef.current[shaKey] = setTimeout(() => {
      delete timersRef.current[shaKey];
      if (!isMountedRef.current) return;
      setCopyStatusBySha((prev) => {
        const next = { ...prev };
        delete next[shaKey];
        return next;
      });
      setStatusMessage("");
    }, COMMIT_COPY_RESET_MS);
  }

  return (
    <section className="crypt-panel crypt-kiro-rim crypt-reveal rounded-2xl p-6 space-y-3" data-testid="evidence-commit-links">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SectionHeading index="06" title="Spec and task commit links" />
        {commits.length > 8 && (
          <button
            type="button"
            data-testid="evidence-commits-toggle"
            aria-expanded={showAll}
            aria-controls={listId}
            onClick={() => setShowAll((prev) => !prev)}
            className="crypt-btn-ghost crypt-btn-sm rounded-xl"
          >
            {showAll ? "Show fewer" : `Show all ${commits.length}`}
          </button>
        )}
      </div>
      <span role="status" aria-live="polite" className="sr-only">
        {statusMessage}
      </span>
      {commits.length === 0 ? (
        <EmptyLine label="commit-links" />
      ) : (
        <ul id={listId} className="commit-list text-xs font-mono text-parchment space-y-1.5">
          {visible.map((c, idx) => {
            const shaToCopy = c.sha || c.shortSha;
            const shaKey = c.sha || c.shortSha;
            const status = copyStatusBySha[shaKey];
            const shaBtnLabel =
              status === "copied"
                ? "Copied"
                : status === "failed"
                ? "Copy failed"
                : "Copy SHA";
            return (
              <li
                key={c.sha}
                className={`flex flex-wrap items-center gap-2.5 rounded-lg px-2 py-1 -mx-2 hover:bg-[var(--bg-slab-hover)] transition-colors motion-reduce:transition-none ${
                  showAll && idx >= 8 ? "crypt-enter" : ""
                }`}
              >
                <span className="crypt-well rounded px-2 py-0.5 text-[var(--state-risen-fg)]">
                  {c.shortSha}
                </span>
                <span className="text-bone flex-1 min-w-0">{c.subject}</span>
                {c.refs && <span className="text-dust">({c.refs})</span>}
                <button
                  type="button"
                  data-testid={`copy-commit-sha-${c.shortSha}`}
                  data-copy-status={status ?? "idle"}
                  onClick={() => void handleCopyCommitSha(shaKey, shaToCopy)}
                  aria-label={`${shaBtnLabel} — commit ${shaToCopy}`}
                  className={`crypt-btn-ghost crypt-btn-sm rounded-lg shrink-0 ${
                    status === "copied" ? "crypt-stamp is-pressing" : ""
                  }`}
                >
                  {shaBtnLabel}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function NotKiroSection(): React.ReactElement {
  return (
    <section
      className="crypt-panel crypt-reveal rounded-2xl p-6 space-y-3 border-l-2 border-l-[var(--arcane-amber)]"
      data-testid="evidence-not-kiro"
    >
      <SectionHeading index="07" title="What does not use Kiro" />
      <div className="text-xs font-mono text-parchment space-y-2">
        <p>
          The Grimoire autopsy path runs no model. It is a deterministic, rule-based
          engine (rules M1–M6 over <code className="crypt-well rounded px-1.5 py-0.5">@babel/parser</code>{" "}
          and <code className="crypt-well rounded px-1.5 py-0.5">web-tree-sitter</code>) that diagnoses
          why a repository died and doubles as the pre-merge gate.
        </p>
        <ul className="list-disc list-inside space-y-1 text-ash">
          <li>No Kiro CLI session and no model call during the autopsy.</li>
          <li>No repository code is executed during the autopsy.</li>
          <li>
            Rules and gates that do not call models: the Grimoire syntax gate, the
            deterministic Scheduler dependency evaluation, and the Warden merge gate
            checks (candidateSha256 match, no test weakening).
          </li>
        </ul>
      </div>
    </section>
  );
}

export function BuiltWithKiroEvidence({
  bundle,
  build: buildProp,
  recentRuns: runsProp,
}: BuiltWithKiroEvidenceProps): React.ReactElement {
  const build: KiroEvidenceDoc =
    bundle?.build ??
    buildProp ?? {
      schemaVersion: "v1",
      generatedFromSha: "",
      specs: [],
      steering: [],
      hooks: [],
      agents: [],
      commitLinks: [],
    };
  const runs: PublishedRunEvidence[] = bundle?.recentRuns ?? runsProp ?? [];

  return (
    <div
      className="space-y-6 font-mono"
      data-testid="built-with-kiro-evidence"
      data-ui-element="built-with-kiro-evidence"
    >
      <section className="space-y-1.5">
        <h2 className="text-xl md:text-2xl font-bold text-bone tracking-tight">
          How Kiro built and ran Git-Graveyard
        </h2>
        <p className="text-xs text-ash">
          Every item below is generated from real files and run records
          {build.generatedFromSha ? ` at commit ${build.generatedFromSha}` : ""}.
        </p>
      </section>

      <SpecsSection build={build} />
      <SteeringSection build={build} />
      <HooksSection build={build} />
      <AgentsSection build={build} />
      <RuntimeRunsSection runs={runs} />
      <CommitLinksSection commits={build.commitLinks} />
      <NotKiroSection />
    </div>
  );
}

export default BuiltWithKiroEvidence;