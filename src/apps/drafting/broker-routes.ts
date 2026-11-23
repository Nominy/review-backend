import type { Elysia } from "elysia";
import { isObject, respond } from "../../shared/http";
import { reviewRedistributionsWithModel, transcribeSegmentWithModel } from "./broker-service";
import { PunctuationUpstreamError, assertPunctuateTextBody, punctuateWithModel } from "./punctuation";
import { assertModelOptions, draftingErrorStatus, parseRequestWithAudioTracks } from "./request-parsing";
import type { BrokerRedistributeTextRequest, BrokerTranscribeSegmentRequest } from "./types";

type AnyElysia = Elysia<any, any, any, any, any, any, any>;

function assertTranscribeSegmentBody(body: unknown): asserts body is BrokerTranscribeSegmentRequest {
  if (!isObject(body)) {
    throw new Error("Body must be an object.");
  }
  assertModelOptions(body);

  if (!isObject(body.segment)) {
    throw new Error("segment is required.");
  }

  if (typeof body.segment.rowId !== "string" || !body.segment.rowId.trim()) {
    throw new Error("segment.rowId is required.");
  }
  if (typeof body.segment.speakerKey !== "string" || !body.segment.speakerKey.trim()) {
    throw new Error("segment.speakerKey is required.");
  }
  const { startSeconds, endSeconds } = body.segment;
  if (typeof startSeconds !== "number" || typeof endSeconds !== "number" || !Number.isFinite(startSeconds) || !Number.isFinite(endSeconds)) {
    throw new Error("segment startSeconds and endSeconds must be numbers.");
  }
  if (endSeconds <= startSeconds) {
    throw new Error("segment endSeconds must be greater than startSeconds.");
  }
}

function isRedistributionSegment(value: unknown): boolean {
  return (
    isObject(value) &&
    typeof value.id === "string" &&
    Number.isInteger(value.index) &&
    typeof value.speakerKey === "string" &&
    typeof value.text === "string"
  );
}

function isRedistributionAllocation(value: unknown): boolean {
  return isObject(value) && typeof value.segmentId === "string" && typeof value.text === "string";
}

function assertRedistributionGroup(group: unknown): void {
  if (!isObject(group)) {
    throw new Error("group is required.");
  }
  if (typeof group.groupId !== "string" || !group.groupId.trim()) {
    throw new Error("group.groupId is required.");
  }
  if (typeof group.speakerKey !== "string" || typeof group.fullText !== "string") {
    throw new Error("group speakerKey and fullText are required.");
  }
  if (!Array.isArray(group.segments) || !group.segments.every(isRedistributionSegment)) {
    throw new Error("group.segments must be a valid segment array.");
  }
  if (!Array.isArray(group.draftAllocations) || !group.draftAllocations.every(isRedistributionAllocation)) {
    throw new Error("group.draftAllocations must be a valid allocation array.");
  }
}

function assertRedistributeTextBody(body: unknown): asserts body is BrokerRedistributeTextRequest {
  if (!isObject(body)) {
    throw new Error("Body must be an object.");
  }
  assertModelOptions(body);
  if (!Array.isArray(body.groups) || !body.groups.length) {
    throw new Error("groups must be a non-empty valid group array.");
  }
  for (const group of body.groups) {
    assertRedistributionGroup(group);
  }
}

export function registerBrokerRoutes(app: AnyElysia): void {
  app.post("/api/broker/transcribe-segment", ({ body, set }) =>
    respond(set, draftingErrorStatus, async () => {
      const { request, audioTracks } = await parseRequestWithAudioTracks(body, assertTranscribeSegmentBody);
      return transcribeSegmentWithModel(request, { audioTracks });
    })
  );

  app.post("/api/broker/redistribute-text", ({ body, set }) =>
    respond(set, draftingErrorStatus, async () => {
      const { request } = await parseRequestWithAudioTracks(body, assertRedistributeTextBody);
      return reviewRedistributionsWithModel(request);
    })
  );

  // The comma check: a failed model call or an answer with other words is 502, never a partial text.
  app.post("/api/broker/punctuate-text", ({ body, set }) =>
    respond(set, (error) => (error instanceof PunctuationUpstreamError ? 502 : draftingErrorStatus(error)), async () => {
      const { request } = await parseRequestWithAudioTracks(body, assertPunctuateTextBody);
      return punctuateWithModel(request);
    })
  );
}
