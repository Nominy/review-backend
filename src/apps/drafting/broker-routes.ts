import type { Elysia } from "elysia";
import { isObject } from "../../shared/http";
import { reviewRedistributionsWithModel, transcribeSegmentWithModel } from "./broker-service";
import { assertModelOptions, parseRequestWithAudioTracks } from "./request-parsing";
import type { BrokerRedistributeTextRequest, BrokerTranscribeSegmentRequest } from "./types";

type AnyElysia = Elysia<any, any, any, any, any, any, any>;

function getErrorStatus(message: string): number {
  return message.includes("required") ||
    message.includes("must") ||
    message.includes("missing_speaker_audio") ||
    message.includes("does not exist") ||
    message.includes("does not support audio input")
    ? 400
    : 500;
}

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
  if (!Number.isFinite(body.segment.startSeconds) || !Number.isFinite(body.segment.endSeconds)) {
    throw new Error("segment startSeconds and endSeconds must be numbers.");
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
  app.post("/api/broker/transcribe-segment", async ({ body, set }) => {
    try {
      const { request, audioTracks } = await parseRequestWithAudioTracks(body, assertTranscribeSegmentBody);
      return await transcribeSegmentWithModel(request, { audioTracks });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      set.status = getErrorStatus(message);
      return { error: message };
    }
  });

  app.post("/api/broker/redistribute-text", async ({ body, set }) => {
    try {
      const { request } = await parseRequestWithAudioTracks(body, assertRedistributeTextBody);
      return await reviewRedistributionsWithModel(request);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      set.status = getErrorStatus(message);
      return { error: message };
    }
  });
}
