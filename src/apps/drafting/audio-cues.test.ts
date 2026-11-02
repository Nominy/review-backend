import { afterEach, describe, expect, test } from "bun:test";
import path from "node:path";
import {
  buildAudioCueBatchFfmpegArgs,
  buildAudioCueBatchPlan,
  buildAudioCueTempPaths,
  runAudioTool,
  selectAudioTracksForRow,
  sliceAudioTracksForRows
} from "./audio-cues";
import type { AudioCueAudioTrackInput, DraftingTranscriptRowInput } from "./types";

const originalAudioToolTimeout = process.env.DRAFT_AUDIO_TOOL_TIMEOUT_MS;

afterEach(() => {
  if (originalAudioToolTimeout === undefined) delete process.env.DRAFT_AUDIO_TOOL_TIMEOUT_MS;
  else process.env.DRAFT_AUDIO_TOOL_TIMEOUT_MS = originalAudioToolTimeout;
});

const baseRow: DraftingTranscriptRowInput = {
  rowId: "r1",
  speakerKey: "speaker-1",
  startSeconds: 1,
  endSeconds: 2,
  text: "Привет",
  index: 0
};

describe("audio cue slicing", () => {
  test("uses distinct ffmpeg input and output temp paths for wav uploads", () => {
    const paths = buildAudioCueTempPaths("fixed-id", "speaker-1.wav");

    expect(paths.inputPath).not.toBe(paths.outputPath);
    expect(paths.inputPath).toEndWith(".input.wav");
    expect(paths.outputPath).toEndWith(".output.wav");
  });

  test("builds one ffmpeg command that trims multiple row clips from one input", () => {
    const plan = buildAudioCueBatchPlan([
      {
        row: {
          ...baseRow,
          startSeconds: 1,
          endSeconds: 2
        },
        outputPath: "row-1.wav"
      },
      {
        row: {
          ...baseRow,
          rowId: "r2",
          startSeconds: 3,
          endSeconds: 4.25
        },
        outputPath: "row-2.wav"
      }
    ]);
    const args = buildAudioCueBatchFfmpegArgs("input.wav", plan.slices);

    const filterGraph = args[args.indexOf("-filter_complex") + 1];

    expect(filterGraph).toContain("atrim=start=0:duration=3");
    expect(filterGraph).toContain("[out0]");
    expect(filterGraph).not.toContain(",[out0]");
    expect(filterGraph).toContain("atrim=start=2:duration=3.25");
    expect(filterGraph).toContain("[out1]");
    expect(filterGraph).not.toContain(",[out1]");
    expect(args).toContain("row-1.wav");
    expect(args).toContain("row-2.wav");
    expect(args.filter((arg) => arg === "-map")).toHaveLength(2);
  });

  test("clamps tail row slices to the uploaded track duration", () => {
    const plan = buildAudioCueBatchPlan(
      [
        {
          row: {
            ...baseRow,
            rowId: "tail",
            startSeconds: 149.47,
            endSeconds: 161.82
          },
          outputPath: "tail.wav"
        },
        {
          row: {
            ...baseRow,
            rowId: "past-end",
            startSeconds: 151,
            endSeconds: 162
          },
          outputPath: "past-end.wav"
        }
      ],
      150
    );
    const args = buildAudioCueBatchFfmpegArgs("input.wav", plan.slices);
    const filterGraph = args[args.indexOf("-filter_complex") + 1];

    expect(plan.slices).toHaveLength(1);
    expect(plan.slices[0]?.row.rowId).toBe("tail");
    expect(plan.skippedRows.map((row) => row.rowId)).toEqual(["past-end"]);
    expect(filterGraph).toContain("atrim=start=148.47:duration=1.53");
    expect(args).toContain("tail.wav");
    expect(args).not.toContain("past-end.wav");
  });

  test("contract C-LANES-1: matches speaker lanes whose names differ only in non-Russian letters", () => {
    const lane = (trackId: string, trackLabel: string): AudioCueAudioTrackInput => ({
      trackId,
      trackLabel,
      fileName: `${trackId}.wav`,
      mimeType: "audio/wav",
      bytes: new Uint8Array([1])
    });
    const tracks = [lane("t1", "Zoé"), lane("t2", "Zoë")];

    expect(selectAudioTracksForRow(tracks, { ...baseRow, speakerKey: "Zoé" }).map((track) => track.trackId)).toEqual(["t1"]);
  });

  test("reports a failed ffmpeg batch without repeating its row-sized command line on every row", async () => {
    const track: AudioCueAudioTrackInput = {
      trackId: "t1",
      speakerKey: "speaker-1",
      fileName: "speaker-1.wav",
      mimeType: "audio/wav",
      bytes: new TextEncoder().encode("not audio")
    };
    const rows = Array.from({ length: 100 }, (_, index) => ({ ...baseRow, rowId: `r${index}`, startSeconds: index * 2, endSeconds: index * 2 + 1 }));

    const { clipsByRowId, errorsByRowId } = await sliceAudioTracksForRows({ tasks: rows.map((row) => ({ track, row })) });

    expect(clipsByRowId.size).toBe(0);
    expect(errorsByRowId.size).toBe(rows.length);
    for (const [, errors] of errorsByRowId) {
      expect(errors).toHaveLength(1);
      expect(errors[0]).toStartWith("ffmpeg failed: ");
      expect(errors[0]!.length).toBeLessThan(600);
      expect(errors[0]).not.toContain("atrim");
    }
  }, 30_000);

  test("contract C-DRAFT-4: kills an audio tool that never exits and reports the timeout", async () => {
    process.env.DRAFT_AUDIO_TOOL_TIMEOUT_MS = "50";
    const name = path.parse(process.execPath).name;
    // The runtime itself stands in for a hung ffmpeg. Without the kill this never settles and the test times out.
    await expect(runAudioTool(process.execPath, ["-e", "setInterval(() => {}, 1000)"])).rejects.toThrow(
      `${name} timed out after 50ms and was killed`
    );
  }, 30_000);
});
