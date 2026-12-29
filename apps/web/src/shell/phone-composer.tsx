import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { ArrowUpIcon, CaretUpIcon, SparkleIcon, SquareIcon } from '@phosphor-icons/react';
import { IconButton } from '../components/ui/button.tsx';
import { interactionIcon, useInteractionReducedMotion } from '../components/ui/ui-interaction-motion.ts';
import { m } from '../paraglide/messages.js';
import { PhoneVoiceBar, PhoneVoiceButton, usePhoneVoice } from './phone-voice.tsx';

/** How much taller than one row the pill is: the pages under it leave the same room (`--spacing-phone-clear`). */
const EXTRA = '--phone-pill-extra';

/**
 * The prompt inside the phone pill (board ChatBoxA, 2026-12-27). Empty: page chip and microphone beside the field.
 * While writing only Send stays, and a text longer than one line takes the full width above it.
 */
export function PhoneComposer({
  value,
  placeholder,
  disabled,
  busy,
  pcOffline,
  pagesLabel,
  onOpenPages,
  onChange,
  onSubmit,
  onStop,
}: {
  value: string;
  placeholder: string;
  disabled: boolean;
  busy: boolean;
  pcOffline: boolean;
  pagesLabel: string;
  onOpenPages: () => void;
  onChange: (next: string) => void;
  onSubmit: () => void;
  onStop: () => void;
}) {
  const reduced = useInteractionReducedMotion();
  const boxRef = useRef<HTMLDivElement>(null);
  const chipRef = useRef<HTMLButtonElement>(null);
  const slideRef = useRef<HTMLDivElement>(null);
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const textLeft = useRef<number | null>(null);
  const focusFieldAfterVoiceRef = useRef(false);
  const [focused, setFocused] = useState(false);

  const voice = usePhoneVoice({
    onTranscript: (text) => {
      const existing = value.trimEnd();
      onChange((existing ? `${existing} ${text}` : text).slice(0, 300));
      focusFieldAfterVoiceRef.current = true;
    },
  });

  const hasText = value.trim().length > 0;
  // The chip comes back when the keyboard closes: a draft left in the field must not lock the owner on this page.
  const showsChip = !(focused && hasText);
  const showsMic = !busy && !hasText;

  useEffect(() => {
    if (voice.active || !focusFieldAfterVoiceRef.current) return;
    focusFieldAfterVoiceRef.current = false;
    fieldRef.current?.focus({ preventScroll: true });
  }, [voice.active]);

  // Sizes are written on the elements: the text wraps at its final width at once, and only the box and the slide move.
  useLayoutEffect(() => {
    const box = boxRef.current;
    const slide = slideRef.current;
    const field = fieldRef.current;
    const chip = chipRef.current;
    if (!box || !slide || !field || !chip) return undefined;
    function fit() {
      if (!box || !slide || !field || !chip) return;
      const row = chip.offsetHeight;
      const beside = showsChip ? chip.offsetWidth : 0;
      slide.style.paddingLeft = `${beside}px`;
      slide.style.paddingRight = `${row}px`;
      field.style.height = 'auto';
      const tall = value !== '' && field.scrollHeight > row;
      if (tall) {
        slide.style.paddingLeft = '0px';
        slide.style.paddingRight = '0px';
      }
      field.style.height = value === '' ? '' : `${field.scrollHeight}px`;
      const height = tall ? field.offsetHeight + row : row;
      box.style.height = `${height}px`;
      document.documentElement.style.setProperty(EXTRA, `${height - row}px`);

      const left = tall ? 0 : beside;
      const from = textLeft.current;
      textLeft.current = left;
      if (from !== null && from !== left && !reduced)
        slide.animate([{ transform: `translateX(${from - left}px)` }, { transform: 'none' }], {
          duration: 280,
          easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
        });
    }
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(box.parentElement ?? box);
    return () => observer.disconnect();
  }, [value, showsChip, reduced]);

  useEffect(() => () => void document.documentElement.style.removeProperty(EXTRA), []);

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    onSubmit();
  }

  return (
    <form
      className="min-w-0 flex-1"
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
    >
      <div ref={boxRef} data-phone-composer className="phone-composer relative h-touch">
        <div inert={voice.active} className={voice.active ? 'invisible' : undefined}>
          <div className="absolute inset-0 overflow-clip">
            <div ref={slideRef}>
              <div className="relative">
                {/* raw-field: one bare field inside the pill, with its own placeholder */}
                <textarea
                  ref={fieldRef}
                  rows={1}
                  value={value}
                  disabled={disabled}
                  maxLength={300}
                  placeholder={placeholder}
                  aria-label={placeholder}
                  onFocus={() => setFocused(true)}
                  onBlur={() => setFocused(false)}
                  onChange={(event) => onChange(event.target.value)}
                  onKeyDown={handleKeyDown}
                  className="phone-composer-field peer block max-h-phone-composer min-h-touch w-full resize-none overflow-y-auto bg-transparent px-sm text-body text-foreground placeholder:whitespace-nowrap placeholder:text-transparent focus:outline-none disabled:opacity-50"
                />
                {/* Drawn here because a textarea wraps its placeholder, and iOS Safari puts no ellipsis on it. */}
                {!value && (
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-x-0 top-0 truncate px-sm text-body text-muted-foreground peer-disabled:opacity-50"
                  >
                    {placeholder}
                  </span>
                )}
              </div>
            </div>
          </div>

          <button
            // raw-button: a tab chip inside the phone pill, shaped like the dock chips
            ref={chipRef}
            type="button"
            inert={!showsChip}
            onClick={onOpenPages}
            aria-label={pagesLabel}
            className="phone-composer-control absolute bottom-0 left-0 flex h-touch cursor-pointer items-center gap-xs rounded-full bg-muted px-sm text-label text-foreground hover:bg-muted/80 focus-visible:outline focus-visible:outline-accent"
          >
            <SparkleIcon aria-hidden="true" className="size-icon" />
            <CaretUpIcon aria-hidden="true" className="size-icon-sm text-muted-foreground" />
          </button>

          <span inert={!showsMic} className="phone-composer-control absolute right-0 bottom-0 flex">
            <PhoneVoiceButton voice={voice} pcOffline={pcOffline} disabled={disabled} />
          </span>
          <span inert={showsMic} className="phone-composer-control absolute right-0 bottom-0 flex">
            {/* The field keeps the focus on a tap: losing it would bring the chip back and move the text under the finger. */}
            <IconButton
              variant="primary"
              type={busy ? 'button' : 'submit'}
              disabled={!busy && (disabled || !hasText)}
              onClick={busy ? onStop : undefined}
              onPointerDown={(event) => event.preventDefault()}
              onMouseDown={(event) => event.preventDefault()}
              label={busy ? m.chat_stop() : m.chat_send()}
              className="disabled:pointer-events-none"
            >
              <span className="relative size-icon" aria-hidden="true">
                <span className="absolute inset-0" style={interactionIcon(!busy, reduced)}>
                  <ArrowUpIcon className="size-icon" />
                </span>
                <span
                  className="absolute inset-0 flex items-center justify-center"
                  style={interactionIcon(busy, reduced)}
                >
                  <SquareIcon weight="fill" className="size-icon-sm" />
                </span>
              </span>
            </IconButton>
          </span>
        </div>
        <PhoneVoiceBar voice={voice} />
      </div>
    </form>
  );
}
