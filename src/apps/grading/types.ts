import type { CategoryName } from "../review/types";

export type EditSeverity = "minor" | "material" | "severe";

export type PromptSample = {
  kind: string;
  severity: EditSeverity;
  annotationId: string;
  linkedAnnotationId?: string;
  note: string;
  before?: string;
  after?: string;
};

export type PromptCategoryEvidence = {
  count: number;
  dominantKinds: string[];
  samples: PromptSample[];
};

export type PromptPacket = {
  session: {
    actionId: string;
    metricsVersion: string;
    promptVersion: string;
  };
  editFootprint: {
    stableMatchedSegments: number;
    changedSegments: number;
    changedSegmentRatio: number;
    segmentCountDelta: number;
    isMicroEdit: boolean;
  };
  ownershipSummary: {
    wordOwned: number;
    timestampOwned: number;
    punctuationOwned: number;
    tagsOwned: number;
    segmentationOwned: number;
  };
  categoryEvidence: {
    wordAccuracy: PromptCategoryEvidence;
    timestampAccuracy: PromptCategoryEvidence;
    punctuationFormatting: PromptCategoryEvidence;
    tagsEmphasis: PromptCategoryEvidence;
    segmentation: PromptCategoryEvidence;
  };
  scoreCaps: Record<CategoryName, 1 | 2 | 3>;
};
