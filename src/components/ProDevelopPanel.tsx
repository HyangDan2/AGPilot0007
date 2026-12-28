import React, { useId, useMemo, useRef, useState } from 'react';
import {
  Aperture,
  ChevronDown,
  ChevronRight,
  Palette,
  Sparkles,
  Waves,
} from 'lucide-react';
import {
  ColorWheelSettings,
  DEFAULT_PRO_DEVELOP,
  DenoiseSettings,
  PostCropVignetteSettings,
  PresenceSettings,
} from '../types/proDevelop';
import {
  ColorWheelZone,
  ProDevelopSection,
  useProDevelopStore,
} from '../stores/proDevelopStore';
import { ResetValueButton } from './ResetValueButton';

interface SliderRowProps {
  label: string;
  value: number;
  defaultValue: number;
  min: number;
  max: number;
  step?: number;
  testId: string;
  onChange: (value: number) => void;
}

const SliderRow: React.FC<SliderRowProps> = ({
  label,
  value,
  defaultValue,
  min,
  max,
  step = 1,
  testId,
  onChange,
}) => {
  const formatted = value > 0 && defaultValue === 0 ? `+${value}` : `${value}`;
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between text-xs">
        <span className="text-[color:var(--ui-text-slate300)] font-medium">
          {label}
        </span>
        <ResetValueButton
          type="button"
          onClick={() => onChange(defaultValue)}
          aria-label={`Reset ${label} to default`}
          className="p-0 rounded-sm font-mono text-[11px] text-[color:var(--ui-text-slate400)] hover:bg-amber-500/10 hover:text-[color:var(--ui-text-amber-300)] focus-visible:outline-2 focus-visible:outline-amber-400 cursor-pointer touch-manipulation transition-colors"
        >
          {formatted}
        </ResetValueButton>
      </div>
      <input
        type="range"
        aria-label={label}
        data-testid={testId}
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(parseFloat(e.target.value))}
        className="w-full accent-amber-500 cursor-pointer"
      />
    </div>
  );
};

interface SectionHeaderProps {
  title: string;
  icon: React.ReactNode;
  collapsed: boolean;
  onToggle: () => void;
  onReset: () => void;
  sectionId: ProDevelopSection;
}

const SectionHeader: React.FC<SectionHeaderProps> = ({
  title,
  icon,
  collapsed,
  onToggle,
  onReset,
  sectionId,
}) => (
  <div className="flex items-center gap-1.5 pb-1 border-b border-[color:var(--ui-border-1b212c)]">
    <button
      type="button"
      aria-expanded={!collapsed}
      data-testid={`pro-develop-toggle-${sectionId}`}
      onClick={onToggle}
      className="flex flex-1 min-w-0 items-center space-x-1.5 text-xs font-semibold text-[color:var(--ui-text-amber-400)]/90 uppercase tracking-wider cursor-pointer hover:text-[color:var(--ui-text-amber-300)] transition-colors"
    >
      {icon}
      <span className="flex-1 truncate text-left">{title}</span>
      {collapsed ? (
        <ChevronRight className="w-3.5 h-3.5 shrink-0" />
      ) : (
        <ChevronDown className="w-3.5 h-3.5 shrink-0" />
      )}
    </button>
    <button
      type="button"
      data-testid={`pro-develop-reset-${sectionId}`}
      onClick={onReset}
      aria-label={`Reset ${title}`}
      className="whitespace-nowrap text-[10px] text-[color:var(--ui-text-slate400)] hover:text-[color:var(--ui-text-amber-300)] font-mono transition-colors cursor-pointer px-1"
    >
      Reset
    </button>
  </div>
);

const WHEEL_SEGMENTS = 36;
const WHEEL_CENTER = 50;
const WHEEL_RADIUS = 44;

interface WheelSlice {
  d: string;
  fill: string;
}

function buildWheelSlices(): WheelSlice[] {
  const slices: WheelSlice[] = [];
  const stepDeg = 360 / WHEEL_SEGMENTS;
  for (let i = 0; i < WHEEL_SEGMENTS; i++) {
    const startDeg = i * stepDeg;
    const endDeg = (i + 1) * stepDeg + 0.6; // slight overlap avoids anti-alias seams
    const startRad = (startDeg * Math.PI) / 180;
    const endRad = (endDeg * Math.PI) / 180;
    const x1 = WHEEL_CENTER + Math.cos(startRad) * WHEEL_RADIUS;
    const y1 = WHEEL_CENTER + Math.sin(startRad) * WHEEL_RADIUS;
    const x2 = WHEEL_CENTER + Math.cos(endRad) * WHEEL_RADIUS;
    const y2 = WHEEL_CENTER + Math.sin(endRad) * WHEEL_RADIUS;
    const midHue = (startDeg + stepDeg * 0.5) % 360;
    slices.push({
      d: `M ${WHEEL_CENTER} ${WHEEL_CENTER} L ${x1.toFixed(2)} ${y1.toFixed(2)} A ${WHEEL_RADIUS} ${WHEEL_RADIUS} 0 0 1 ${x2.toFixed(2)} ${y2.toFixed(2)} Z`,
      fill: `hsl(${midHue.toFixed(1)}, 82%, 52%)`,
    });
  }
  return slices;
}

