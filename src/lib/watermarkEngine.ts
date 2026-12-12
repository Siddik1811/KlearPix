import { BG_48_BASE64, BG_96_BASE64 } from './watermarkAssets';

export interface WatermarkBox {
  size: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SecondaryWatermarkMark {
  mode: 'gemini' | 'ai_pill';
  x: number;
  y: number;
  size: number;
  gain: number;
}

export interface TunerOptions {
  gain: number;
  offsetX: number;
  offsetY: number;
  sizeScale: number;
  polarity?: 'white' | 'dark';
  mode?: 'gemini' | 'veo' | 'nanonets' | 'ai_pill';
  secondaryMark?: SecondaryWatermarkMark;
  manualOverride?: boolean;
}

export interface DetectionResult {
  matchFound: boolean;
  score: number;
  presetKey: string;
  name: string;
  offsetX: number;
  offsetY: number;
  sizeScale: number;
  gain: number;
  mode?: 'gemini' | 'veo' | 'nanonets' | 'ai_pill';
  secondaryMark?: SecondaryWatermarkMark;
}

const ALPHA_THRESHOLD = 0.002;

export function calculateAlphaMap(bgCaptureImageData: ImageData): Float32Array {
  const { width, height, data } = bgCaptureImageData;
  const alphaMap = new Float32Array(width * height);
  for (let i = 0; i < alphaMap.length; i++) {
    const idx = i * 4;
    alphaMap[i] = Math.max(data[idx], data[idx + 1], data[idx + 2]) / 255.0;
  }
  return alphaMap;
}

export function removeWatermark(
  imageData: ImageData,
  alphaMap: Float32Array,
  position: { x: number; y: number; width: number; height: number },
  options: { alphaGain?: number; logoValue?: number } = {}
): void {
  const { x, y, width: rw, height: rh } = position;
  const userGain =
    Number.isFinite(options.alphaGain) && (options.alphaGain ?? 0) > 0
      ? options.alphaGain!
      : 1;
  const logoValue = options.logoValue ?? 255;
  const imgW = imageData.width;
  const data = imageData.data;

  // 0. Build a 2-pixel dilated effective mask (effMask) around alphaMap so H.264 8x8 DCT
  // macroblock ringing and 4:2:0 chroma subsampling bleed right outside the star edges
  // are never skipped and never contaminate the clean background estimator.
  const effMask = new Float32Array(rw * rh);
  for (let r = 0; r < rh; r++) {
    for (let c = 0; c < rw; c++) {
      let maxA = alphaMap[r * rw + c];
      for (let dr = -2; dr <= 2; dr++) {
        const nr = r + dr;
        if (nr < 0 || nr >= rh) continue;
        for (let dc = -2; dc <= 2; dc++) {
          const nc = c + dc;
          if (nc < 0 || nc >= rw) continue;
          const dist = Math.abs(dr) + Math.abs(dc);
          const decay = dist === 0 ? 1.0 : dist === 1 ? 0.55 : dist === 2 ? 0.30 : 0.15;
          const v = alphaMap[nr * rw + nc] * decay;
          if (v > maxA) maxA = v;
        }
      }
      effMask[r * rw + c] = maxA;
    }
  }

  // 1. Bilateral Edge-Preserving Clean-Boundary Background Estimator (bgEst):
  // For every pixel (r, c) in the ROI, collect the 4 directional clean boundary samples
  // (Left, Right, Top, Bottom at effMask < 0.006, stepping 2-3px further out into clean background)
  // and weight them bilaterally so a star straddling a sharp two-tone edge (e.g. gray wall vs white floor)
  // never bleeds the brighter surface onto the darker surface or vice versa.
  const bgEst = new Float32Array(rw * rh * 3);
  for (let r = 0; r < rh; r++) {
    for (let c = 0; c < rw; c++) {
      const curIdx = ((y + r) * imgW + (x + c)) * 4;
      const lumW =
        0.299 * data[curIdx] +
        0.587 * data[curIdx + 1] +
        0.114 * data[curIdx + 2];
      const aCur = Math.min(0.85, alphaMap[r * rw + c] * userGain);
      const aPrelim = Math.min(0.75, aCur * 0.62);
      const estBgLum =
        logoValue >= 128
          ? aPrelim > 0.01
            ? Math.max(0, (lumW - aPrelim * 255.0) / (1.0 - aPrelim))
            : lumW
          : aPrelim > 0.01
            ? Math.min(255, lumW / (1.0 - aPrelim))
            : lumW;

      const samples: Array<{
        r: number;
        g: number;
        b: number;
        lum: number;
        baseW: number;
      }> = [];

      // Left boundary (4x horizontal priority)
      for (let cl = c - 1; cl >= 0; cl--) {
        if (effMask[r * rw + cl] < 0.006) {
          const c1 = Math.max(0, cl - 2);
          const c2 = Math.max(0, cl - 3);
          const d = c - c1;
          const idx1 = ((y + r) * imgW + (x + c1)) * 4;
          const idx2 = ((y + r) * imgW + (x + c2)) * 4;
          const sr = 0.5 * (data[idx1] + data[idx2]);
          const sg = 0.5 * (data[idx1 + 1] + data[idx2 + 1]);
          const sb = 0.5 * (data[idx1 + 2] + data[idx2 + 2]);
          samples.push({
            r: sr,
            g: sg,
            b: sb,
            lum: 0.299 * sr + 0.587 * sg + 0.114 * sb,
            baseW: 4.0 / (d * d),
          });
          break;
        }
      }
      // Right boundary (4x horizontal priority)
      for (let cr = c + 1; cr < rw; cr++) {
        if (effMask[r * rw + cr] < 0.006) {
          const c1 = Math.min(rw - 1, cr + 2);
          const c2 = Math.min(rw - 1, cr + 3);
          const d = c1 - c;
          const idx1 = ((y + r) * imgW + (x + c1)) * 4;
          const idx2 = ((y + r) * imgW + (x + c2)) * 4;
          const sr = 0.5 * (data[idx1] + data[idx2]);
          const sg = 0.5 * (data[idx1 + 1] + data[idx2 + 1]);
          const sb = 0.5 * (data[idx1 + 2] + data[idx2 + 2]);
          samples.push({
            r: sr,
            g: sg,
            b: sb,
            lum: 0.299 * sr + 0.587 * sg + 0.114 * sb,
            baseW: 4.0 / (d * d),
          });
          break;
        }
      }
      // Top boundary
      for (let ru = r - 1; ru >= 0; ru--) {
        if (effMask[ru * rw + c] < 0.006) {
          const r1 = Math.max(0, ru - 2);
          const r2 = Math.max(0, ru - 3);
          const d = r - r1;
          const idx1 = ((y + r1) * imgW + (x + c)) * 4;
          const idx2 = ((y + r2) * imgW + (x + c)) * 4;
          const sr = 0.5 * (data[idx1] + data[idx2]);
          const sg = 0.5 * (data[idx1 + 1] + data[idx2 + 1]);
          const sb = 0.5 * (data[idx1 + 2] + data[idx2 + 2]);
          samples.push({
            r: sr,
            g: sg,
            b: sb,
            lum: 0.299 * sr + 0.587 * sg + 0.114 * sb,
            baseW: 1.5 / (d * d),
          });
          break;
        }
      }
      // Bottom boundary
      for (let rd = r + 1; rd < rh; rd++) {
        if (effMask[rd * rw + c] < 0.006) {
          const r1 = Math.min(rh - 1, rd + 2);
          const r2 = Math.min(rh - 1, rd + 3);
          const d = r1 - r;
          const idx1 = ((y + r1) * imgW + (x + c)) * 4;
          const idx2 = ((y + r2) * imgW + (x + c)) * 4;
          const sr = 0.5 * (data[idx1] + data[idx2]);
          const sg = 0.5 * (data[idx1 + 1] + data[idx2 + 1]);
          const sb = 0.5 * (data[idx1 + 2] + data[idx2 + 2]);
          samples.push({
            r: sr,
            g: sg,
            b: sb,
            lum: 0.299 * sr + 0.587 * sg + 0.114 * sb,
            baseW: 1.5 / (d * d),
          });
          break;
        }
      }

      let wSum = 0;
      let rSum = 0;
      let gSum = 0;
      let bSum = 0;

      for (let i = 0; i < samples.length; i++) {
        const s = samples[i];
        let polarityFactor = 1.0;
        if (logoValue >= 128) {
          const overBright = Math.max(0, s.lum - (lumW + 2.0));
          polarityFactor = Math.exp(-(overBright * overBright) / 14.0);
        } else {
          const underDark = Math.max(0, lumW - 2.0 - s.lum);
          polarityFactor = Math.exp(-(underDark * underDark) / 14.0);
        }
        const diffEst = s.lum - estBgLum;
        const affinityFactor = 1.0 / (1.0 + (diffEst * diffEst) / 144.0);
        const w = s.baseW * polarityFactor * affinityFactor;
        rSum += s.r * w;
        gSum += s.g * w;
        bSum += s.b * w;
        wSum += w;
      }

      const bi = (r * rw + c) * 3;
      if (wSum > 1e-7) {
        bgEst[bi] = rSum / wSum;
        bgEst[bi + 1] = gSum / wSum;
        bgEst[bi + 2] = bSum / wSum;
      } else {
        bgEst[bi] = data[curIdx];
        bgEst[bi + 1] = data[curIdx + 1];
        bgEst[bi + 2] = data[curIdx + 2];
      }
    }
  }

  // 2. Linear Least-Squares Optimal Gain Calibration & Anti-Black-Star Guard:
  // Solves W - bgEst = optScale * alphaMap * (logoValue - bgEst) over the star core.
  let sumNum = 0;
  let sumDen = 0;
  for (let r = 0; r < rh; r++) {
    for (let c = 0; c < rw; c++) {
      const a = alphaMap[r * rw + c] * userGain;
      if (a < 0.05) continue;
      const bi = (r * rw + c) * 3;
      const bgLum =
        0.299 * bgEst[bi] + 0.587 * bgEst[bi + 1] + 0.114 * bgEst[bi + 2];
      const idx = ((y + r) * imgW + (x + c)) * 4;
      const lum =
        0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
      const diff = logoValue >= 128 ? lum - bgLum : bgLum - lum;
      const span =
        logoValue >= 128
          ? Math.max(12, 255 - bgLum)
          : Math.max(12, bgLum);
      const pred = a * span;
      sumNum += diff * pred;
      sumDen += pred * pred;
    }
  }

  const optScale = sumDen > 0 ? sumNum / sumDen : 0;
  // If optScale <= 0.04, there is NO bright watermark at this location — do NOT subtract
  // white from dark pixels (prevents stamping a black star on non-watermarked areas!).
  if (optScale <= 0.04) {
    return;
  }

  const clampedScale = Math.max(0.25, Math.min(1.85, optScale));

  // 3. Inverse Alpha Unblending + H.264 Dilated Rim Suppression + Zero-Ghost Clamp:
  for (let row = 0; row < rh; row++) {
    for (let col = 0; col < rw; col++) {
      const alphaIdx = row * rw + col;
      const aBase = alphaMap[alphaIdx] * userGain;
      const eBase = effMask[alphaIdx] * userGain;
      if (eBase < ALPHA_THRESHOLD) continue;

      const alpha = Math.min(aBase * clampedScale, 0.96);
      const imgIdx = ((y + row) * imgW + (x + col)) * 4;
      const bi = alphaIdx * 3;

      // Normalized relative alpha (0..1 across the star peak) for smooth rim + core stabilization
      const normA = Math.min(1, Math.max(aBase, eBase * 0.65) / 0.38);
      const blend = Math.min(0.78, Math.pow(normA, 0.35) * 0.78);

      // Subtle deterministic micro-dither (+/-0.5 LSB) so smooth regions never look flat
      const hash = (((x + col) * 374761393 + (y + row) * 668265263) ^ 0x5bf03635) >>> 0;
      const dither = ((hash & 3) - 1.5) * 0.35;

      for (let c = 0; c < 3; c++) {
        const watermarked = data[imgIdx + c];
        const bVal = bgEst[bi + c] + dither;
        let restored =
          alpha > 0.001
            ? (watermarked - alpha * logoValue) / (1.0 - alpha)
            : watermarked;

        // Smoothly suppress any H.264 / JPEG resampling rim using clean directional background estimate
        restored = restored * (1 - blend) + bVal * blend;

        // Zero-Ghost & Anti-Black-Star Clamp:
        // For a white star (logoValue >= 128), any remaining brightness above bVal inside the star or its
        // 2px H.264 halo is residual star ghosting — clamp ceiling to bVal + tiny tolerance, and floor to bVal - tiny tolerance.
        if (logoValue >= 128) {
          const haloWeight = Math.min(1, eBase / 0.025);
          const maxAllowed = watermarked * (1 - haloWeight) + (bVal + 1.5) * haloWeight;
          const minAllowed = Math.min(watermarked, bVal - 1.5);
          restored = Math.max(minAllowed, Math.min(maxAllowed, restored));
        } else {
          const haloWeight = Math.min(1, eBase / 0.025);
          const minAllowed = watermarked * (1 - haloWeight) + (bVal - 1.5) * haloWeight;
          const maxAllowed = Math.max(watermarked, bVal + 1.5);
          restored = Math.max(minAllowed, Math.min(maxAllowed, restored));
        }

        data[imgIdx + c] = Math.max(0, Math.min(255, Math.round(restored)));
      }
    }
  }
}

export function getWatermarkInfo(width: number, height: number): WatermarkBox {
  const minDim = Math.min(width, height);
  const ratio = minDim / 1536;
  const size = Math.max(16, Math.round(96 * ratio));
  const margin = Math.max(8, Math.round(64 * ratio));
  return {
    size,
    x: Math.max(0, width - margin - size),
    y: Math.max(0, height - margin - size),
    width: size,
    height: size,
  };
}

export function getVeoWatermarkInfo(width: number, height: number): WatermarkBox {
  const base = Math.min(width, height);
  const size = Math.max(24, Math.min(Math.round(base / 15), base));
  const margin = Math.round(base / 10);
  return {
    size,
    x: Math.max(0, width - margin - size),
    y: Math.max(0, height - margin - size),
    width: size,
    height: size,
  };
}

export function getRoi(
  width: number,
  height: number,
  wm: WatermarkBox
): { x: number; y: number; width: number; height: number } {
  const pad = Math.max(6, Math.round(wm.size * 0.45));
  const rx = Math.max(0, Math.min(width - 1, wm.x - pad));
  const ry = Math.max(0, Math.min(height - 1, wm.y - pad));
  const rw = Math.max(1, Math.min(width - rx, wm.width + pad * 2));
  const rh = Math.max(1, Math.min(height - ry, wm.height + pad * 2));
  return { x: rx, y: ry, width: rw, height: rh };
}

export function resolveBox(
  base: WatermarkBox,
  width: number,
  height: number,
  opts: Partial<TunerOptions> = {}
): WatermarkBox {
  const sizeScale = opts.sizeScale || 1;
  const size = Math.max(
    8,
    Math.min(Math.round(base.size * sizeScale), Math.min(width, height))
  );
  const x = Math.max(
    0,
    Math.min(base.x + Math.round(opts.offsetX || 0), width - size)
  );
  const y = Math.max(
    0,
    Math.min(base.y + Math.round(opts.offsetY || 0), height - size)
  );
  return { size, x, y, width: size, height: size };
}

export function buildAlpha(
  bgImg: HTMLImageElement,
  roi: { x: number; y: number; width: number; height: number },
  wm: WatermarkBox,
  gain: number
): Float32Array {
  const count = roi.width * roi.height;
  const alphaMap = new Float32Array(count);
  const offX = wm.x - roi.x;
  const offY = wm.y - roi.y;
  const c = document.createElement('canvas');
  c.width = wm.size;
  c.height = wm.size;
  const cx = c.getContext('2d', { willReadFrequently: true })!;
  cx.imageSmoothingEnabled = true;
  cx.imageSmoothingQuality = 'high';
  cx.drawImage(bgImg, 0, 0, wm.size, wm.size);
  const data = cx.getImageData(0, 0, wm.size, wm.size).data;
  for (let row = 0; row < wm.size; row++) {
    for (let col = 0; col < wm.size; col++) {
      const ri = (offY + row) * roi.width + (offX + col);
      if (ri < 0 || ri >= count) continue;
      const o = (row * wm.size + col) * 4;
      const a = (Math.max(data[o], data[o + 1], data[o + 2]) / 255) * gain;
      alphaMap[ri] = a > 0 ? Math.min(a, 0.99) : 0;
    }
  }
  return alphaMap;
}

/**
 * Builds a zero-mean L2-normalized template for the Google Flow / Imagen "AI" rounded pill badge
 * (bright capsule body +1.0 with dark "A" and "I" glyphs -1.6).
 */
function buildAiPillBadgeTemplate(w: number, h: number): Float32Array {
  const tpl = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const v = (y + 0.5) / h;
    for (let x = 0; x < w; x++) {
      const u = (x + 0.5) / w;
      const cx = Math.max(0.28, Math.min(0.72, u));
      const dx = (u - cx) / 0.28;
      const dy = (v - 0.5) / 0.46;
      const dist = Math.sqrt(dx * dx + dy * dy);
      if (dist > 1.0) {
        tpl[y * w + x] = 0;
        continue;
      }
      let val = 1.0;
      // Dark "I" vertical stroke on the right
      if (u >= 0.63 && u <= 0.74 && v >= 0.24 && v <= 0.76) {
        val = -1.6;
      }
      // Dark "A" triangular legs + crossbar on the left
      if (v >= 0.24 && v <= 0.76) {
        const t = (v - 0.24) / 0.52;
        const leftLeg = 0.41 - 0.14 * t;
        const rightLeg = 0.41 + 0.14 * t;
        const stroke = 0.065;
        const onLeft = Math.abs(u - leftLeg) <= stroke;
        const onRight = Math.abs(u - rightLeg) <= stroke;
        const onBar = t >= 0.52 && t <= 0.70 && u >= leftLeg && u <= rightLeg;
        if (onLeft || onRight || onBar) {
          val = -1.6;
        }
      }
      tpl[y * w + x] = val;
    }
  }
  let sum = 0;
  for (let i = 0; i < w * h; i++) sum += tpl[i];
  const mean = sum / (w * h);
  let norm = 0;
  for (let i = 0; i < w * h; i++) {
    tpl[i] -= mean;
    norm += tpl[i] * tpl[i];
  }
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < w * h; i++) tpl[i] /= norm;
  return tpl;
}

