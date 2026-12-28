import React, { useRef, useState } from 'react';
import { Crosshair, Eraser, RotateCcw, Sparkles } from 'lucide-react';
import type { CustomWatermarkRegion } from '../lib/watermarkEngine';

interface WatermarkBoxSelectorProps {
  imageSrc: string;
  naturalWidth: number;
  naturalHeight: number;
  region: CustomWatermarkRegion | null;
  onChange: (region: CustomWatermarkRegion | null) => void;
  defaultKind?: 'star' | 'patch';
  maxHeightClass?: string;
}

export const WatermarkBoxSelector: React.FC<WatermarkBoxSelectorProps> = ({
  imageSrc,
  naturalWidth,
  naturalHeight,
  region,
  onChange,
  defaultKind = 'patch',
  maxHeightClass = 'max-h-[460px]',
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const [kind, setKind] = useState<'star' | 'patch'>(region?.kind ?? defaultKind);
  const [dragStart, setDragStart] = useState<{ x: number; y: number } | null>(null);
  const [dragCurr, setDragCurr] = useState<{ x: number; y: number } | null>(null);

  const clientToNatural = (clientX: number, clientY: number) => {
    const img = imgRef.current;
    if (!img || naturalWidth <= 0 || naturalHeight <= 0) return null;
    const rect = img.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const nx = ((clientX - rect.left) / rect.width) * naturalWidth;
    const ny = ((clientY - rect.top) / rect.height) * naturalHeight;
    return {
      x: Math.max(0, Math.min(naturalWidth, nx)),
      y: Math.max(0, Math.min(naturalHeight, ny)),
    };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    const pt = clientToNatural(e.clientX, e.clientY);
    if (!pt) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    setDragStart(pt);
    setDragCurr(pt);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragStart) return;
    const pt = clientToNatural(e.clientX, e.clientY);
    if (!pt) return;
    setDragCurr(pt);
  };

  const finishDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragStart || !dragCurr) return;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // Ignore release errors
    }
    const dx = Math.abs(dragCurr.x - dragStart.x);
    const dy = Math.abs(dragCurr.y - dragStart.y);

    if (dx < 8 && dy < 8) {
      // Click-to-mark convenience: place a sensible centered box around the click point
      const boxSize = Math.max(36, Math.round(Math.min(naturalWidth, naturalHeight) * 0.075));
      const x = Math.max(0, Math.min(naturalWidth - boxSize, Math.round(dragStart.x - boxSize * 0.5)));
      const y = Math.max(0, Math.min(naturalHeight - boxSize, Math.round(dragStart.y - boxSize * 0.5)));
      onChange({ x, y, width: boxSize, height: boxSize, kind });
    } else {
      const x = Math.max(0, Math.round(Math.min(dragStart.x, dragCurr.x)));
      const y = Math.max(0, Math.round(Math.min(dragStart.y, dragCurr.y)));
      const w = Math.max(12, Math.min(naturalWidth - x, Math.round(dx)));
      const h = Math.max(12, Math.min(naturalHeight - y, Math.round(dy)));
      onChange({ x, y, width: w, height: h, kind });
    }
    setDragStart(null);
    setDragCurr(null);
  };

  const activeBox =
    dragStart && dragCurr
      ? {
          x: Math.min(dragStart.x, dragCurr.x),
          y: Math.min(dragStart.y, dragCurr.y),
          width: Math.abs(dragCurr.x - dragStart.x),
          height: Math.abs(dragCurr.y - dragStart.y),
        }
      : region;

  const pctStyle =
    activeBox && naturalWidth > 0 && naturalHeight > 0
      ? {
          left: `${(activeBox.x / naturalWidth) * 100}%`,
          top: `${(activeBox.y / naturalHeight) * 100}%`,
          width: `${(activeBox.width / naturalWidth) * 100}%`,
          height: `${(activeBox.height / naturalHeight) * 100}%`,
        }
      : null;

  const switchKind = (next: 'star' | 'patch') => {
    setKind(next);
    if (region) {
      onChange({ ...region, kind: next });
    }
  };

  return (
    <div className="space-y-3">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-xl bg-slate-900 text-white text-xs">
        <div className="flex items-center gap-2">
          <Crosshair className="w-3.5 h-3.5 text-amber-400 shrink-0" />
          <span className="font-semibold">
            Drag a box (or tap) directly over the watermark
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => switchKind('star')}
            className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg font-bold transition-colors cursor-pointer ${
              kind === 'star'
                ? 'bg-blue-600 text-white'
                : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
            }`}
          >
            <Sparkles className="w-3 h-3" />
            <span>Gemini Star</span>
          </button>
          <button
            type="button"
            onClick={() => switchKind('patch')}
            className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg font-bold transition-colors cursor-pointer ${
              kind === 'patch'
                ? 'bg-amber-600 text-white'
                : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
            }`}
          >
            <Eraser className="w-3 h-3" />
            <span>Logo / Text Patch</span>
          </button>
          {region && (
            <button
              type="button"
              onClick={() => onChange(null)}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-slate-800 hover:bg-red-600/90 text-slate-200 font-semibold transition-colors cursor-pointer"
              title="Clear selection"
            >
              <RotateCcw className="w-3 h-3" />
              <span>Clear</span>
            </button>
          )}
        </div>
      </div>

      {/* Interactive Image Frame */}
      <div
        ref={containerRef}
        className="relative rounded-2xl bg-slate-950/90 border-2 border-dashed border-amber-400/70 p-2 flex items-center justify-center min-h-[260px] select-none overflow-hidden"
      >
        <div
          className="relative inline-block touch-none cursor-crosshair leading-none"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={finishDrag}
          onPointerCancel={finishDrag}
        >
          <img
            ref={imgRef}
            src={imageSrc}
            alt="Select watermark area"
            draggable={false}
            className={`block max-w-full ${maxHeightClass} w-auto h-auto rounded-lg`}
          />

          {pctStyle && activeBox && activeBox.width >= 4 && activeBox.height >= 4 && (
            <div
              className="absolute border-2 border-amber-400 bg-amber-400/20 shadow-[0_0_0_1px_rgba(0,0,0,0.65)] pointer-events-none rounded-sm"
              style={pctStyle}
            >
              <span className="absolute -top-6 left-0 whitespace-nowrap px-1.5 py-0.5 rounded bg-amber-500 text-slate-950 text-[10px] font-mono font-bold shadow">
                {kind === 'star' ? 'STAR' : 'PATCH'} · {Math.round(activeBox.width)}×{Math.round(activeBox.height)}px
              </span>
            </div>
          )}
        </div>
      </div>

      {region && (
        <p className="text-[11px] font-mono text-slate-600 text-center">
          Target locked at X:{region.x}px, Y:{region.y}px · Size: {region.width}×{region.height}px ({region.kind === 'star' ? 'Inverse-Alpha Star Unblend' : 'Bilateral Texture Inpaint'})
        </p>
      )}
    </div>
  );
};
