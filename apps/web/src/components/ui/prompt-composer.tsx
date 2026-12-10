// Hairline UI components, MIT License. Copyright (c) 2026 Hairline UI.
// https://hairlineui.com/license#components
'use client';

import * as React from 'react';
import { ArrowUpIcon, PaperclipIcon, SquareIcon } from '@phosphor-icons/react';
import { NumberRoll } from './number-roll.tsx';
import { INTERACTION_FOCUS, interactionIcon, useInteractionReducedMotion } from './ui-interaction-motion.ts';

export type ComposerStatus = 'ready' | 'submitted' | 'streaming' | 'error';

export interface PromptComposerLabels {
  attach?: string;
  send?: string;
  stop?: string;
  sending?: string;
  drop?: string;
}

export interface PromptComposerProps extends Omit<
  React.FormHTMLAttributes<HTMLFormElement>,
  'onSubmit' | 'defaultValue'
> {
  value?: string;
  defaultValue?: string;
  onValueChange?: (value: string) => void;
  onSubmit: (value: string) => void;
  onStop?: () => void;
  status?: ComposerStatus;
  placeholder?: string;
  disabled?: boolean;
  disabledReason?: React.ReactNode;
  onFilesSelected?: (files: File[]) => void;
  accept?: string;
  attachments?: React.ReactNode;
  toolbar?: React.ReactNode;
  maxLength?: number;
  allowEmpty?: boolean;
  autoFocus?: boolean;
  labels?: PromptComposerLabels;
}

const MORPH = 'cubic-bezier(0.16,1,0.3,1)';
const FADE = 14;

function Fold({ show, reduced, children }: { show: boolean; reduced: boolean; children: React.ReactNode }) {
  return (
    <div
      aria-hidden={!show || undefined}
      inert={!show}
      className="grid"
      style={{
        gridTemplateRows: show ? '1fr' : '0fr',
        opacity: show ? 1 : 0,
        transition: reduced
          ? 'none'
          : `grid-template-rows 380ms ${MORPH}, opacity ${show ? '280ms' : '140ms'} ${MORPH}`,
      }}
    >
      <div className="min-h-0 overflow-hidden">{children}</div>
    </div>
  );
}