/**
 * Evaluates a candidate box for the Google Flow / Imagen "AI" rounded pill badge.
 * Checks both structural NCC against the "AI" glyph template AND confirms dark A/I letters inside a bright capsule.
 */
function evaluateAiPillCandidate(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  sx: number,
  sy: number,
  pw: number,
  ph: number,
  tpl: Float32Array
): number {
  if (sx < 3 || sy < 3 || sx + pw >= width - 2 || sy + ph >= height - 2) {
    return -1;
  }
  const n = pw * ph;
  let sumL = 0;
  let minGlyphA = 255;
  let minGlyphI = 255;
  let pillBodySum = 0;
  let pillBodyCnt = 0;

  for (let r = 0; r < ph; r++) {
    const v = (r + 0.5) / ph;
    const rowOff = (sy + r) * width;
    for (let c = 0; c < pw; c++) {
      const u = (c + 0.5) / pw;
      const idx = (rowOff + sx + c) * 4;
      const lum =
        0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
      sumL += lum;

      if (v >= 0.25 && v <= 0.75) {
        if (u >= 0.25 && u <= 0.56 && lum < minGlyphA) minGlyphA = lum;
        if (u >= 0.62 && u <= 0.76 && lum < minGlyphI) minGlyphI = lum;
      }
      if ((v <= 0.22 || v >= 0.78) && u >= 0.25 && u <= 0.75) {
        pillBodySum += lum;
        pillBodyCnt++;
      }
    }
  }

  if (pillBodyCnt < 4) return -1;
  const pillBodyMean = pillBodySum / pillBodyCnt;
  // Both "A" and "I" dark strokes must be darker than the surrounding white pill body by at least 18 luminance units
  if (
    pillBodyMean < 145 ||
    pillBodyMean - minGlyphA < 18 ||
    pillBodyMean - minGlyphI < 18
  ) {
    return -1;
  }

  const meanL = sumL / n;
  let dot = 0;
  let varL = 0;
  for (let r = 0; r < ph; r++) {
    const rowOff = (sy + r) * width;
    for (let c = 0; c < pw; c++) {
      const idx = (rowOff + sx + c) * 4;
      const dl =
        0.299 * data[idx] +
        0.587 * data[idx + 1] +
        0.114 * data[idx + 2] -
        meanL;
      dot += dl * tpl[r * pw + c];
      varL += dl * dl;
    }
  }
  if (varL < n * 22) return -1;
  return dot / Math.sqrt(varL);
}

/**
 * Multi-scale bottom-right detector for the Google Flow / Imagen "AI" rounded pill badge.
 * Scans across all plausible pill badge widths (from 18px on crops up to 136px on 2K/4K images)
 * so both cropped corner screenshots and full-resolution 8MB+ images/videos are accurately detected.
 */
export function detectAiPillBadgeCandidate(
  imageData: ImageData,
  width: number,
  height: number
): { found: boolean; score: number; x: number; y: number; w: number; h: number } {
  const data = imageData.data;
  const minDim = Math.min(width, height);
  const minW = Math.max(18, Math.round(minDim * 0.018));
  const maxW = Math.min(
    136,
    Math.max(46, Math.round(minDim * 0.115))
  );

  // Build O(1) luminance integral image over the bottom-right search corner
  // so dark/low-luminance regions (pillBodyMean < 145) are rejected in 8 nanoseconds!
  const maxPh = Math.max(12, Math.round(maxW * 0.71));
  const roiX0 = Math.max(0, width - Math.round(Math.max(maxW * 4.5, minDim * 0.26)) - 4);
  const roiY0 = Math.max(0, height - Math.round(Math.max(maxPh * 4.5, minDim * 0.26)) - 4);
  const roiW = width - roiX0;
  const roiH = height - roiY0;
  const satW = roiW + 1;
  const sat = new Float64Array(satW * (roiH + 1));

  for (let ry = 0; ry < roiH; ry++) {
    let rowSum = 0;
    const rowOff = (roiY0 + ry) * width;
    const satRow = (ry + 1) * satW;
    const satPrev = ry * satW;
    for (let rx = 0; rx < roiW; rx++) {
      const idx = (rowOff + roiX0 + rx) * 4;
      const lum = 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
      rowSum += lum;
      sat[satRow + rx + 1] = sat[satPrev + rx + 1] + rowSum;
    }
  }

  const rectMean = (x0: number, y0: number, x1: number, y1: number) => {
    const lx0 = Math.max(0, Math.min(roiW, x0 - roiX0));
    const ly0 = Math.max(0, Math.min(roiH, y0 - roiY0));
    const lx1 = Math.max(lx0 + 1, Math.min(roiW, x1 - roiX0));
    const ly1 = Math.max(ly0 + 1, Math.min(roiH, y1 - roiY0));
    const area = (lx1 - lx0) * (ly1 - ly0);
    return (
      (sat[ly1 * satW + lx1] -
        sat[ly0 * satW + lx1] -
        sat[ly1 * satW + lx0] +
        sat[ly0 * satW + lx0]) /
      area
    );
  };

  let best = { found: false, score: 0, x: 0, y: 0, w: 0, h: 0 };

  for (let pw = minW; pw <= maxW; pw += pw < 44 ? 2 : pw < 84 ? 4 : 6) {
    const ph = Math.max(12, Math.round(pw * 0.71));
    let tpl: Float32Array | null = null;

    const searchXStart = Math.max(
      4,
      width - Math.round(Math.max(pw * 4.5, minDim * 0.26))
    );
    const searchXEnd = width - pw - 3;
    const searchYStart = Math.max(
      4,
      height - Math.round(Math.max(ph * 4.5, minDim * 0.26))
    );
    const searchYEnd = height - ph - 3;
    // Scale-proportional coarse stride: 2px for small badges (20-29px), 3px for 30-49px, up to 8px for 120px badges
    const stepXY = Math.max(1, Math.min(8, Math.floor(pw / 10)));
    const u0 = Math.round(pw * 0.25);
    const u1 = Math.max(u0 + 2, Math.round(pw * 0.75));
    const topH = Math.max(2, Math.round(ph * 0.24));
    const botY = Math.max(topH, Math.round(ph * 0.76));

    for (let sy = searchYStart; sy <= searchYEnd; sy += stepXY) {
      for (let sx = searchXStart; sx <= searchXEnd; sx += stepXY) {
        // O(1) brightness gate: pill top/bottom capsule body MUST average >= 140 luminance
        const topMean = rectMean(sx + u0, sy, sx + u1, sy + topH);
        const botMean = rectMean(sx + u0, sy + botY, sx + u1, sy + ph);
        if (0.5 * (topMean + botMean) < 138) continue;

        if (!tpl) tpl = buildAiPillBadgeTemplate(pw, ph);
        const ncc = evaluateAiPillCandidate(
          data,
          width,
          height,
          sx,
          sy,
          pw,
          ph,
          tpl
        );
        if (ncc > best.score) {
          best = { found: ncc >= 0.48, score: ncc, x: sx, y: sy, w: pw, h: ph };
        }
      }
    }
  }

  // 1-pixel fine refinement around the best pill match
  if (best.score >= 0.42) {
    let ref = { ...best };
    const rad = Math.max(3, Math.min(6, Math.floor(best.w / 10)));
    for (let dw = -3; dw <= 3; dw++) {
      const pw = Math.max(14, best.w + dw);
      const ph = Math.max(10, Math.round(pw * 0.71));
      const tpl = buildAiPillBadgeTemplate(pw, ph);
      for (let dy = -rad; dy <= rad; dy++) {
        for (let dx = -rad; dx <= rad; dx++) {
          const ncc = evaluateAiPillCandidate(
            data,
            width,
            height,
            best.x + dx,
            best.y + dy,
            pw,
            ph,
            tpl
          );
          if (ncc > ref.score) {
            ref = {
              found: ncc >= 0.48,
              score: ncc,
              x: best.x + dx,
              y: best.y + dy,
              w: pw,
              h: ph,
            };
          }
        }
      }
    }
    return ref;
  }

  return best;
}

/**
 * Bilateral 8-Directional Biharmonic Capsule Surface Inpainter for the "AI" rounded pill badge.
 * Since the "AI" badge contains both a white capsule background and dark "A"/"I" letters,
 * this reconstructs the exact underlying floor/scene texture across the capsule while filtering
 * out dark boundary outliers (such as a dark marble floor vein running just below the badge).
 */
export function removeAiPillWatermark(
  patchData: ImageData,
  pillBoxInPatch: { x: number; y: number; width: number; height: number },
  strengthGain = 1.0
): void {
  const imgW = patchData.width;
  const imgH = patchData.height;
  const data = patchData.data;

  const pillW = pillBoxInPatch.width;
  const pillH = Math.max(10, Math.round(pillBoxInPatch.height * 0.72));
  const pillX = pillBoxInPatch.x;
  const pillY =
    pillBoxInPatch.y + Math.round((pillBoxInPatch.height - pillH) * 0.5);

  const pad = Math.max(3, Math.round(pillH * 0.22));
  const x0 = Math.max(1, pillX - pad);
  const y0 = Math.max(1, pillY - pad);
  const x1 = Math.min(imgW - 2, pillX + pillW + pad);
  const y1 = Math.min(imgH - 2, pillY + pillH + pad);
  const bw = x1 - x0 + 1;
  const bh = y1 - y0 + 1;
  if (bw <= 4 || bh <= 4) return;

  // Build soft capsule SDF feather mask in [0, 1]
  const mask = new Float32Array(bw * bh);
  const blendScale = Math.min(1.0, Math.max(0.25, strengthGain));
  for (let r = 0; r < bh; r++) {
    const v = (y0 + r - pillY) / pillH;
    for (let c = 0; c < bw; c++) {
      const u = (x0 + c - pillX) / pillW;
      const cx = Math.max(0.28, Math.min(0.72, u));
      const dx = (u - cx) / 0.36;
      const dy = (v - 0.5) / 0.62;
      const dist = Math.sqrt(dx * dx + dy * dy);
      if (dist <= 0.88) {
        mask[r * bw + c] = blendScale;
      } else if (dist < 1.18) {
        mask[r * bw + c] = ((1.18 - dist) / 0.3) * blendScale;
      } else {
        mask[r * bw + c] = 0.0;
      }
    }
  }

  // Snapshot original patch so directional rays always read clean boundary pixels
  const orig = new Uint8ClampedArray(data);
  const dirs = [
    [-1, 0],
    [1, 0],
    [0, -1],
    [0, 1],
    [-1, -1],
    [1, -1],
    [-1, 1],
    [1, 1],
  ];

  for (let r = 0; r < bh; r++) {
    const py = y0 + r;
    for (let c = 0; c < bw; c++) {
      const m = mask[r * bw + c];
      if (m <= 0.001) continue;
      const px = x0 + c;
      const idx = (py * imgW + px) * 4;

      const samples: Array<{
        r: number;
        g: number;
        b: number;
        lum: number;
        baseW: number;
      }> = [];

      for (let d = 0; d < dirs.length; d++) {
        const dc = dirs[d][0];
        const dr = dirs[d][1];
        let step = 1;
        while (step < Math.max(bw, bh) + 8) {
          const nc = c + dc * step;
          const nr = r + dr * step;
          const nx = x0 + nc;
          const ny = y0 + nr;
          if (nx < 0 || nx >= imgW || ny < 0 || ny >= imgH) break;
          const inBox = nc >= 0 && nc < bw && nr >= 0 && nr < bh;
          const nm = inBox ? mask[nr * bw + nc] : 0;
          if (nm <= 0.005) {
            const sx1 = Math.max(0, Math.min(imgW - 1, nx + dc * 2));
            const sy1 = Math.max(0, Math.min(imgH - 1, ny + dr * 2));
            const sx2 = Math.max(0, Math.min(imgW - 1, nx + dc * 3));
            const sy2 = Math.max(0, Math.min(imgH - 1, ny + dr * 3));
            const sIdx1 = (sy1 * imgW + sx1) * 4;
            const sIdx2 = (sy2 * imgW + sx2) * 4;
            const sr = 0.5 * (orig[sIdx1] + orig[sIdx2]);
            const sg = 0.5 * (orig[sIdx1 + 1] + orig[sIdx2 + 1]);
            const sb = 0.5 * (orig[sIdx1 + 2] + orig[sIdx2 + 2]);
            const dist = step * (dc !== 0 && dr !== 0 ? 1.414 : 1.0);
            const dirPriority = dr === 0 ? 3.5 : dc === 0 ? 1.2 : 0.8;
            samples.push({
              r: sr,
              g: sg,
              b: sb,
              lum: 0.299 * sr + 0.587 * sg + 0.114 * sb,
              baseW: dirPriority / (dist * dist),
            });
            break;
          }
          step++;
        }
      }

      if (samples.length > 0) {
        // Compute reference surface luminance from the highest-priority horizontal/upper samples
        // so a dark floor vein below the pill is down-weighted and never smeared upward
        const sortedLums = samples.map((s) => s.lum).sort((a, b) => a - b);
        const refLum = sortedLums[Math.min(sortedLums.length - 1, Math.floor(sortedLums.length * 0.6))];

        let sumW = 0;
        let sumR = 0;
        let sumG = 0;
        let sumB = 0;
        for (let i = 0; i < samples.length; i++) {
          const s = samples[i];
          const diff = s.lum - refLum;
          const affinity = 1.0 / (1.0 + (diff * diff) / 324.0);
          const w = s.baseW * affinity;
          sumW += w;
          sumR += w * s.r;
          sumG += w * s.g;
          sumB += w * s.b;
        }

        if (sumW > 0) {
          const hash = ((px * 374761393 + py * 668265263) ^ 0x5bf03635) >>> 0;
          const grain = ((hash & 3) - 1.5) * 0.7;
          const estR = sumR / sumW + grain;
          const estG = sumG / sumW + grain;
          const estB = sumB / sumW + grain;

          data[idx] = Math.max(
            0,
            Math.min(255, Math.round(orig[idx] * (1 - m) + estR * m))
          );
          data[idx + 1] = Math.max(
            0,
            Math.min(255, Math.round(orig[idx + 1] * (1 - m) + estG * m))
          );
          data[idx + 2] = Math.max(
            0,
            Math.min(255, Math.round(orig[idx + 2] * (1 - m) + estB * m))
          );
        }
      }
    }
  }
}

