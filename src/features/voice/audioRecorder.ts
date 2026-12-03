import { computeWaveformBars, WAVEFORM_BAR_COUNT } from "./voiceModel";
import { encodePcmToWavBase64 } from "./wavEncoder";

export interface RecordedWavAudio {
  wavBase64: string;
  sampleCount: number;
  durationMs: number;
}

export interface LiveAudioRecorder {
  stop: () => Promise<RecordedWavAudio>;
  abort: () => Promise<void>;
}

function mergeFloat32Chunks(chunks: readonly Float32Array[]): Float32Array {
  let totalLength = 0;
  for (const chunk of chunks) {
    totalLength += chunk.length;
  }
  const merged = new Float32Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

/**
 * Start capturing live microphone PCM using `getUserMedia` + `AudioContext` + `AnalyserNode`,
 * streaming real-time frequency bar levels to `onWaveform`.
 */
export async function startLiveAudioRecorder(
  onWaveform: (bars: number[]) => void,
): Promise<LiveAudioRecorder> {
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
    throw new Error(
      "この環境ではマイク入力（getUserMedia）が利用できません。テキスト入力をご利用ください。",
    );
  }

  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  });

  const AudioCtx =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;

  if (!AudioCtx) {
    for (const track of stream.getTracks()) track.stop();
    throw new Error("AudioContext が利用できません。");
  }

  const audioCtx = new AudioCtx();
  if (audioCtx.state === "suspended") {
    await audioCtx.resume();
  }

  const source = audioCtx.createMediaStreamSource(stream);
  const analyser = audioCtx.createAnalyser();
  analyser.fftSize = 64;
  analyser.smoothingTimeConstant = 0.72;

  // ScriptProcessorNode keeps capture reliable across WKWebView/WebKit without separate worklet files.
  const processor = audioCtx.createScriptProcessor(4096, 1, 1);
  const silentGain = audioCtx.createGain();
  silentGain.gain.value = 0;

  const chunks: Float32Array[] = [];
  const freqBuffer = new Uint8Array(analyser.frequencyBinCount);
  const startedAt = Date.now();
  let stopped = false;
  let rafId = 0;

  processor.onaudioprocess = (event: AudioProcessingEvent) => {
    if (stopped) return;
    const input = event.inputBuffer.getChannelData(0);
    chunks.push(new Float32Array(input));
  };

  source.connect(analyser);
  analyser.connect(processor);
  processor.connect(silentGain);
  silentGain.connect(audioCtx.destination);

  const tickWaveform = () => {
    if (stopped) return;
    analyser.getByteFrequencyData(freqBuffer);
    onWaveform(computeWaveformBars(freqBuffer, WAVEFORM_BAR_COUNT));
    rafId = window.requestAnimationFrame(tickWaveform);
  };
  rafId = window.requestAnimationFrame(tickWaveform);

  async function cleanup() {
    stopped = true;
    if (rafId) {
      window.cancelAnimationFrame(rafId);
      rafId = 0;
    }
    processor.onaudioprocess = null;
    try {
      source.disconnect();
      analyser.disconnect();
      processor.disconnect();
      silentGain.disconnect();
    } catch {
      // Ignore disconnect errors if nodes were already detached.
    }
    for (const track of stream.getTracks()) {
      track.stop();
    }
    if (audioCtx.state !== "closed") {
      await audioCtx.close();
    }
  }

  return {
    stop: async () => {
      const sampleRate = audioCtx.sampleRate || 48_000;
      await cleanup();
      const merged = mergeFloat32Chunks(chunks);
      chunks.length = 0;
      const wavBase64 = encodePcmToWavBase64(merged, sampleRate);
      return {
        wavBase64,
        sampleCount: merged.length,
        durationMs: Math.max(0, Date.now() - startedAt),
      };
    },
    abort: async () => {
      await cleanup();
      chunks.length = 0;
    },
  };
}
