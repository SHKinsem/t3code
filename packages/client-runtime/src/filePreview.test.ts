import { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";
import { FILE_TEXT_PREVIEW_MAX_BYTES } from "@t3tools/shared/filePreview";
import {
  downloadAssetResource,
  isStreamDownloadAssetResource,
  readFilePreviewResponse,
} from "./filePreview.ts";

describe("readFilePreviewResponse", () => {
  it("supports native AbortSignal implementations without throwIfAborted", async () => {
    const signal = new AbortController().signal;
    Object.defineProperty(signal, "throwIfAborted", { value: undefined });
    await expect(readFilePreviewResponse(new Response("native text"), signal)).resolves.toEqual({
      text: "native text",
      truncated: false,
    });
  });

  it("stops consuming an unbounded response and cancels its stream", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(FILE_TEXT_PREVIEW_MAX_BYTES).fill(97));
      },
      cancel() {
        cancelled = true;
      },
    });
    const result = await readFilePreviewResponse(new Response(body), new AbortController().signal);
    expect(result.text.length).toBe(FILE_TEXT_PREVIEW_MAX_BYTES);
    expect(result.truncated).toBe(true);
    expect(cancelled).toBe(true);
  });

  it("rejects a file that ends before its known size", async () => {
    const signal = new AbortController().signal;
    await expect(readFilePreviewResponse(new Response("half"), signal, 8)).rejects.toThrow(
      "could not be loaded",
    );
  });
});

describe("downloadAssetResource", () => {
  const threadId = ThreadId.make("thread-1");

  it("sets attachment disposition across workspace files, media files, drafts, and attachments", () => {
    expect(downloadAssetResource({ _tag: "workspace-file", threadId, path: "docs/a.pdf" })).toEqual(
      {
        _tag: "media-file",
        threadId,
        path: "docs/a.pdf",
        disposition: "attachment",
      },
    );
    expect(downloadAssetResource({ _tag: "media-file", threadId, path: "/tmp/a.png" })).toEqual({
      _tag: "media-file",
      threadId,
      path: "/tmp/a.png",
      disposition: "attachment",
    });
    expect(
      downloadAssetResource({ _tag: "draft-workspace-file", cwd: "/repo", path: "a.mp4" }),
    ).toEqual({
      _tag: "draft-workspace-file",
      cwd: "/repo",
      path: "a.mp4",
      disposition: "attachment",
    });
    expect(
      downloadAssetResource({
        _tag: "attachment",
        attachmentId: "att-1.png",
        fileName: "a.png",
        disposition: "inline",
      }),
    ).toEqual({
      _tag: "attachment",
      attachmentId: "att-1.png",
      fileName: "a.png",
      disposition: "attachment",
    });
    const dir = {
      _tag: "workspace-directory" as const,
      cwd: "/repo",
      path: "sub",
      archive: "zip" as const,
    };
    expect(downloadAssetResource(dir)).toEqual(dir);
    const toolImage = {
      _tag: "tool-output-image" as const,
      threadId,
      itemId: TurnItemId.make("item-1"),
      index: 0,
    };
    expect(downloadAssetResource(toolImage)).toEqual(toolImage);
  });

  it("distinguishes resources served with Content-Disposition: attachment", () => {
    expect(isStreamDownloadAssetResource({ _tag: "workspace-file", threadId, path: "a.pdf" })).toBe(
      true,
    );
    expect(
      isStreamDownloadAssetResource({ _tag: "media-file", threadId, path: "/tmp/a.png" }),
    ).toBe(true);
    expect(
      isStreamDownloadAssetResource({ _tag: "draft-workspace-file", cwd: "/repo", path: "a.mp4" }),
    ).toBe(true);
    expect(
      isStreamDownloadAssetResource({
        _tag: "workspace-directory",
        cwd: "/repo",
        path: "sub",
        archive: "tar.gz",
      }),
    ).toBe(true);
    expect(isStreamDownloadAssetResource({ _tag: "attachment", attachmentId: "att-1.png" })).toBe(
      true,
    );
    expect(
      isStreamDownloadAssetResource({
        _tag: "tool-output-image",
        threadId,
        itemId: TurnItemId.make("item-1"),
        index: 0,
      }),
    ).toBe(false);
  });
});
