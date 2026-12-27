import type { ComponentProps } from 'react';
import { BUTTON_BASE, BUTTON_SIZES, BUTTON_VARIANTS, ICON_BUTTON_SIZES, type ButtonVariant } from './button-styles.ts';
import { INTERACTION_FOCUS, INTERACTION_PRESS } from './ui-interaction-motion.ts';

export interface ButtonProps extends ComponentProps<'button'> {
  variant?: ButtonVariant;
  size?: 'compact' | 'md' | 'lg';
}

/** A plain pill button. An action that has a pending state is an `ActionButton`. */
export function Button({ variant = 'primary', size = 'md', className = '', type = 'button', ...props }: ButtonProps) {
  return (
    <button
      {...props}
      type={type}
      className={`gap-xs whitespace-nowrap ${BUTTON_BASE} ${BUTTON_SIZES[size]} ${BUTTON_VARIANTS[variant]} ${INTERACTION_PRESS} ${INTERACTION_FOCUS} ${className}`}
    />
  );
}

export interface IconButtonProps extends Omit<ComponentProps<'button'>, 'aria-label'> {
  /** Accessible name: the button shows only an icon. */
  label: string;
  variant?: ButtonVariant;
  size?: keyof typeof ICON_BUTTON_SIZES;
}

/** A round button that holds only an icon; the caller passes the icon with its size. */
export function IconButton({
  label,
  variant = 'ghost',
  size = 'md',
  className = '',
  type = 'button',
  ...props
}: IconButtonProps) {
  return (
    <button
      {...props}
      type={type}
      aria-label={label}
      className={`shrink-0 ${BUTTON_BASE} ${ICON_BUTTON_SIZES[size]} ${BUTTON_VARIANTS[variant]} ${INTERACTION_PRESS} ${INTERACTION_FOCUS} ${className}`}
    />
  );
}