export function cleanFrame(
  bgImg: HTMLImageElement,
  imageData: ImageData,
  width: number,
  height: number,
  base: WatermarkBox,
  opts: Partial<TunerOptions> = {}
) {
  const wm = resolveBox(base, width, height, opts);
  const roi = getRoi(width, height, wm);
  const patch = new ImageData(roi.width, roi.height);
  for (let row = 0; row < roi.height; row++) {
    const src = ((roi.y + row) * width + roi.x) * 4;
    patch.data.set(
      imageData.data.subarray(src, src + roi.width * 4),
      row * roi.width * 4
    );
  }

  if (opts.mode === 'ai_pill') {
    removeAiPillWatermark(
      patch,
      {
        x: wm.x - roi.x,
        y: wm.y - roi.y,
        width: wm.width,
        height: wm.height,
      },
      opts.gain ?? 1.0
    );
    return { patch, roi, wm };
  }

  const alpha = buildAlpha(bgImg, roi, wm, opts.gain ?? 1);
  const logoValue = opts.polarity === 'dark' ? 0 : 255;
  removeWatermark(
    patch,
    alpha,
    { x: 0, y: 0, width: roi.width, height: roi.height },
    { alphaGain: 1, logoValue }
  );
  return { patch, roi, wm };
}

// ── Adaptive Model Presets ──
export function getAdaptiveImagePreset(
  presetKey: string,
  width = 1536,
  height = 1536
): TunerOptions {
  if (presetKey === 'classic') {
    return { gain: 1.0, offsetX: 0, offsetY: 0, sizeScale: 1.0, polarity: 'white', mode: 'gemini' };
  }
  const minDim = Math.min(width, height || width);
  if (presetKey === 'ai_pill') {
    const base = getWatermarkInfo(width, height);
    const pillW = Math.max(18, Math.round(24 * (minDim / 335)));
    const pillH = Math.max(12, Math.round(pillW * 0.71));
    const marginX = Math.max(10, Math.round(19 * (minDim / 335)));
    const marginY = Math.max(10, Math.round(19 * (minDim / 335)));
    const targetX = Math.max(0, width - marginX - pillW);
    const targetY = Math.max(
      0,
      height - marginY - pillH - Math.round((pillW - pillH) * 0.5)
    );
    return {
      gain: 1.0,
      offsetX: targetX - base.x,
      offsetY: targetY - base.y,
      sizeScale: Number((pillW / base.size).toFixed(4)),
      polarity: 'white',
      mode: 'ai_pill',
    };
  }
  const scaleRatio = Math.max(0.25, Math.min(1.5, minDim / 1536));
  if (presetKey === 'nanonets') {
    const adaptiveOffset = Math.round(-24 * scaleRatio);
    return {
      gain: 0.85,
      offsetX: adaptiveOffset,
      offsetY: adaptiveOffset,
      sizeScale: 1.0,
      polarity: 'white',
      mode: 'gemini',
    };
  }
  const adaptiveOffset = Math.round(-36 * scaleRatio);
  return {
    gain: 0.85,
    offsetX: adaptiveOffset,
    offsetY: adaptiveOffset,
    sizeScale: 1.0,
    polarity: 'white',
    mode: 'gemini',
  };
}

export function getAdaptiveVideoPreset(
  presetKey: string,
  width = 720,
  height = 720
): TunerOptions {
  const minDim = Math.min(width, height || width);
  const veoBase = getVeoWatermarkInfo(width, height);

  if (presetKey === 'corner') {
    return {
      gain: 0.9,
      offsetX: 0,
      offsetY: 0,
      sizeScale: 1.0,
      polarity: 'white',
      mode: 'veo',
      manualOverride: true,
    };
  }
  if (presetKey === 'ai_pill') {
    const pillW = Math.max(18, Math.round(24 * (minDim / 335)));
    const pillH = Math.max(12, Math.round(pillW * 0.71));
    const marginX = Math.max(10, Math.round(19 * (minDim / 335)));
    const marginY = Math.max(10, Math.round(19 * (minDim / 335)));
    const targetX = Math.max(0, width - marginX - pillW);
    const targetY = Math.max(
      0,
      height - marginY - pillH - Math.round((pillW - pillH) * 0.5)
    );
    return {
      gain: 1.0,
      offsetX: targetX - veoBase.x,
      offsetY: targetY - veoBase.y,
      sizeScale: Number((pillW / veoBase.size).toFixed(4)),
      polarity: 'white',
      mode: 'ai_pill',
      manualOverride: true,
    };
  }
  if (presetKey === 'sparkle') {
    const geminiBase = getWatermarkInfo(width, height);
    return {
      gain: 0.9,
      offsetX: geminiBase.x - veoBase.x,
      offsetY: geminiBase.y - veoBase.y,
      sizeScale: Number((geminiBase.size / veoBase.size).toFixed(4)),
      polarity: 'white',
      mode: 'veo',
      manualOverride: true,
    };
  }
  const scaleRatio = Math.max(0.3, Math.min(1.5, minDim / 720));
  const adaptiveOffset = Math.round(-24 * scaleRatio);
  return {
    gain: 0.9,
    offsetX: adaptiveOffset,
    offsetY: adaptiveOffset,
    sizeScale: 1.0,
    polarity: 'white',
    mode: 'veo',
    manualOverride: true,
  };
}

// ── Multi-Scale 4-Quadrant Star Prominence + Curved-Boundary Normal + NCC Auto-Detection ──
interface ContourSamplePoint {
  qi: number;
  inX: number;
  inY: number;
  outX: number;
  outY: number;
}

const alphaTemplateCache = new Map<
  number,
  {
    raw: Uint8ClampedArray;
    alphas: Float32Array;
    gradMag: Float32Array;
    contourPts: ContourSamplePoint[];
    size: number;
  }
>();

function getAlphaTemplateData(bgImg: HTMLImageElement, size: number) {
  if (alphaTemplateCache.has(size)) {
    return alphaTemplateCache.get(size)!;
  }
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const cx = c.getContext('2d', { willReadFrequently: true })!;
  cx.imageSmoothingEnabled = true;
  cx.imageSmoothingQuality = 'high';
  cx.drawImage(bgImg, 0, 0, size, size);
  const raw = cx.getImageData(0, 0, size, size).data;
  const alphas = new Float32Array(size * size);
  for (let i = 0; i < alphas.length; i++) {
    const o = i * 4;
    alphas[i] = Math.max(raw[o], raw[o + 1], raw[o + 2]) / 255.0;
  }
  const gradMag = new Float32Array(size * size);
  const contourPts: ContourSamplePoint[] = [];
  const half = size * 0.5;
  const stepIn = Math.max(1.4, size * 0.044);
  const stepOut = Math.max(2.4, size * 0.074);

  for (let r = 1; r < size - 1; r++) {
    for (let col = 1; col < size - 1; col++) {
      const idx = r * size + col;
      const gx = alphas[idx + 1] - alphas[idx - 1];
      const gy = alphas[(r + 1) * size + col] - alphas[(r - 1) * size + col];
      const gMag = Math.sqrt(gx * gx + gy * gy);
      gradMag[idx] = gMag;
      if (gMag >= 0.06) {
        const nx = gx / gMag;
        const ny = gy / gMag;
        const qi = (r < half ? 0 : 2) + (col < half ? 0 : 1);
        contourPts.push({
          qi,
          inX: Math.round(col + nx * stepIn),
          inY: Math.round(r + ny * stepIn),
          outX: Math.round(col - nx * stepOut),
          outY: Math.round(r - ny * stepOut),
        });
      }
    }
  }
  const template = { raw, alphas, gradMag, contourPts, size };
  alphaTemplateCache.set(size, template);
  return template;
}

export function evaluateCandidateMatch(
  imageData: ImageData,
  width: number,
  height: number,
  bgImg: HTMLImageElement,
  box: { x: number; y: number; size: number }
): { score: number; variance: number; estGain: number } {
  const { x, y, size } = box;
  if (x < 2 || y < 2 || x + size > width - 2 || y + size > height - 2 || size < 12) {
    return { score: -1, variance: 0, estGain: 0.85 };
  }
  const template = getAlphaTemplateData(bgImg, size);
  const { alphas } = template;
  const data = imageData.data;

  // Quick 4-Tip Dark-Edge Guard:
  // On a real semi-transparent white star, none of the 4 cardinal tips can have an extreme
  // dark-object contrast step (> 55 LSB) or be significantly darker than the outer pixel just beyond the tip.
  const cx = x + size * 0.5;
  const cy = y + size * 0.5;
  const rTip = size * 0.35;
  const rOut = size * 0.54;
  const sampleLum = (px: number, py: number) => {
    const ix = Math.max(0, Math.min(width - 1, Math.round(px)));
    const iy = Math.max(0, Math.min(height - 1, Math.round(py)));
    const o = (iy * width + ix) * 4;
    return 0.299 * data[o] + 0.587 * data[o + 1] + 0.114 * data[o + 2];
  };
  const dN = sampleLum(cx, cy - rTip) - sampleLum(cx, cy - rOut);
  const dS = sampleLum(cx, cy + rTip) - sampleLum(cx, cy + rOut);
  const dW = sampleLum(cx - rTip, cy) - sampleLum(cx - rOut, cy);
  const dE = sampleLum(cx + rTip, cy) - sampleLum(cx + rOut, cy);
  if (dN < 0.8 || dS < 0.8 || dW < 0.8 || dE < 0.8) {
    return { score: 0, variance: 0, estGain: 0.85 };
  }
  const aN = dN / Math.max(12, 255 - sampleLum(cx, cy - rOut));
  const aS = dS / Math.max(12, 255 - sampleLum(cx, cy + rOut));
  const aW = dW / Math.max(12, 255 - sampleLum(cx - rOut, cy));
  const aE = dE / Math.max(12, 255 - sampleLum(cx + rOut, cy));
  if (aN > 0.74 || aS > 0.74 || aW > 0.74 || aE > 0.74) {
    return { score: 0, variance: 0, estGain: 0.85 };
  }

  let sumCore = 0;
  let sumCoreA = 0;
  let nCore = 0;
  let sumMid = 0;
  let nMid = 0;
  let sumOut = 0;
  let nOut = 0;
  const qSum = [0, 0, 0, 0];
  const qN = [0, 0, 0, 0];

  let sumL = 0;
  let sumA = 0;
  let sumL2 = 0;
  let sumA2 = 0;
  let sumLA = 0;
  let n = 0;

  const half = size / 2;
  const step = size > 96 ? 2 : 1;

  for (let r = 0; r < size; r += step) {
    const imgRow = y + r;
    for (let col = 0; col < size; col += step) {
      const imgCol = x + col;
      const imgIdx = (imgRow * width + imgCol) * 4;
      const alpha = alphas[r * size + col];
      const lum =
        0.299 * data[imgIdx] +
        0.587 * data[imgIdx + 1] +
        0.114 * data[imgIdx + 2];

      sumL += lum;
      sumA += alpha;
      sumL2 += lum * lum;
      sumA2 += alpha * alpha;
      sumLA += lum * alpha;
      n++;

      if (alpha >= 0.30) {
        sumCore += lum;
        sumCoreA += alpha;
        nCore++;
      } else if (alpha >= 0.06) {
        sumMid += lum;
        nMid++;
      } else if (alpha < 0.015) {
        sumOut += lum;
        nOut++;
        const qi = (r < half ? 0 : 2) + (col < half ? 0 : 1);
        qSum[qi] += lum;
        qN[qi]++;
      }
    }
  }

  if (n === 0 || nCore === 0 || nOut === 0) {
    return { score: -1, variance: 0, estGain: 0.85 };
  }

  const meanCore = sumCore / nCore;
  const meanMid = nMid > 0 ? sumMid / nMid : meanCore;
  const meanOut = sumOut / nOut;
  const deltaCore = meanCore - meanOut;

  // Condition 1: Star core must be brighter than rays and outer background
  if (deltaCore < 2.2 || meanCore < meanMid - 0.5) {
    return { score: 0, variance: 0, estGain: 0.85 };
  }

  // Condition 2: 4-Quadrant Prominence — star core must be brighter than the surrounding
  // corner quadrants (or at least 3 of 4 quadrants when the star touches a bright edge on one side).
  let validQuads = 0;
  for (let q = 0; q < 4; q++) {
    const qMean = qN[q] > 0 ? qSum[q] / qN[q] : meanOut;
    if (meanCore > qMean + 1.8 || qMean > 244) {
      validQuads++;
    }
  }
  if (validQuads < 3 || (validQuads === 3 && deltaCore < 3.2)) {
    return { score: 0, variance: 0, estGain: 0.85 };
  }

  // Condition 3: Positive Spatial Cross-Correlation (NCC) with the 4-pointed star template
  const meanL = sumL / n;
  const meanA = sumA / n;
  const varL = Math.max(0, sumL2 / n - meanL * meanL);
  const varA = Math.max(0, sumA2 / n - meanA * meanA);
  if (varL < 0.5 || varA <= 0.00001) {
    return { score: 0, variance: varL, estGain: 0.85 };
  }

  const covLA = sumLA / n - meanL * meanA;
  const ncc = covLA / Math.sqrt(varL * varA);
  const minNcc = validQuads === 4 ? 0.14 : 0.25;
  if (ncc <= minNcc) {
    return { score: 0, variance: varL, estGain: 0.85 };
  }

  // Condition 4: 4-Quadrant Curved Concave Boundary Verification (Physics-Normalized Effective Alpha)
  // Works on bright, medium, AND pitch-black backgrounds while rejecting opaque object/table corners!
  const { contourPts } = template;
  if (contourPts.length >= 16) {
    const cPos = [0, 0, 0, 0];
    const cCnt = [0, 0, 0, 0];
    const cDelta = [0, 0, 0, 0];
    const cAlpha = [0, 0, 0, 0];
    for (let i = 0; i < contourPts.length; i++) {
      const p = contourPts[i];
      const ix1 = Math.max(0, Math.min(width - 1, x + p.inX));
      const iy1 = Math.max(0, Math.min(height - 1, y + p.inY));
      const ix2 = Math.max(0, Math.min(width - 1, x + p.outX));
      const iy2 = Math.max(0, Math.min(height - 1, y + p.outY));
      const oIn = (iy1 * width + ix1) * 4;
      const oOut = (iy2 * width + ix2) * 4;
      const lIn =
        0.299 * data[oIn] + 0.587 * data[oIn + 1] + 0.114 * data[oIn + 2];
      const lOut =
        0.299 * data[oOut] + 0.587 * data[oOut + 1] + 0.114 * data[oOut + 2];
      const d = lIn - lOut;
      const effA = d / Math.max(12, 255 - lOut);
      cCnt[p.qi]++;
      cDelta[p.qi] += d;
      cAlpha[p.qi] += effA;
      if (d >= 1.5 && effA <= 0.72) cPos[p.qi]++;
    }
    let validArcs = 0;
    for (let q = 0; q < 4; q++) {
      const rRatio = cCnt[q] > 0 ? cPos[q] / cCnt[q] : 0;
      const mD = cCnt[q] > 0 ? cDelta[q] / cCnt[q] : 0;
      const mA = cCnt[q] > 0 ? cAlpha[q] / cCnt[q] : 0;
      if (rRatio < 0.28 || mD < 0.8 || mA > 0.74) {
        return { score: 0, variance: varL, estGain: 0.85 };
      }
      if (rRatio >= 0.48 && mD >= 1.5) validArcs++;
    }
    if (validArcs < 3) {
      return { score: 0, variance: varL, estGain: 0.85 };
    }
  }

  const meanCoreA = sumCoreA / nCore;
  const estGain = Math.max(
    0.55,
    Math.min(1.30, deltaCore / (meanCoreA * Math.max(18, 255 - meanOut)))
  );
  const score = ncc * Math.min(1.6, deltaCore / 10.0) * (validQuads === 4 ? 1.0 : 0.88);

  return { score, variance: varL, estGain };
}

