import { useSyncExternalStore } from 'react';

/**
 * Tiny localStorage-backed store usable from React (hook) and from plain
 * modules (get/set), with every failure mode of in-car browsers swallowed:
 * storage disabled, quota exceeded, corrupt JSON.
 */
export function createStore<T>(key: string, fallback: T) {
  let value: T = fallback;
  try {
    const raw = localStorage.getItem(key);
    if (raw !== null) {
      const parsed = JSON.parse(raw);
      value =
        fallback && typeof fallback === 'object' && !Array.isArray(fallback)
          ? { ...fallback, ...parsed }
          : (parsed as T);
    }
  } catch {
    /* keep fallback */
  }

  const listeners = new Set<() => void>();
  const get = () => value;
  const set = (next: T | ((prev: T) => T)) => {
    value = typeof next === 'function' ? (next as (prev: T) => T)(value) : next;
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      /* storage unavailable — keep it in memory */
    }
    listeners.forEach((l) => l());
  };
  const subscribe = (l: () => void) => {
    listeners.add(l);
    return () => listeners.delete(l);
  };
  const use = () => useSyncExternalStore(subscribe, get, get);

  return { get, set, use };
}
