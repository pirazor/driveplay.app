import { NavLink, Outlet } from 'react-router-dom';
import { Tv, Youtube, Settings } from 'lucide-react';

const NAV = [
  { to: '/', label: 'Live TV', icon: Tv, end: true },
  { to: '/youtube', label: 'YouTube', icon: Youtube, end: false },
  { to: '/settings', label: 'Settings', icon: Settings, end: false },
];

/**
 * App frame. A slim icon rail on the left in landscape (the car), a tab bar
 * at the bottom in portrait (phones). The rail is deliberately narrow and has
 * no header row, so in Tesla's half-height window nearly the whole viewport is
 * content. Each screen owns its own scrolling.
 */
export function CarShell() {
  return (
    <div className="flex h-full w-full overflow-hidden bg-ink-950 text-white portrait:flex-col-reverse">
      <nav className="flex w-[4.75rem] shrink-0 flex-col items-stretch gap-1 border-r border-white/[0.06] bg-ink-900 px-1.5 py-2 portrait:h-[4.25rem] portrait:w-full portrait:flex-row portrait:justify-around portrait:border-r-0 portrait:border-t portrait:py-1.5">
        <div className="mb-1 grid h-9 place-items-center portrait:hidden" aria-hidden>
          <svg viewBox="0 0 32 32" className="h-7 w-7">
            <rect x="2" y="6" width="28" height="20" rx="6" fill="#f6b545" />
            <path d="M13 11.5v9l8-4.5z" fill="#07090c" />
          </svg>
        </div>
        {NAV.map(({ to, label, icon: Icon, end }) => (
          <NavLink
            key={to}
            to={to}
            end={end}
            draggable={false}
            className={({ isActive }) =>
              `flex h-[3.9rem] flex-col items-center justify-center gap-1 rounded-2xl text-[0.68rem] font-bold leading-none transition-colors portrait:h-full portrait:flex-1 ${
                isActive ? 'bg-white/[0.11] text-white' : 'text-white/45 active:bg-white/[0.07]'
              }`
            }
          >
            <Icon className="h-[1.45rem] w-[1.45rem]" strokeWidth={2} />
            <span>{label}</span>
          </NavLink>
        ))}
      </nav>
      <main className="flex min-h-0 min-w-0 flex-1 flex-col">
        <Outlet />
      </main>
    </div>
  );
}
