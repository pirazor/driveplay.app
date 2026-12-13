import { Star } from 'lucide-react';
import type { Channel } from '../data/types';
import { Pressable } from './Pressable';
import { ChannelLogo } from './ChannelLogo';

interface Props {
  channel: Channel;
  favorite: boolean;
  onSelect: (channel: Channel) => void;
  onToggleFavorite: (channel: Channel) => void;
}

/**
 * Compact channel tile: logo plate + one-line name. Sized in rem so a row of
 * five or six fits Tesla's half-height window, with the whole tile as the tap
 * target and a separate, finger-sized favourite toggle in the corner.
 */
export function ChannelCard({ channel, favorite, onSelect, onToggleFavorite }: Props) {
  const down = channel.status === 'down';
  return (
    <div className="relative">
      <Pressable
        onPress={() => onSelect(channel)}
        aria-label={`Watch ${channel.name}`}
        className={`group block w-full rounded-2xl bg-ink-800 p-2 text-left ring-1 ring-white/[0.06] transition-colors active:bg-ink-600 ${
          down ? 'opacity-45' : ''
        }`}
      >
        <div className="relative aspect-[16/9] w-full overflow-hidden rounded-xl bg-white/[0.06]">
          <ChannelLogo channel={channel} className="absolute inset-0 h-full w-full p-2.5 text-xl" />
        </div>
        <div className="flex items-center gap-1.5 px-1 pb-0.5 pt-2">
          <span className="min-w-0 flex-1 truncate text-[0.95rem] font-bold leading-tight">{channel.name}</span>
          {down && (
            <span className="shrink-0 rounded bg-white/10 px-1.5 py-0.5 text-[0.62rem] font-bold uppercase tracking-wide text-white/60">
              Offline
            </span>
          )}
          {channel.live && !down && (
            <span className="shrink-0 rounded bg-red-600 px-1.5 py-0.5 text-[0.62rem] font-extrabold uppercase tracking-wide">
              Live
            </span>
          )}
        </div>
      </Pressable>
      <Pressable
        onPress={() => onToggleFavorite(channel)}
        aria-label={favorite ? `Remove ${channel.name} from favourites` : `Add ${channel.name} to favourites`}
        aria-pressed={favorite}
        className="absolute right-1 top-1 grid h-10 w-10 place-items-center rounded-full active:bg-white/15"
      >
        <Star
          className={`h-[1.15rem] w-[1.15rem] ${favorite ? 'text-beam' : 'text-white/30'}`}
          fill={favorite ? 'currentColor' : 'none'}
          strokeWidth={2}
        />
      </Pressable>
    </div>
  );
}
