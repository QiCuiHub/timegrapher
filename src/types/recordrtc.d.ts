declare module 'recordrtc' {
  export class StereoAudioRecorder {}

  export interface RecordRTCOptions {
    type?: 'video' | 'audio' | 'gif' | 'canvas';
    mimeType?: string;
    recorderType?: unknown;
    numberOfAudioChannels?: number;
    desiredSampRate?: number;
    sampleRate?: number;
    bufferSize?: number;
  }

  export default class RecordRTC {
    static StereoAudioRecorder: typeof StereoAudioRecorder;
    constructor(stream: MediaStream | HTMLCanvasElement, options?: RecordRTCOptions);
    startRecording(): void;
    stopRecording(callback?: (url?: string) => void): void;
    getBlob(): Blob;
    destroy(): void;
  }
}
