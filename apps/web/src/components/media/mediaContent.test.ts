import { expect, it, vi } from "vite-plus/test";

import { downloadMedia, readMediaBlob, readMediaPng } from "./mediaContent";

const PNG_BYTES = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

it("copies a data URL image without fetching it", async () => {
  // The desktop renderer's connect-src rejects data: URLs the way fetch rejects a CORS failure.
  using fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Failed to fetch"));
  const src = `data:image/png;base64,${btoa(String.fromCharCode(...PNG_BYTES))}`;

  const png = await readMediaPng(src);

  expect(fetch).not.toHaveBeenCalled();
  expect(png.type).toBe("image/png");
  expect([...new Uint8Array(await png.arrayBuffer())]).toEqual(PNG_BYTES);
});

it("reads media the renderer cannot fetch through the desktop main process", async () => {
  using fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Failed to fetch"));
  const readMedia = vi.fn().mockResolvedValue({
    status: 200,
    mimeType: "image/png",
    data: new Uint8Array(PNG_BYTES),
  });
  vi.stubGlobal("window", { desktopBridge: { readMedia } });
  try {
    const png = await readMediaPng("https://example.com/image.png");

    expect(fetch).toHaveBeenCalledOnce();
    expect(readMedia).toHaveBeenCalledWith("https://example.com/image.png");
    expect([...new Uint8Array(await png.arrayBuffer())]).toEqual(PNG_BYTES);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("decodes data URL escapes as raw bytes and keeps malformed ones literal", async () => {
  const blob = await readMediaBlob("data:text/plain,%89a%2%zzé%4%41");

  expect([...new Uint8Array(await blob.arrayBuffer())]).toEqual([
    0x89, 0x61, 0x25, 0x32, 0x25, 0x7a, 0x7a, 0xc3, 0xa9, 0x25, 0x34, 0x41,
  ]);
});

it("hands signed host downloads to the browser without fetching or buffering their bytes", async () => {
  using fetch = vi
    .spyOn(globalThis, "fetch")
    .mockRejectedValue(new Error("file bytes must stay out of JavaScript"));
  const anchor = { href: "", download: "", rel: "", click: vi.fn() };
  vi.stubGlobal("window", {});
  vi.stubGlobal("document", { createElement: () => anchor });
  try {
    await downloadMedia("https://host.example/api/assets/signed/file.bin", "中文.bin", {
      stream: true,
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(anchor.href).toBe("https://host.example/api/assets/signed/file.bin");
    expect(anchor.download).toBe("中文.bin");
    expect(anchor.click).toHaveBeenCalledOnce();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("streams signed host downloads through the desktop bridge without buffering in JS memory", async () => {
  using fetch = vi
    .spyOn(globalThis, "fetch")
    .mockRejectedValue(new Error("file bytes must stay out of JavaScript"));
  const desktopDownload = vi.fn().mockResolvedValue(true);
  const readMedia = vi.fn();
  vi.stubGlobal("window", { desktopBridge: { downloadMedia: desktopDownload, readMedia } });
  try {
    await downloadMedia(
      "https://host.example/api/assets/eyJ2IjoxfQ.sig/archive.zip",
      "archive.zip",
      {
        stream: true,
      },
    );
    expect(desktopDownload).toHaveBeenCalledWith(
      "https://host.example/api/assets/eyJ2IjoxfQ.sig/archive.zip",
    );
    expect(fetch).not.toHaveBeenCalled();
    expect(readMedia).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("falls back to Blob download with a 30s revoke delay when desktop streaming refuses the URL", async () => {
  vi.useFakeTimers();
  const desktopDownload = vi.fn().mockResolvedValue(false);
  const anchor = { href: "", download: "", click: vi.fn() };
  using fetch = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(
      new Response(new Uint8Array(PNG_BYTES), { headers: { "content-type": "image/png" } }),
    );
  using createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:fallback");
  using revokeUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  vi.stubGlobal("window", { desktopBridge: { downloadMedia: desktopDownload } });
  vi.stubGlobal("document", { createElement: () => anchor });
  try {
    await downloadMedia("https://cdn.example/photo.png", "photo.png", { stream: true });
    expect(desktopDownload).toHaveBeenCalledWith("https://cdn.example/photo.png");
    expect(fetch).toHaveBeenCalledOnce();
    expect(createUrl).toHaveBeenCalledOnce();
    expect(anchor.href).toBe("blob:fallback");
    expect(anchor.download).toBe("photo.png");
    expect(anchor.click).toHaveBeenCalledOnce();
    expect(revokeUrl).not.toHaveBeenCalled();
    vi.advanceTimersByTime(29_999);
    expect(revokeUrl).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(revokeUrl).toHaveBeenCalledWith("blob:fallback");
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
