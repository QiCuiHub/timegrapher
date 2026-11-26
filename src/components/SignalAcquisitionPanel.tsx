import React from 'react';
import { Mic, MicOff, Square, CircleDot, Download, Play, Volume2, Activity, Trash2, Radio, RotateCcw } from 'lucide-react';
import { ActiveSignalBuffer } from '../lib/notebookEngine';
import { PlaybackProgressState } from '../lib/audioPlayback';
import { LIVE_HORIZON_PRESETS_SEC, LiveTelemetrySummary, PipelineMode } from '../lib/frontend/main';

interface SignalAcquisitionPanelProps {
  activeSignal: ActiveSignalBuffer;
  history: ActiveSignalBuffer[];
  isMicConnected: boolean;
  micDeviceLabel: string | null;
  micSampleRate: number | null;
  isRecordingMic: boolean;
  micError: string | null;
  spectrogramMode: 'live' | 'buffer';
  pipelineMode: PipelineMode;
  liveHorizonSec: number;
  liveTelemetry: LiveTelemetrySummary;
  liveSessionBeats: number;
  liveLockState: 'locked' | 'searching';
  playbackState: PlaybackProgressState;
  onToggleMicConnection: () => void;
  onToggleLiveCapture: () => void;
  onResetLiveCapture: () => void;
  onChangeLiveHorizon: (horizonSec: number) => void;
  onToggleMicRecording: () => void;
  onSelectHistoryBuffer: (buffer: ActiveSignalBuffer) => void;
  onDeleteHistoryBuffer: (bufferId: string) => void;
  onClearAllBuffers: () => void;
  onPlayBuffer: (buffer: ActiveSignalBuffer) => void;
  onStopPlayback: () => void;
}