interface ColorWheelControlProps {
  zone: ColorWheelZone;
  label: string;
  wheel: ColorWheelSettings;
  onChange: (patch: Partial<ColorWheelSettings>) => void;
}

const ColorWheelControl: React.FC<ColorWheelControlProps> = ({
  zone,
  label,
  wheel,
  onChange,
}) => {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const draggingRef = useRef(false);
  const gradId = useId();
  const slices = useMemo(() => buildWheelSlices(), []);

  const updateFromPointer = (clientX: number, clientY: number) => {
    const svg = svgRef.current;
    if (!svg) return;
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const maxR = (Math.min(rect.width, rect.height) / 2) * (WHEEL_RADIUS / 50);
    const dx = clientX - cx;
    const dy = clientY - cy;

    const rawAngle = (Math.atan2(dy, dx) * 180) / Math.PI;
    const hue = Math.round((rawAngle + 360) % 360);
    const dist = Math.hypot(dx, dy);
    const saturation = Math.round(Math.min(1, maxR > 0 ? dist / maxR : 0) * 100);

    onChange({ hue, saturation });
  };

  const handlePointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    e.preventDefault();
    draggingRef.current = true;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    updateFromPointer(e.clientX, e.clientY);
  };

  const handlePointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    if (!draggingRef.current) return;
    updateFromPointer(e.clientX, e.clientY);
  };

  const handlePointerUp = (e: React.PointerEvent<SVGSVGElement>) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    e.currentTarget.releasePointerCapture?.(e.pointerId);
  };

  const rad = (wheel.hue * Math.PI) / 180;
  const normSat = wheel.saturation / 100;
  const indicatorX = WHEEL_CENTER + Math.cos(rad) * normSat * WHEEL_RADIUS;
  const indicatorY = WHEEL_CENTER + Math.sin(rad) * normSat * WHEEL_RADIUS;
  const indicatorFill =
    wheel.saturation > 0
      ? `hsl(${wheel.hue}, ${Math.min(100, 35 + wheel.saturation * 0.65)}%, 58%)`
      : '#e2e8f0';

  const lumFormatted =
    wheel.luminance > 0 ? `+${wheel.luminance}` : `${wheel.luminance}`;

  return (
    <div
      className="flex flex-col items-center space-y-1.5"
      data-testid={`pro-develop-wheel-group-${zone}`}
    >
      <div className="flex w-full items-center justify-between text-[10px]">
        <span className="font-medium text-[color:var(--ui-text-slate300)] truncate">
          {label}
        </span>
        <ResetValueButton
          type="button"
          onClick={() => onChange({ hue: 0, saturation: 0 })}
          aria-label={`Reset ${label} color wheel`}
          className="p-0 rounded-sm font-mono text-[10px] text-[color:var(--ui-text-slate400)] hover:bg-amber-500/10 hover:text-[color:var(--ui-text-amber-300)] focus-visible:outline-2 focus-visible:outline-amber-400 cursor-pointer touch-manipulation transition-colors"
        >
          {wheel.saturation}%
        </ResetValueButton>
      </div>

      <svg
        ref={svgRef}
        viewBox="0 0 100 100"
        role="slider"
        tabIndex={0}
        aria-label={`${label} color wheel (Hue ${wheel.hue}°, Saturation ${wheel.saturation}%)`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={wheel.saturation}
        data-testid={`pro-develop-wheel-${zone}`}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onKeyDown={(e) => {
          if (e.key === 'ArrowRight') {
            e.preventDefault();
            onChange({ hue: (wheel.hue + 5) % 360 });
          } else if (e.key === 'ArrowLeft') {
            e.preventDefault();
            onChange({ hue: (wheel.hue + 355) % 360 });
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            onChange({ saturation: Math.min(100, wheel.saturation + 5) });
          } else if (e.key === 'ArrowDown') {
            e.preventDefault();
            onChange({ saturation: Math.max(0, wheel.saturation - 5) });
          } else if (e.key === 'Backspace' || e.key === 'Delete') {
            e.preventDefault();
            onChange({ hue: 0, saturation: 0 });
          }
        }}
        className="w-[78px] h-[78px] cursor-crosshair touch-none select-none focus-visible:outline-2 focus-visible:outline-amber-400 rounded-full"
      >
        <defs>
          <radialGradient id={gradId} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="#808080" stopOpacity="0.96" />
            <stop offset="55%" stopColor="#808080" stopOpacity="0.35" />
            <stop offset="100%" stopColor="#808080" stopOpacity="0" />
          </radialGradient>
        </defs>

        <g>
          {slices.map((s, idx) => (
            <path key={idx} d={s.d} fill={s.fill} />
          ))}
        </g>

        <circle
          cx={WHEEL_CENTER}
          cy={WHEEL_CENTER}
          r={WHEEL_RADIUS}
          fill={`url(#${gradId})`}
        />

        {/* Subtle center crosshair */}
        <line
          x1={WHEEL_CENTER - 5}
          y1={WHEEL_CENTER}
          x2={WHEEL_CENTER + 5}
          y2={WHEEL_CENTER}
          stroke="rgba(255,255,255,0.45)"
          strokeWidth="0.9"
        />
        <line
          x1={WHEEL_CENTER}
          y1={WHEEL_CENTER - 5}
          x2={WHEEL_CENTER}
          y2={WHEEL_CENTER + 5}
          stroke="rgba(255,255,255,0.45)"
          strokeWidth="0.9"
        />

        {/* Vector line from center to handle */}
        {wheel.saturation > 0 && (
          <line
            x1={WHEEL_CENTER}
            y1={WHEEL_CENTER}
            x2={indicatorX}
            y2={indicatorY}
            stroke="rgba(255,255,255,0.8)"
            strokeWidth="1.2"
          />
        )}

        {/* Outer ring */}
        <circle
          cx={WHEEL_CENTER}
          cy={WHEEL_CENTER}
          r={WHEEL_RADIUS}
          fill="none"
          stroke="rgba(255,255,255,0.22)"
          strokeWidth="1.4"
        />

        {/* Handle dot */}
        <circle
          cx={indicatorX}
          cy={indicatorY}
          r="5.2"
          fill={indicatorFill}
          stroke="#ffffff"
          strokeWidth="1.8"
        />
      </svg>

      {/* Per-wheel Luminance slider */}
      <div className="w-full space-y-0.5">
        <div className="flex items-center justify-between text-[10px]">
          <span className="text-[color:var(--ui-text-slate400)]">Lum</span>
          <ResetValueButton
            type="button"
            onClick={() => onChange({ luminance: 0 })}
            aria-label={`Reset ${label} luminance to default`}
            className="p-0 rounded-sm font-mono text-[10px] text-[color:var(--ui-text-slate400)] hover:bg-amber-500/10 hover:text-[color:var(--ui-text-amber-300)] focus-visible:outline-2 focus-visible:outline-amber-400 cursor-pointer touch-manipulation transition-colors"
          >
            {lumFormatted}
          </ResetValueButton>
        </div>
        <input
          type="range"
          aria-label={`${label} Luminance`}
          data-testid={`slider-grading-${zone}-luminance`}
          min={-100}
          max={100}
          step={1}
          value={wheel.luminance}
          onChange={(e) => onChange({ luminance: parseFloat(e.target.value) })}
          className="w-full accent-amber-500 cursor-pointer"
        />
      </div>
    </div>
  );
};

