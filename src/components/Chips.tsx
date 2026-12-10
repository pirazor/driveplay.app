import { Pressable } from './Pressable';

interface Props<T extends string> {
  options: readonly { value: T; label: string }[];
  value: T | null;
  onChange: (value: T) => void;
  className?: string;
}

/** A single horizontally scrollable row of filter chips — never wraps, never overlaps. */
export function Chips<T extends string>({ options, value, onChange, className = '' }: Props<T>) {
  return (
    <div className={`no-scrollbar flex gap-2 overflow-x-auto overscroll-x-contain ${className}`}>
      {options.map((o) => (
        <Pressable
          key={o.value}
          onPress={() => onChange(o.value)}
          aria-pressed={o.value === value}
          className={`h-11 shrink-0 whitespace-nowrap rounded-full px-4 text-sm font-bold transition-colors ${
            o.value === value ? 'bg-white text-black' : 'bg-white/[0.08] text-white/70 active:bg-white/20'
          }`}
        >
          {o.label}
        </Pressable>
      ))}
    </div>
  );
}
