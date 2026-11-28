import type { RunRecord } from "@/lib/runs/run-store";
import {
  isKnownArtifactKey,
  readServedArtifactFile,
} from "@/lib/runs/artifact-files";
import { isSafeRunId, resolveRunStore } from "@/lib/runtime/store-context";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

interface RouteContext {
  params: Promise<{ runId: string }> | { runId: string };
}

export async function GET(
  request: Request,
  context: RouteContext
): Promise<Response> {
  const resolvedParams = await Promise.resolve(context?.params);
  let runId = resolvedParams?.runId;

  if (!runId) {
    try {
      const url = new URL(request.url);
      const match = url.pathname.match(/\/runs\/([^/?#]+)\/relic\/download/);
      if (match) {
        runId = decodeURIComponent(match[1]);
      }
    } catch {}
  }

  if (!isSafeRunId(runId)) {
    return Response.json({ error: "Invalid runId" }, { status: 400 });
  }

  const url = new URL(request.url);
  const artifactParam = url.searchParams.get("artifact");

  if (!isKnownArtifactKey(artifactParam)) {
    return Response.json(
      { error: "Invalid or unknown artifact parameter" },
      { status: 400 }
    );
  }

  // Lookup RunRecord from store if available
  let run: RunRecord | null = null;
  try {
    const runStore = resolveRunStore(request);
    run = runStore.getRun(runId);
  } catch {}

  const artifact = readServedArtifactFile(runId, artifactParam, run);
  if (artifact) {
    return new Response(new Uint8Array(artifact.content), {
      status: 200,
      headers: {
        "Content-Type": artifact.contentType,
        "Content-Disposition": `attachment; filename="${artifact.fileName}"`,
        "Content-Length": String(artifact.byteSize),
      },
    });
  }

  return Response.json({ error: "Artifact not found" }, { status: 404 });
}
