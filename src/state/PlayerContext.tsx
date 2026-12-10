import { createContext, useContext, useState, useCallback, useMemo, type ReactNode } from 'react';
import { itemKey, type MediaItem } from '../data/types';

interface PlayerState {
  /** What is playing now (null = player closed). */
  current: MediaItem | null;
  /** The list `current` was picked from — lets the player step to the next / previous item. */
  queue: MediaItem[];
  play: (item: MediaItem, queue?: MediaItem[]) => void;
  /** Move within the queue, wrapping around. */
  step: (delta: 1 | -1) => void;
  stop: () => void;
}

const PlayerContext = createContext<PlayerState | null>(null);

export function PlayerProvider({ children }: { children: ReactNode }) {
  const [current, setCurrent] = useState<MediaItem | null>(null);
  const [queue, setQueue] = useState<MediaItem[]>([]);

  const play = useCallback((item: MediaItem, list?: MediaItem[]) => {
    setCurrent(item);
    if (list) setQueue(list);
  }, []);

  const step = useCallback(
    (delta: 1 | -1) => {
      setCurrent((cur) => {
        if (!cur || queue.length < 2) return cur;
        const i = queue.findIndex((q) => itemKey(q) === itemKey(cur));
        return queue[(Math.max(i, 0) + delta + queue.length) % queue.length];
      });
    },
    [queue],
  );

  const stop = useCallback(() => setCurrent(null), []);

  const value = useMemo(() => ({ current, queue, play, step, stop }), [current, queue, play, step, stop]);
  return <PlayerContext.Provider value={value}>{children}</PlayerContext.Provider>;
}

export function usePlayer(): PlayerState {
  const ctx = useContext(PlayerContext);
  if (!ctx) throw new Error('usePlayer must be used within PlayerProvider');
  return ctx;
}
