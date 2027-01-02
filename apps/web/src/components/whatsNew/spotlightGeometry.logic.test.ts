import { describe, expect, it } from "vite-plus/test";

import { computeSpotlightLayout } from "./spotlightGeometry.logic";

describe("computeSpotlightLayout", () => {
  it("builds a crisp 4-block outer scrim around the padded cutout and places coachmark below when room permits", () => {
    const layout = computeSpotlightLayout({
      rect: { left: 200, top: 120, width: 300, height: 60 },
      viewportWidth: 1280,
      viewportHeight: 800,
    });

    expect(layout).not.toBeNull();
    expect(layout!.cutout).toEqual({ left: 194, top: 114, width: 312, height: 72 });
    expect(layout!.scrims).toEqual([
      { side: "top", left: 0, top: 0, width: 1280, height: 114 },
      { side: "bottom", left: 0, top: 186, width: 1280, height: 614 },
      { side: "left", left: 0, top: 114, width: 194, height: 72 },
      { side: "right", left: 506, top: 114, width: 774, height: 72 },
    ]);
    expect(layout!.coachmark).toEqual({ left: 194, top: 198, width: 336 });
  });

  it("flips the coachmark above the target near the bottom edge and clamps horizontally", () => {
    const layout = computeSpotlightLayout({
      rect: { left: 1050, top: 700, width: 200, height: 60 },
      viewportWidth: 1280,
      viewportHeight: 800,
    });

    expect(layout).not.toBeNull();
    expect(layout!.coachmark.top).toBeLessThan(layout!.cutout.top);
    expect(layout!.coachmark.left + layout!.coachmark.width).toBeLessThanOrEqual(1280 - 16);
  });

  it("places the coachmark beside a tall target when neither above nor below has room", () => {
    const layout = computeSpotlightLayout({
      rect: { left: 100, top: 80, width: 420, height: 640 },
      viewportWidth: 1280,
      viewportHeight: 800,
    });

    expect(layout).not.toBeNull();
    expect(layout!.coachmark.left).toBeGreaterThanOrEqual(
      layout!.cutout.left + layout!.cutout.width,
    );
  });

  it("returns null for hidden zero-sized or completely off-screen targets", () => {
    expect(
      computeSpotlightLayout({
        rect: { left: 100, top: 100, width: 0, height: 40 },
        viewportWidth: 1280,
        viewportHeight: 800,
      }),
    ).toBeNull();

    expect(
      computeSpotlightLayout({
        rect: { left: 1400, top: 100, width: 200, height: 40 },
        viewportWidth: 1280,
        viewportHeight: 800,
      }),
    ).toBeNull();
  });
});
