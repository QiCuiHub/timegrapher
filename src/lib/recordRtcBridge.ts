import { ActiveSignalBuffer, WAV_EXPORT_SAMPLE_RATE, createSignalBufferFromPCM } from './notebookEngine';
import type { StampedBufferClock } from './dsp_pipeline/types';

/**
 * Parse 16-bit PCM samples from a RecordRTC WAV Blob ArrayBuffer
 */
export function parseWavPcmSamples(buffer: ArrayBuffer): { samples: Float64Array; sampleRate: number } | null {
  if (buffer.byteLength < 44) return null;
  const view = new DataView(buffer);
  const riff =
    String.fromCharCode(view.getUint8(0)) +
    String.fromCharCode(view.getUint8(1)) +
    String.fromCharCode(view.getUint8(2)) +
    String.fromCharCode(view.getUint8(3));
  if (riff !== 'RIFF') return null;

  const numChannels = Math.max(1, view.getUint16(22, true) || 1);
  const sampleRate = view.getUint32(24, true) || WAV_EXPORT_SAMPLE_RATE;
  const bitsPerSample = view.getUint16(34, true) || 16;
  if (bitsPerSample !== 16) return null;

  let dataOffset = 44;
  // Scan for 'data' chunk header in case extra fmt/fact chunks exist
  for (let offset = 12; offset + 8 <= Math.min(buffer.byteLength, 256);) {
    const chunkId =
      String.fromCharCode(view.getUint8(offset)) +
      String.fromCharCode(view.getUint8(offset + 1)) +
      String.fromCharCode(view.getUint8(offset + 2)) +
      String.fromCharCode(view.getUint8(offset + 3));
    const chunkSize = view.getUint32(offset + 4, true);
    if (chunkId === 'data') {
      dataOffset = offset + 8;
      break;
    }
    offset += 8 + Math.max(0, chunkSize);
  }

  const bytesPerFrame = numChannels * 2;
  const frameCount = Math.floor((buffer.byteLength - dataOffset) / bytesPerFrame);
  if (frameCount <= 0) return null;

  const samples = new Float64Array(frameCount);
  for (let i = 0; i < frameCount; i++) {
    const frameByteOffset = dataOffset + i * bytesPerFrame;
    if (numChannels === 1) {
      samples[i] = view.getInt16(frameByteOffset, true) / 32768;
    } else {
      let sum = 0;
      for (let ch = 0; ch < numChannels; ch++) {
        sum += view.getInt16(frameByteOffset + ch * 2, true) / 32768;
      }
      samples[i] = sum / numChannels;
    }
  }
  return { samples, sampleRate };
}

export type LivePcmChunkListener = (chunk: Float32Array, sampleRate: number) => void;

export interface LiveMicrophoneMonitor {
  readonly audioContext: AudioContext;
  sampleRate: number;
  deviceLabel: string;
  readTimeDomainSamples: (fftSize: number) => Float64Array;
  /** Subscribe to zero-drop raw PCM chunks directly from the audio thread without saving a recording */
  subscribeLivePcm: (listener: LivePcmChunkListener) => () => void;
  startRecordRTC: () => void;
  stopRecordRTC: (stampedClock?: StampedBufferClock) => Promise<ActiveSignalBuffer>;
  disconnect: () => Promise<void>;
}

/**
 * Connects to the user's microphone via getUserMedia, attaches a WebAudio AnalyserNode
 * for the real-time spectrogram, and provides RecordRTC WAV recording at 48000 Hz on the same stream.
 */
