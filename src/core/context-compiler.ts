import type { ActiveDecisionRow, GraphTriple, RankedCandidate } from "../types";
import { parseSourceEventIdsJson } from "./event-log";
import { estimateTokens } from "./storage";

export interface CompileLedgerContextInput {
  query: string;
  namespace: string;
  memories: RankedCandidate[];
  graphTriples: GraphTriple[];
  activeDecisions: ActiveDecisionRow[];
  tokenBudget: number;
  packingOrder: "u_shaped" | "descending";
}

export interface CompileLedgerContextResult {
  contextXml: string;
  estimatedTokens: number;
  includedMemories: RankedCandidate[];
  includedTriples: GraphTriple[];
  includedDecisions: ActiveDecisionRow[];
}

function normalizeWellFormedUnicode(value: string): string {
  const maybeWellFormed = (value as string & { toWellFormed?: () => string }).toWellFormed;
  if (typeof maybeWellFormed === "function") {
    return maybeWellFormed.call(value);
  }
  // Fallback: replace lone high/low UTF-16 surrogates with U+FFFD
  return value.replace(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
    "\uFFFD"
  );
}

function stripInvalidXmlChars(value: string): string {
  return normalizeWellFormedUnicode(value).replace(
    /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g,
    ""
  );
}

export function escapeXml(value: string): string {
  return stripInvalidXmlChars(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function packItems<T>(items: readonly T[], order: "u_shaped" | "descending"): T[] {
  if (order === "descending" || items.length <= 2) {
    return [...items];
  }
  const front: T[] = [];
  const back: T[] = [];
  for (let i = 0; i < items.length; i++) {
    if (i % 2 === 0) {
      front.push(items[i]);
    } else {
      back.push(items[i]);
    }
  }
  return [...front, ...back.reverse()];
}

function renderDecisionsSection(decisions: readonly ActiveDecisionRow[]): string {
  if (decisions.length === 0) {
    return "";
  }
  const lines = ["  <active_decisions>"];
  for (const d of decisions) {
    const sourceEvents = parseSourceEventIdsJson(d.source_event_ids_json);
    const provenanceAttr =
      sourceEvents.length > 0 ? ` source_events="${sourceEvents.join(",")}"` : "";
    lines.push(
      `    <decision id="${escapeXml(d.decision_id)}" namespace="${escapeXml(d.namespace)}" status="${escapeXml(d.status)}" created_at="${d.created_at}"${provenanceAttr}>`
    );
    lines.push(`      <title>${escapeXml(d.title)}</title>`);
    lines.push(`      <rule>${escapeXml(d.decision)}</rule>`);
    lines.push(`      <rationale>${escapeXml(d.rationale)}</rationale>`);
    lines.push("    </decision>");
  }
  lines.push("  </active_decisions>");
  return lines.join("\n");
}

function renderGraphSection(triples: readonly GraphTriple[]): string {
  if (triples.length === 0) {
    return "";
  }
  const lines = ["  <knowledge_graph>"];
  for (const t of triples) {
    const hopAttr = t.hop_depth ?? 1;
    lines.push(
      `    <triple relation="${escapeXml(t.relation)}" salience="${t.graph_salience.toFixed(4)}" hop="${hopAttr}">`
    );
    lines.push(`      <subject>${escapeXml(t.subject_name)}</subject>`);
    lines.push(`      <object>${escapeXml(t.object_name)}</object>`);
    lines.push("    </triple>");
  }
  lines.push("  </knowledge_graph>");
  return lines.join("\n");
}

function renderMemoriesSection(memories: readonly RankedCandidate[]): string {
  if (memories.length === 0) {
    return "";
  }
  const lines = ["  <memories>"];
  for (const m of memories) {
    const provenanceAttr =
      Array.isArray(m.sourceEventIds) && m.sourceEventIds.length > 0
        ? ` source_events="${m.sourceEventIds.join(",")}"`
        : "";
    const tierAttr = m.sourceTier === "archive" ? ` tier="archive"` : "";
    lines.push(
      `    <memory id="${escapeXml(m.id)}" namespace="${escapeXml(m.namespace)}" type="${escapeXml(m.memoryType)}" score="${m.score.toFixed(6)}" importance="${m.importance.toFixed(2)}" confidence="${m.confidence.toFixed(2)}" updated_at="${m.updatedAt}"${provenanceAttr}${tierAttr}>`
    );
    lines.push(`      <title>${escapeXml(m.title)}</title>`);
    if (m.summary && m.summary.trim().length > 0) {
      lines.push(`      <summary>${escapeXml(m.summary)}</summary>`);
    }
    lines.push(`      <content>${escapeXml(m.content)}</content>`);
    lines.push("    </memory>");
  }
  lines.push("  </memories>");
  return lines.join("\n");
}

function renderLedgerContextXml(
  namespace: string,
  truncatedQuery: string,
  packingOrder: "u_shaped" | "descending",
  budget: number,
  decisions: readonly ActiveDecisionRow[],
  triples: readonly GraphTriple[],
  memories: readonly RankedCandidate[]
): string {
  const sections = [
    renderDecisionsSection(decisions),
    renderGraphSection(triples),
    renderMemoriesSection(memories)
  ].filter(Boolean);

  const attrs = `namespace="${escapeXml(namespace)}" query="${escapeXml(truncatedQuery)}" packing_order="${packingOrder}" token_budget="${budget}"`;
  if (sections.length === 0) {
    return `<ledger_context ${attrs} />`;
  }
  return `<ledger_context ${attrs}>\n${sections.join("\n")}\n</ledger_context>`;
}

function tokenizeForRelevance(text: string): string[] {
  const matches = text.toLowerCase().match(/[\p{L}\p{N}_-]+/gu) ?? [];
  return Array.from(new Set(matches.filter((t) => t.length >= 2)));
}

function scoreDecisionRelevance(decision: ActiveDecisionRow, queryTokens: readonly string[]): number {
  if (queryTokens.length === 0) return 0;
  const titleLower = decision.title.toLowerCase();
  const ruleLower = decision.decision.toLowerCase();
  const rationaleLower = decision.rationale.toLowerCase();
  let score = 0;
  for (const tok of queryTokens) {
    if (titleLower.includes(tok)) score += 3;
    if (ruleLower.includes(tok)) score += 2;
    if (rationaleLower.includes(tok)) score += 1;
  }
  return score;
}

export function compileLedgerContext(
  input: CompileLedgerContextInput
): CompileLedgerContextResult {
  const budget = Math.max(0, Math.trunc(Number.isFinite(input.tokenBudget) ? input.tokenBudget : 0));
  const packingOrder = input.packingOrder === "descending" ? "descending" : "u_shaped";
  const cleanQuery = stripInvalidXmlChars(input.query ?? "").trim();
  const chars = Array.from(cleanQuery);
  const truncatedQuery = chars.length > 200 ? `${chars.slice(0, 197).join("")}...` : cleanQuery;

  const emptyXml = renderLedgerContextXml(
    input.namespace,
    truncatedQuery,
    packingOrder,
    budget,
    [],
    [],
    []
  );

  if (estimateTokens(emptyXml) > budget) {
    const minimalXml = "<ledger_context />";
    const minimalTokens = estimateTokens(minimalXml);
    if (minimalTokens > budget) {
      return {
        contextXml: "",
        estimatedTokens: 0,
        includedMemories: [],
        includedTriples: [],
        includedDecisions: []
      };
    }
    return {
      contextXml: minimalXml,
      estimatedTokens: minimalTokens,
      includedMemories: [],
      includedTriples: [],
      includedDecisions: []
    };
  }

  const sortedMemories = [...(input.memories ?? [])].sort((a, b) => b.score - a.score);
  const sortedTriples = [...(input.graphTriples ?? [])].sort(
    (a, b) => b.graph_salience - a.graph_salience
  );
  const queryTokens = tokenizeForRelevance(cleanQuery);
  const sortedDecisions = [...(input.activeDecisions ?? [])].sort((a, b) => {
    const scoreDiff =
      scoreDecisionRelevance(b, queryTokens) - scoreDecisionRelevance(a, queryTokens);
    if (scoreDiff !== 0) return scoreDiff;
    return b.created_at - a.created_at;
  });

  const admittedDecisions: ActiveDecisionRow[] = [];
  const deferredDecisions: ActiveDecisionRow[] = [];
  const adrBudgetCap = sortedMemories.length > 0 ? Math.floor(budget * 0.25) : budget;

  for (const decision of sortedDecisions) {
    const nextDecisions = [...admittedDecisions, decision];
    const adrSectionTokens = estimateTokens(renderDecisionsSection(nextDecisions));
    const candidateXml = renderLedgerContextXml(
      input.namespace,
      truncatedQuery,
      packingOrder,
      budget,
      nextDecisions,
      [],
      []
    );
    if (adrSectionTokens <= adrBudgetCap && estimateTokens(candidateXml) <= budget) {
      admittedDecisions.push(decision);
    } else {
      deferredDecisions.push(decision);
    }
  }

  const admittedMemoriesDesc: RankedCandidate[] = [];
  for (const memory of sortedMemories) {
    const nextOrdered = packItems([...admittedMemoriesDesc, memory], packingOrder);
    const candidateXml = renderLedgerContextXml(
      input.namespace,
      truncatedQuery,
      packingOrder,
      budget,
      admittedDecisions,
      [],
      nextOrdered
    );
    if (estimateTokens(candidateXml) <= budget) {
      admittedMemoriesDesc.push(memory);
    }
  }

  const includedMemories = packItems(admittedMemoriesDesc, packingOrder);
  const includedTriples: GraphTriple[] = [];

  for (const triple of sortedTriples) {
    const nextTriples = [...includedTriples, triple];
    const candidateXml = renderLedgerContextXml(
      input.namespace,
      truncatedQuery,
      packingOrder,
      budget,
      admittedDecisions,
      nextTriples,
      includedMemories
    );
    if (estimateTokens(candidateXml) <= budget) {
      includedTriples.push(triple);
    }
  }

  for (const decision of deferredDecisions) {
    const nextDecisions = [...admittedDecisions, decision];
    const candidateXml = renderLedgerContextXml(
      input.namespace,
      truncatedQuery,
      packingOrder,
      budget,
      nextDecisions,
      includedTriples,
      includedMemories
    );
    if (estimateTokens(candidateXml) <= budget) {
      admittedDecisions.push(decision);
    }
  }

  const contextXml = renderLedgerContextXml(
    input.namespace,
    truncatedQuery,
    packingOrder,
    budget,
    admittedDecisions,
    includedTriples,
    includedMemories
  );

  return {
    contextXml,
    estimatedTokens: estimateTokens(contextXml),
    includedMemories,
    includedTriples,
    includedDecisions: admittedDecisions
  };
}