export const SignalAcquisitionPanel: React.FC<SignalAcquisitionPanelProps> = ({
  activeSignal,
  history,
  isMicConnected,
  micDeviceLabel,
  micSampleRate,
  isRecordingMic,
  micError,
  spectrogramMode,
  pipelineMode,
  liveHorizonSec,
  liveTelemetry,
  liveSessionBeats,
  liveLockState,
  playbackState,
  onToggleMicConnection,
  onToggleLiveCapture,
  onResetLiveCapture,
  onChangeLiveHorizon,
  onToggleMicRecording,
  onSelectHistoryBuffer,
  onDeleteHistoryBuffer,
  onClearAllBuffers,
  onPlayBuffer,
  onStopPlayback,
}) => {
  const isActiveRawPlaying = playbackState.isPlaying && playbackState.bufferId === activeSignal.id;
  const isLiveMode = pipelineMode !== 'buffer';
  const isLiveRunning = pipelineMode === 'live-running';

  return (
    <aside
      aria-label="Microphone Acquisition, Live Timegrapher and RecordRTC Controls"
      className="w-full lg:w-[340px] shrink-0 bg-white border-b lg:border-b-0 lg:border-r border-slate-200 flex flex-col"
    >
      {/* Section 1: Live Microphone Stream, Live Timegrapher & RecordRTC Capture */}
      <div className="p-4 border-b border-slate-200 space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold text-slate-700">01. Microphone &amp; Capture</h2>
          <span className={`text-xs font-mono tabular-nums ${isMicConnected ? 'text-emerald-700 font-medium' : 'text-slate-500'}`}>
            {isMicConnected ? '● Mic Connected' : '▲ Mic Standby'}
          </span>
        </div>

        <p className="text-xs text-slate-600 leading-relaxed">
          Run zero-save <strong className="text-slate-900">Live Timegrapher</strong> mode updating every 20 beats, or record 16-bit PCM WAV
          clips via <code className="text-slate-900 font-semibold">RecordRTC</code>.
        </p>

        {isMicConnected && micDeviceLabel && (
          <div className="px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded text-xs font-mono text-slate-700 flex items-center justify-between gap-2">
            <span className="truncate" title={micDeviceLabel}>
              {micDeviceLabel}
            </span>
            {micSampleRate && <span className="text-slate-500 shrink-0 tabular-nums">{micSampleRate} Hz</span>}
          </div>
        )}

        <div className="grid grid-cols-1 gap-2">
          <button
            type="button"
            onClick={onToggleMicConnection}
            className={`w-full flex items-center justify-center gap-2 px-3 py-2 text-xs font-medium rounded transition-colors cursor-pointer whitespace-nowrap ${
              isMicConnected
                ? 'bg-slate-100 text-slate-800 border border-slate-300 hover:bg-slate-200'
                : 'bg-slate-900 text-white hover:bg-slate-800'
            }`}
          >
            {isMicConnected ? (
              <>
                <MicOff className="w-3.5 h-3.5 text-rose-600" />
                <span>Disconnect Microphone Stream</span>
              </>
            ) : (
              <>
                <Mic className="w-3.5 h-3.5 text-cyan-400" />
                <span>Connect Live Microphone</span>
              </>
            )}
          </button>

          {/* Dedicated Live Timegrapher Capture Toggle + Reset */}
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={onToggleLiveCapture}
              disabled={isRecordingMic}
              data-testid="toggle-live-timegrapher-btn"
              title={isRecordingMic ? 'Stop WAV recording before starting Live Timegrapher' : undefined}
              className={`flex-1 flex items-center justify-center gap-2 px-3 py-2 text-xs font-medium rounded border transition-colors whitespace-nowrap ${
                isRecordingMic
                  ? 'bg-slate-100 text-slate-400 border-slate-200 cursor-not-allowed'
                  : isLiveRunning
                    ? 'bg-amber-600 text-white border-amber-600 hover:bg-amber-700 cursor-pointer'
                    : 'bg-emerald-600 text-white border-emerald-600 hover:bg-emerald-700 cursor-pointer'
              }`}
            >
              {isLiveRunning ? (
                <>
                  <Square className="w-3.5 h-3.5 fill-current" />
                  <span>Stop &amp; Freeze Live</span>
                </>
              ) : pipelineMode === 'live-frozen' ? (
                <>
                  <Radio className="w-3.5 h-3.5" />
                  <span>Resume Live Timegrapher</span>
                </>
              ) : (
                <>
                  <Radio className="w-3.5 h-3.5" />
                  <span>Start Live Timegrapher</span>
                </>
              )}
            </button>

            {isLiveMode && (
              <button
                type="button"
                onClick={onResetLiveCapture}
                data-testid="reset-live-timegrapher-btn"
                title="Clear live beat points and restart at t = 0s"
                className="inline-flex items-center justify-center gap-1 px-2.5 py-2 text-xs font-medium rounded border border-slate-300 bg-white text-slate-700 hover:bg-slate-50 transition-colors cursor-pointer shrink-0"
              >
                <RotateCcw className="w-3.5 h-3.5 text-slate-600" />
                <span>Reset</span>
              </button>
            )}
          </div>

          {isLiveMode && (
            <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 bg-emerald-50/70 border border-emerald-200 rounded text-xs font-mono">
              <span className="text-emerald-900 font-medium">Live Window</span>
              <select
                aria-label="Live Capture Horizon Window"
                data-testid="sidebar-live-horizon-select"
                value={String(liveHorizonSec)}
                onChange={(e) => onChangeLiveHorizon(Number(e.target.value))}
                className="px-2 py-0.5 text-xs font-mono bg-white border border-emerald-300 rounded text-slate-800 focus:outline-none focus:border-emerald-600 cursor-pointer"
              >
                {LIVE_HORIZON_PRESETS_SEC.map((sec) => (
                  <option key={sec} value={String(sec)}>
                    {sec > 0 ? `Last ${sec}s` : 'Full Session'}
                  </option>
                ))}
              </select>
            </div>
          )}

          <button
            type="button"
            onClick={onToggleMicRecording}
            className={`w-full flex items-center justify-center gap-2 px-3 py-2 text-xs font-medium rounded border transition-colors cursor-pointer whitespace-nowrap ${
              isRecordingMic
                ? 'bg-rose-600 text-white border-rose-600 hover:bg-rose-700'
                : 'bg-white text-slate-800 border-slate-300 hover:bg-slate-50'
            }`}
          >
            {isRecordingMic ? (
              <>
                <Square className="w-3.5 h-3.5 fill-current" />
                <span>Stop RecordRTC &amp; Capture Buffer</span>
              </>
            ) : (
              <>
                <CircleDot className="w-3.5 h-3.5 text-rose-600" />
                <span>Record WAV Clip (RecordRTC)</span>
              </>
            )}
          </button>
        </div>

        {micError && (
          <div role="status" className="p-2.5 bg-amber-50 border border-amber-200 rounded text-xs text-amber-900 font-mono">
            {micError}
          </div>
        )}
      </div>

      {/* Section 2: Active Buffer Telemetry OR Live Stream Telemetry */}
      <div className="p-4 border-b border-slate-200 space-y-2.5">
        {isLiveMode ? (
          <>
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-xs font-semibold text-slate-700">02. Live Stream Telemetry</h2>
              <span
                data-testid="live-pipeline-status-badge"
                className={`text-[11px] font-mono font-semibold px-1.5 py-0.5 rounded border tabular-nums ${
                  isLiveRunning ? 'bg-emerald-50 text-emerald-800 border-emerald-200' : 'bg-amber-50 text-amber-800 border-amber-200'
                }`}
              >
                {isLiveRunning ? '● LIVE' : '⏸ FROZEN'}
              </span>
            </div>

            <div className="text-xs font-mono text-slate-700 font-medium truncate">
              {isLiveRunning ? 'Streaming (Unsaved)' : 'Frozen Snapshot (Unsaved)'} ·{' '}
              <span className={liveLockState === 'locked' ? 'text-emerald-700' : 'text-amber-700'}>
                {liveLockState === 'locked' ? 'PLL Locked' : 'Searching'}
              </span>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div className="p-2.5 bg-slate-50 border border-slate-200 rounded">
                <div className="text-[11px] font-mono text-slate-500">Dominant Peak</div>
                <div className="mt-0.5 flex items-baseline">
                  <span className="text-lg font-mono font-bold text-slate-900 tabular-nums">{liveTelemetry.dominantFreqHz.toFixed(1)}</span>
                  <span className="text-[11px] font-mono text-slate-400 ml-1">Hz</span>
                </div>
              </div>

              <div className="p-2.5 bg-slate-50 border border-slate-200 rounded">
                <div className="text-[11px] font-mono text-slate-500">Signal RMS</div>
                <div className="mt-0.5 flex items-baseline">
                  <span className="text-lg font-mono font-bold text-slate-900 tabular-nums">{liveTelemetry.rms.toFixed(4)}</span>
                  <span className="text-[11px] font-mono text-slate-400 ml-1">PCM</span>
                </div>
              </div>

              <div className="p-2.5 bg-slate-50 border border-slate-200 rounded">
                <div className="text-[11px] font-mono text-slate-500">Live Elapsed</div>
                <div className="mt-0.5 flex items-baseline">
                  <span className="text-lg font-mono font-bold text-slate-900 tabular-nums">{liveTelemetry.elapsedSec.toFixed(1)}</span>
                  <span className="text-[11px] font-mono text-slate-400 ml-1">sec</span>
                </div>
              </div>

              <div className="p-2.5 bg-slate-50 border border-slate-200 rounded">
                <div className="text-[11px] font-mono text-slate-500">Collated Beats</div>
                <div className="mt-0.5 flex items-baseline">
                  <span className="text-lg font-mono font-bold text-slate-900 tabular-nums">{liveSessionBeats}</span>
                  <span className="text-[11px] font-mono text-slate-400 ml-1">pts</span>
                </div>
              </div>
            </div>
          </>
        ) : (
          <>
            <div className="flex items-center justify-between">
              <h2 className="text-xs font-semibold text-slate-700">02. Active Buffer Telemetry</h2>
              <span className="text-[11px] font-mono text-cyan-700 tabular-nums">
                {spectrogramMode === 'buffer' ? '● Spectrogram Active' : 'Live Stream Mode'}
              </span>
            </div>

            <div className="text-xs font-mono text-slate-700 font-medium truncate" title={activeSignal.label}>
              {activeSignal.label}
            </div>

            {/* Active Buffer Playback & WAV Download Controls */}
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => (isActiveRawPlaying ? onStopPlayback() : onPlayBuffer(activeSignal))}
                aria-label={isActiveRawPlaying ? 'Stop Active Buffer Playback' : 'Play Active Buffer Audio'}
                className={`flex-1 inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded border transition-colors cursor-pointer whitespace-nowrap ${
                  isActiveRawPlaying
                    ? 'bg-amber-600 text-white border-amber-600 hover:bg-amber-700'
                    : 'bg-cyan-600 text-white border-cyan-600 hover:bg-cyan-700'
                }`}
              >
                {isActiveRawPlaying ? (
                  <>
                    <Square className="w-3 h-3 fill-current" />
                    <span>
                      Stop ({playbackState.currentTimeSec.toFixed(2)}s / {playbackState.durationSec.toFixed(2)}s)
                    </span>
                  </>
                ) : (
                  <>
                    <Volume2 className="w-3.5 h-3.5" />
                    <span>Play Buffer ({activeSignal.rawDurationSec.toFixed(2)}s)</span>
                  </>
                )}
              </button>

              {activeSignal.blobUrl && (
                <a
                  href={activeSignal.blobUrl}
                  download={`signal-${activeSignal.id}.wav`}
                  title="Download 16-bit PCM WAV"
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-mono font-medium text-slate-700 bg-slate-50 hover:bg-slate-100 border border-slate-300 rounded transition-colors whitespace-nowrap shrink-0"
                >
                  <Download className="w-3.5 h-3.5 text-cyan-700" />
                  <span>WAV</span>
                </a>
              )}
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div className="p-2.5 bg-slate-50 border border-slate-200 rounded">
                <div className="text-[11px] font-mono text-slate-500">Dominant Peak</div>
                <div className="mt-0.5 flex items-baseline">
                  <span className="text-lg font-mono font-bold text-slate-900 tabular-nums">{activeSignal.dominantFreqHz.toFixed(1)}</span>
                  <span className="text-[11px] font-mono text-slate-400 ml-1">Hz</span>
                </div>
              </div>

              <div className="p-2.5 bg-slate-50 border border-slate-200 rounded">
                <div className="text-[11px] font-mono text-slate-500">Signal RMS</div>
                <div className="mt-0.5 flex items-baseline">
                  <span className="text-lg font-mono font-bold text-slate-900 tabular-nums">{activeSignal.stats.rms.toFixed(4)}</span>
                  <span className="text-[11px] font-mono text-slate-400 ml-1">PCM</span>
                </div>
              </div>

              <div className="p-2.5 bg-slate-50 border border-slate-200 rounded">
                <div className="text-[11px] font-mono text-slate-500">Std Deviation</div>
                <div className="mt-0.5 flex items-baseline">
                  <span className="text-lg font-mono font-bold text-slate-900 tabular-nums">{activeSignal.stats.stdev.toFixed(4)}</span>
                  <span className="text-[11px] font-mono text-slate-400 ml-1">σ</span>
                </div>
              </div>

              <div className="p-2.5 bg-slate-50 border border-slate-200 rounded">
                <div className="text-[11px] font-mono text-slate-500">Sample Count</div>
                <div className="mt-0.5 flex items-baseline">
                  <span className="text-lg font-mono font-bold text-slate-900 tabular-nums">{activeSignal.rawSamples.length}</span>
                  <span className="text-[11px] font-mono text-slate-400 ml-1">pts</span>
                </div>
              </div>
            </div>
          </>
        )}
      </div>

      {/* Section 3: Captured Microphone Buffer Snapshots */}
      <div className="p-4 flex-1 space-y-2">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold text-slate-700">03. Captured Microphone Buffers ({history.length})</h2>
          {history.length > 0 && (
            <button
              type="button"
              onClick={onClearAllBuffers}
              data-testid="clear-all-buffers-btn"
              className="text-[11px] font-mono text-slate-500 hover:text-rose-600 transition-colors cursor-pointer"
            >
              Clear All
            </button>
          )}
        </div>
        <p className="text-[11px] text-slate-500">Click any captured buffer to inspect its 2D spectrogram and play it back.</p>

        {history.length === 0 ? (
          <div
            data-testid="empty-buffers-state"
            className="p-3 bg-slate-50 border border-dashed border-slate-300 rounded text-xs font-mono text-slate-500 text-center"
          >
            No captured buffers in list. Record a WAV clip or freeze a spectrogram frame.
          </div>
        ) : (
          <div className="space-y-2 max-h-72 overflow-y-auto pr-0.5">
            {history.map((buf) => {
              const isSelected = !isLiveMode && buf.id === activeSignal.id;
              const isBufPlaying = playbackState.isPlaying && playbackState.bufferId === buf.id;
              const isBufRawPlaying = isBufPlaying;

              return (
                <div
                  key={buf.id}
                  data-testid={`captured-buffer-item-${buf.id}`}
                  onClick={() => onSelectHistoryBuffer(buf)}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onSelectHistoryBuffer(buf);
                    }
                  }}
                  className={`w-full text-left p-2.5 rounded border text-xs transition-colors cursor-pointer ${
                    isSelected
                      ? 'bg-cyan-50/80 border-cyan-600 text-slate-900'
                      : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="font-medium text-slate-900 truncate">{buf.label}</div>
                      <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px] text-slate-500 tabular-nums mt-0.5">
                        <span>{buf.dominantFreqHz.toFixed(1)} Hz peak</span>
                        <span aria-hidden="true">·</span>
                        <span>{buf.rawDurationSec.toFixed(2)}s</span>
                        <span aria-hidden="true">·</span>
                        <span>{(buf.rawSampleRate / 1000).toFixed(1)} kHz</span>
                        {buf.deviceLabel && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="truncate max-w-[140px] text-sky-700" title={`Recorded with ${buf.deviceLabel}`}>
                              {buf.deviceLabel}
                            </span>
                          </>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onSelectHistoryBuffer(buf);
                          if (isBufRawPlaying) {
                            onStopPlayback();
                          } else {
                            onPlayBuffer(buf);
                          }
                        }}
                        aria-label={isBufRawPlaying ? `Stop playback of ${buf.label}` : `Play captured buffer ${buf.label}`}
                        className={`inline-flex items-center gap-1 px-2 py-1 text-[11px] font-mono font-medium rounded border transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                          isBufRawPlaying
                            ? 'bg-amber-600 text-white border-amber-600 hover:bg-amber-700'
                            : 'bg-white text-slate-800 border-slate-300 hover:bg-slate-100'
                        }`}
                      >
                        {isBufRawPlaying ? (
                          <>
                            <Square className="w-2.5 h-2.5 fill-current" />
                            <span>Stop</span>
                          </>
                        ) : (
                          <>
                            <Play className="w-2.5 h-2.5 text-cyan-600 fill-current" />
                            <span>Play</span>
                          </>
                        )}
                      </button>

                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onDeleteHistoryBuffer(buf.id);
                        }}
                        data-testid={`delete-buffer-btn-${buf.id}`}
                        aria-label={`Delete captured buffer ${buf.label}`}
                        title="Delete buffer from list"
                        className="p-1 text-slate-400 hover:text-rose-600 hover:bg-rose-50 rounded border border-transparent hover:border-rose-200 transition-colors cursor-pointer shrink-0"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>

                  {isSelected && (
                    <div className="mt-2 pt-1.5 border-t border-cyan-200/70 flex items-center justify-between text-[11px] font-mono text-cyan-800 tabular-nums">
                      <span className="inline-flex items-center gap-1">
                        <Activity className="w-3 h-3 text-cyan-600" />
                        <span>Viewing Buffer Spectrogram</span>
                      </span>
                      <span>
                        {isBufPlaying
                          ? `Playing ${playbackState.currentTimeSec.toFixed(2)}s / ${playbackState.durationSec.toFixed(2)}s`
                          : `${buf.rawSamples.length} PCM samples`}
                      </span>
                    </div>
                  )}

                  {isBufPlaying && (
                    <div className="mt-1.5 h-1 w-full bg-slate-200 rounded-full overflow-hidden">
                      <div
                        className="h-full bg-amber-500 transition-all duration-75"
                        style={{ width: `${Math.round(playbackState.progress01 * 100)}%` }}
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </aside>
  );
};