export async function connectLiveMicrophone(): Promise<LiveMicrophoneMonitor> {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    throw new Error('navigator.mediaDevices.getUserMedia is not supported in this browser.');
  }

  const recordRtcModule = await import('recordrtc');
  const RecordRTCConstructor = recordRtcModule.default ?? recordRtcModule;
  const StereoRecorder = recordRtcModule.StereoAudioRecorder;

  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      sampleRate: WAV_EXPORT_SAMPLE_RATE,
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
    },
  });

  const audioTrack = stream.getAudioTracks()[0];
  const deviceLabel = audioTrack?.label || 'Live Microphone Input';

  const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  let ctx: AudioContext;
  try {
    ctx = new AudioCtx({ sampleRate: WAV_EXPORT_SAMPLE_RATE });
  } catch {
    ctx = new AudioCtx();
  }
  if (ctx.state === 'suspended') {
    await ctx.resume().catch(() => {});
  }

  // Share our primary 48000 Hz AudioContext with RecordRTC's internal Storage so
  // StereoAudioRecorder does not instantiate a second default-rate AudioContext
  const rtcAny = RecordRTCConstructor as unknown as {
    Storage?: { AudioContextConstructor?: AudioContext; AudioContext?: typeof AudioContext };
  };
  rtcAny.Storage = {
    ...(rtcAny.Storage || {}),
    AudioContextConstructor: ctx,
    AudioContext: AudioCtx,
  };

  const source = ctx.createMediaStreamSource(stream);
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 2048;
  analyser.smoothingTimeConstant = 0.05;
  source.connect(analyser);

  // Set up a real-time AudioWorkletNode on the audio rendering thread so live capture
  // never suffers main-thread ScriptProcessorNode buffer drops (which cause 2.67ms/5.33ms phase jumps)
  let workletNode: AudioWorkletNode | null = null;
  let silentGain: GainNode | null = null;
  let fallbackProcessor: ScriptProcessorNode | null = null;
  let isCapturingWorklet = false;
  const workletChunks: Float32Array[] = [];
  const livePcmListeners = new Set<LivePcmChunkListener>();
  const resolvedSampleRate = ctx.sampleRate || WAV_EXPORT_SAMPLE_RATE;

  const ensureSilentGain = () => {
    if (!silentGain) {
      silentGain = ctx.createGain();
      silentGain.gain.value = 0;
      silentGain.connect(ctx.destination);
    }
    return silentGain;
  };

  const dispatchLiveChunk = (chunk: Float32Array) => {
    if (livePcmListeners.size === 0) return;
    for (const listener of livePcmListeners) {
      listener(chunk, resolvedSampleRate);
    }
  };

  if (ctx.audioWorklet && typeof Blob !== 'undefined' && typeof URL !== 'undefined') {
    const workletCode = `
      class WatchPcmCaptureProcessor extends AudioWorkletProcessor {
        process(inputs) {
          const input = inputs[0];
          if (input && input[0] && input[0].length > 0) {
            this.port.postMessage(input[0].slice(0));
          }
          return true;
        }
      }
      registerProcessor('watch-pcm-capture-processor', WatchPcmCaptureProcessor);
    `;
    try {
      const workletBlob = new Blob([workletCode], { type: 'application/javascript' });
      const workletUrl = URL.createObjectURL(workletBlob);
      await ctx.audioWorklet.addModule(workletUrl);
      URL.revokeObjectURL(workletUrl);
      workletNode = new AudioWorkletNode(ctx, 'watch-pcm-capture-processor');
      workletNode.port.onmessage = (ev: MessageEvent<Float32Array>) => {
        if (ev.data && ev.data.length > 0) {
          if (isCapturingWorklet) {
            workletChunks.push(ev.data);
          }
          dispatchLiveChunk(ev.data);
        }
      };
      source.connect(workletNode);
      workletNode.connect(ensureSilentGain());
    } catch {
      workletNode = null;
    }
  }

  const detachFallbackProcessor = () => {
    if (fallbackProcessor) {
      try {
        fallbackProcessor.onaudioprocess = null;
        source.disconnect(fallbackProcessor);
        fallbackProcessor.disconnect();
      } catch {
        // ignore
      }
      fallbackProcessor = null;
    }
  };

  const attachFallbackProcessorIfNeeded = () => {
    if (workletNode || fallbackProcessor || typeof ctx.createScriptProcessor !== 'function') return;
    try {
      const proc = ctx.createScriptProcessor(2048, 1, 1);
      proc.onaudioprocess = (ev: AudioProcessingEvent) => {
        const input = ev.inputBuffer.getChannelData(0);
        if (input && input.length > 0) {
          dispatchLiveChunk(new Float32Array(input));
        }
      };
      source.connect(proc);
      proc.connect(ensureSilentGain());
      fallbackProcessor = proc;
    } catch {
      fallbackProcessor = null;
    }
  };

  const floatBuf = new Float32Array(analyser.fftSize);
  let activeRecorder: InstanceType<typeof RecordRTCConstructor> | null = null;
  let isRecordingSession = false;

  return {
    audioContext: ctx,
    sampleRate: resolvedSampleRate,
    deviceLabel,
    subscribeLivePcm: (listener: LivePcmChunkListener) => {
      if (ctx.state === 'suspended') {
        ctx.resume().catch(() => {});
      }
      livePcmListeners.add(listener);
      if (!workletNode) {
        attachFallbackProcessorIfNeeded();
      }
      return () => {
        livePcmListeners.delete(listener);
        if (livePcmListeners.size === 0) {
          detachFallbackProcessor();
        }
      };
    },
    readTimeDomainSamples: (requestedSize: number) => {
      const bufLen = analyser.fftSize;
      const size = Math.min(requestedSize, bufLen);
      analyser.getFloatTimeDomainData(floatBuf);

      // Scan the most recent ~32ms (1536 samples at 48kHz) so short clicks between frames are centered
      const searchStart = Math.max(0, bufLen - Math.max(size, 1536));
      let peakIdx = bufLen - (size >> 1);
      let maxScore = -1;
      for (let i = searchStart + 1; i < bufLen; i++) {
        const diff = Math.abs(floatBuf[i] - floatBuf[i - 1]);
        const score = diff + 0.25 * Math.abs(floatBuf[i]);
        if (score > maxScore) {
          maxScore = score;
          peakIdx = i;
        }
      }

      const startOffset = Math.max(0, Math.min(bufLen - size, peakIdx - (size >> 1)));
      const out = new Float64Array(size);
      for (let i = 0; i < size; i++) {
        out[i] = floatBuf[startOffset + i];
      }
      return out;
    },
    startRecordRTC: () => {
      if (ctx.state === 'suspended') {
        ctx.resume().catch(() => {});
      }
      workletChunks.length = 0;
      isRecordingSession = true;
      if (workletNode) {
        isCapturingWorklet = true;
      } else {
        activeRecorder = new RecordRTCConstructor(stream, {
          type: 'audio',
          mimeType: 'audio/wav',
          recorderType: StereoRecorder,
          numberOfAudioChannels: 1,
          bufferSize: 16384,
          sampleRate: ctx.sampleRate || WAV_EXPORT_SAMPLE_RATE,
        });
        activeRecorder.startRecording();
      }
    },
    stopRecordRTC: async (stampedClock?: StampedBufferClock) => {
      if (!isRecordingSession) {
        throw new Error('No active microphone recording session.');
      }
      isRecordingSession = false;
      isCapturingWorklet = false;
      const recorder = activeRecorder;
      activeRecorder = null;

      let rawSamples: Float64Array;
      let rawRate = ctx.sampleRate || WAV_EXPORT_SAMPLE_RATE;

      let totalWorkletFrames = 0;
      for (let i = 0; i < workletChunks.length; i++) {
        totalWorkletFrames += workletChunks[i].length;
      }

      if (totalWorkletFrames > 0) {
        rawSamples = new Float64Array(totalWorkletFrames);
        let offset = 0;
        for (let i = 0; i < workletChunks.length; i++) {
          const chunk = workletChunks[i];
          for (let j = 0; j < chunk.length; j++) {
            rawSamples[offset++] = chunk[j];
          }
        }
        workletChunks.length = 0;
        if (recorder) {
          recorder.destroy();
        }
      } else if (recorder) {
        const blob = await new Promise<Blob>((resolve) => {
          recorder.stopRecording(() => {
            resolve(recorder.getBlob());
          });
        });
        const arrayBuf = await blob.arrayBuffer();
        const parsed = parseWavPcmSamples(arrayBuf);
        rawSamples = parsed && parsed.samples.length > 0 ? parsed.samples : new Float64Array(1024);
        rawRate = parsed ? parsed.sampleRate : rawRate;
      } else {
        rawSamples = new Float64Array(1024);
      }

      // Preserve exact hardware sample rate for Stages 1–5; createSignalBufferFromPCM generates WAV download blob
      return createSignalBufferFromPCM(rawSamples, rawRate, {
        label: `Mic Capture (${new Date().toLocaleTimeString()})`,
        source: 'recordrtc-mic',
        deviceLabel,
        stampedClock,
      });
    },
    disconnect: async () => {
      isRecordingSession = false;
      isCapturingWorklet = false;
      workletChunks.length = 0;
      livePcmListeners.clear();
      detachFallbackProcessor();
      if (workletNode) {
        try {
          workletNode.disconnect();
        } catch {
          // ignore
        }
        workletNode = null;
      }
      if (silentGain) {
        try {
          silentGain.disconnect();
        } catch {
          // ignore
        }
        silentGain = null;
      }
      if (activeRecorder) {
        try {
          activeRecorder.destroy();
        } catch {
          // ignore
        }
        activeRecorder = null;
      }
      stream.getTracks().forEach((t) => t.stop());
      await ctx.close().catch(() => {});
    },
  };
}
