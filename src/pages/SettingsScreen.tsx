import { useEffect, useState, type ReactNode } from 'react';
import { API_BASE, checkHealth } from '../player/proxyClient';
import {
  isTeslaBrowser,
  resolveProfile,
  settingsStore,
  webCodecsAvailable,
  type EngineSetting,
  type ProfileSetting,
  type QualitySetting,
} from '../lib/settings';
import { Pressable } from '../components/Pressable';

const PROFILE_OPTIONS: { value: ProfileSetting; label: string }[] = [
  { value: 'auto', label: 'Auto' },
  { value: 'tesla', label: 'Tesla' },
  { value: 'tesla-lite', label: 'Tesla lite' },
  { value: 'standard', label: 'Desktop' },
];
const QUALITY_OPTIONS: { value: QualitySetting; label: string }[] = [
  { value: 'auto', label: 'Auto' },
  { value: 720, label: '720p' },
  { value: 480, label: '480p' },
  { value: 360, label: '360p' },
];
const ENGINE_OPTIONS: { value: EngineSetting; label: string }[] = [
  { value: 'auto', label: 'Auto' },
  { value: 'canvas', label: 'In-car' },
  { value: 'video', label: 'Standard' },
];

export function SettingsScreen() {
  const settings = settingsStore.use();
  const profile = resolveProfile(settings);
  const [backend, setBackend] = useState<'checking' | 'ok' | 'down'>('checking');

  useEffect(() => {
    let alive = true;
    checkHealth()
      .then((h) => alive && setBackend(h.ok ? 'ok' : 'down'))
      .catch(() => alive && setBackend('down'));
    return () => {
      alive = false;
    };
  }, []);

  const patch = (p: Partial<typeof settings>) => settingsStore.set({ ...settings, ...p });

  return (
    <div className="scroll-area min-h-0 flex-1 px-4 py-3">
      <div className="mx-auto grid max-w-[60rem] grid-cols-[repeat(auto-fit,minmax(19rem,1fr))] gap-3">
        <Card
          title="Display"
          hint={`${profile.name === 'standard' ? 'Full quality' : profile.name === 'tesla' ? 'Tuned for Tesla (2021+)' : 'Tuned for older Tesla screens'} — up to ${profile.maxHeight}p${profile.maxFps ? `, ${profile.maxFps} fps` : ''}.${
            settings.profile === 'auto' ? (isTeslaBrowser ? ' Tesla browser detected.' : '') : ''
          }`}
        >
          <Segmented options={PROFILE_OPTIONS} value={settings.profile} onChange={(profile) => patch({ profile })} />
        </Card>

        <Card title="Max quality" hint="Lower it on a weak mobile signal. Applies to the next thing you play.">
          <Segmented options={QUALITY_OPTIONS} value={settings.quality} onChange={(quality) => patch({ quality })} />
        </Card>

        <Card
          title="Player"
          hint={
            webCodecsAvailable
              ? 'In-car draws video itself and is the one to use in the car. Standard uses the browser’s video element.'
              : 'This browser lacks WebCodecs, so only the standard player is available.'
          }
        >
          <Segmented options={ENGINE_OPTIONS} value={settings.engine} onChange={(engine) => patch({ engine })} />
        </Card>

        <Card title="Media server" hint={API_BASE.replace(/^https?:\/\//, '')}>
          <div className="flex h-12 items-center gap-2.5 px-1 text-base font-bold">
            <span
              className={`h-2.5 w-2.5 rounded-full ${
                backend === 'ok' ? 'bg-emerald-400' : backend === 'down' ? 'bg-red-500' : 'bg-white/30'
              }`}
            />
            {backend === 'ok' ? 'Connected' : backend === 'down' ? 'Not reachable' : 'Checking…'}
          </div>
        </Card>

        <Card title="Fullscreen" hint="Opens DrivePlay through Tesla’s Theater so it fills the whole screen. Works only while parked.">
          <a
            href={`https://www.youtube.com/redirect?q=${encodeURIComponent(window.location.origin + '/')}`}
            className="flex h-12 items-center justify-center rounded-full bg-white/[0.1] px-5 text-sm font-bold active:bg-white/25"
          >
            Open in Theater mode
          </a>
        </Card>

        <Card title="Safety" hint="For passengers. Watching video while driving is dangerous and may be illegal where you are.">
          <p className="px-1 text-sm font-semibold text-white/60">Free, publicly broadcast channels only.</p>
        </Card>
      </div>
    </div>
  );
}

function Card({ title, hint, children }: { title: string; hint: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2 rounded-2xl bg-ink-800 p-3.5 ring-1 ring-white/[0.06]">
      <h2 className="px-1 text-xs font-extrabold uppercase tracking-wider text-white/45">{title}</h2>
      {children}
      <p className="break-words px-1 text-xs font-medium leading-snug text-white/40">{hint}</p>
    </section>
  );
}

function Segmented<T extends string | number>({
  options,
  value,
  onChange,
}: {
  options: { value: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    <div className="flex gap-1 rounded-full bg-black/30 p-1">
      {options.map((o) => (
        <Pressable
          key={String(o.value)}
          onPress={() => onChange(o.value)}
          aria-pressed={o.value === value}
          className={`h-10 min-w-0 flex-1 truncate rounded-full px-2 text-sm font-bold transition-colors ${
            o.value === value ? 'bg-white text-black' : 'text-white/60 active:bg-white/15'
          }`}
        >
          {o.label}
        </Pressable>
      ))}
    </div>
  );
}