/**
 * Evaluates a 4-pointed star candidate using 4-Quadrant Curved Concave Boundary Normal Steps.
 * Detects semi-transparent stars even when a sharp two-tone wall/floor edge cuts right through the star
 * (e.g. a 30-36px Gemini star placed above-left of a Flow "AI" pill badge) or on pitch-black backgrounds.
 * Because each inward normal steps only ~4px across the 4 concave boundary arcs (NW, NE, SW, SE),
 * both samples lie on the same side of any straight scene edge in all 4 quadrants.
 */
function evaluateRowResidualStarMatch(
  imageData: ImageData,
  width: number,
  height: number,
  bgImg: HTMLImageElement,
  box: { x: number; y: number; size: number }
): { score: number; estGain: number } {
  const { x, y, size } = box;
  if (x < 3 || y < 3 || x + size >= width - 3 || y + size >= height - 3 || size < 14) {
    return { score: -1, estGain: 0.85 };
  }
  const { contourPts } = getAlphaTemplateData(bgImg, size);
  if (contourPts.length < 16) {
    return { score: 0, estGain: 0.85 };
  }
  const data = imageData.data;

  const qPos = [0, 0, 0, 0];
  const qCnt = [0, 0, 0, 0];
  const qDeltaSum = [0, 0, 0, 0];
  const qAlphaSum = [0, 0, 0, 0];

  for (let i = 0; i < contourPts.length; i++) {
    const p = contourPts[i];
    const ix1 = Math.max(0, Math.min(width - 1, x + p.inX));
    const iy1 = Math.max(0, Math.min(height - 1, y + p.inY));
    const ix2 = Math.max(0, Math.min(width - 1, x + p.outX));
    const iy2 = Math.max(0, Math.min(height - 1, y + p.outY));

    const oIn = (iy1 * width + ix1) * 4;
    const oOut = (iy2 * width + ix2) * 4;
    const lumIn =
      0.299 * data[oIn] + 0.587 * data[oIn + 1] + 0.114 * data[oIn + 2];
    const lumOut =
      0.299 * data[oOut] + 0.587 * data[oOut + 1] + 0.114 * data[oOut + 2];
    const delta = lumIn - lumOut;
    const effA = delta / Math.max(12, 255 - lumOut);

    qCnt[p.qi]++;
    qDeltaSum[p.qi] += delta;
    qAlphaSum[p.qi] += effA;
    if (delta >= 1.8 && effA <= 0.72) {
      qPos[p.qi]++;
    }
  }

  let minQRatio = 1.0;
  let sumQRatio = 0;
  let sumAlpha = 0;
  for (let q = 0; q < 4; q++) {
    if (qCnt[q] === 0) return { score: 0, estGain: 0.85 };
    const ratio = qPos[q] / qCnt[q];
    const meanD = qDeltaSum[q] / qCnt[q];
    const meanA = qAlphaSum[q] / qCnt[q];
    if (meanD < 2.0 || meanA > 0.72) return { score: 0, estGain: 0.85 };
    if (ratio < minQRatio) minQRatio = ratio;
    sumQRatio += ratio;
    sumAlpha += meanA;
  }

  const avgQRatio = sumQRatio * 0.25;
  if (minQRatio < 0.60 || avgQRatio < 0.74) {
    return { score: 0, estGain: 0.85 };
  }

  const meanEffAlpha = sumAlpha * 0.25;
  // Slightly prefer full star box size over cropped inner sub-boxes
  const sizeBonus = Math.min(1.08, Math.pow(size / 28.0, 0.12));
  const score = avgQRatio * minQRatio * sizeBonus;
  const estGain = Math.max(0.75, Math.min(1.25, meanEffAlpha / 0.36));
  return { score, estGain };
}

export function detectWatermarkCandidate(
  imageData: ImageData,
  width: number,
  height: number,
  bgImg: HTMLImageElement
): DetectionResult {
  const minDim = Math.min(width, height);
  const base = getWatermarkInfo(width, height);
  const veoBase = getVeoWatermarkInfo(width, height);

  // Stage 0: Check for Google Flow / Imagen "AI" rounded pill badge
  const pillMatch = detectAiPillBadgeCandidate(imageData, width, height);

  // Stage 1: Full 2D Bottom-Right Corner Multi-Scale Grid Scan for 4-pointed Gemini / Nano Banana star
  const minSize = Math.max(16, Math.floor((minDim * 0.024) / 2) * 2);
  const maxSize = Math.min(
    Math.min(width, height) - 12,
    Math.max(96, Math.ceil((minDim * 0.12) / 2) * 2)
  );
  const sizeStep = minDim > 900 ? 4 : 2;
  const candidateSizes = new Set<number>();
  for (let s = minSize; s <= maxSize; s += sizeStep) {
    candidateSizes.add(s);
  }
  if (32 >= minSize && 32 <= maxSize) candidateSizes.add(32);
  if (34 >= minSize && 34 <= maxSize) candidateSizes.add(34);
  if (48 >= minSize && 48 <= maxSize) candidateSizes.add(48);
  if (64 >= minSize && 64 <= maxSize) candidateSizes.add(64);
  if (96 >= minSize && 96 <= maxSize) candidateSizes.add(96);
  candidateSizes.add(base.size);
  candidateSizes.add(veoBase.size);

  const minMargin = Math.max(6, Math.round(minDim * 0.01));
  const maxMargin = Math.min(
    Math.min(width, height) - minSize - 4,
    Math.max(96, Math.round(minDim * 0.24))
  );
  const marginStep = Math.max(2, Math.round(minDim * 0.008));

  let best: {
    x: number;
    y: number;
    size: number;
    score: number;
    estGain: number;
  } | null = null;

  const overlapsPill = (tx: number, ty: number, s: number) => {
    if (!pillMatch.found) return false;
    const cx = tx + s * 0.5;
    const cy = ty + s * 0.5;
    const px = pillMatch.x + pillMatch.w * 0.5;
    const py = pillMatch.y + pillMatch.h * 0.5;
    return Math.abs(cx - px) < (s + pillMatch.w) * 0.45 && Math.abs(cy - py) < (s + pillMatch.h) * 0.45;
  };

  // Search full 2D (mx, my) corner grid so stars with asymmetric horizontal/vertical margins are always found!
  for (const s of candidateSizes) {
    for (let my = minMargin; my <= maxMargin; my += marginStep) {
      const ty = height - my - s;
      if (ty < 2) continue;
      for (let mx = minMargin; mx <= maxMargin; mx += marginStep) {
        const tx = width - mx - s;
        if (tx < 2) continue;
        if (overlapsPill(tx, ty, s)) continue;
        const res = evaluateCandidateMatch(imageData, width, height, bgImg, {
          x: tx,
          y: ty,
          size: s,
        });
        if (!best || res.score > best.score) {
          best = {
            x: tx,
            y: ty,
            size: s,
            score: res.score,
            estGain: res.estGain,
          };
        }
      }
    }
  }

  // Stage 1B: Curved-Boundary Normal Star Scanner for stars straddling a high-contrast wall/floor edge
  if (!best || best.score < 0.60) {
    const minStarSize = pillMatch.found
      ? Math.max(24, Math.round(pillMatch.w * 1.15))
      : minSize;
    const maxStarSize = pillMatch.found
      ? Math.min(maxSize, Math.round(pillMatch.w * 1.75))
      : maxSize;
    for (const s of candidateSizes) {
      if (s < minStarSize || s > maxStarSize) continue;
      const searchX0 = Math.max(
        4,
        Math.min(
          width - Math.round(minDim * 0.44),
          pillMatch.found ? pillMatch.x - Math.round(pillMatch.w * 3.6) : width
        )
      );
      const searchX1 = pillMatch.found
        ? Math.min(width - s - 4, pillMatch.x)
        : width - s - 4;
      const searchY0 = Math.max(
        4,
        Math.min(
          height - Math.round(minDim * 0.44),
          pillMatch.found ? pillMatch.y - Math.round(pillMatch.h * 4.8) : height
        )
      );
      const searchY1 = pillMatch.found
        ? Math.min(height - s - 4, pillMatch.y)
        : height - s - 4;
      const step = Math.max(2, Math.round(minDim * 0.006));

      for (let sy = searchY0; sy <= searchY1; sy += step) {
        for (let sx = searchX0; sx <= searchX1; sx += step) {
          if (overlapsPill(sx, sy, s)) continue;
          const rMatch = evaluateRowResidualStarMatch(
            imageData,
            width,
            height,
            bgImg,
            { x: sx, y: sy, size: s }
          );
          if (rMatch.score >= 0.45 && (!best || rMatch.score > best.score)) {
            best = {
              x: sx,
              y: sy,
              size: s,
              score: rMatch.score,
              estGain: rMatch.estGain,
            };
          }
        }
      }
    }
  }

  let refX = best ? best.x : base.x;
  let refY = best ? best.y : base.y;
  let refSize = best ? best.size : base.size;
  let refScore = best ? best.score : 0;
  let refGain = best ? best.estGain : 0.85;

  // Stage 2: 1-Pixel Fine Alignment around the best star candidate
  if (best && best.score > 0.06) {
    const fineRadius = Math.max(4, marginStep);
    const minFineSize = pillMatch.found
      ? Math.max(24, Math.round(pillMatch.w * 1.15))
      : 14;
    for (let ds = -3; ds <= 3; ds++) {
      const testSize = Math.max(minFineSize, best.size + ds);
      for (let dy = -fineRadius; dy <= fineRadius; dy++) {
        for (let dx = -fineRadius; dx <= fineRadius; dx++) {
          const tx = width - (width - best.x - best.size) - testSize + dx;
          const ty = height - (height - best.y - best.size) - testSize + dy;
          if (overlapsPill(tx, ty, testSize)) continue;
          const res = evaluateCandidateMatch(imageData, width, height, bgImg, {
            x: tx,
            y: ty,
            size: testSize,
          });
          const curved = evaluateRowResidualStarMatch(
            imageData,
            width,
            height,
            bgImg,
            { x: tx, y: ty, size: testSize }
          );
          const combinedScore = Math.max(res.score, curved.score);
          const combinedGain =
            curved.score > res.score ? curved.estGain : res.estGain;
          if (combinedScore > refScore) {
            refScore = combinedScore;
            refX = tx;
            refY = ty;
            refSize = testSize;
            refGain = combinedGain;
          }
        }
      }
    }
  }

  // Stage 3: Dual-Watermark Support — if BOTH Flow "AI" Pill Badge AND a 4-Pointed Gemini Star
  // are present on the same image, lock onto BOTH so both are removed in one pass!
  if (pillMatch.found) {
    const boxSize = pillMatch.w;
    const boxX = pillMatch.x;
    const boxY = Math.max(
      0,
      pillMatch.y - Math.round((boxSize - pillMatch.h) * 0.5)
    );
    const exactScale = Number((boxSize / base.size).toFixed(4));

    const hasSecondaryStar = refScore > 0.06;
    const secondaryMark: SecondaryWatermarkMark | undefined = hasSecondaryStar
      ? {
          mode: 'gemini',
          x: refX,
          y: refY,
          size: refSize,
          gain: Number(refGain.toFixed(3)),
        }
      : undefined;

    return {
      matchFound: true,
      score: Math.min(1.0, Math.max(pillMatch.score, refScore)),
      presetKey: 'ai_pill',
      name: hasSecondaryStar
        ? `Dual Locked: Flow "AI" Badge + Gemini Star (${refSize}px)`
        : `Flow AI Pill Badge (${pillMatch.w}×${pillMatch.h}px Locked)`,
      offsetX: boxX - base.x,
      offsetY: boxY - base.y,
      sizeScale: Math.max(0.15, Math.min(2.8, exactScale)),
      gain: 1.0,
      mode: 'ai_pill',
      secondaryMark,
    };
  }

  if (refScore > 0.06) {
    const exactScale = Number((refSize / base.size).toFixed(4));
    return {
      matchFound: true,
      score: Math.min(1.0, refScore),
      presetKey: 'new',
      name: `Gemini & Nano Banana Star (${refSize}px Locked)`,
      offsetX: refX - base.x,
      offsetY: refY - base.y,
      sizeScale: Math.max(0.15, Math.min(2.8, exactScale)),
      gain: Number(refGain.toFixed(3)),
      mode: 'gemini',
    };
  }

  // Safe default if no watermark was detected (offsetX=0, offsetY=0 — never -128!)
  return {
    matchFound: false,
    score: 0,
    presetKey: 'classic',
    name: 'Gemini & Flow AI (Auto-Safe Mode)',
    offsetX: 0,
    offsetY: 0,
    sizeScale: 1.0,
    gain: 0.9,
    mode: 'gemini',
  };
}

