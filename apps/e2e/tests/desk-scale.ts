// Mirrors the fluid desk root in apps/web/src/index.css: 16px at 1440 wide, 24px from 1920 up.
export function deskRem(width: number): number {
  return Math.min(24, Math.max(16, Math.round(16 + (width - 1440) / 60)));
}
