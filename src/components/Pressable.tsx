import { useRef, type ButtonHTMLAttributes, type ReactNode, type TouchEvent } from 'react';

interface Props extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'onClick'> {
  onPress: () => void;
  children: ReactNode;
}

const MOVE_TOLERANCE = 12; // px a finger may drift and still count as a tap
const GHOST_WINDOW = 700; // ms to ignore the click the browser synthesises after a touch

/**
 * Touch-first button. In-car browsers deliver the synthesised `click` late (or
 * drop it when the finger drifts a little), which makes plain `onClick`
 * buttons feel dead. This fires on `touchend` the moment the finger lifts,
 * tolerates small drift, ignores scroll gestures, and swallows the follow-up
 * ghost click. Mouse and keyboard still go through `click`.
 */
export function Pressable({ onPress, children, disabled, ...rest }: Props) {
  const touch = useRef<{ x: number; y: number; moved: boolean } | null>(null);
  const lastTouchFire = useRef(0);

  const onTouchStart = (e: TouchEvent) => {
    const t = e.touches[0];
    touch.current = { x: t.clientX, y: t.clientY, moved: false };
  };
  const onTouchMove = (e: TouchEvent) => {
    const s = touch.current;
    const t = e.touches[0];
    if (!s || !t) return;
    if (Math.abs(t.clientX - s.x) > MOVE_TOLERANCE || Math.abs(t.clientY - s.y) > MOVE_TOLERANCE) {
      s.moved = true;
    }
  };
  const onTouchEnd = (e: TouchEvent) => {
    const s = touch.current;
    touch.current = null;
    if (!s || s.moved || disabled) return;
    if (e.cancelable) e.preventDefault(); // suppress the synthesised click
    lastTouchFire.current = Date.now();
    onPress();
  };
  const onClick = () => {
    if (disabled || Date.now() - lastTouchFire.current < GHOST_WINDOW) return;
    onPress();
  };

  return (
    <button
      type="button"
      disabled={disabled}
      onTouchStart={onTouchStart}
      onTouchMove={onTouchMove}
      onTouchEnd={onTouchEnd}
      onTouchCancel={() => (touch.current = null)}
      onClick={onClick}
      {...rest}
    >
      {children}
    </button>
  );
}