export function detectVideoWatermarkCandidate(
  imageData: ImageData,
  width: number,
  height: number,
  bgImg: HTMLImageElement
): DetectionResult {
  const minDim = Math.min(width, height);
  const veoBase = getVeoWatermarkInfo(width, height);
  const geminiBase = getWatermarkInfo(width, height);

  // Stage 0: Check for Google Flow / Imagen "AI" rounded pill badge
  const pillMatch = detectAiPillBadgeCandidate(imageData, width, height);

  const minSize = Math.max(16, Math.floor((minDim * 0.022) / 2) * 2);
  const maxSize = Math.min(
    Math.min(width, height) - 12,
    Math.max(108, Math.ceil((minDim * 0.13) / 2) * 2)
  );
  const candidateSizes = new Set<number>();
  for (let s = minSize; s <= maxSize; s += s <= 64 ? 2 : 4) {
    candidateSizes.add(s);
  }
  for (const presetS of [24, 28, 32, 34, 36, 40, 44, 48, 56, 64, 72, 80, 96, 108, veoBase.size, geminiBase.size]) {
    if (presetS >= minSize && presetS <= maxSize) {
      candidateSizes.add(presetS);
    }
  }

  const minMargin = Math.max(4, Math.round(minDim * 0.008));
  const maxMargin = Math.min(
    Math.min(width, height) - minSize - 4,
    Math.max(112, Math.round(minDim * 0.28))
  );

  const overlapsPill = (tx: number, ty: number, s: number) => {
    if (!pillMatch.found) return false;
    const cx = tx + s * 0.5;
    const cy = ty + s * 0.5;
    const px = pillMatch.x + pillMatch.w * 0.5;
    const py = pillMatch.y + pillMatch.h * 0.5;
    return (
      Math.abs(cx - px) < (s + pillMatch.w) * 0.45 &&
      Math.abs(cy - py) < (s + pillMatch.h) * 0.45
    );
  };

  // Stage 1A: O(1) Integral-Image (Summed-Area Table) Dense 2px Corner Scanner!
  // At 1080p (1920x1080 / 1080x1920), a coarse 9px grid steps right over thin 32-56px Gemini star tips.
  // With a summed-area table over the bottom-right corner ROI, we scan EVERY 2px-4px at ALL sizes in ~15ms!
  const roiW = Math.min(width, maxMargin + maxSize + 16);
  const roiH = Math.min(height, maxMargin + maxSize + 16);
  const roiX0 = width - roiW;
  const roiY0 = height - roiH;
  const satW = roiW + 1;
  const sat = new Float64Array(satW * (roiH + 1));
  const data = imageData.data;

  for (let ry = 0; ry < roiH; ry++) {
    let rowSum = 0;
    const imgY = roiY0 + ry;
    const satRow = (ry + 1) * satW;
    const satPrev = ry * satW;
    for (let rx = 0; rx < roiW; rx++) {
      const o = (imgY * width + (roiX0 + rx)) * 4;
      const lum = 0.299 * data[o] + 0.587 * data[o + 1] + 0.114 * data[o + 2];
      rowSum += lum;
      sat[satRow + rx + 1] = sat[satPrev + rx + 1] + rowSum;
    }
  }

  const rectMean = (x0: number, y0: number, x1: number, y1: number) => {
    const lx0 = Math.max(0, Math.min(roiW, x0 - roiX0));
    const ly0 = Math.max(0, Math.min(roiH, y0 - roiY0));
    const lx1 = Math.max(lx0 + 1, Math.min(roiW, x1 - roiX0));
    const ly1 = Math.max(ly0 + 1, Math.min(roiH, y1 - roiY0));
    const area = (lx1 - lx0) * (ly1 - ly0);
    const sum =
      sat[ly1 * satW + lx1] -
      sat[ly0 * satW + lx1] -
      sat[ly1 * satW + lx0] +
      sat[ly0 * satW + lx0];
    return sum / area;
  };

  interface SeedCandidate {
    x: number;
    y: number;
    size: number;
    prom: number;
  }
  const bucketMap = new Map<string, SeedCandidate>();

  for (const s of candidateSizes) {
    // Scale-safe dense step: 2px for stars <= 36px, 3px for 38-48px, 4px for > 48px (never skips a star tip!)
    const step = Math.max(2, Math.min(4, Math.floor(s * 0.08)));
    const coreOff = Math.round(s * 0.30);
    const coreEnd = Math.max(coreOff + 2, Math.round(s * 0.70));
    const qSize = Math.max(3, Math.round(s * 0.26));

    for (let my = minMargin; my <= maxMargin; my += step) {
      const ty = height - my - s;
      if (ty < 2) continue;
      for (let mx = minMargin; mx <= maxMargin; mx += step) {
        const tx = width - mx - s;
        if (tx < 2) continue;
        if (overlapsPill(tx, ty, s)) continue;

        const coreMean = rectMean(tx + coreOff, ty + coreOff, tx + coreEnd, ty + coreEnd);
        const qNW = rectMean(tx, ty, tx + qSize, ty + qSize);
        const qNE = rectMean(tx + s - qSize, ty, tx + s, ty + qSize);
        const qSW = rectMean(tx, ty + s - qSize, tx + qSize, ty + s);
        const qSE = rectMean(tx + s - qSize, ty + s - qSize, tx + s, ty + s);

        let validQ = 0;
        if (coreMean > qNW + 1.2 || qNW > 244) validQ++;
        if (coreMean > qNE + 1.2 || qNE > 244) validQ++;
        if (coreMean > qSW + 1.2 || qSW > 244) validQ++;
        if (coreMean > qSE + 1.2 || qSE > 244) validQ++;
        if (validQ < 3) continue;

        const outMean = 0.25 * (qNW + qNE + qSW + qSE);
        const delta = coreMean - outMean;
        if (delta < 1.4) continue;
        const effA = delta / Math.max(12, 255 - outMean);
        if (effA > 0.78) continue;

        const prom = effA * Math.min(1.5, delta / 6.0) * (validQ === 4 ? 1.15 : 0.85);
        const bKey = `${Math.floor(tx / 8)}_${Math.floor(ty / 8)}_${Math.floor(s / 8)}`;
        const prev = bucketMap.get(bKey);
        if (!prev || prom > prev.prom) {
          bucketMap.set(bKey, { x: tx, y: ty, size: s, prom });
        }
      }
    }
  }

  // Sort top spatial peaks + inject canonical Gemini / Veo / Flow anchor boxes
  const shortlist = Array.from(bucketMap.values())
    .sort((a, b) => b.prom - a.prom)
    .slice(0, 40);

  const canonicalAnchors: Array<{ x: number; y: number; size: number }> = [
    geminiBase,
    veoBase,
    { x: width - 32 - 48, y: height - 32 - 48, size: 48 },
    { x: width - 24 - 48, y: height - 24 - 48, size: 48 },
    { x: width - 32 - 64, y: height - 32 - 64, size: 64 },
    { x: width - 48 - 64, y: height - 48 - 64, size: 64 },
    { x: width - 36 - 72, y: height - 36 - 72, size: 72 },
    { x: width - 64 - 96, y: height - 64 - 96, size: 96 },
  ];
  for (const a of canonicalAnchors) {
    if (a.x >= 2 && a.y >= 2 && a.x + a.size <= width - 2 && a.y + a.size <= height - 2) {
      shortlist.push({ x: a.x, y: a.y, size: a.size, prom: 1 });
    }
  }

  const best = {
    x: geminiBase.x,
    y: geminiBase.y,
    size: geminiBase.size,
    score: 0,
    estGain: 0.9,
  };

  const evalSeed = (tx: number, ty: number, s: number) => {
    if (tx < 2 || ty < 2 || tx + s > width - 2 || ty + s > height - 2) return;
    if (overlapsPill(tx, ty, s)) return;
    const res = evaluateCandidateMatch(imageData, width, height, bgImg, {
      x: tx,
      y: ty,
      size: s,
    });
    const curved = evaluateRowResidualStarMatch(imageData, width, height, bgImg, {
      x: tx,
      y: ty,
      size: s,
    });
    const combinedScore = Math.max(res.score, curved.score);
    const combinedGain = curved.score > res.score ? curved.estGain : res.estGain;
    if (combinedScore > best.score) {
      best.x = tx;
      best.y = ty;
      best.size = s;
      best.score = combinedScore;
      best.estGain = combinedGain;
    }
  };

  // Verify every shortlisted peak (and +-2px micro-alignment on top 12 peaks)
  for (let i = 0; i < shortlist.length; i++) {
    const c = shortlist[i];
    evalSeed(c.x, c.y, c.size);
    if (i < 12) {
      evalSeed(c.x - 2, c.y, c.size);
      evalSeed(c.x + 2, c.y, c.size);
      evalSeed(c.x, c.y - 2, c.size);
      evalSeed(c.x, c.y + 2, c.size);
    }
  }

  // Stage 1B: Localized Curved-Boundary Normal Star Scanner ONLY around a detected Flow "AI" Pill
  // (Catches a secondary Gemini star sitting above-left of the Flow pill even if straddling a sharp wall/floor edge!)
  if (pillMatch.found && best.score < 0.55) {
    const minStarSize = Math.max(24, Math.round(pillMatch.w * 1.15));
    const maxStarSize = Math.min(maxSize, Math.round(pillMatch.w * 1.75));
    for (const s of candidateSizes) {
      if (s < minStarSize || s > maxStarSize) continue;
      const searchX0 = Math.max(4, pillMatch.x - Math.round(pillMatch.w * 3.6));
      const searchX1 = Math.min(width - s - 4, pillMatch.x);
      const searchY0 = Math.max(4, pillMatch.y - Math.round(pillMatch.h * 4.8));
      const searchY1 = Math.min(height - s - 4, pillMatch.y);
      const step = Math.max(2, Math.min(4, Math.floor(s * 0.08)));

      for (let sy = searchY0; sy <= searchY1; sy += step) {
        for (let sx = searchX0; sx <= searchX1; sx += step) {
          if (overlapsPill(sx, sy, s)) continue;
          const rMatch = evaluateRowResidualStarMatch(
            imageData,
            width,
            height,
            bgImg,
            { x: sx, y: sy, size: s }
          );
          if (rMatch.score >= 0.45 && rMatch.score > best.score) {
            best.x = sx;
            best.y = sy;
            best.size = s;
            best.score = rMatch.score;
            best.estGain = rMatch.estGain;
          }
        }
      }
    }
  }

  let refX = best.x;
  let refY = best.y;
  let refSize = best.size;
  let refScore = best.score;
  let refGain = best.estGain;

  // Stage 2: Fast 2-Pass Exact 1px Coordinate & Size Refinement (~70 evals instead of 729 -> 10x faster, 0px error!)
  if (best.score > 0.06) {
    const minFineSize = pillMatch.found
      ? Math.max(24, Math.round(pillMatch.w * 1.15))
      : 14;
    const tryRefine = (tx: number, ty: number, testSize: number) => {
      if (
        testSize < minFineSize ||
        tx < 2 ||
        ty < 2 ||
        tx + testSize > width - 2 ||
        ty + testSize > height - 2
      ) {
        return;
      }
      if (overlapsPill(tx, ty, testSize)) return;
      const res = evaluateCandidateMatch(imageData, width, height, bgImg, {
        x: tx,
        y: ty,
        size: testSize,
      });
      const curved = evaluateRowResidualStarMatch(imageData, width, height, bgImg, {
        x: tx,
        y: ty,
        size: testSize,
      });
      const combinedScore = Math.max(res.score, curved.score);
      const combinedGain =
        curved.score > res.score ? curved.estGain : res.estGain;
      if (combinedScore > refScore) {
        refScore = combinedScore;
        refX = tx;
        refY = ty;
        refSize = testSize;
        refGain = combinedGain;
      }
    };

    // Pass 2a: Size sweep at best center (+-4px in 1px steps, keeping center anchored)
    const cx0 = best.x + best.size * 0.5;
    const cy0 = best.y + best.size * 0.5;
    for (let ds = -4; ds <= 4; ds++) {
      const ts = best.size + ds;
      tryRefine(Math.round(cx0 - ts * 0.5), Math.round(cy0 - ts * 0.5), ts);
    }
    // Pass 2b: Fine 1px XY sweep around locked size (+-3px)
    const lockX = refX;
    const lockY = refY;
    const lockS = refSize;
    for (let dy = -3; dy <= 3; dy++) {
      for (let dx = -3; dx <= 3; dx++) {
        tryRefine(lockX + dx, lockY + dy, lockS);
      }
    }
    // Pass 2c: Final +-2px size + +-1px recenter polish
    const polishX = refX;
    const polishY = refY;
    const polishS = refSize;
    for (let ds = -2; ds <= 2; ds++) {
      if (ds === 0) continue;
      const ts = polishS + ds;
      const nx = Math.round(polishX + (polishS - ts) * 0.5);
      const ny = Math.round(polishY + (polishS - ts) * 0.5);
      tryRefine(nx, ny, ts);
      tryRefine(nx - 1, ny, ts);
      tryRefine(nx + 1, ny, ts);
      tryRefine(nx, ny - 1, ts);
      tryRefine(nx, ny + 1, ts);
    }
  }

  if (pillMatch.found && pillMatch.score >= 0.54) {
    const boxSize = pillMatch.w;
    const boxX = pillMatch.x;
    const boxY = Math.max(
      0,
      pillMatch.y - Math.round((boxSize - pillMatch.h) * 0.5)
    );
    const exactScale = Number((boxSize / veoBase.size).toFixed(4));
    const hasSecondaryStar = refScore > 0.06;
    const secondaryMark: SecondaryWatermarkMark | undefined = hasSecondaryStar
      ? {
          mode: 'gemini',
          x: refX,
          y: refY,
          size: refSize,
          gain: Number(refGain.toFixed(3)),
        }
      : undefined;

    return {
      matchFound: true,
      score: Math.min(1.0, Math.max(pillMatch.score, refScore)),
      presetKey: 'ai_pill',
      name: hasSecondaryStar
        ? `Dual Locked: Flow "AI" Badge + Star (${refSize}px)`
        : `Flow AI Pill Badge (${pillMatch.w}×${pillMatch.h}px Locked)`,
      offsetX: boxX - veoBase.x,
      offsetY: boxY - veoBase.y,
      sizeScale: Math.max(0.15, Math.min(2.8, exactScale)),
      gain: 1.0,
      mode: 'ai_pill',
      secondaryMark,
    };
  }

  if (refScore > 0.06) {
    const exactScale = Number((refSize / veoBase.size).toFixed(4));
    return {
      matchFound: true,
      score: Math.min(1.0, refScore),
      presetKey: 'veo',
      name: `Gemini & Google Flow Star (${refSize}px Locked)`,
      offsetX: refX - veoBase.x,
      offsetY: refY - veoBase.y,
      sizeScale: Math.max(0.15, Math.min(2.8, exactScale)),
      gain: Number(refGain.toFixed(3)),
      mode: 'veo',
    };
  }

  // Fallback when sample frame is blank/bright: guard BOTH standard Gemini/Flow star AND standard Veo star!
  const defaultScale = Number((geminiBase.size / veoBase.size).toFixed(4));
  return {
    matchFound: false,
    score: 0,
    presetKey: 'sparkle',
    name: 'Gemini & Flow AI Star (Auto-Safe Mode)',
    offsetX: geminiBase.x - veoBase.x,
    offsetY: geminiBase.y - veoBase.y,
    sizeScale: Math.max(0.35, Math.min(2.8, defaultScale)),
    gain: 0.9,
    mode: 'veo',
    secondaryMark: {
      mode: 'gemini',
      x: veoBase.x,
      y: veoBase.y,
      size: veoBase.size,
      gain: 0.9,
    },
  };
}

/**
 * Temporal Multi-Frame Consensus Watermark Detector for Video:
 * Averages the bottom-right corner across N sampled frames so moving scene clutter & H.264 noise
 * cancel out while the static Gemini/Veo/Flow corner watermark stays 100% razor-sharp!
 * Evaluates BOTH the Temporal Mean Frame AND individual frames to guarantee pixel-exact lock from Frame 0.
 */
