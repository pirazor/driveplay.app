import { useState } from 'react';
import type { Channel } from '../data/types';

/** Channel logo with a lettered fallback when the image is missing or fails. */
export function ChannelLogo({ channel, className = '' }: { channel: Channel; className?: string }) {
  const [failed, setFailed] = useState(false);
  if (!channel.logo || failed) {
    const initials = channel.name
      .split(/\s+/)
      .map((w) => w[0])
      .join('')
      .slice(0, 3)
      .toUpperCase();
    return (
      <span className={`grid place-items-center text-[0.8em] font-extrabold tracking-tight text-white/70 ${className}`}>
        {initials}
      </span>
    );
  }
  return (
    <img
      src={channel.logo}
      alt=""
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      draggable={false}
      onError={() => setFailed(true)}
      className={`object-contain ${className}`}
    />
  );
}
