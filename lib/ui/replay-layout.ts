export interface Point2D {
  x: number;
  y: number;
}

export interface Size2D {
  width: number;
  height: number;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CryptLayoutPlotInput {
  id: string;
  kind: "task" | "staff";
  residents?: readonly unknown[];
  wardenBadge?: unknown;
}

export interface PlacedCryptPlot<T extends CryptLayoutPlotInput = CryptLayoutPlotInput> {
  plot: T;
  rect: Rect;
  large: boolean;
  compact: boolean;
}

export interface CryptPlotLayoutOptions {
  width: number;
  minHeight: number;
  waitingCount?: number;
}

export interface CryptPlotLayoutResult<T extends CryptLayoutPlotInput = CryptLayoutPlotInput> {
  width: number;
  height: number;
  altarRect: Rect;
  needsYouRect: Rect;
  plots: Array<PlacedCryptPlot<T>>;
}

export interface ChannelLayoutNodeInput {
  id: string;
  label: string;
  taskId?: string | null;
}

export interface PlacedChannelNode<T extends ChannelLayoutNodeInput = ChannelLayoutNodeInput> {
  node: T;
  rect: Rect;
  fullLabel: string;
  displayLabel: string;
}

export interface ChannelLayoutOptions {
  width: number;
  height: number;
}

export interface ChannelLayoutResult<T extends ChannelLayoutNodeInput = ChannelLayoutNodeInput> {
  width: number;
  height: number;
  cx: number;
  cy: number;
  rx: number;
  ry: number;
  innerRx?: number;
  innerRy?: number;
  nodes: Array<PlacedChannelNode<T>>;
}

export interface RouteEdgeOptions {
  parallelIndex: number;
  parallelCount: number;
  /**
   * Optional hub routing. `cx`/`cy` is the ellipse centre and `rx`/`ry` its
   * radii; `hub` marks the endpoint ("from" or "to") that sits on the ellipse
   * at the top (Necromancer) or bottom (You). Hub edges bend outward around the
   * ellipse instead of cutting through the centre.
   */
  ellipse?: { cx: number; cy: number; rx: number; ry: number };
  hub?: "from" | "to" | null;
}

export interface EdgeRoute {
  d: string;
  start: Point2D;
  ctrl: Point2D;
  end: Point2D;
  mid: Point2D;
  labelAnchor: Point2D;
}

const CRYPT_EDGE_PAD = 16;
const CRYPT_MIN_GAP = 14;
const CRYPT_ROW_GAP = 20;
const CHANNEL_EDGE_PAD = 14;
const CHANNEL_MIN_GAP = 10;
const CHANNEL_PILL_HEIGHT = 40;
const MAX_CHANNEL_LABEL_CHARS = 22;

/** Return true when two rects overlap or come closer than minGap pixels. */
export function rectsOverlap(a: Rect, b: Rect, minGap = 0): boolean {
  return !(
    a.x + a.width + minGap <= b.x ||
    b.x + b.width + minGap <= a.x ||
    a.y + a.height + minGap <= b.y ||
    b.y + b.height + minGap <= a.y
  );
}

/** Return true when a rect lies strictly inside [pad, width - pad] x [pad, height - pad]. */
export function rectInsideBounds(
  rect: Rect,
  width: number,
  height: number,
  pad = 0
): boolean {
  return (
    rect.x >= pad &&
    rect.y >= pad &&
    rect.x + rect.width <= width - pad &&
    rect.y + rect.height <= height - pad
  );
}

export function rectCenter(rect: Rect): Point2D {
  return {
    x: rect.x + rect.width / 2,
    y: rect.y + rect.height / 2,
  };
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.max(min, Math.min(max, value));
}

function measureCryptPlotSize(
  plot: CryptLayoutPlotInput,
  canvasWidth: number,
  taskCount: number
): { width: number; height: number; large: boolean; compact: boolean } {
  const isStaff = plot.kind === "staff";
  const large = !isStaff && taskCount === 1;
  const compact = !isStaff && taskCount > 5;
  const residentCount = plot.residents?.length ?? 0;
  const availWidth = Math.max(120, canvasWidth - 2 * CRYPT_EDGE_PAD);

  let w: number;
  if (isStaff) {
    const maxCols = Math.max(1, Math.floor((availWidth - 24 + 6) / 108));
    const desiredCols = Math.max(1, Math.min(residentCount || 1, maxCols));
    w = Math.min(availWidth, Math.max(Math.min(200, availWidth), desiredCols * 108 + 24));
  } else if (large) {
    w = Math.min(268, availWidth);
  } else if (compact) {
    const twoColMax = Math.floor((availWidth - CRYPT_MIN_GAP) / 2);
    w = Math.min(156, Math.max(Math.min(120, availWidth), twoColMax));
  } else {
    const threeColMax = Math.floor((availWidth - 2 * CRYPT_MIN_GAP) / 3);
    const twoColMax = Math.floor((availWidth - CRYPT_MIN_GAP) / 2);
    w = Math.min(192, Math.max(Math.min(144, twoColMax), threeColMax));
  }

  const baseChrome = large ? 116 : compact ? 104 : 108;
  const innerWidth = Math.max(60, w - (large ? 32 : compact ? 20 : 24));
  const perRow = Math.max(1, Math.floor((innerWidth + 6) / 108));
  const rows = residentCount === 0 ? 0 : Math.ceil(residentCount / perRow);
  const rowHeight = large ? 64 : compact ? 56 : 60;
  const h =
    residentCount === 0
      ? baseChrome + 20
      : baseChrome + rows * rowHeight + (rows - 1) * 6 + 6;

  return { width: w, height: h, large, compact };
}

interface MeasuredPlot<T extends CryptLayoutPlotInput> {
  plot: T;
  width: number;
  height: number;
  large: boolean;
  compact: boolean;
}

function layoutPlotGridBand<T extends CryptLayoutPlotInput>(
  items: readonly MeasuredPlot<T>[],
  canvasWidth: number,
  startY: number,
  maxCols: number,
  colGap: number,
  rowGap: number
): { placed: Array<PlacedCryptPlot<T>>; bottomY: number } {
  if (items.length === 0) {
    return { placed: [], bottomY: startY };
  }
  const cols = Math.max(1, Math.min(maxCols, items.length));
  const placed: Array<PlacedCryptPlot<T>> = [];
  let y = startY;

  for (let i = 0; i < items.length; i += cols) {
    const rowItems = items.slice(i, i + cols);
    const totalRowW =
      rowItems.reduce((sum, item) => sum + item.width, 0) +
      Math.max(0, rowItems.length - 1) * colGap;
    let x = Math.round((canvasWidth - totalRowW) / 2);
    x = clamp(x, CRYPT_EDGE_PAD, canvasWidth - CRYPT_EDGE_PAD - totalRowW);
    let rowMaxH = 0;

    for (const item of rowItems) {
      placed.push({
        plot: item.plot,
        rect: {
          x,
          y,
          width: item.width,
          height: item.height,
        },
        large: item.large,
        compact: item.compact,
      });
      x += item.width + colGap;
      if (item.height > rowMaxH) rowMaxH = item.height;
    }
    y += rowMaxH + rowGap;
  }

  return { placed, bottomY: y - rowGap };
}

/**
 * Compute non-overlapping pixel rects for task plots, an optional staff plot,
 * the central Altar, and the top-right Needs-you marker.
 */
export function layoutCryptPlots<T extends CryptLayoutPlotInput>(
  plots: readonly T[],
  options: CryptPlotLayoutOptions
): CryptPlotLayoutResult<T> {
  const width = Math.max(320, Math.round(options.width));
  const minHeight = Math.max(240, Math.round(options.minHeight));
  const waitingCount = options.waitingCount ?? 0;

  const taskPlots = plots.filter((p) => p.kind === "task");
  const staffPlot = plots.find((p) => p.kind === "staff") ?? null;

  const availWidth = width - 2 * CRYPT_EDGE_PAD;
  const desiredNeedsYouW = Math.max(
    148,
    112 + (waitingCount > 0 ? String(waitingCount).length * 9 + 24 : 0)
  );
  const needsYouW = Math.min(desiredNeedsYouW, Math.max(112, Math.floor(availWidth * 0.45)));
  const needsYouH = 34;
  const needsYouRect: Rect = {
    x: width - CRYPT_EDGE_PAD - needsYouW,
    y: CRYPT_EDGE_PAD,
    width: needsYouW,
    height: needsYouH,
  };

  const altarW = Math.min(188, Math.max(132, Math.floor(availWidth * 0.4)));
  const altarH = 88;
  const altarX = Math.round((width - altarW) / 2);

  const measuredTasks: Array<MeasuredPlot<T>> = taskPlots.map((plot) => ({
    plot,
    ...measureCryptPlotSize(plot, width, taskPlots.length),
  }));

  const measuredStaff: MeasuredPlot<T> | null = staffPlot
    ? { plot: staffPlot, ...measureCryptPlotSize(staffPlot, width, taskPlots.length) }
    : null;

  const placedPlots: Array<PlacedCryptPlot<T>> = [];
  const needsClearTopY = needsYouRect.y + needsYouRect.height + CRYPT_MIN_GAP;

  let altarRect: Rect;
  let contentBottomY: number;

  if (measuredTasks.length === 0) {
    const altarClearsNeedsYou = altarX + altarW + CRYPT_MIN_GAP <= needsYouRect.x;
    const minAltarY = altarClearsNeedsYou ? CRYPT_EDGE_PAD + 16 : needsClearTopY;
    const stackH = altarH + (measuredStaff ? 32 + measuredStaff.height : 0);
    const altarY = Math.max(minAltarY, Math.round((minHeight - stackH) / 2));
    altarRect = { x: altarX, y: altarY, width: altarW, height: altarH };
    contentBottomY = altarRect.y + altarRect.height;

    if (measuredStaff) {
      const staffX = Math.round((width - measuredStaff.width) / 2);
      const staffY = contentBottomY + 32;
      const staffRect: Rect = {
        x: clamp(staffX, CRYPT_EDGE_PAD, width - CRYPT_EDGE_PAD - measuredStaff.width),
        y: staffY,
        width: measuredStaff.width,
        height: measuredStaff.height,
      };
      placedPlots.push({
        plot: measuredStaff.plot,
        rect: staffRect,
        large: measuredStaff.large,
        compact: measuredStaff.compact,
      });
      contentBottomY = staffRect.y + staffRect.height;
    }
  } else if (measuredTasks.length === 1) {
    const topTask = measuredTasks[0];
    const tX = clamp(
      Math.round((width - topTask.width) / 2),
      CRYPT_EDGE_PAD,
      width - CRYPT_EDGE_PAD - topTask.width
    );
    const clearsNeedsYou = tX + topTask.width + CRYPT_MIN_GAP <= needsYouRect.x;
    const tY = clearsNeedsYou ? CRYPT_EDGE_PAD + 12 : needsClearTopY;
    const tRect: Rect = { x: tX, y: tY, width: topTask.width, height: topTask.height };
    placedPlots.push({
      plot: topTask.plot,
      rect: tRect,
      large: topTask.large,
      compact: topTask.compact,
    });

    const altarClearsNeedsYou = altarX + altarW + CRYPT_MIN_GAP <= needsYouRect.x;
    const altarY = Math.max(
      tRect.y + tRect.height + 34,
      altarClearsNeedsYou ? 0 : needsClearTopY
    );
    altarRect = { x: altarX, y: altarY, width: altarW, height: altarH };
    contentBottomY = altarRect.y + altarRect.height;

    if (measuredStaff) {
      const staffX = clamp(
        Math.round((width - measuredStaff.width) / 2),
        CRYPT_EDGE_PAD,
        width - CRYPT_EDGE_PAD - measuredStaff.width
      );
      const staffY = contentBottomY + 34;
      const staffRect: Rect = {
        x: staffX,
        y: staffY,
        width: measuredStaff.width,
        height: measuredStaff.height,
      };
      placedPlots.push({
        plot: measuredStaff.plot,
        rect: staffRect,
        large: measuredStaff.large,
        compact: measuredStaff.compact,
      });
      contentBottomY = staffRect.y + staffRect.height;
    }
  } else {
    const n = measuredTasks.length;
    const maxTaskW = Math.max(...measuredTasks.map((t) => t.width));
    const gridColGap = CRYPT_MIN_GAP + 4;
    const maxCols = Math.max(
      1,
      Math.floor((availWidth + gridColGap) / (maxTaskW + gridColGap))
    );
    const sideSpaceLeft = altarX - CRYPT_MIN_GAP - CRYPT_EDGE_PAD;
    const sideSpaceRight = width - CRYPT_EDGE_PAD - (altarX + altarW + CRYPT_MIN_GAP);
    const canFlank = maxTaskW <= Math.min(sideSpaceLeft, sideSpaceRight);

    let topItems: Array<MeasuredPlot<T>> = [];
    let rightItems: Array<MeasuredPlot<T>> = [];
    let bottomItems: Array<MeasuredPlot<T>> = [];
    let leftItems: Array<MeasuredPlot<T>> = [];

    if (canFlank) {
      if (n === 2) {
        leftItems = [measuredTasks[0]];
        rightItems = [measuredTasks[1]];
      } else if (n === 3) {
        topItems = [measuredTasks[0]];
        rightItems = [measuredTasks[1]];
        leftItems = [measuredTasks[2]];
      } else if (n === 4) {
        topItems = [measuredTasks[0]];
        rightItems = [measuredTasks[1]];
        bottomItems = [measuredTasks[2]];
        leftItems = [measuredTasks[3]];
      } else {
        const sidePerCol = n >= 9 ? 2 : 1;
        const rem = n - sidePerCol * 2;
        const topCount = Math.ceil(rem / 2);
        const bottomCount = Math.floor(rem / 2);
        let cursor = 0;
        topItems = measuredTasks.slice(cursor, cursor + topCount);
        cursor += topCount;
        rightItems = measuredTasks.slice(cursor, cursor + sidePerCol);
        cursor += sidePerCol;
        bottomItems = measuredTasks.slice(cursor, cursor + bottomCount);
        cursor += bottomCount;
        leftItems = measuredTasks.slice(cursor, cursor + sidePerCol);
      }
    } else {
      const topCount = Math.ceil(n / 2);
      topItems = measuredTasks.slice(0, topCount);
      bottomItems = measuredTasks.slice(topCount);
    }

    // First probe top band at tentative y to see if its first row hits needsYouRect horizontally.
    let topStartY = CRYPT_EDGE_PAD + 12;
    const probeTop = layoutPlotGridBand(
      topItems,
      width,
      topStartY,
      maxCols,
      CRYPT_MIN_GAP + 4,
      CRYPT_ROW_GAP
    );
    if (probeTop.placed.some((p) => rectsOverlap(p.rect, needsYouRect, CRYPT_MIN_GAP))) {
      topStartY = needsClearTopY;
    }

    const topPlaced = layoutPlotGridBand(
      topItems,
      width,
      topStartY,
      maxCols,
      CRYPT_MIN_GAP + 4,
      CRYPT_ROW_GAP
    );
    placedPlots.push(...topPlaced.placed);

    let midStartY =
      topItems.length > 0 ? topPlaced.bottomY + 26 : CRYPT_EDGE_PAD + 12;

    const leftStackH =
      leftItems.reduce((s, i) => s + i.height, 0) +
      Math.max(0, leftItems.length - 1) * CRYPT_ROW_GAP;
    const rightStackH =
      rightItems.reduce((s, i) => s + i.height, 0) +
      Math.max(0, rightItems.length - 1) * CRYPT_ROW_GAP;
    const midBandH = Math.max(altarH, leftStackH, rightStackH);

    // Check if right flanking plots or Altar enter the top-right Needs-you zone.
    const leftX = (itemW: number) =>
      clamp(
        Math.round((CRYPT_EDGE_PAD + (altarX - CRYPT_MIN_GAP) - itemW) / 2),
        CRYPT_EDGE_PAD,
        altarX - CRYPT_MIN_GAP - itemW
      );
    const rightX = (itemW: number) =>
      clamp(
        Math.round(
          (altarX + altarW + CRYPT_MIN_GAP + (width - CRYPT_EDGE_PAD) - itemW) / 2
        ),
        altarX + altarW + CRYPT_MIN_GAP,
        width - CRYPT_EDGE_PAD - itemW
      );

    if (topItems.length === 0) {
      const altarTopProbe: Rect = {
        x: altarX,
        y: midStartY + Math.round((midBandH - altarH) / 2),
        width: altarW,
        height: altarH,
      };
      const rightTopProbe = rightItems[0]
        ? {
            x: rightX(rightItems[0].width),
            y: midStartY + Math.round((midBandH - rightStackH) / 2),
            width: rightItems[0].width,
            height: rightItems[0].height,
          }
        : null;
      if (
        rectsOverlap(altarTopProbe, needsYouRect, CRYPT_MIN_GAP) ||
        (rightTopProbe && rectsOverlap(rightTopProbe, needsYouRect, CRYPT_MIN_GAP))
      ) {
        midStartY = Math.max(midStartY, needsClearTopY);
      }
    }

    altarRect = {
      x: altarX,
      y: midStartY + Math.round((midBandH - altarH) / 2),
      width: altarW,
      height: altarH,
    };

    let ly = midStartY + Math.round((midBandH - leftStackH) / 2);
    for (const item of leftItems) {
      placedPlots.push({
        plot: item.plot,
        rect: {
          x: leftX(item.width),
          y: ly,
          width: item.width,
          height: item.height,
        },
        large: item.large,
        compact: item.compact,
      });
      ly += item.height + CRYPT_ROW_GAP;
    }

    let ry = midStartY + Math.round((midBandH - rightStackH) / 2);
    for (const item of rightItems) {
      placedPlots.push({
        plot: item.plot,
        rect: {
          x: rightX(item.width),
          y: ry,
          width: item.width,
          height: item.height,
        },
        large: item.large,
        compact: item.compact,
      });
      ry += item.height + CRYPT_ROW_GAP;
    }

    contentBottomY = midStartY + midBandH;

    if (bottomItems.length > 0) {
      const bottomPlaced = layoutPlotGridBand(
        bottomItems,
        width,
        contentBottomY + 26,
        maxCols,
        CRYPT_MIN_GAP + 4,
        CRYPT_ROW_GAP
      );
      placedPlots.push(...bottomPlaced.placed);
      contentBottomY = bottomPlaced.bottomY;
    }

    if (measuredStaff) {
      const staffX = clamp(
        Math.round((width - measuredStaff.width) / 2),
        CRYPT_EDGE_PAD,
        width - CRYPT_EDGE_PAD - measuredStaff.width
      );
      const staffY = contentBottomY + 28;
      const staffRect: Rect = {
        x: staffX,
        y: staffY,
        width: measuredStaff.width,
        height: measuredStaff.height,
      };
      placedPlots.push({
        plot: measuredStaff.plot,
        rect: staffRect,
        large: measuredStaff.large,
        compact: measuredStaff.compact,
      });
      contentBottomY = staffRect.y + staffRect.height;
    }
  }

  const height = Math.max(minHeight, contentBottomY + CRYPT_EDGE_PAD);
  return {
    width,
    height,
    altarRect,
    needsYouRect,
    plots: placedPlots,
  };
}

/** Format and clamp a channel node label to 22 characters with ellipsis. */
export function formatChannelLabel(node: ChannelLayoutNodeInput): {
  fullLabel: string;
  displayLabel: string;
} {
  const fullLabel =
    node.taskId && node.id !== "necromancer" && node.id !== "owner"
      ? `${node.label} (${node.taskId})`
      : node.label;
  const displayLabel =
    fullLabel.length > MAX_CHANNEL_LABEL_CHARS
      ? `${fullLabel.slice(0, MAX_CHANNEL_LABEL_CHARS - 1)}…`
      : fullLabel;
  return { fullLabel, displayLabel };
}

function measureChannelPillWidth(displayLabel: string, maxWidth: number): number {
  const measured = Math.max(108, Math.ceil(42 + displayLabel.length * 7.8 + 14));
  return Math.min(maxWidth, measured);
}

interface MeasuredChannelNode<T extends ChannelLayoutNodeInput> {
  node: T;
  fullLabel: string;
  displayLabel: string;
  width: number;
  height: number;
}

function validateChannelPlacement<T extends ChannelLayoutNodeInput>(
  placed: readonly PlacedChannelNode<T>[],
  width: number,
  height: number,
  minGap: number
): boolean {
  for (let i = 0; i < placed.length; i++) {
    const a = placed[i].rect;
    if (!rectInsideBounds(a, width, height, CHANNEL_EDGE_PAD - 2)) {
      return false;
    }
    for (let j = i + 1; j < placed.length; j++) {
      if (rectsOverlap(a, placed[j].rect, minGap)) {
        return false;
      }
    }
  }
  return true;
}

function buildSingleEllipseAttempt<T extends ChannelLayoutNodeInput>(
  necromancer: MeasuredChannelNode<T> | undefined,
  owner: MeasuredChannelNode<T> | undefined,
  others: readonly MeasuredChannelNode<T>[],
  width: number,
  height: number,
  staggerSides: boolean
): {
  cx: number;
  cy: number;
  rx: number;
  ry: number;
  placed: Array<PlacedChannelNode<T>>;
} {
  const cx = width / 2;
  const cy = height / 2;
  const ry = Math.max(120, height / 2 - CHANNEL_EDGE_PAD - CHANNEL_PILL_HEIGHT / 2);
  const maxOtherHalfW =
    others.length > 0 ? Math.max(...others.map((o) => o.width / 2)) : 60;
  const rx = Math.max(
    40,
    Math.min(width * 0.36, width / 2 - CHANNEL_EDGE_PAD - maxOtherHalfW)
  );

  const placed: Array<PlacedChannelNode<T>> = [];

  if (necromancer) {
    placed.push({
      node: necromancer.node,
      fullLabel: necromancer.fullLabel,
      displayLabel: necromancer.displayLabel,
      rect: {
        x: Math.round(cx - necromancer.width / 2),
        y: Math.round(cy - ry - necromancer.height / 2),
        width: necromancer.width,
        height: necromancer.height,
      },
    });
  }

  if (owner) {
    placed.push({
      node: owner.node,
      fullLabel: owner.fullLabel,
      displayLabel: owner.displayLabel,
      rect: {
        x: Math.round(cx - owner.width / 2),
        y: Math.round(cy + ry - owner.height / 2),
        width: owner.width,
        height: owner.height,
      },
    });
  }

  const rightNodes: Array<MeasuredChannelNode<T>> = [];
  const leftNodes: Array<MeasuredChannelNode<T>> = [];
  others.forEach((item, idx) => {
    if (idx % 2 === 0) rightNodes.push(item);
    else leftNodes.push(item);
  });

  const yTop = cy - ry;
  const yBot = cy + ry;
  const totalSpan = yBot - yTop;

  const placeColumn = (
    items: readonly MeasuredChannelNode<T>[],
    side: 1 | -1,
    staggerShift: number
  ) => {
    const count = items.length;
    if (count === 0) return;
    const denom = staggerSides ? count + 1.5 : count + 1;
    items.forEach((item, idx) => {
      const t = clamp((idx + 1 + staggerShift) / denom, 0.08, 0.92);
      const py = yTop + t * totalSpan;
      const ny = clamp((py - cy) / ry, -0.96, 0.96);
      const ellipseOffset = rx * Math.sqrt(Math.max(0.05, 1 - ny * ny));
      let px = cx + side * ellipseOffset;
      px = clamp(
        px,
        CHANNEL_EDGE_PAD + item.width / 2,
        width - CHANNEL_EDGE_PAD - item.width / 2
      );
      placed.push({
        node: item.node,
        fullLabel: item.fullLabel,
        displayLabel: item.displayLabel,
        rect: {
          x: Math.round(px - item.width / 2),
          y: Math.round(py - item.height / 2),
          width: item.width,
          height: item.height,
        },
      });
    });
  };

  placeColumn(rightNodes, 1, staggerSides ? -0.25 : 0);
  placeColumn(leftNodes, -1, staggerSides ? 0.25 : 0);

  return { cx, cy, rx, ry, placed };
}

function buildTwoRingAttempt<T extends ChannelLayoutNodeInput>(
  necromancer: MeasuredChannelNode<T> | undefined,
  owner: MeasuredChannelNode<T> | undefined,
  others: readonly MeasuredChannelNode<T>[],
  width: number,
  height: number,
  interleaveInnerY: boolean
): {
  cx: number;
  cy: number;
  rx: number;
  ry: number;
  innerRx: number;
  innerRy: number;
  placed: Array<PlacedChannelNode<T>>;
} {
  const outerCount = Math.min(others.length, Math.max(6, Math.ceil(others.length * 0.58)));
  const outerNodes = others.slice(0, outerCount);
  const innerNodes = others.slice(outerCount);

  const outer = buildSingleEllipseAttempt(
    necromancer,
    owner,
    outerNodes,
    width,
    height,
    false
  );

  const innerRy = Math.max(70, outer.ry * 0.62);
  const maxOuterW =
    outerNodes.length > 0 ? Math.max(...outerNodes.map((n) => n.width)) : 120;
  const maxInnerW =
    innerNodes.length > 0 ? Math.max(...innerNodes.map((n) => n.width)) : 120;
  const horizontalClear = Math.max(
    0,
    width - 2 * CHANNEL_EDGE_PAD - 2 * maxOuterW - 2 * CHANNEL_MIN_GAP
  );
  const canSplitInnerHorizontally =
    horizontalClear >= 2 * maxInnerW + CHANNEL_MIN_GAP;
  const innerRx = canSplitInnerHorizontally
    ? Math.max(40, Math.min(outer.rx * 0.45, horizontalClear / 2 - maxInnerW / 2))
    : 0;

  const placed = [...outer.placed];
  const innerYTop = outer.cy - innerRy;
  const innerSpan = 2 * innerRy;

  if (canSplitInnerHorizontally && !interleaveInnerY && innerNodes.length > 1) {
    const innerRight: Array<MeasuredChannelNode<T>> = [];
    const innerLeft: Array<MeasuredChannelNode<T>> = [];
    innerNodes.forEach((item, idx) => {
      if (idx % 2 === 0) innerRight.push(item);
      else innerLeft.push(item);
    });

    const placeInnerCol = (
      items: readonly MeasuredChannelNode<T>[],
      side: 1 | -1
    ) => {
      items.forEach((item, idx) => {
        const t = (idx + 1) / (items.length + 1);
        const py = innerYTop + t * innerSpan;
        const ny = clamp((py - outer.cy) / innerRy, -0.94, 0.94);
        const dx = innerRx * Math.sqrt(Math.max(0.08, 1 - ny * ny));
        const px = clamp(
          outer.cx + side * dx,
          CHANNEL_EDGE_PAD + item.width / 2,
          width - CHANNEL_EDGE_PAD - item.width / 2
        );
        placed.push({
          node: item.node,
          fullLabel: item.fullLabel,
          displayLabel: item.displayLabel,
          rect: {
            x: Math.round(px - item.width / 2),
            y: Math.round(py - item.height / 2),
            width: item.width,
            height: item.height,
          },
        });
      });
    };

    placeInnerCol(innerRight, 1);
    placeInnerCol(innerLeft, -1);
  } else {
    // Place inner nodes along the vertical center corridor between outer rows.
    const perOuterSide = Math.ceil(outerNodes.length / 2);
    const outerStep = (2 * outer.ry) / (perOuterSide + 1);
    const outerTop = outer.cy - outer.ry;

    innerNodes.forEach((item, idx) => {
      const slotY =
        interleaveInnerY && innerNodes.length <= perOuterSide + 1
          ? outerTop + (idx + 0.5) * outerStep
          : innerYTop + ((idx + 1) / (innerNodes.length + 1)) * innerSpan;
      const py = clamp(
        slotY,
        CHANNEL_EDGE_PAD + item.height / 2,
        height - CHANNEL_EDGE_PAD - item.height / 2
      );
      const px = clamp(
        outer.cx,
        CHANNEL_EDGE_PAD + item.width / 2,
        width - CHANNEL_EDGE_PAD - item.width / 2
      );
      placed.push({
        node: item.node,
        fullLabel: item.fullLabel,
        displayLabel: item.displayLabel,
        rect: {
          x: Math.round(px - item.width / 2),
          y: Math.round(py - item.height / 2),
          width: item.width,
          height: item.height,
        },
      });
    });
  }

  return {
    cx: outer.cx,
    cy: outer.cy,
    rx: outer.rx,
    ry: outer.ry,
    innerRx: Math.max(innerRx, outer.rx * 0.48),
    innerRy,
    placed,
  };
}

/**
 * Place channel graph pill nodes on an ellipse (with Necromancer top-centre
 * and You bottom-centre), expanding canvas height and adding a second inner
 * ring when needed so no two pills overlap or leave the canvas.
 */
export function layoutChannelNodes<T extends ChannelLayoutNodeInput>(
  nodes: readonly T[],
  options: ChannelLayoutOptions
): ChannelLayoutResult<T> {
  const width = Math.max(300, Math.round(options.width));
  const baseHeight = Math.max(260, Math.round(options.height));
  const maxPillWidth = Math.max(108, width - 2 * CHANNEL_EDGE_PAD);

  const measured: Array<MeasuredChannelNode<T>> = nodes.map((node) => {
    const { fullLabel, displayLabel } = formatChannelLabel(node);
    return {
      node,
      fullLabel,
      displayLabel,
      width: measureChannelPillWidth(displayLabel, maxPillWidth),
      height: CHANNEL_PILL_HEIGHT,
    };
  });

  const necromancer = measured.find((m) => m.node.id === "necromancer");
  const owner = measured.find((m) => m.node.id === "owner");
  const others = measured.filter(
    (m) => m.node.id !== "necromancer" && m.node.id !== "owner"
  );

  // 1. Try single ellipse, expanding height up to maxSingleRingHeight before introducing an inner ring.
  const maxSingleRingHeight = Math.max(baseHeight, 640);
  if (others.length <= 8) {
    for (let h = baseHeight; h <= maxSingleRingHeight; h += 36) {
      for (const stagger of [false, true]) {
        const attempt = buildSingleEllipseAttempt(
          necromancer,
          owner,
          others,
          width,
          h,
          stagger
        );
        if (validateChannelPlacement(attempt.placed, width, h, CHANNEL_MIN_GAP)) {
          return {
            width,
            height: h,
            cx: attempt.cx,
            cy: attempt.cy,
            rx: attempt.rx,
            ry: attempt.ry,
            nodes: attempt.placed,
          };
        }
      }
    }
  }

  // 2. Use outer + inner ring, expanding height until guaranteed non-overlapping.
  for (let h = baseHeight; h <= 1800; h += 40) {
    for (const interleave of [false, true]) {
      const attempt = buildTwoRingAttempt(
        necromancer,
        owner,
        others,
        width,
        h,
        interleave
      );
      if (validateChannelPlacement(attempt.placed, width, h, CHANNEL_MIN_GAP)) {
        return {
          width,
          height: h,
          cx: attempt.cx,
          cy: attempt.cy,
          rx: attempt.rx,
          ry: attempt.ry,
          innerRx: attempt.innerRx,
          innerRy: attempt.innerRy,
          nodes: attempt.placed,
        };
      }
    }
  }

  // 3. Deterministic staggered fallback for extreme aspect ratios: stack vertically with ample height.
  const allOrdered = [
    ...(necromancer ? [necromancer] : []),
    ...others,
    ...(owner ? [owner] : []),
  ];
  const stepY = CHANNEL_PILL_HEIGHT + CHANNEL_MIN_GAP + 4;
  const fallbackHeight = Math.max(
    baseHeight,
    2 * CHANNEL_EDGE_PAD + allOrdered.length * stepY
  );
  const placed: Array<PlacedChannelNode<T>> = allOrdered.map((item, idx) => ({
    node: item.node,
    fullLabel: item.fullLabel,
    displayLabel: item.displayLabel,
    rect: {
      x: Math.round((width - item.width) / 2),
      y: CHANNEL_EDGE_PAD + idx * stepY,
      width: item.width,
      height: item.height,
    },
  }));
  return {
    width,
    height: fallbackHeight,
    cx: width / 2,
    cy: fallbackHeight / 2,
    rx: Math.max(40, width * 0.34),
    ry: Math.max(120, fallbackHeight / 2 - CHANNEL_EDGE_PAD - CHANNEL_PILL_HEIGHT / 2),
    nodes: placed,
  };
}

/** Intersect the ray from rect center toward `target` with the exact rect border. */
export function intersectRectBorder(rect: Rect, target: Point2D): Point2D {
  const c = rectCenter(rect);
  const hw = rect.width / 2;
  const hh = rect.height / 2;
  const vx = target.x - c.x;
  const vy = target.y - c.y;

  if (Math.abs(vx) < 1e-6 && Math.abs(vy) < 1e-6) {
    return { x: c.x + hw, y: c.y };
  }

  const tx = Math.abs(vx) > 1e-6 ? hw / Math.abs(vx) : Number.POSITIVE_INFINITY;
  const ty = Math.abs(vy) > 1e-6 ? hh / Math.abs(vy) : Number.POSITIVE_INFINITY;
  const t = Math.min(tx, ty);

  return {
    x: c.x + vx * t,
    y: c.y + vy * t,
  };
}

/**
 * Route a curved quadratic Bezier edge from the border of `fromRect` to the
 * border of `toRect`. Parallel edges between the same unordered pair bend to
 * alternating sides and expose an offset label anchor.
 */
export function routeEdge(
  fromRect: Rect,
  toRect: Rect,
  options: RouteEdgeOptions = { parallelIndex: 0, parallelCount: 1 }
): EdgeRoute {
  const c1 = rectCenter(fromRect);
  const c2 = rectCenter(toRect);

  const dx = c2.x - c1.x;
  const dy = c2.y - c1.y;
  const dist = Math.hypot(dx, dy);

  if (dist < 1e-6) {
    const start = { x: fromRect.x + fromRect.width, y: c1.y };
    const end = { x: toRect.x + toRect.width / 2, y: toRect.y };
    const ctrl = { x: fromRect.x + fromRect.width + 28, y: fromRect.y - 28 };
    const mid = {
      x: 0.25 * start.x + 0.5 * ctrl.x + 0.25 * end.x,
      y: 0.25 * start.y + 0.5 * ctrl.y + 0.25 * end.y,
    };
    const labelAnchor = { x: mid.x + 12, y: mid.y - 12 };
    return {
      d: `M ${start.x.toFixed(1)} ${start.y.toFixed(1)} Q ${ctrl.x.toFixed(1)} ${ctrl.y.toFixed(1)} ${end.x.toFixed(1)} ${end.y.toFixed(1)}`,
      start,
      ctrl,
      end,
      mid,
      labelAnchor,
    };
  }

  // Canonical tangent orientation ensures A->B and B->A share the same screen-space normal.
  const flip = c1.x > c2.x || (c1.x === c2.x && c1.y > c2.y) ? -1 : 1;
  const cdx = (dx * flip) / dist;
  const cdy = (dy * flip) / dist;
  const nx = -cdy;
  const ny = cdx;

  const idx = Math.max(0, Math.floor(options.parallelIndex));
  const count = Math.max(1, Math.floor(options.parallelCount));
  const side = idx % 2 === 0 ? 1 : -1;
  const tier = Math.floor(idx / 2);
  const baseBend = clamp(dist * 0.14, 18, 40);
  const bendMag = count === 1 ? clamp(dist * 0.1, 14, 28) : baseBend + tier * 26;
  const bend = side * bendMag;

  let ctrl: Point2D = {
    x: (c1.x + c2.x) / 2 + nx * bend,
    y: (c1.y + c2.y) / 2 + ny * bend,
  };

  // Hub routing: edges touching the top (Necromancer) or bottom (You) hub bend
  // outward around the ellipse instead of cutting through the centre.
  const ellipse = options.ellipse;
  const hub = options.hub ?? null;
  if (ellipse && hub && ellipse.rx > 0 && ellipse.ry > 0) {
    // Place the control point just outside the ellipse, in the direction of
    // the edge's midpoint (measured in ellipse space), so the curve hugs the
    // rim instead of crossing the centre and never leaves the canvas.
    const otherCenter = hub === "from" ? c2 : c1;
    const mid = { x: (c1.x + c2.x) / 2, y: (c1.y + c2.y) / 2 };
    let ux = (mid.x - ellipse.cx) / ellipse.rx;
    let uy = (mid.y - ellipse.cy) / ellipse.ry;
    if (Math.hypot(ux, uy) < 1e-3) {
      ux = (otherCenter.x - ellipse.cx) / ellipse.rx;
      uy = (otherCenter.y - ellipse.cy) / ellipse.ry;
    }
    const angle = Math.atan2(uy, ux);
    const rimScale = 1.18 + (side < 0 ? 0.06 : 0);
    ctrl = {
      x: ellipse.cx + ellipse.rx * rimScale * Math.cos(angle),
      y: ellipse.cy + ellipse.ry * rimScale * Math.sin(angle),
    };
  }

  const start = intersectRectBorder(fromRect, ctrl);
  const end = intersectRectBorder(toRect, ctrl);

  const mid: Point2D = {
    x: 0.25 * start.x + 0.5 * ctrl.x + 0.25 * end.x,
    y: 0.25 * start.y + 0.5 * ctrl.y + 0.25 * end.y,
  };

  const chordMidX = (start.x + end.x) / 2;
  const chordMidY = (start.y + end.y) / 2;
  const ox = ctrl.x - chordMidX;
  const oy = ctrl.y - chordMidY;
  const oLen = Math.hypot(ox, oy);
  const ux = oLen > 1e-6 ? ox / oLen : nx * side;
  const uy = oLen > 1e-6 ? oy / oLen : ny * side;

  const labelAnchor: Point2D = {
    x: mid.x + ux * 15,
    y: mid.y + uy * 15,
  };

  return {
    d: `M ${start.x.toFixed(1)} ${start.y.toFixed(1)} Q ${ctrl.x.toFixed(1)} ${ctrl.y.toFixed(1)} ${end.x.toFixed(1)} ${end.y.toFixed(1)}`,
    start,
    ctrl,
    end,
    mid,
    labelAnchor,
  };
}

/**
 * Nudge label boxes around their anchor centers so no two labels overlap and
 * none overlaps any obstacle (node) rect.
 */
export function placeLabels(
  anchors: readonly Point2D[],
  sizes: readonly Size2D[],
  obstacles: readonly Rect[] = [],
  bounds?: Size2D
): Rect[] {
  const gap = 4;
  const placed: Rect[] = [];

  const clampToBounds = (r: Rect): Rect => {
    if (!bounds) return r;
    const pad = 4;
    return {
      x: clamp(r.x, pad, bounds.width - pad - r.width),
      y: clamp(r.y, pad, bounds.height - pad - r.height),
      width: r.width,
      height: r.height,
    };
  };

  const hasCollision = (candidate: Rect): boolean => {
    for (const obs of obstacles) {
      if (rectsOverlap(candidate, obs, gap)) return true;
    }
    for (const prev of placed) {
      if (rectsOverlap(candidate, prev, gap)) return true;
    }
    return false;
  };

  const angles = 16;

  for (let i = 0; i < anchors.length; i++) {
    const anchor = anchors[i];
    const size = sizes[i] ?? { width: 26, height: 20 };
    const initial = clampToBounds({
      x: Math.round(anchor.x - size.width / 2),
      y: Math.round(anchor.y - size.height / 2),
      width: size.width,
      height: size.height,
    });

    if (!hasCollision(initial)) {
      placed.push(initial);
      continue;
    }

    let chosen: Rect | null = null;
    for (let radius = 8; radius <= 220 && !chosen; radius += 8) {
      for (let a = 0; a < angles; a++) {
        const theta = (a * 2 * Math.PI) / angles;
        const cx = anchor.x + Math.cos(theta) * radius;
        const cy = anchor.y + Math.sin(theta) * radius;
        const candidate = clampToBounds({
          x: Math.round(cx - size.width / 2),
          y: Math.round(cy - size.height / 2),
          width: size.width,
          height: size.height,
        });
        if (!hasCollision(candidate)) {
          chosen = candidate;
          break;
        }
      }
    }

    if (!chosen && bounds) {
      let bestDistSq = Number.POSITIVE_INFINITY;
      const pad = 4;
      const minX = pad;
      const maxX = Math.max(pad, bounds.width - size.width - pad);
      const minY = pad;
      const maxY = Math.max(pad, bounds.height - size.height - pad);
      for (let gx = minX; gx <= maxX; gx += 16) {
        for (let gy = minY; gy <= maxY; gy += 16) {
          const candidate = clampToBounds({
            x: gx,
            y: gy,
            width: size.width,
            height: size.height,
          });
          if (!hasCollision(candidate)) {
            const dx = candidate.x + size.width / 2 - anchor.x;
            const dy = candidate.y + size.height / 2 - anchor.y;
            const d2 = dx * dx + dy * dy;
            if (d2 < bestDistSq) {
              bestDistSq = d2;
              chosen = candidate;
            }
          }
        }
      }
    }

    placed.push(chosen ?? initial);
  }

  return placed;
}