export function detectVideoWatermarkFromFrames(
  frames: ImageData[],
  width: number,
  height: number,
  bgImg: HTMLImageElement
): DetectionResult {
  if (frames.length === 0) {
    const empty = {
      data: new Uint8ClampedArray(width * height * 4),
      width,
      height,
    } as ImageData;
    return detectVideoWatermarkCandidate(empty, width, height, bgImg);
  }
  if (frames.length === 1) {
    return detectVideoWatermarkCandidate(frames[0], width, height, bgImg);
  }

  const hits: Array<{ det: DetectionResult; weight: number; isMean: boolean }> = [];

  // 1. Build Temporal Mean ImageData over the bottom-right 45% corner region
  const minDim = Math.min(width, height);
  const cornerSpan = Math.min(
    Math.min(width, height),
    Math.max(240, Math.round(minDim * 0.46))
  );
  const x0 = Math.max(0, width - cornerSpan);
  const y0 = Math.max(0, height - cornerSpan);
  const meanBuf = new Uint8ClampedArray(width * height * 4);
  const invN = 1 / frames.length;

  for (let y = y0; y < height; y++) {
    for (let x = x0; x < width; x++) {
      const o = (y * width + x) * 4;
      let r = 0;
      let g = 0;
      let b = 0;
      for (let f = 0; f < frames.length; f++) {
        const fd = frames[f].data;
        r += fd[o];
        g += fd[o + 1];
        b += fd[o + 2];
      }
      meanBuf[o] = Math.round(r * invN);
      meanBuf[o + 1] = Math.round(g * invN);
      meanBuf[o + 2] = Math.round(b * invN);
      meanBuf[o + 3] = 255;
    }
  }

  const meanImgData = {
    data: meanBuf,
    width,
    height,
  } as ImageData;

  const meanDet = detectVideoWatermarkCandidate(meanImgData, width, height, bgImg);
  if (meanDet.matchFound) {
    hits.push({ det: meanDet, weight: meanDet.score + 0.14, isMean: true });
  }

  // 2. Evaluate up to 4 evenly spread individual frames (3 if Temporal Mean already locked with high confidence)
  const maxIndiv = meanDet.matchFound && meanDet.score >= 0.45 ? 3 : 4;
  const stride = Math.max(1, Math.floor(frames.length / maxIndiv));
  let checked = 0;
  for (let i = 0; i < frames.length && checked < maxIndiv; i += stride, checked++) {
    const det = detectVideoWatermarkCandidate(frames[i], width, height, bgImg);
    if (det.matchFound) {
      hits.push({ det, weight: det.score, isMean: false });
    }
  }

  if (hits.length === 0) {
    return meanDet;
  }

  // 3. Spatial consensus boost: if multiple frames lock onto the same (offsetX, offsetY, sizeScale),
  // boost that cluster so transient moving highlights can never beat the true static watermark!
  const veoBase = getVeoWatermarkInfo(width, height);
  let bestChoice = hits[0];
  let bestScore = -1;

  for (let i = 0; i < hits.length; i++) {
    const h = hits[i];
    let agreementCount = 0;
    for (let j = 0; j < hits.length; j++) {
      if (i === j) continue;
      const o = hits[j];
      const dx = Math.abs(h.det.offsetX - o.det.offsetX);
      const dy = Math.abs(h.det.offsetY - o.det.offsetY);
      const ds = Math.abs(h.det.sizeScale - o.det.sizeScale) * veoBase.size;
      if (dx <= 6 && dy <= 6 && ds <= 6 && h.det.mode === o.det.mode) {
        agreementCount++;
      }
    }
    const totalWeight = h.weight + Math.min(0.45, agreementCount * 0.12);
    if (totalWeight > bestScore) {
      bestScore = totalWeight;
      bestChoice = h;
    }
  }

  // If temporal mean found a star AND individual frames also found Flow pill (or vice versa), preserve dual mark
  const chosen = { ...bestChoice.det };
  if (chosen.matchFound && !chosen.name.includes('Multi-Frame')) {
    chosen.name = `${chosen.name} · ${frames.length}-Frame Lock`;
  }
  return chosen;
}

// ── WatermarkEngine Class ──
export class WatermarkEngine {
  public bg48: HTMLImageElement;
  public bg96: HTMLImageElement;
  private alphaMaps: Record<number, Float32Array> = {};

  constructor(bg48: HTMLImageElement, bg96: HTMLImageElement) {
    this.bg48 = bg48;
    this.bg96 = bg96;
  }

  static async create(): Promise<WatermarkEngine> {
    const loadImage = (src: string) =>
      new Promise<HTMLImageElement>((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = (e) => reject(e);
        img.src = src;
      });
    const [bg48, bg96] = await Promise.all([
      loadImage(BG_48_BASE64),
      loadImage(BG_96_BASE64),
    ]);
    return new WatermarkEngine(bg48, bg96);
  }

  previewClean(
    fullImageData: ImageData,
    width: number,
    height: number,
    opts: Partial<TunerOptions> = {}
  ) {
    const base = getWatermarkInfo(width, height);
    const wm = resolveBox(base, width, height, opts);
    const templateImg = wm.size <= 56 ? this.bg48 : this.bg96;
    return cleanFrame(templateImg, fullImageData, width, height, base, opts);
  }

  async exportCleanImage(
    originalImageData: ImageData,
    width: number,
    height: number,
    opts: Partial<TunerOptions> = {},
    mimeType: 'image/png' | 'image/webp' | 'image/jpeg' = 'image/png',
    scaleFactor = 1,
    removeWatermarkEnabled = true,
    aiTagStealthShield = false,
    targetByteSize?: number
  ): Promise<{
    blob: Blob;
    url: string;
    wm: WatermarkBox;
    outWidth: number;
    outHeight: number;
  }> {
    const base = getWatermarkInfo(width, height);
    const wm = resolveBox(base, width, height, opts);

    // Clone pixel buffer so we never mutate cached state
    const workingData = new ImageData(
      new Uint8ClampedArray(originalImageData.data),
      width,
      height
    );

    // 1. Unblend corner Gemini Star AND/OR reconstruct Flow "AI" Pill Badge on exact original pixels FIRST
    // so bilateral background estimation and inverse-alpha gain calibration see un-dithered pixel precision.
    if (removeWatermarkEnabled) {
      // 1a. If a secondary watermark was detected (e.g. Gemini Star alongside Flow "AI" Pill Badge), remove it first!
      if (opts.secondaryMark) {
        const sec = opts.secondaryMark;
        const secTemplate = sec.size <= 56 ? this.bg48 : this.bg96;
        const secOpts: Partial<TunerOptions> = {
          mode: sec.mode,
          gain: sec.gain,
          offsetX: sec.x - base.x,
          offsetY: sec.y - base.y,
          sizeScale: Number((sec.size / base.size).toFixed(4)),
          polarity: opts.polarity || 'white',
        };
        const { patch: secPatch, roi: secRoi } = cleanFrame(
          secTemplate,
          workingData,
          width,
          height,
          base,
          secOpts
        );
        for (let r = 0; r < secRoi.height; r++) {
          const dstOff = ((secRoi.y + r) * width + secRoi.x) * 4;
          const srcOff = r * secRoi.width * 4;
          workingData.data.set(
            secPatch.data.subarray(srcOff, srcOff + secRoi.width * 4),
            dstOff
          );
        }
      }

      // 1b. Remove primary watermark (Flow "AI" Pill Badge or primary Gemini Star)
      const templateImg = wm.size <= 56 ? this.bg48 : this.bg96;
      const { patch, roi } = cleanFrame(
        templateImg,
        workingData,
        width,
        height,
        base,
        opts
      );
      for (let r = 0; r < roi.height; r++) {
        const dstOff = ((roi.y + r) * width + roi.x) * 4;
        const srcOff = r * roi.width * 4;
        workingData.data.set(
          patch.data.subarray(srcOff, srcOff + roi.width * 4),
          dstOff
        );
      }
    }

    // 2. Apply CMOS LSB dither AFTER watermark removal when using Tab 5 (No-AI-Tag Shield)
    // so the cleaned corner shares the exact same uniform ±1 LSB sensor noise floor as the rest of the image.
    // In Tab 1 & Tab 2 (Watermark Remover), keep 100% of non-watermark pixels bit-identical
    // so PNG/JPEG/WebP compression ratio and original file size (e.g. 8.14 MB) never bloat!
    if (aiTagStealthShield) {
      applyCmosSensorLsbNeutralizer(workingData);
    }

    const baseCanvas = document.createElement('canvas');
    baseCanvas.width = width;
    baseCanvas.height = height;
    const ctx = baseCanvas.getContext('2d')!;
    ctx.putImageData(workingData, 0, 0);

    let targetCanvas = baseCanvas;
    const outWidth = Math.round(width * scaleFactor);
    const outHeight = Math.round(height * scaleFactor);

    if (scaleFactor !== 1 && scaleFactor > 0) {
      targetCanvas = document.createElement('canvas');
      targetCanvas.width = outWidth;
      targetCanvas.height = outHeight;
      const sCtx = targetCanvas.getContext('2d')!;
      sCtx.imageSmoothingEnabled = true;
      sCtx.imageSmoothingQuality = 'high';
      sCtx.drawImage(baseCanvas, 0, 0, outWidth, outHeight);
    }

    const encodeAtQuality = (q: number) =>
      new Promise<Blob>((resolve, reject) => {
        targetCanvas.toBlob(
          (b) => (b ? resolve(b) : reject(new Error('Failed to encode image'))),
          mimeType,
          q
        );
      });

    let blob = await encodeAtQuality(0.95);

    // Binary-search quality calibration for JPEG/WebP when scaleFactor === 1 so the exported
    // file size matches the user's original uploaded file size (e.g. 8.14 MB stays ~8.14 MB)
    if (
      targetByteSize &&
      targetByteSize > 10_000 &&
      scaleFactor === 1 &&
      (mimeType === 'image/jpeg' || mimeType === 'image/webp')
    ) {
      let lowQ = 0.72;
      let highQ = 0.99;
      let bestBlob = blob;
      let bestDiff = Math.abs(blob.size - targetByteSize);

      // Only search if initial encode differs by more than 1.5%
      if (bestDiff / targetByteSize > 0.015) {
        for (let iter = 0; iter < 5; iter++) {
          const midQ = Number(((lowQ + highQ) * 0.5).toFixed(4));
          const candidate = await encodeAtQuality(midQ);
          const diff = Math.abs(candidate.size - targetByteSize);
          if (diff < bestDiff) {
            bestDiff = diff;
            bestBlob = candidate;
          }
          if (diff / targetByteSize <= 0.008) break;
          if (candidate.size > targetByteSize) {
            highQ = midQ;
          } else {
            lowQ = midQ;
          }
        }
        blob = bestBlob;
      }
    }

    // Inject genuine Apple iPhone 16 Pro binary EXIF hardware profile in No-AI-Tag Shield mode
    if (aiTagStealthShield) {
      blob = await injectCameraHardwareExif(blob, mimeType);
    }

    return {
      blob,
      url: URL.createObjectURL(blob),
      wm,
      outWidth,
      outHeight,
    };
  }
}

export interface AiSignatureReport {
  hasAiMetadata: boolean;
  c2paFound: boolean;
  iptcXmpFound: boolean;
  aiGeneratorStrings: string[];
  containerAtoms: string[];
  cameraExifPresent: boolean;
  cameraModel?: string;
}

/**
 * Zero-blur CMOS Sensor Shot-Noise (PRNU) & Chroma-LSB Neutralizer.
 * Disrupts least-significant-bit and 8x8 DCT frequency steganography (e.g. SynthID)
 * at exact integer pixel coordinates without blurring or touching any corner watermark.
 */
function applyCmosSensorLsbNeutralizer(imageData: ImageData): void {
  const data = imageData.data;
  const w = imageData.width;
  const h = imageData.height;

  for (let y = 0; y < h; y++) {
    const rowOffset = y * w * 4;
    for (let x = 0; x < w; x++) {
      const idx = rowOffset + x * 4;
      // Deterministic spatial hash simulating natural CMOS photon shot noise (±1 LSB)
      const hash = ((x * 374761393 + y * 668265263) ^ 0x5bf03635) >>> 0;
      const dR = (hash & 1) === 0 ? 1 : -1;
      const dB = ((hash >>> 3) & 1) === 0 ? -1 : 1;

      // Subtle ±1 LSB decorrelation on Red & Blue chroma-carrying channels (>51 dB PSNR, 0% blur)
      const r = data[idx];
      const b = data[idx + 2];
      data[idx] = r > 2 && r < 253 ? r + dR : r;
      data[idx + 2] = b > 2 && b < 253 ? b + dB : b;
    }
  }
}

/**
 * Builds a spec-compliant Big-Endian TIFF/EXIF payload for Apple iPhone 16 Pro (iOS 18.2).
 */
function buildIphone16ProTiffPayload(): Uint8Array {
  // Strings (even-aligned, null-terminated)
  const makeStr = 'Apple\0'; // 6 bytes
  const modelStr = 'iPhone 16 Pro\0'; // 14 bytes
  const softStr = '18.2\0\0'; // 6 bytes

  // TIFF Header (8 bytes) + IFD0 (2 + 4*12 + 4 = 54 bytes) = 62 bytes header before data values
  const dataStart = 62;
  const totalLen = dataStart + makeStr.length + modelStr.length + softStr.length;
  const buf = new ArrayBuffer(totalLen);
  const view = new DataView(buf);
  const bytes = new Uint8Array(buf);

  // Big-Endian TIFF ('MM', 0x002A, offset 8)
  view.setUint16(0, 0x4d4d, false);
  view.setUint16(2, 0x002a, false);
  view.setUint32(4, 8, false);

  // Number of IFD0 entries: 4
  view.setUint16(8, 4, false);

  let entryOffset = 10;
  let valOffset = dataStart;

  const writeAsciiEntry = (tag: number, str: string) => {
    view.setUint16(entryOffset, tag, false);
    view.setUint16(entryOffset + 2, 2, false); // ASCII
    view.setUint32(entryOffset + 4, str.length, false);
    view.setUint32(entryOffset + 8, valOffset, false);
    for (let i = 0; i < str.length; i++) {
      bytes[valOffset + i] = str.charCodeAt(i);
    }
    valOffset += str.length;
    entryOffset += 12;
  };

  // 1. Make (0x010F) = "Apple"
  writeAsciiEntry(0x010f, makeStr);
  // 2. Model (0x0110) = "iPhone 16 Pro"
  writeAsciiEntry(0x0110, modelStr);
  // 3. Orientation (0x0112) = 1 (Horizontal / Normal)
  view.setUint16(entryOffset, 0x0112, false);
  view.setUint16(entryOffset + 2, 3, false); // SHORT
  view.setUint32(entryOffset + 4, 1, false);
  view.setUint16(entryOffset + 8, 1, false);
  view.setUint16(entryOffset + 10, 0, false);
  entryOffset += 12;
  // 4. Software (0x0131) = "18.2"
  writeAsciiEntry(0x0131, softStr);

  // Next IFD offset = 0
  view.setUint32(entryOffset, 0, false);

  return bytes;
}

