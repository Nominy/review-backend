import { resolve } from "node:path";
import { isObject, trimmedStrings } from "../../shared/http";
import { isTemplateSuggestionOperation } from "./rules";
import { createWriteLock, readJsonFile, writeJsonFile } from "../../shared/file-store";
import type {
  CategoryName,
  PendingTemplateProposalQueueItem,
  TemplateSuggestionDecision,
  TemplateSuggestionOperation,
  TemplateSuggestionProposal
} from "./types";

const withWriteLock = createWriteLock();

function parseDecision(value: unknown): TemplateSuggestionDecision {
  return value === "approved" || value === "rejected" ? value : "pending";
}

function parseOperation(value: unknown): TemplateSuggestionOperation {
  if (isTemplateSuggestionOperation(value)) {
    return value;
  }
  throw new Error(`Unsupported proposal operation: ${String(value)}`);
}

function parseProposal(value: unknown): TemplateSuggestionProposal {
  if (!isObject(value)) {
    throw new Error("Proposal must be an object.");
  }

  const category = String(value.category || "").trim() as CategoryName;
  return {
    proposalId: String(value.proposalId || "").trim(),
    operation: parseOperation(value.operation),
    category,
    ...(typeof value.targetTemplateId === "string" && value.targetTemplateId.trim()
      ? { targetTemplateId: value.targetTemplateId.trim() }
      : {}),
    title: String(value.title || "").trim(),
    description: String(value.description || "").trim(),
    reportTexts: trimmedStrings(value.reportTexts),
    reason: String(value.reason || "").trim(),
    sourceCardIds: trimmedStrings(value.sourceCardIds),
    decision: parseDecision(value.decision),
    ...(typeof value.decidedAt === "string" && value.decidedAt.trim()
      ? { decidedAt: value.decidedAt.trim() }
      : {})
  };
}

function parseQueueItem(value: unknown): PendingTemplateProposalQueueItem {
  if (!isObject(value)) {
    throw new Error("Queue item must be an object.");
  }

  return {
    queueId: String(value.queueId || "").trim(),
    approvedAt: String(value.approvedAt || "").trim(),
    sessionId: String(value.sessionId || "").trim(),
    reviewActionId: String(value.reviewActionId || "").trim(),
    proposal: parseProposal(value.proposal)
  };
}

async function readPendingTemplateProposals(filePath: string): Promise<PendingTemplateProposalQueueItem[]> {
  const parsed = await readJsonFile(resolve(filePath), []);
  return Array.isArray(parsed) ? parsed.map(parseQueueItem) : [];
}

/** Waits for pending writes: a rewrite truncates the queue file before refilling it. */
export function listPendingTemplateProposals(
  filePath: string
): Promise<PendingTemplateProposalQueueItem[]> {
  return withWriteLock(() => readPendingTemplateProposals(filePath));
}

export async function appendPendingTemplateProposal(
  filePath: string,
  item: PendingTemplateProposalQueueItem
): Promise<void> {
  await withWriteLock(async () => {
    const items = await readPendingTemplateProposals(filePath);
    const existingIndex = items.findIndex((entry) => entry.queueId === item.queueId);
    if (existingIndex >= 0) {
      items[existingIndex] = item;
    } else {
      items.unshift(item);
    }
    await writeJsonFile(resolve(filePath), items);
  });
}

export async function removePendingTemplateProposals(
  filePath: string,
  queueIds: string[]
): Promise<string[]> {
  const normalizedIds = [...new Set(queueIds.map((item) => String(item || "").trim()).filter(Boolean))];
  if (!normalizedIds.length) {
    return [];
  }

  return withWriteLock(async () => {
    const items = await readPendingTemplateProposals(filePath);
    const queueIdSet = new Set(normalizedIds);
    const keptItems = items.filter((entry) => !queueIdSet.has(entry.queueId));
    if (keptItems.length === items.length) {
      return [];
    }

    await writeJsonFile(resolve(filePath), keptItems);
    return items
      .map((entry) => entry.queueId)
      .filter((queueId) => queueIdSet.has(queueId));
  });
}