const PRESENCE_SLIDERS: Array<{
  key: keyof PresenceSettings;
  label: string;
}> = [
  { key: 'vibrance', label: 'Vibrance' },
  { key: 'texture', label: 'Texture' },
  { key: 'clarity', label: 'Clarity' },
  { key: 'dehaze', label: 'Dehaze' },
];

const DENOISE_SLIDERS: Array<{
  key: keyof DenoiseSettings;
  label: string;
}> = [
  { key: 'luminance', label: 'Luminance' },
  { key: 'color', label: 'Color' },
  { key: 'defringe', label: 'Defringe' },
];

const VIGNETTE_SLIDERS: Array<{
  key: keyof PostCropVignetteSettings;
  label: string;
  min: number;
  max: number;
}> = [
  { key: 'amount', label: 'Amount', min: -100, max: 100 },
  { key: 'midpoint', label: 'Midpoint', min: 0, max: 100 },
  { key: 'roundness', label: 'Roundness', min: -100, max: 100 },
  { key: 'feather', label: 'Feather', min: 0, max: 100 },
];

const COLOR_WHEELS: Array<{ zone: ColorWheelZone; label: string }> = [
  { zone: 'shadows', label: 'Shadows' },
  { zone: 'midtones', label: 'Midtones' },
  { zone: 'highlights', label: 'Highlights' },
];