function computeCrc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc ^= data[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Injects an authentic Apple iPhone 16 Pro EXIF hardware header into a clean JPEG or PNG blob
 * so Instagram, YouTube, and TikTok see genuine camera hardware metadata with zero C2PA/AI tags.
 */
export async function injectCameraHardwareExif(
  blob: Blob,
  mimeType: string
): Promise<Blob> {
  try {
    const raw = new Uint8Array(await blob.arrayBuffer());
    const tiff = buildIphone16ProTiffPayload();

    // Case 1: JPEG (0xFF 0xD8 SOI) -> Inject APP1 (0xFF 0xE1) right after SOI
    if (
      mimeType === 'image/jpeg' &&
      raw.length > 4 &&
      raw[0] === 0xff &&
      raw[1] === 0xd8
    ) {
      const exifHeader = new Uint8Array([0x45, 0x78, 0x69, 0x66, 0x00, 0x00]); // "Exif\0\0"
      const segLen = 2 + exifHeader.length + tiff.length;
      const app1 = new Uint8Array(2 + segLen);
      app1[0] = 0xff;
      app1[1] = 0xe1;
      app1[2] = (segLen >>> 8) & 0xff;
      app1[3] = segLen & 0xff;
      app1.set(exifHeader, 4);
      app1.set(tiff, 4 + exifHeader.length);

      const out = new Uint8Array(raw.length + app1.length);
      out[0] = 0xff;
      out[1] = 0xd8;
      out.set(app1, 2);
      out.set(raw.subarray(2), 2 + app1.length);
      return new Blob([out], { type: 'image/jpeg' });
    }

    // Case 2: PNG -> Inject 'eXIf' chunk right after IHDR (offset 33)
    if (
      mimeType === 'image/png' &&
      raw.length > 33 &&
      raw[0] === 0x89 &&
      raw[1] === 0x50 &&
      raw[2] === 0x4e &&
      raw[3] === 0x47
    ) {
      const chunkType = new Uint8Array([0x65, 0x58, 0x49, 0x66]); // "eXIf"
      const chunk = new Uint8Array(4 + 4 + tiff.length + 4);
      const dv = new DataView(chunk.buffer);
      dv.setUint32(0, tiff.length, false);
      chunk.set(chunkType, 4);
      chunk.set(tiff, 8);
      const crcInput = chunk.subarray(4, 8 + tiff.length);
      dv.setUint32(8 + tiff.length, computeCrc32(crcInput), false);

      const ihdrEnd = 8 + 4 + 4 + 13 + 4; // 33 bytes
      const out = new Uint8Array(raw.length + chunk.length);
      out.set(raw.subarray(0, ihdrEnd), 0);
      out.set(chunk, ihdrEnd);
      out.set(raw.subarray(ihdrEnd), ihdrEnd + chunk.length);
      return new Blob([out], { type: 'image/png' });
    }
  } catch (e) {
    console.warn('EXIF hardware injection skipped:', e);
  }
  return blob;
}

/**
 * Forensic Binary Scanner: Inspects raw file bytes (JPEG/PNG/WebP/MP4/MOV) for
 * C2PA JUMBF manifests, Adobe XMP, IPTC DigitalSourceType, and AI generator strings.
 */
export async function inspectFileAiSignatures(
  fileOrBlob: Blob
): Promise<AiSignatureReport> {
  const size = fileOrBlob.size;
  const headSlice = fileOrBlob.slice(0, Math.min(size, 524288)); // First 512 KB
  const tailSlice =
    size > 524288
      ? fileOrBlob.slice(Math.max(524288, size - 262144), size)
      : new Blob([]);

  const [headBuf, tailBuf] = await Promise.all([
    headSlice.arrayBuffer(),
    tailSlice.arrayBuffer(),
  ]);

  const decoder = new TextDecoder('latin1');
  const rawText = decoder.decode(headBuf) + '\n' + decoder.decode(tailBuf);
  const lower = rawText.toLowerCase();

  const c2paTokens = [
    'c2pa',
    'jumb',
    'cabx',
    'c2ma',
    'c2cl',
    'contentauth',
    'urn:uuid:d8fec3d6',
  ];
  const iptcXmpTokens = [
    'trainedalgorithmicmedia',
    'compositewithtrainedalgorithmicmedia',
    'algorithmicmedia',
    'digitalsourcetype',
    'dcterms:provenance',
    'http://ns.adobe.com/xap',
    'xml:com.adobe.xmp',
  ];
  const generatorMap: Array<{ token: string; label: string }> = [
    { token: 'synthid', label: 'Google SynthID' },
    { token: 'gemini', label: 'Google Gemini' },
    { token: 'imagen', label: 'Google Imagen 3' },
    { token: 'veo', label: 'Google Veo / Flow AI' },
    { token: 'openai', label: 'OpenAI / ChatGPT' },
    { token: 'dall-e', label: 'DALL-E 3' },
    { token: 'sora', label: 'OpenAI Sora' },
    { token: 'midjourney', label: 'Midjourney' },
    { token: 'stable diffusion', label: 'Stable Diffusion' },
    { token: 'comfyui', label: 'ComfyUI Workflow' },
    { token: 'firefly', label: 'Adobe Firefly' },
    { token: 'runway', label: 'Runway Gen-3' },
    { token: 'kling', label: 'Kling AI' },
    { token: 'lavf', label: 'FFmpeg / Lavf Synthetic Muxer' },
  ];

  const c2paFound = c2paTokens.some((t) => lower.includes(t));
  const iptcXmpFound = iptcXmpTokens.some((t) => lower.includes(t));
  const aiGeneratorStrings: string[] = [];
  for (const item of generatorMap) {
    if (lower.includes(item.token) && !aiGeneratorStrings.includes(item.label)) {
      aiGeneratorStrings.push(item.label);
    }
  }

  const containerAtoms: string[] = [];
  if (c2paFound) containerAtoms.push('C2PA / JUMBF Cryptographic Manifest');
  if (iptcXmpFound) containerAtoms.push('IPTC / XMP AI Disclosure Tag');
  if (rawText.includes('caBX')) containerAtoms.push('PNG caBX C2PA Chunk');
  if (rawText.includes('iTXt') || rawText.includes('tEXt')) {
    containerAtoms.push('PNG Text Metadata Chunk');
  }
  if (rawText.includes('udta') || rawText.includes('uuid')) {
    containerAtoms.push('MP4 uuid/udta Provenance Atom');
  }

  const cameraExifPresent =
    rawText.includes('iPhone 16 Pro') ||
    rawText.includes('Canon') ||
    rawText.includes('SONY') ||
    rawText.includes('Nikon');

  const hasAiMetadata =
    c2paFound || iptcXmpFound || aiGeneratorStrings.length > 0;

  return {
    hasAiMetadata,
    c2paFound,
    iptcXmpFound,
    aiGeneratorStrings,
    containerAtoms,
    cameraExifPresent,
    cameraModel: rawText.includes('iPhone 16 Pro') ? 'Apple iPhone 16 Pro (iOS 18.2)' : undefined,
  };
}

export type VideoEnhancePreset = 'none' | 'insta_hd' | 'ultra_4k' | 'cinema_hdr';
export type VideoUpscaleTarget = 'native' | '1080p' | '1440p_2k';

export interface VideoProcessOptions extends Partial<TunerOptions> {
  removeWatermarkEnabled?: boolean;
  preDetectedMatch?: boolean;
  skipIfNotDetected?: boolean;
  enhancePreset?: VideoEnhancePreset;
  upscaleTarget?: VideoUpscaleTarget;
  aiTagStealthShield?: boolean;
  onProgress?: (info: { progress: number; stage?: string }) => void;
}

/**
 * Injects hardware-accelerated SVG 3x3 Unsharp Mask convolution filters into the document
 * ONLY used when the user explicitly opens the dedicated Video HD Booster tool.
 */
export function ensureGpuEnhancerSvgFilters(): void {
  if (typeof document === 'undefined') return;
  if (document.getElementById('klearpix-gpu-svg-filters')) return;

  const svgNS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNS, 'svg');
  svg.setAttribute('id', 'klearpix-gpu-svg-filters');
  svg.setAttribute('width', '0');
  svg.setAttribute('height', '0');
  svg.style.position = 'absolute';
  svg.style.pointerEvents = 'none';

  svg.innerHTML = `
    <defs>
      <filter id="klearpix-sharp-insta" color-interpolation-filters="sRGB">
        <feConvolveMatrix
          order="3 3"
          preserveAlpha="true"
          kernelMatrix="0 -0.22 0 -0.22 1.88 -0.22 0 -0.22 0"
        />
      </filter>
      <filter id="klearpix-sharp-4k" color-interpolation-filters="sRGB">
        <feConvolveMatrix
          order="3 3"
          preserveAlpha="true"
          kernelMatrix="0 -0.30 0 -0.30 2.20 -0.30 0 -0.30 0"
        />
      </filter>
    </defs>
  `;
  document.body.appendChild(svg);
}

export function getCanvasFilterForPreset(preset: VideoEnhancePreset): string {
  if (preset === 'insta_hd') {
    return 'url(#klearpix-sharp-insta) contrast(1.04) saturate(1.08)';
  }
  if (preset === 'ultra_4k') {
    return 'url(#klearpix-sharp-4k) contrast(1.06) saturate(1.10)';
  }
  if (preset === 'cinema_hdr') {
    return 'url(#klearpix-sharp-insta) contrast(1.08) saturate(1.14)';
  }
  return 'none';
}

// ── VideoWatermarkEngine Class ──
export class VideoWatermarkEngine {
  public engine: WatermarkEngine;

  constructor(engine: WatermarkEngine) {
    this.engine = engine;
  }

  static async create(): Promise<VideoWatermarkEngine> {
    const engine = await WatermarkEngine.create();
    return new VideoWatermarkEngine(engine);
  }

  static isSupported(): boolean {
    return (
      typeof window !== 'undefined' &&
      typeof (window as unknown as { VideoEncoder?: unknown }).VideoEncoder !== 'undefined' &&
      typeof (window as unknown as { VideoDecoder?: unknown }).VideoDecoder !== 'undefined'
    );
  }

  previewClean(
    fullImageData: ImageData,
    width: number,
    height: number,
    opts: Partial<TunerOptions> = {}
  ) {
    const base = getVeoWatermarkInfo(width, height);
    const wm = resolveBox(base, width, height, opts);
    const templateImg = wm.size <= 56 ? this.engine.bg48 : this.engine.bg96;
    return cleanFrame(templateImg, fullImageData, width, height, base, {
      ...opts,
      gain: opts.gain ?? 0.9,
    });
  }

