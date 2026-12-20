// The phone's microphone and speaker, with the system's own echo cancellation (the same as in phone
// calls), so the agent doesn't hear itself on loudspeaker.

import { AudioContext, AudioManager, AudioRecorder } from "react-native-audio-api";
import { VeycallError } from "./api";
import type { CallAudio } from "./call";
import { floatToPcm16, resample } from "./pcm";

const MIC_RATE = 16_000;
const FRAME = 320; // 20 ms
const PLAY_RATE = 24_000;
const LEAD_SECONDS = 0.12; // covers network jitter between chunks

type Source = ReturnType<AudioContext["createBufferSource"]>;

export class NativeAudio implements CallAudio {
  private ctx: AudioContext | null = null;
  private recorder: AudioRecorder | null = null;
  private interruption: { remove(): void } | undefined;
  private sources = new Set<Source>();
  private next = 0;
  private muted = false;
  private stopped = false;
  private onDrained = () => {};

  constructor(private readonly speaker = true) {}

  get playing() {
    return this.sources.size > 0;
  }

  async start(h: Parameters<CallAudio["start"]>[0]) {
    if ((await AudioManager.requestRecordingPermissions()) !== "Granted")
      throw new VeycallError("MIC_DENIED", "The microphone isn't allowed for this app");
    if (this.stopped) return;
    this.onDrained = h.onDrained;
    AudioManager.setSystemOptions({
      ios: {
        category: "playAndRecord",
        mode: "voiceChat",
        options: ["allowBluetoothHFP", ...(this.speaker ? (["defaultToSpeaker"] as const) : [])],
        notifyOthersOnDeactivation: true,
      },
    });
    await AudioManager.setAudioSessionActivity(true);
    // Another app or a phone call takes the audio: the call ends instead of staying silent.
    AudioManager.observeAudioInterruptions("gainTransientExclusive");
    this.interruption = AudioManager.addSystemEventListener("interruption", (e) => {
      if (e.type === "began") h.onInterrupted();
    });
    this.ctx = new AudioContext({ sampleRate: PLAY_RATE, androidOutputProfile: "voiceCommunication" });

    const recorder = new AudioRecorder({ androidInputPreset: "voiceCommunication", iosVoiceProcessing: true });
    this.recorder = recorder;
    const ready = recorder.onAudioReady({ sampleRate: MIC_RATE, bufferLength: FRAME, channelCount: 1 }, ({ buffer }) => {
      if (this.muted || this.stopped) return;
      h.onFrame(floatToPcm16(resample(buffer.getChannelData(0), buffer.sampleRate, MIC_RATE)));
    });
    if (ready.status === "error") throw new VeycallError("MIC_FAILED", ready.message);
    const started = await recorder.start();
    if (started.status === "error") throw new VeycallError("MIC_FAILED", started.message);
    if (this.stopped) await this.release();
  }

  play(samples: Float32Array, rate: number) {
    const ctx = this.ctx;
    if (!ctx || this.stopped || !samples.length) return;
    const data = resample(samples, rate, PLAY_RATE);
    const buffer = ctx.createBuffer(1, data.length, PLAY_RATE);
    buffer.copyToChannel(data as Float32Array<ArrayBuffer>, 0);
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(ctx.destination);
    src.onended = () => {
      // Flushed sources were already removed.
      if (this.sources.delete(src) && !this.sources.size) this.onDrained();
    };
    const at = this.next > ctx.currentTime ? this.next : ctx.currentTime + LEAD_SECONDS;
    this.sources.add(src);
    src.start(at);
    this.next = at + data.length / PLAY_RATE;
  }

  flush() {
    const old = [...this.sources];
    this.sources.clear();
    this.next = 0;
    for (const s of old) {
      try {
        s.stop();
      } catch {
        // already over
      }
    }
  }

  setMuted(muted: boolean) {
    this.muted = muted;
  }

  async stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.flush();
    await this.release();
  }

  private async release() {
    this.interruption?.remove();
    this.interruption = undefined;
    const { recorder, ctx } = this;
    this.recorder = null;
    this.ctx = null;
    recorder?.clearOnAudioReady();
    // Each one is released even when another fails.
    await Promise.allSettled([recorder?.stop(), ctx?.close()]);
    if (recorder || ctx) {
      AudioManager.observeAudioInterruptions(null);
      await AudioManager.setAudioSessionActivity(false).catch(() => undefined);
    }
  }
}
