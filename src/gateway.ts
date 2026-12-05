import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { artifactSchema, diffArtifact, rereviewSchema, resolutionSchema, retrySchema, submitSchema } from "./contracts/review.js";
import { registerGoals } from "./goals/gateway.js";
import { Queue } from "./core/queue.js";
import { compareSchema } from "./analysis/compare.js";
import { statsSchema } from "./analysis/stats.js";
import { proposalComparisonSchema } from "./proposals/index.js";
import { evidenceCommandSchema, evidenceExecutionSchema, runEvidence } from "./evidence/index.js";
import { profileDeleteSchema, profileUpsertSchema } from "./catalog/profiles.js";

const submitWithEvidenceSchema = submitSchema.extend({
  evidence_commands: z.array(evidenceCommandSchema).max(10).default([]),
});

export async function gateway(workspace: string, state: string) {
  const queue = new Queue(state, workspace);
  const server = new McpServer({ name: "weft", version: "0.1.0" });
  const transport = new StdioServerTransport();
  const reply = (value: object) => ({
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    structuredContent: { ...value },
  });
  const reviewId = z.strictObject({ review_id: z.uuid() });
  server.registerTool("weft.submit", {
    description: "Freeze a committed Git diff and enqueue independent review jobs.",
    inputSchema: submitWithEvidenceSchema,
  }, async (data) => {
    const { evidence_commands: commands, ...request } = data;
    if (commands.length === 0) return reply(queue.submit(request));
    const canonical = { ...request, evidence_commands: commands };
    if (request.evidence.length + commands.length > 20) throw new Error("At most 20 evidence records are allowed");
    const reservation = queue.reserveEvidence(request, canonical);
    if (reservation.existing) return reply(reservation.existing);
    const evidence = [...request.evidence];
    for (const command of commands) {
      evidence.push(await runEvidence(workspace, { artifact: request.artifact, ...command }));
    }
    return reply(queue.completeEvidence({ ...request, evidence }, canonical, reservation));
  });
  server.registerTool("weft.rereview", {
    description: "Review a new diff against the findings of a completed review.",
    inputSchema: rereviewSchema,
  }, (data) => reply(queue.rereview(data)));
  server.registerTool("weft.compare_proposals", {
    description: "Independently score and rank multiple committed proposals against shared criteria.",
    inputSchema: proposalComparisonSchema,
  }, (data) => reply(queue.compareProposals(data)));
  server.registerTool("weft.get", {
    description: "Get a review session, jobs, results, aggregation, and advisory decision.",
    inputSchema: reviewId,
  }, ({ review_id }) => reply(queue.get(review_id)));
  server.registerTool("weft.cancel", {
    description: "Cancel a review and all unfinished jobs.",
    inputSchema: reviewId,
  }, ({ review_id }) => reply(queue.cancel(review_id)));
  server.registerTool("weft.digest", {
    description: "Compute the frozen diff digest and byte size for evidence association.",
    inputSchema: z.strictObject({ artifact: artifactSchema }),
  }, ({ artifact }) => {
    const frozen = diffArtifact(workspace, artifact);
    return reply({ content_digest: frozen.content_digest, bytes: Buffer.byteLength(frozen.content) });
  });
  server.registerTool("weft.get_capabilities", {
    description: "List reviewers, review modes, profiles, and evidence statuses.",
    inputSchema: z.strictObject({}),
  }, () => reply({
    reviewers: ["claude", "codex"],
    review_actions: ["review", "rereview", "compare_proposals"],
    review_modes: ["cross_review", "parallel_review"],
    analysis_tools: ["weft.compare", "weft.stats"],
    evidence_tools: ["weft.run_evidence"],
    profile_tools: ["weft.list_profiles", "weft.upsert_profile", "weft.delete_profile"],
    schema_version: queue.schemaVersion(),
    profiles: queue.listProfiles().map(({ id, version, criteria, source }) => ({
      id,
      version,
      criteria: criteria.map((criterion) => criterion.id),
      source,
    })),
    evidence_statuses: ["pass", "fail", "error", "skipped"],
  }));
  server.registerTool("weft.submit_resolution", {
    description: "Record a human resolution and optionally verify findings.",
    inputSchema: resolutionSchema,
  }, (data) => reply(queue.resolve(data)));
  server.registerTool("weft.retry", {
    description: "Requeue failed or timed-out jobs with a new attempt on the next claim.",
    inputSchema: retrySchema,
  }, (data) => reply(queue.retry(data)));
  server.registerTool("weft.compare", {
    description: "Compare findings and decisions between two completed reviews.",
    inputSchema: compareSchema,
  }, (data) => reply(queue.compare(data)));
  server.registerTool("weft.stats", {
    description: "Summarize review quality, findings, evidence, and latency across the workspace.",
    inputSchema: statsSchema,
  }, (data) => reply(queue.stats(data)));
  server.registerTool("weft.run_evidence", {
    description: "Run an explicitly opted-in local command and return an evidence record.",
    inputSchema: evidenceExecutionSchema,
  }, async (data) => reply(await runEvidence(workspace, data)));
  server.registerTool("weft.upsert_profile", {
    description: "Create or update a database-backed Criteria Catalog profile.",
    inputSchema: profileUpsertSchema,
  }, (data) => reply(queue.upsertProfile(data)));
  server.registerTool("weft.list_profiles", {
    description: "List built-in and database-backed Criteria Catalog profiles.",
    inputSchema: z.strictObject({}),
  }, () => reply({ profiles: queue.listProfiles() }));
  server.registerTool("weft.delete_profile", {
    description: "Delete a database-backed Criteria Catalog profile.",
    inputSchema: profileDeleteSchema,
  }, (data) => reply(queue.deleteProfile(data)));
  const closeGoals = registerGoals(server, "local");
  server.server.onclose = () => { closeGoals(); queue.close(); };
  await server.connect(transport);
  process.stdin.once("end", () => { void server.close(); });
}