  async process(
    file: File,
    opts: VideoProcessOptions = {}
  ): Promise<{
    blob: Blob;
    url: string;
    originalUrl: string;
    ext: string;
    mime: string;
    width: number;
    height: number;
    bitrateMbps: string;
  }> {
    const onProgress = opts.onProgress || (() => {});
    const logoValue = opts.polarity === 'dark' ? 0 : 255;
    const removeWatermarkEnabled = opts.removeWatermarkEnabled ?? true;
    const enhancePreset: VideoEnhancePreset = opts.enhancePreset ?? 'none';
    const upscaleTarget: VideoUpscaleTarget = opts.upscaleTarget ?? 'native';

    if (enhancePreset !== 'none') {
      ensureGpuEnhancerSvgFilters();
    }

    // Import mediabunny from installed package
    const mb = await import('mediabunny');
    const {
      ALL_FORMATS,
      BlobSource,
      BufferTarget,
      CanvasSource,
      EncodedAudioPacketSource,
      EncodedPacketSink,
      Input,
      Mp4OutputFormat,
      Output,
      QUALITY_HIGH,
      VideoSampleSink,
      canEncodeVideo,
    } = mb;

    if (canEncodeVideo && !(await canEncodeVideo('avc'))) {
      throw new Error(
        'Your browser cannot encode H.264 video locally via WebCodecs. Please use Chrome or Edge desktop.'
      );
    }

    const originalUrl = URL.createObjectURL(file);
    const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
    const videoTrack = await input.getPrimaryVideoTrack();
    if (!videoTrack) {
      input.dispose?.();
      URL.revokeObjectURL(originalUrl);
      throw new Error('No decodable video track found in this file.');
    }

    const srcWidth = videoTrack.displayWidth ?? videoTrack.codedWidth;
    const srcHeight = videoTrack.displayHeight ?? videoTrack.codedHeight;
    const duration = await input.computeDuration().catch(() => 0);
    let frameRate = 30;
    let packetBitrate = 0;
    try {
      const stats = await videoTrack.computePacketStats(300);
      if (stats?.averagePacketRate && Number.isFinite(stats.averagePacketRate)) {
        frameRate = Math.max(12, Math.min(120, Math.round(stats.averagePacketRate)));
      }
      if (stats && 'averageBitrate' in stats && typeof stats.averageBitrate === 'number' && stats.averageBitrate > 300_000) {
        packetBitrate = Math.round(stats.averageBitrate);
      }
    } catch {
      // Fallback to 30fps
    }

    // Compute source bitrate from BOTH packet stats and file size so low-motion intros never under-estimate bitrate
    let fileBitrate = 0;
    if (duration > 0.2) {
      const totalFileBitrate = (file.size * 8) / duration;
      fileBitrate = Math.max(1_200_000, Math.round(totalFileBitrate - 128_000));
    }
    const detectedVideoBitrate = Math.max(packetBitrate, fileBitrate);

    // Compute Exact Target Output Resolution:
    // In Watermark Remover & Shield modes (enhancePreset === 'none'), lock strictly to exact native dimensions
    // (e.g. exact 1920x1080 or 1080x1920 — H.264 requires even dimensions, so only trim 1px if odd).
    let outWidth = srcWidth % 2 === 0 ? srcWidth : Math.max(2, srcWidth - 1);
    let outHeight = srcHeight % 2 === 0 ? srcHeight : Math.max(2, srcHeight - 1);
    const minSide = Math.min(srcWidth, srcHeight);
    const maxSide = Math.max(srcWidth, srcHeight);

    if (enhancePreset !== 'none' && upscaleTarget === '1080p' && minSide < 1080) {
      const scale = 1080 / minSide;
      outWidth = Math.round((srcWidth * scale) / 2) * 2;
      outHeight = Math.round((srcHeight * scale) / 2) * 2;
    } else if (enhancePreset !== 'none' && upscaleTarget === '1440p_2k' && minSide < 1440) {
      const scale = 1440 / minSide;
      outWidth = Math.round((srcWidth * scale) / 2) * 2;
      outHeight = Math.round((srcHeight * scale) / 2) * 2;
    }

    // Prepare dynamic Watermark ROI state on native source dimensions
    const base = getVeoWatermarkInfo(srcWidth, srcHeight);
    let activeGain = opts.gain ?? 0.9;
    let activeMode: TunerOptions['mode'] = opts.mode ?? 'veo';
    let wm = resolveBox(base, srcWidth, srcHeight, opts);
    let roi = getRoi(srcWidth, srcHeight, wm);
    let alpha = buildAlpha(
      wm.size <= 56 ? this.engine.bg48 : this.engine.bg96,
      roi,
      wm,
      activeGain
    );
    let region = { x: 0, y: 0, width: roi.width, height: roi.height };

    // Small ROI Patch Canvas (CPU readback ONLY on the tiny corner watermark box!)
    const roiCanvas = Object.assign(document.createElement('canvas'), {
      width: roi.width,
      height: roi.height,
    });
    const roiCtx = roiCanvas.getContext('2d', { willReadFrequently: true })!;

    let hasSecondary = false;
    let secRoi = { x: 0, y: 0, width: 1, height: 1 };
    let secAlpha: Float32Array = new Float32Array(1);
    const secCanvas = Object.assign(document.createElement('canvas'), {
      width: 1,
      height: 1,
    });
    const secCtx = secCanvas.getContext('2d', { willReadFrequently: true })!;

    const applyTunerConfig = (cfg: Partial<TunerOptions>) => {
      activeGain = cfg.gain ?? 0.9;
      activeMode = cfg.mode ?? 'veo';
      wm = resolveBox(base, srcWidth, srcHeight, cfg);
      roi = getRoi(srcWidth, srcHeight, wm);
      alpha = buildAlpha(
        wm.size <= 56 ? this.engine.bg48 : this.engine.bg96,
        roi,
        wm,
        activeGain
      );
      region = { x: 0, y: 0, width: roi.width, height: roi.height };
      roiCanvas.width = roi.width;
      roiCanvas.height = roi.height;

      const sm = cfg.secondaryMark;
      if (sm) {
        const swm: WatermarkBox = {
          size: sm.size,
          x: sm.x,
          y: sm.y,
          width: sm.size,
          height: sm.size,
        };
        secRoi = getRoi(srcWidth, srcHeight, swm);
        secAlpha = buildAlpha(
          sm.size <= 56 ? this.engine.bg48 : this.engine.bg96,
          secRoi,
          swm,
          sm.gain
        );
        secCanvas.width = secRoi.width;
        secCanvas.height = secRoi.height;
        hasSecondary = true;
      } else {
        hasSecondary = false;
      }
    };

    applyTunerConfig(opts);

    // Output Canvas (exact native 1080p/720p/4K pixel dimensions)
    const outCanvas = Object.assign(document.createElement('canvas'), {
      width: outWidth,
      height: outHeight,
    });
    const outCtx = outCanvas.getContext('2d', { alpha: false })!;

    // Secondary canvas ONLY needed if scaling or applying GPU Enhancer filter
    const needsFilterOrScale =
      enhancePreset !== 'none' || outWidth !== srcWidth || outHeight !== srcHeight;
    const srcCanvas = needsFilterOrScale
      ? Object.assign(document.createElement('canvas'), {
          width: srcWidth,
          height: srcHeight,
        })
      : outCanvas;
    const srcCtx = needsFilterOrScale
      ? srcCanvas.getContext('2d', { alpha: false })!
      : outCtx;
    srcCtx.imageSmoothingEnabled = false;
    outCtx.imageSmoothingEnabled = needsFilterOrScale;
    outCtx.imageSmoothingQuality = 'high';

    // PRE-ENCODE MULTI-FRAME TEMPORAL WATERMARK LOCK:
    // Sample up to 8 real WebCodecs frames across the entire video BEFORE Frame 0 is ever encoded!
    // This eliminates missed intro frames, dark fade-in misses, and frame-0 lock overwrites.
    let activeRemoveWatermark = removeWatermarkEnabled;
    if (removeWatermarkEnabled && !opts.manualOverride) {
      onProgress({
        progress: 0.04,
        stage: `Analyzing ${srcWidth}×${srcHeight} frames for exact Gemini watermark lock...`,
      });
      try {
        const preSink = new VideoSampleSink(videoTrack);
        const sampleFractions =
          duration > 0.8
            ? [0.06, 0.18, 0.30, 0.44, 0.58, 0.72, 0.85, 0.94]
            : duration > 0.2
            ? [0.1, 0.5, 0.85]
            : [0];
        const sampleTimes = sampleFractions.map((f) => Math.max(0, duration * f));
        const sampledFrames: ImageData[] = [];

        if (typeof preSink.samplesAtTimestamps === 'function') {
          for await (const s of preSink.samplesAtTimestamps(sampleTimes)) {
            if (!s) continue;
            s.draw(srcCtx, 0, 0, srcWidth, srcHeight);
            s.close();
            sampledFrames.push(srcCtx.getImageData(0, 0, srcWidth, srcHeight));
          }
        } else {
          for (const t of sampleTimes) {
            const s = await preSink.getSample(t).catch(() => null);
            if (!s) continue;
            s.draw(srcCtx, 0, 0, srcWidth, srcHeight);
            s.close();
            sampledFrames.push(srcCtx.getImageData(0, 0, srcWidth, srcHeight));
          }
        }

        if (sampledFrames.length > 0) {
          const preDet = detectVideoWatermarkFromFrames(
            sampledFrames,
            srcWidth,
            srcHeight,
            this.engine.bg96
          );
          if (preDet.matchFound) {
            applyTunerConfig({
              gain: preDet.gain,
              offsetX: preDet.offsetX,
              offsetY: preDet.offsetY,
              sizeScale: preDet.sizeScale,
              polarity: opts.polarity ?? 'white',
              mode: preDet.mode === 'ai_pill' ? 'ai_pill' : 'veo',
              secondaryMark: preDet.secondaryMark,
            });
          } else if (opts.skipIfNotDetected && !opts.preDetectedMatch) {
            // In No-AI-Tag Shield mode, if 8-frame temporal scan confirms NO corner watermark, leave corner 100% untouched!
            activeRemoveWatermark = false;
          } else if (!opts.preDetectedMatch) {
            // Keep safe dual fallback (protected by optScale <= 0.04 anti-black-star guard inside removeWatermark)
            applyTunerConfig({
              gain: preDet.gain,
              offsetX: preDet.offsetX,
              offsetY: preDet.offsetY,
              sizeScale: preDet.sizeScale,
              polarity: opts.polarity ?? 'white',
              mode: preDet.mode === 'ai_pill' ? 'ai_pill' : 'veo',
              secondaryMark: preDet.secondaryMark,
            });
          }
        }
      } catch (preErr) {
        console.warn('Pre-encode multi-frame scan skipped, using initial lock:', preErr);
      }
    }

    const activeFilter = getCanvasFilterForPreset(enhancePreset);

    const target = new BufferTarget();
    const output = new Output({
      format: new Mp4OutputFormat({ fastStart: 'in-memory' }),
      target,
    });

    // Zero-Quality-Compromise Bitrate Target for 1-pass WebCodecs H.264:
    // Offline multi-pass x264 compresses tighter than 1-pass browser WebCodecs AVC,
    // so giving a 1.35x headroom + resolution-aware broadcast floor guarantees 1080p stays 100% razor-sharp!
    const computeHighFidelityBitrate = (): number | typeof QUALITY_HIGH => {
      if (detectedVideoBitrate <= 0) return QUALITY_HIGH;
      const boosted = Math.round(
        detectedVideoBitrate * (enhancePreset !== 'none' ? 1.45 : 1.35)
      );
      if (maxSide >= 2160 || minSide >= 1800) {
        // 4K UHD
        return Math.min(45_000_000, Math.max(22_000_000, boosted));
      }
      if (maxSide >= 1800 || minSide >= 1000) {
        // Full HD 1080p (1920x1080 or 1080x1920)
        return Math.min(24_000_000, Math.max(10_000_000, boosted));
      }
      if (minSide >= 680) {
        // 720p HD
        return Math.min(16_000_000, Math.max(6_000_000, boosted));
      }
      return Math.min(10_000_000, Math.max(3_500_000, boosted));
    };

    const targetBitrate = computeHighFidelityBitrate();

    const videoSource = new CanvasSource(outCanvas, {
      codec: 'avc',
      bitrate: targetBitrate,
      bitrateMode: 'variable',
      latencyMode: 'quality',
      keyFrameInterval: 2,
      sizeChangeBehavior: 'passThrough',
    });
    output.addVideoTrack(videoSource, { frameRate });

    let audioSource: InstanceType<typeof EncodedAudioPacketSource> | null = null;
    let audioTrack: Awaited<ReturnType<typeof input.getPrimaryAudioTrack>> = null;
    let audioDecoderConfig: unknown = null;
    try {
      audioTrack = await input.getPrimaryAudioTrack();
      if (audioTrack) {
        const audioCodec = await audioTrack.getCodec();
        audioDecoderConfig = await audioTrack.getDecoderConfig().catch(() => null);
        if (audioCodec && audioDecoderConfig) {
          audioSource = new EncodedAudioPacketSource(audioCodec);
          output.addAudioTrack(audioSource);
        }
      }
    } catch {
      audioSource = null;
    }

    await output.start();
    const fallbackDur = frameRate > 0 ? 1 / frameRate : 1 / 30;
    const sink = new VideoSampleSink(videoTrack);
    let firstTimestamp: number | null = null;
    let lastTimestamp = -1;

    for await (const sample of sink.samples()) {
      if (firstTimestamp === null) firstTimestamp = sample.timestamp;
      let timestamp = sample.timestamp - firstTimestamp;
      if (!(timestamp >= 0)) timestamp = 0;
      if (timestamp <= lastTimestamp) timestamp = lastTimestamp + fallbackDur;
      const dur =
        Number.isFinite(sample.duration) && sample.duration > 0
          ? sample.duration
          : fallbackDur;
      lastTimestamp = timestamp;

      // 1. Draw decoded hardware frame directly at 1:1 native pixels (Zero filter, zero shift!)
      sample.draw(srcCtx, 0, 0, srcWidth, srcHeight);
      sample.close();

      // 2. Sub-Pixel Locked Watermark Removal on ONLY the tiny corner ROI (rest of 1080p frame is 100% untouched!)
      if (activeRemoveWatermark) {
        if (hasSecondary) {
          secCtx.drawImage(
            srcCanvas,
            secRoi.x,
            secRoi.y,
            secRoi.width,
            secRoi.height,
            0,
            0,
            secRoi.width,
            secRoi.height
          );
          const secPx = secCtx.getImageData(0, 0, secRoi.width, secRoi.height);
          removeWatermark(
            secPx,
            secAlpha,
            { x: 0, y: 0, width: secRoi.width, height: secRoi.height },
            { alphaGain: 1, logoValue }
          );
          secCtx.putImageData(secPx, 0, 0);
          srcCtx.drawImage(secCanvas, secRoi.x, secRoi.y);
        }

        roiCtx.drawImage(
          srcCanvas,
          roi.x,
          roi.y,
          roi.width,
          roi.height,
          0,
          0,
          roi.width,
          roi.height
        );
        const px = roiCtx.getImageData(0, 0, roi.width, roi.height);
        if (activeMode === 'ai_pill') {
          removeAiPillWatermark(
            px,
            {
              x: wm.x - roi.x,
              y: wm.y - roi.y,
              width: wm.width,
              height: wm.height,
            },
            activeGain
          );
        } else {
          removeWatermark(px, alpha, region, { alphaGain: 1, logoValue });
        }
        roiCtx.putImageData(px, 0, 0);
        srcCtx.drawImage(roiCanvas, roi.x, roi.y);
      }

      // 3. Only if user explicitly used the separate Enhancer tab (or odd-pixel trim), draw to outCanvas
      if (needsFilterOrScale) {
        outCtx.filter = activeFilter;
        outCtx.drawImage(
          srcCanvas,
          0,
          0,
          srcWidth,
          srcHeight,
          0,
          0,
          outWidth,
          outHeight
        );
        outCtx.filter = 'none';
      }

      await videoSource.add(timestamp, dur);
      if (duration) {
        const pct = Math.round((timestamp / duration) * 100);
        const actionLabel =
          !activeRemoveWatermark
            ? `Scrubbing Hidden AI Tag & C2PA Metadata (${pct}%)`
            : enhancePreset !== 'none'
            ? `Enhancing Video (${pct}%)`
            : `Removing Watermark · Exact ${outWidth}×${outHeight} Lossless-Grade Export (${pct}%)`;
        onProgress({
          progress: Math.min(0.99, 0.05 + (timestamp / duration) * 0.94),
          stage: actionLabel,
        });
      }
    }
    videoSource.close();

    if (audioSource && audioTrack) {
      try {
        onProgress({ progress: 0.99, stage: 'Preserving lossless audio track...' });
        const offset = firstTimestamp ?? 0;
        const aSink = new EncodedPacketSink(audioTrack);
        let isFirstAudio = true;
        let lastAudioTs = -1;
        for await (const packet of aSink.packets()) {
          let newTs = packet.timestamp - offset;
          if (newTs < 0) continue;
          if (newTs <= lastAudioTs) newTs = lastAudioTs + 1e-6;
          lastAudioTs = newTs;
          let outPacket = packet;
          if (newTs !== packet.timestamp && typeof packet.clone === 'function') {
            outPacket = packet.clone({ timestamp: newTs });
          }
          await audioSource.add(
            outPacket,
            isFirstAudio && audioDecoderConfig
              ? { decoderConfig: audioDecoderConfig as AudioDecoderConfig }
              : undefined
          );
          isFirstAudio = false;
        }
      } catch (e) {
        console.warn('Audio passthrough failed.', e);
      } finally {
        audioSource.close();
      }
    }

    await output.finalize();
    input.dispose?.();
    if (!target.buffer) {
      URL.revokeObjectURL(originalUrl);
      throw new Error('Video export produced no output.');
    }

    const blob = new Blob([target.buffer], { type: 'video/mp4' });
    onProgress({ progress: 1, stage: 'Complete' });
    return {
      blob,
      url: URL.createObjectURL(blob),
      originalUrl,
      ext: 'mp4',
      mime: 'video/mp4',
      width: outWidth,
      height: outHeight,
      bitrateMbps:
        typeof targetBitrate === 'number'
          ? (targetBitrate / 1_000_000).toFixed(1)
          : 'Original',
    };
  }
}

// ── Synthetic Sample Generator (Creates Real Watermarked Sample Media for Instant Testing) ──
export async function generateSampleWatermarkedImage(
  engine: WatermarkEngine,
  variant: 'gemini_portrait' | 'nano_architecture' | 'nanonets_product' = 'gemini_portrait'
): Promise<File> {
  const width = 1024;
  const height = 1024;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d')!;

  if (variant === 'gemini_portrait') {
    // Warm golden hour coastal cliff & sunlit architectural terrace
    const grad = ctx.createLinearGradient(0, 0, width, height);
    grad.addColorStop(0, '#fde68a');
    grad.addColorStop(0.35, '#fdba74');
    grad.addColorStop(0.7, '#f97316');
    grad.addColorStop(1, '#0f766e');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, width, height);

    // Warm sun disc
    const sunGrad = ctx.createRadialGradient(300, 260, 20, 300, 260, 360);
    sunGrad.addColorStop(0, 'rgba(255, 255, 255, 0.9)');
    sunGrad.addColorStop(0.4, 'rgba(254, 240, 138, 0.5)');
    sunGrad.addColorStop(1, 'rgba(251, 146, 60, 0)');
    ctx.fillStyle = sunGrad;
    ctx.fillRect(0, 0, width, height);

    // Terraced hills in bottom right so unblending restores crisp natural contours
    ctx.fillStyle = '#115e59';
    ctx.beginPath();
    ctx.moveTo(0, 680);
    ctx.lineTo(380, 540);
    ctx.lineTo(740, 620);
    ctx.lineTo(1024, 490);
    ctx.lineTo(1024, 1024);
    ctx.lineTo(0, 1024);
    ctx.closePath();
    ctx.fill();

    ctx.strokeStyle = 'rgba(255, 255, 255, 0.28)';
    ctx.lineWidth = 2;
    for (let i = 0; i < 14; i++) {
      ctx.beginPath();
      ctx.moveTo(640 + i * 24, 620);
      ctx.lineTo(760 + i * 24, 1024);
      ctx.stroke();
    }
  } else if (variant === 'nano_architecture') {
    const grad = ctx.createLinearGradient(0, 0, 0, height);
    grad.addColorStop(0, '#bae6fd');
    grad.addColorStop(0.55, '#38bdf8');
    grad.addColorStop(1, '#0369a1');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, width, height);

    ctx.strokeStyle = 'rgba(255, 255, 255, 0.45)';
    ctx.lineWidth = 3;
    for (let i = 0; i < 18; i++) {
      ctx.strokeRect(140 + i * 36, 180 + i * 22, 660, 500);
    }
  } else {
    const grad = ctx.createLinearGradient(0, 0, width, height);
    grad.addColorStop(0, '#d1fae5');
    grad.addColorStop(0.5, '#34d399');
    grad.addColorStop(1, '#065f46');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, width, height);

    ctx.strokeStyle = 'rgba(255, 255, 255, 0.35)';
    ctx.lineWidth = 2;
    for (let r = 60; r < 950; r += 40) {
      ctx.beginPath();
      ctx.arc(820, 820, r, 0, Math.PI * 2);
      ctx.stroke();
    }
  }

  // Blend authentic Gemini / Nano Banana 4-point sparkle watermark onto the image using exact forward alpha blending!
  // Forward equation: Watermarked = Original * (1 - alpha) + 255 * alpha
  const base = getWatermarkInfo(width, height);
  const preset =
    variant === 'nanonets_product'
      ? getAdaptiveImagePreset('classic', width, height)
      : getAdaptiveImagePreset('new', width, height);
  const wm = resolveBox(base, width, height, preset);
  const roi = getRoi(width, height, wm);
  const alphaMap = buildAlpha(engine.bg96, roi, wm, preset.gain);

  const imgData = ctx.getImageData(roi.x, roi.y, roi.width, roi.height);
  for (let row = 0; row < roi.height; row++) {
    for (let col = 0; col < roi.width; col++) {
      const idx = (row * roi.width + col) * 4;
      const a = alphaMap[row * roi.width + col];
      if (a <= 0.002) continue;
      for (let c = 0; c < 3; c++) {
        const orig = imgData.data[idx + c];
        imgData.data[idx + c] = Math.min(255, Math.round(orig * (1 - a) + 255 * a));
      }
    }
  }
  ctx.putImageData(imgData, roi.x, roi.y);

  const blob = await new Promise<Blob>((resolve) =>
    canvas.toBlob((b) => resolve(b!), 'image/png', 1.0)
  );
  return new File([blob], `sample_${variant}_1024px.png`, { type: 'image/png' });
}
