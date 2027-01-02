export interface SpotlightRect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export interface SpotlightBox {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export interface SpotlightScrimBox extends SpotlightBox {
  readonly side: "top" | "bottom" | "left" | "right";
}

export interface SpotlightLayout {
  readonly cutout: SpotlightBox;
  readonly scrims: readonly [
    SpotlightScrimBox,
    SpotlightScrimBox,
    SpotlightScrimBox,
    SpotlightScrimBox,
  ];
  readonly coachmark: {
    readonly left: number;
    readonly top: number;
    readonly width: number;
  };
}

const DEFAULT_PADDING = 6;
const DEFAULT_COACHMARK_WIDTH = 336;
const DEFAULT_COACHMARK_ESTIMATED_HEIGHT = 148;
const VIEWPORT_MARGIN = 16;
const COACHMARK_GAP = 12;

/**
 * Computes the static 4-block frosted scrim around the crisp cutout and places the coachmark
 * below or above the target without leaving the viewport. Returns `null` when the target rect
 * is invisible or completely outside the viewport.
 */
export function computeSpotlightLayout(input: {
  readonly rect: SpotlightRect;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly padding?: number;
  readonly coachmarkWidth?: number;
  readonly coachmarkHeight?: number;
}): SpotlightLayout | null {
  const { rect, viewportWidth, viewportHeight } = input;
  if (
    viewportWidth <= 0 ||
    viewportHeight <= 0 ||
    !Number.isFinite(rect.width) ||
    !Number.isFinite(rect.height) ||
    rect.width <= 0 ||
    rect.height <= 0
  ) {
    return null;
  }

  // Target entirely off-screen cannot be spotlighted meaningfully.
  if (
    rect.left + rect.width <= 0 ||
    rect.top + rect.height <= 0 ||
    rect.left >= viewportWidth ||
    rect.top >= viewportHeight
  ) {
    return null;
  }

  const padding = input.padding ?? DEFAULT_PADDING;
  const x = Math.max(0, Math.round(rect.left - padding));
  const y = Math.max(0, Math.round(rect.top - padding));
  const right = Math.min(viewportWidth, Math.round(rect.left + rect.width + padding));
  const bottom = Math.min(viewportHeight, Math.round(rect.top + rect.height + padding));
  const width = Math.max(0, right - x);
  const height = Math.max(0, bottom - y);
  if (width === 0 || height === 0) return null;

  const coachmarkWidth = Math.min(
    input.coachmarkWidth ?? DEFAULT_COACHMARK_WIDTH,
    Math.max(0, viewportWidth - VIEWPORT_MARGIN * 2),
  );
  const coachmarkHeight = input.coachmarkHeight ?? DEFAULT_COACHMARK_ESTIMATED_HEIGHT;

  const placeBelow = bottom + COACHMARK_GAP + coachmarkHeight <= viewportHeight - VIEWPORT_MARGIN;
  const placeAbove = y - COACHMARK_GAP - coachmarkHeight >= VIEWPORT_MARGIN;
  const placeRight = right + COACHMARK_GAP + coachmarkWidth <= viewportWidth - VIEWPORT_MARGIN;
  const placeLeft = x - COACHMARK_GAP - coachmarkWidth >= VIEWPORT_MARGIN;
  const maxLeft = Math.max(VIEWPORT_MARGIN, viewportWidth - coachmarkWidth - VIEWPORT_MARGIN);
  const maxTop = Math.max(VIEWPORT_MARGIN, viewportHeight - coachmarkHeight - VIEWPORT_MARGIN);

  let coachLeft: number;
  let coachTop: number;
  if (placeBelow) {
    coachLeft = Math.min(Math.max(VIEWPORT_MARGIN, x), maxLeft);
    coachTop = bottom + COACHMARK_GAP;
  } else if (placeAbove) {
    coachLeft = Math.min(Math.max(VIEWPORT_MARGIN, x), maxLeft);
    coachTop = y - COACHMARK_GAP - coachmarkHeight;
  } else if (placeRight) {
    coachLeft = right + COACHMARK_GAP;
    coachTop = Math.min(Math.max(VIEWPORT_MARGIN, y), maxTop);
  } else if (placeLeft) {
    coachLeft = x - COACHMARK_GAP - coachmarkWidth;
    coachTop = Math.min(Math.max(VIEWPORT_MARGIN, y), maxTop);
  } else {
    coachLeft = Math.min(Math.max(VIEWPORT_MARGIN, x), maxLeft);
    coachTop = Math.max(VIEWPORT_MARGIN, y - COACHMARK_GAP - coachmarkHeight);
  }

  const topScrim: SpotlightScrimBox = {
    side: "top",
    left: 0,
    top: 0,
    width: viewportWidth,
    height: y,
  };
  const bottomScrim: SpotlightScrimBox = {
    side: "bottom",
    left: 0,
    top: bottom,
    width: viewportWidth,
    height: Math.max(0, viewportHeight - bottom),
  };
  const leftScrim: SpotlightScrimBox = {
    side: "left",
    left: 0,
    top: y,
    width: x,
    height,
  };
  const rightScrim: SpotlightScrimBox = {
    side: "right",
    left: right,
    top: y,
    width: Math.max(0, viewportWidth - right),
    height,
  };

  return {
    cutout: { left: x, top: y, width, height },
    scrims: [topScrim, bottomScrim, leftScrim, rightScrim],
    coachmark: { left: coachLeft, top: coachTop, width: coachmarkWidth },
  };
}