export function PromptComposer({
  value,
  defaultValue = '',
  onValueChange,
  onSubmit,
  onStop,
  status = 'ready',
  placeholder = '',
  disabled = false,
  disabledReason,
  onFilesSelected,
  accept,
  attachments,
  toolbar,
  maxLength,
  allowEmpty = false,
  autoFocus,
  labels,
  className = '',
  ...props
}: PromptComposerProps) {
  const reduced = useInteractionReducedMotion();
  const [own, setOwn] = React.useState(defaultValue);
  const [dragging, setDragging] = React.useState(false);
  const text = value ?? own;
  const textareaRef = React.useRef<HTMLTextAreaElement>(null);
  const formRef = React.useRef<HTMLFormElement>(null);
  const fileRef = React.useRef<HTMLInputElement>(null);
  const didAutoFocus = React.useRef(false);
  const thumb = React.useRef<HTMLSpanElement>(null);
  const fadeTimer = React.useRef(0);
  const drag = React.useRef<{ y: number; top: number } | null>(null);
  const [overflows, setOverflows] = React.useState(false);
  const busy = status === 'submitted' || status === 'streaming';
  const canSend =
    !disabled &&
    !busy &&
    (allowEmpty || text.trim().length > 0) &&
    (maxLength === undefined || text.length <= maxLength);

  const attachLabel = labels?.attach ?? 'Attach';
  const sendLabel = labels?.send ?? 'Send';
  const stopLabel = labels?.stop ?? 'Stop';
  const sendingLabel = labels?.sending ?? 'Sending';
  const dropLabel = labels?.drop ?? 'Drop files';

  function setText(next: string) {
    if (value === undefined) setOwn(next);
    onValueChange?.(next);
  }

  function paint(show: boolean) {
    const el = textareaRef.current;
    const t = thumb.current;
    if (!el) return;
    const max = el.scrollHeight - el.clientHeight;
    const top = max > 1 ? Math.min(FADE, el.scrollTop) : 0;
    const bottom = max > 1 ? Math.min(FADE, max - el.scrollTop) : 0;
    const mask = `linear-gradient(to bottom, transparent 0, #000 ${top}px, #000 calc(100% - ${bottom}px), transparent 100%)`;
    el.style.maskImage = mask;
    el.style.webkitMaskImage = mask;
    if (!t) return;
    if (max <= 1) {
      t.style.opacity = '0';
      return;
    }
    const track = el.clientHeight - 12;
    const size = Math.max(24, (el.clientHeight / el.scrollHeight) * track);
    t.style.height = `${size}px`;
    t.style.transform = `translateY(${6 + (el.scrollTop / max) * (track - size)}px)`;
    if (show) {
      t.style.opacity = '1';
      window.clearTimeout(fadeTimer.current);
      fadeTimer.current = window.setTimeout(() => {
        if (!drag.current && thumb.current) thumb.current.style.opacity = '0';
      }, 900);
    }
  }

  React.useEffect(() => () => window.clearTimeout(fadeTimer.current), []);

  React.useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const nextH = Math.min(el.scrollHeight, 200);
    el.style.height = `${nextH}px`;
    setOverflows(el.scrollHeight > nextH + 1);
    paint(false);
  }, [text]);

  function submit() {
    if (!canSend) return;
    onSubmit(text);
    if (value === undefined) setOwn('');
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  }

  function takeFiles(list: FileList | null) {
    if (!list || list.length === 0 || !onFilesSelected) return false;
    onFilesSelected(Array.from(list));
    return true;
  }

  const action = busy ? (status === 'streaming' && onStop ? 'stop' : 'wait') : 'send';

  React.useEffect(() => {
    if (didAutoFocus.current || !autoFocus || disabled) return;
    didAutoFocus.current = true;
    textareaRef.current?.focus();
  }, [autoFocus, disabled]);

  React.useEffect(() => {
    const form = formRef.current;
    if (!form || !onFilesSelected) return undefined;
    const onDragOver = (e: DragEvent) => {
      if (!e.dataTransfer?.types.includes('Files')) return;
      e.preventDefault();
      setDragging(true);
    };
    const onDragLeave = (e: DragEvent) => {
      if (!form.contains(e.relatedTarget as Node | null)) setDragging(false);
    };
    const onDrop = (e: DragEvent) => {
      e.preventDefault();
      setDragging(false);
      if (e.dataTransfer?.files.length) onFilesSelected(Array.from(e.dataTransfer.files));
    };
    form.addEventListener('dragover', onDragOver);
    form.addEventListener('dragleave', onDragLeave);
    form.addEventListener('drop', onDrop);
    return () => {
      form.removeEventListener('dragover', onDragOver);
      form.removeEventListener('dragleave', onDragLeave);
      form.removeEventListener('drop', onDrop);
    };
  }, [onFilesSelected]);

  return (
    <form
      ref={formRef}
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
      className={`relative rounded-lg border bg-card transition-colors focus-within:border-foreground/25 ${
        dragging ? 'border-dashed border-foreground/40' : 'border-border'
      } ${className}`}
      {...props}
    >
      <Fold show={Boolean(disabled && disabledReason)} reduced={reduced}>
        <div className="border-b border-border px-sm py-xs text-caption text-muted-foreground sm:px-md">
          {disabledReason}
        </div>
      </Fold>

      <Fold show={Boolean(attachments)} reduced={reduced}>
        <div className="flex flex-wrap gap-xs px-sm pt-sm">{attachments}</div>
      </Fold>

      <div className="relative">
        <textarea
          ref={textareaRef}
          rows={1}
          value={text}
          disabled={disabled}
          placeholder={placeholder}
          aria-label={placeholder || sendLabel}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKeyDown}
          onPaste={(e) => {
            if (takeFiles(e.clipboardData.files) && !e.clipboardData.getData('text')) e.preventDefault();
          }}
          onScroll={() => paint(true)}
          className={`leading-6 block max-h-[12.5rem] w-full resize-none [scrollbar-width:none] bg-transparent px-sm pt-sm pb-2xs text-body text-foreground outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-60 sm:px-md sm:text-label [&::-webkit-scrollbar]:hidden ${
            overflows ? 'pr-lg' : ''
          }`}
        />
        {overflows && (
          <span
            aria-hidden="true"
            className="absolute top-0 right-0 h-full w-md touch-none"
            onPointerDown={(e) => {
              const el = textareaRef.current;
              if (!el) return;
              e.preventDefault();
              e.currentTarget.setPointerCapture(e.pointerId);
              drag.current = { y: e.clientY, top: el.scrollTop };
              paint(true);
            }}
            onPointerMove={(e) => {
              const el = textareaRef.current;
              const d = drag.current;
              if (!el || !d) return;
              const size = parseFloat(thumb.current?.style.height ?? '24');
              const track = el.clientHeight - 12 - size;
              el.scrollTop = d.top + ((e.clientY - d.y) / Math.max(1, track)) * (el.scrollHeight - el.clientHeight);
            }}
            onPointerUp={() => {
              drag.current = null;
              paint(true);
            }}
            onPointerCancel={() => {
              drag.current = null;
            }}
          >
            <span
              ref={thumb}
              className="absolute top-0 right-[0.375rem] w-[3px] rounded-full bg-foreground/25 transition-[opacity,width] duration-300 hover:w-[5px] hover:bg-foreground/35"
              style={{ opacity: 0 }}
            />
          </span>
        )}
      </div>

      <div className="flex items-center gap-xs px-xs pt-2xs pb-xs">
        {onFilesSelected && (
          <>
            <button
              type="button"
              aria-label={attachLabel}
              disabled={disabled}
              onClick={() => fileRef.current?.click()}
              className={`flex size-xl shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:cursor-default disabled:opacity-40 ${INTERACTION_FOCUS}`}
            >
              <PaperclipIcon className="size-icon-sm" />
            </button>
            <input
              ref={fileRef}
              type="file"
              multiple
              accept={accept}
              className="hidden"
              onChange={(e) => {
                takeFiles(e.target.files);
                e.target.value = '';
              }}
            />
          </>
        )}
        {toolbar && (
          <div className="flex min-w-0 [scrollbar-width:none] items-center overflow-x-auto [&::-webkit-scrollbar]:hidden">
            {toolbar}
          </div>
        )}

        <div className="ml-auto flex shrink-0 items-center gap-xs">
          {maxLength !== undefined && (
            <span
              aria-hidden={text.length <= maxLength * 0.8 || undefined}
              className="grid"
              style={{
                gridTemplateColumns: text.length > maxLength * 0.8 ? '1fr' : '0fr',
                opacity: text.length > maxLength * 0.8 ? 1 : 0,
                transition: reduced ? 'none' : `grid-template-columns 380ms ${MORPH}, opacity 260ms ${MORPH}`,
              }}
            >
              <span
                className={`flex min-w-0 items-baseline overflow-hidden text-caption whitespace-nowrap tabular-nums transition-colors duration-300 ${
                  text.length > maxLength ? 'text-danger' : 'text-muted-foreground'
                }`}
              >
                <NumberRoll value={text.length} duration={300} />/{maxLength}
              </span>
            </span>
          )}
          <button
            type={action === 'send' ? 'submit' : 'button'}
            aria-label={action === 'stop' ? stopLabel : action === 'wait' ? sendingLabel : sendLabel}
            disabled={action === 'send' ? !canSend : action === 'wait'}
            onClick={action === 'stop' ? onStop : undefined}
            className={`relative flex size-[2.25rem] shrink-0 cursor-pointer items-center justify-center rounded-full bg-primary text-primary-foreground transition-[opacity,transform] duration-200 active:scale-95 disabled:cursor-default disabled:opacity-35 ${INTERACTION_FOCUS}`}
          >
            <span
              aria-hidden="true"
              className="absolute inset-0 flex items-center justify-center"
              style={interactionIcon(action === 'send', reduced)}
            >
              <ArrowUpIcon className="size-icon-sm" weight="bold" />
            </span>
            <span
              aria-hidden="true"
              className="absolute inset-0 flex items-center justify-center"
              style={interactionIcon(action === 'stop', reduced)}
            >
              <SquareIcon weight="fill" className="size-[0.75rem]" />
            </span>
            <span
              aria-hidden="true"
              className="absolute inset-0 flex items-center justify-center"
              style={interactionIcon(action === 'wait', reduced)}
            >
              <span
                className={`size-[0.875rem] rounded-full border-[1.5px] border-current/35 border-t-current motion-reduce:animate-none ${
                  action === 'wait' ? 'animate-spin' : ''
                }`}
              />
            </span>
          </button>
        </div>
      </div>

      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 flex items-center justify-center rounded-lg bg-card/90 text-label font-medium text-foreground"
        style={{ opacity: dragging ? 1 : 0, transition: reduced ? 'none' : `opacity 200ms ${MORPH}` }}
      >
        {dropLabel}
      </div>
    </form>
  );
}
