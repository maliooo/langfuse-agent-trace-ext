export const DEFAULT_COMPARE_ASPECT_RATIO = 16 / 9;
export const MIN_COMPARE_ASPECT_RATIO = 0.15;
export const MAX_COMPARE_ASPECT_RATIO = 6;
const ASPECT_RATIO_EPSILON = 0.005;

export function clampSliderPos(value, fallback = 50) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(100, n));
}

export function computeSliderPosFromClientX(clientX, rect) {
  if (!rect || !Number.isFinite(rect.width) || rect.width <= 0 || !Number.isFinite(rect.left)) {
    return 50;
  }
  const x = Number(clientX);
  if (!Number.isFinite(x)) return 50;
  return clampSliderPos(((x - rect.left) / rect.width) * 100);
}

export function normalizeImageDims(dims) {
  if (!dims || typeof dims !== 'object') return null;
  const width = Number(dims.width ?? dims.naturalWidth);
  const height = Number(dims.height ?? dims.naturalHeight);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return null;
  }
  return { width: Math.round(width), height: Math.round(height) };
}

/**
 * Matches csv2 CompareSlider stage alignment:
 * - Stage aspect ratio locks to the baseline (left) image so it fills the stage 1:1.
 * - Right image uses object-fit: contain inside the same stage, centered with dark
 *   background padding on the shorter axis (left/right or top/bottom) when aspect ratios differ.
 * - Falls back to right image aspect ratio while left is loading/unavailable, then 16:9.
 */
export function computeCompareStageAspectRatio(
  leftDims,
  rightDims = null,
  fallback = DEFAULT_COMPARE_ASPECT_RATIO,
) {
  const left = normalizeImageDims(leftDims);
  const right = normalizeImageDims(rightDims);
  const base = left || right;
  const rawAr = base ? base.width / base.height : Number(fallback);
  if (!Number.isFinite(rawAr) || rawAr <= 0) return DEFAULT_COMPARE_ASPECT_RATIO;
  return Math.max(MIN_COMPARE_ASPECT_RATIO, Math.min(MAX_COMPARE_ASPECT_RATIO, rawAr));
}

export function describeComparePadding(leftDims, rightDims) {
  const left = normalizeImageDims(leftDims);
  const right = normalizeImageDims(rightDims);
  const leftText = left ? `${left.width}×${left.height}` : '';
  const rightText = right ? `${right.width}×${right.height}` : '';
  if (!left || !right) {
    return {
      ready: false,
      sameDimensions: false,
      sameAspectRatio: false,
      padAxis: 'none',
      leftText,
      rightText,
      summary: '',
    };
  }

  const sameDimensions = left.width === right.width && left.height === right.height;
  const leftAr = left.width / left.height;
  const rightAr = right.width / right.height;
  const relDiff = Math.abs(leftAr - rightAr) / Math.max(leftAr, rightAr);
  const sameAspectRatio = relDiff < ASPECT_RATIO_EPSILON;

  let padAxis = 'none';
  let summary = '';
  if (sameDimensions) {
    summary = `同尺寸 ${leftText} · 1:1 对齐`;
  } else if (sameAspectRatio) {
    summary = `同比例缩放对齐 (${leftText} vs ${rightText})`;
  } else if (rightAr < leftAr) {
    padAxis = 'horizontal';
    summary = `按左图比例居中 · 右图左右补边 (${leftText} vs ${rightText})`;
  } else {
    padAxis = 'vertical';
    summary = `按左图比例居中 · 右图上下补边 (${leftText} vs ${rightText})`;
  }

  return {
    ready: true,
    sameDimensions,
    sameAspectRatio,
    padAxis,
    leftText,
    rightText,
    summary,
  };
}
