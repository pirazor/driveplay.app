import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { PlayerProvider, usePlayer } from './state/PlayerContext';
import { CarShell } from './components/CarShell';
import { LiveTvScreen } from './pages/LiveTvScreen';
import { YouTubeScreen } from './pages/YouTubeScreen';
import { SettingsScreen } from './pages/SettingsScreen';
import { MediaPlayer } from './player/MediaPlayer';

/**
 * DrivePlay — in-car media app. Live TV + YouTube for passengers, mounted at
 * the domain root.
 *
 * Safety guardrails (passenger confirmation, motion gating) are intentionally
 * deferred — they land after the UI is tested and optimized.
 */
export default function App() {
  return (
    <BrowserRouter>
      <PlayerProvider>
        <Routes>
          <Route element={<CarShell />}>
            <Route index element={<LiveTvScreen />} />
            <Route path="youtube" element={<YouTubeScreen />} />
            <Route path="settings" element={<SettingsScreen />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Route>
        </Routes>
        <PlayerOverlay />
      </PlayerProvider>
    </BrowserRouter>
  );
}

/** Player shown above the shell whenever something is playing. */
function PlayerOverlay() {
  const { current, queue, play, step, stop } = usePlayer();
  // Development hook for scripted playback tests.
  if (import.meta.env.DEV) (window as unknown as Record<string, unknown>).__player = { play, stop };
  if (!current) return null;
  return (
    <div className="fixed inset-0 z-40">
      <MediaPlayer item={current} queue={queue} onSelect={play} onStep={step} onBack={stop} />
    </div>
  );
}