export const ProDevelopPanel: React.FC = () => {
  const {
    settings,
    setPresence,
    setColorWheel,
    setGradingMix,
    setDenoise,
    setPostCropVignette,
    resetSection,
  } = useProDevelopStore();

  const [collapsed, setCollapsed] = useState<Record<ProDevelopSection, boolean>>({
    presence: false,
    colorGrading: false,
    denoise: true,
    postCropVignette: true,
  });

  const toggleSection = (section: ProDevelopSection) =>
    setCollapsed((prev) => ({ ...prev, [section]: !prev[section] }));

  return (
    <div
      data-testid="pro-develop-panel"
      className="space-y-5 text-[color:var(--ui-text-slate200)] select-none"
    >
      {/* 1. Presence */}
      <section className="space-y-3" data-testid="pro-develop-section-presence">
        <SectionHeader
          title="Presence"
          icon={<Sparkles className="w-3.5 h-3.5 shrink-0" />}
          collapsed={collapsed.presence}
          onToggle={() => toggleSection('presence')}
          onReset={() => resetSection('presence')}
          sectionId="presence"
        />
        {!collapsed.presence && (
          <div className="space-y-3">
            {PRESENCE_SLIDERS.map(({ key, label }) => (
              <SliderRow
                key={key}
                label={label}
                value={settings.presence[key]}
                defaultValue={DEFAULT_PRO_DEVELOP.presence[key]}
                min={-100}
                max={100}
                testId={`slider-presence-${key}`}
                onChange={(v) => setPresence(key, v)}
              />
            ))}
          </div>
        )}
      </section>

      {/* 2. Color Grading */}
      <section className="space-y-3" data-testid="pro-develop-section-colorGrading">
        <SectionHeader
          title="Color Grading"
          icon={<Palette className="w-3.5 h-3.5 shrink-0" />}
          collapsed={collapsed.colorGrading}
          onToggle={() => toggleSection('colorGrading')}
          onReset={() => resetSection('colorGrading')}
          sectionId="colorGrading"
        />
        {!collapsed.colorGrading && (
          <div className="space-y-3">
            <div className="grid grid-cols-3 gap-2 pt-1">
              {COLOR_WHEELS.map(({ zone, label }) => (
                <ColorWheelControl
                  key={zone}
                  zone={zone}
                  label={label}
                  wheel={settings.colorGrading[zone]}
                  onChange={(patch) => setColorWheel(zone, patch)}
                />
              ))}
            </div>
            <div className="space-y-3 pt-1">
              <SliderRow
                label="Blending"
                value={settings.colorGrading.blending}
                defaultValue={DEFAULT_PRO_DEVELOP.colorGrading.blending}
                min={0}
                max={100}
                testId="slider-grading-blending"
                onChange={(v) => setGradingMix({ blending: v })}
              />
              <SliderRow
                label="Balance"
                value={settings.colorGrading.balance}
                defaultValue={DEFAULT_PRO_DEVELOP.colorGrading.balance}
                min={-100}
                max={100}
                testId="slider-grading-balance"
                onChange={(v) => setGradingMix({ balance: v })}
              />
            </div>
          </div>
        )}
      </section>

      {/* 3. Noise & Defringe */}
      <section className="space-y-3" data-testid="pro-develop-section-denoise">
        <SectionHeader
          title="Noise & Defringe"
          icon={<Waves className="w-3.5 h-3.5 shrink-0" />}
          collapsed={collapsed.denoise}
          onToggle={() => toggleSection('denoise')}
          onReset={() => resetSection('denoise')}
          sectionId="denoise"
        />
        {!collapsed.denoise && (
          <div className="space-y-3">
            {DENOISE_SLIDERS.map(({ key, label }) => (
              <SliderRow
                key={key}
                label={label}
                value={settings.denoise[key]}
                defaultValue={DEFAULT_PRO_DEVELOP.denoise[key]}
                min={0}
                max={100}
                testId={`slider-denoise-${key}`}
                onChange={(v) => setDenoise(key, v)}
              />
            ))}
          </div>
        )}
      </section>

      {/* 4. Post-Crop Vignette */}
      <section
        className="space-y-3"
        data-testid="pro-develop-section-postCropVignette"
      >
        <SectionHeader
          title="Post-Crop Vignette"
          icon={<Aperture className="w-3.5 h-3.5 shrink-0" />}
          collapsed={collapsed.postCropVignette}
          onToggle={() => toggleSection('postCropVignette')}
          onReset={() => resetSection('postCropVignette')}
          sectionId="postCropVignette"
        />
        {!collapsed.postCropVignette && (
          <div className="space-y-3">
            {VIGNETTE_SLIDERS.map(({ key, label, min, max }) => (
              <SliderRow
                key={key}
                label={label}
                value={settings.postCropVignette[key]}
                defaultValue={DEFAULT_PRO_DEVELOP.postCropVignette[key]}
                min={min}
                max={max}
                testId={`slider-vignette-${key}`}
                onChange={(v) => setPostCropVignette(key, v)}
              />
            ))}
          </div>
        )}
      </section>
    </div>
  );
};
