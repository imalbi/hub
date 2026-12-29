export interface MicLevel {
  /** Peak since the last reading, 0 to 1. Throws if the browser stops giving samples. */
  read(): number;
  close(): void;
}

/** Follows how loud an open stream is. Null when it has no microphone or the browser cannot measure it. */
export function openMicLevel(stream: MediaStream): MicLevel | null {
  if (stream.getAudioTracks().length === 0 || typeof AudioContext === 'undefined') return null;
  let context: AudioContext | undefined;
  try {
    const opened = new AudioContext();
    context = opened;
    const analyser = opened.createAnalyser();
    analyser.fftSize = 256;
    const source = opened.createMediaStreamSource(stream);
    source.connect(analyser);
    // iOS may open it suspended even after a tap.
    if (opened.state === 'suspended') void opened.resume().catch(() => {});
    const samples = new Uint8Array(analyser.fftSize);
    return {
      read() {
        analyser.getByteTimeDomainData(samples);
        // Samples sit around 128; the peak distance from it is the level.
        return samples.reduce((max, value) => Math.max(max, Math.abs(value - 128)), 0) / 128;
      },
      close() {
        source.disconnect();
        if (opened.state !== 'closed') void opened.close().catch(() => {});
      },
    };
  } catch {
    void context?.close().catch(() => {});
    return null;
  }
}
