// One call with the agent. Knows nothing of React or of the device: the microphone and the speaker
// come through CallAudio, so this logic is tested without a phone.

import { VeycallApi, VeycallError } from "./api";
import { base64ToFloat, rateOf } from "./pcm";

export type CallState = "idle" | "connecting" | "listening" | "thinking" | "speaking" | "ended";

export interface Transcript {
  speaker: "user" | "agent";
  text: string;
  final: boolean;
}

export interface CallEvents {
  onState?(state: CallState): void;
  onTranscript?(line: Transcript): void;
  onError?(error: VeycallError): void;
}

export interface CallAudio {
  /** Asks for the microphone and starts it. Throws MIC_DENIED when refused. */
  start(handlers: { onFrame(pcm16k: ArrayBuffer): void; onDrained(): void; onInterrupted(): void }): Promise<void>;
  play(samples: Float32Array, rate: number): void;
  /** Drops everything still to play (the caller spoke over the agent). */
  flush(): void;
  readonly playing: boolean;
  setMuted(muted: boolean): void;
  stop(): Promise<void>;
}

type Socket = Pick<WebSocket, "send" | "close" | "readyState"> & {
  binaryType?: string;
  onopen: ((e: never) => void) | null;
  onmessage: ((e: never) => void) | null;
  onerror: ((e: never) => void) | null;
  onclose: ((e: never) => void) | null;
};

const OPEN = 1;
const CONNECT_TIMEOUT_MS = 15_000;

export class VeycallCall {
  private ws: Socket | null = null;
  private state_: CallState = "idle";
  private server: CallState = "listening";
  private agentText = "";
  private hangup = false;
  private finished = false;

  constructor(
    private readonly api: VeycallApi,
    private readonly audio: CallAudio,
    private readonly events: CallEvents = {},
    private readonly open: (url: string) => Socket = (url) => new WebSocket(url) as unknown as Socket,
  ) {}

  get state() {
    return this.state_;
  }

  /** Starts the call. A call object is used once. */
  async start() {
    if (this.state_ !== "idle") throw new VeycallError("ALREADY_STARTED", "This call was already started");
    this.setState("connecting");
    try {
      // The microphone first: no session is opened (nor paid) when it is refused.
      await this.audio.start({
        onFrame: (pcm) => {
          if (this.ws?.readyState === OPEN) this.ws.send(pcm);
        },
        onDrained: () => this.drained(),
        onInterrupted: () => this.end(),
      });
      if (this.finished) return void (await this.audio.stop());
      const { realtime_url } = await this.api.createSession();
      if (this.finished) return;
      await this.connect(`${realtime_url}${realtime_url.includes("?") ? "&" : "?"}audio=pcm`);
    } catch (e) {
      // Ended by the user while connecting: not an error.
      if (this.finished) return;
      const error = e instanceof VeycallError ? e : new VeycallError("CALL_FAILED", e instanceof Error ? e.message : String(e));
      this.events.onError?.(error);
      this.finish();
      throw error;
    }
  }

  setMuted(muted: boolean) {
    this.audio.setMuted(muted);
  }

  /** Writes to the agent during the call; it answers out loud. */
  sendText(text: string) {
    this.send({ type: "input.text", text });
  }

  /** Stops the agent talking. */
  interrupt() {
    this.audio.flush();
    this.send({ type: "response.cancel" });
    this.refresh();
  }

  end() {
    if (this.finished) return;
    this.send({ type: "session.end" });
    const ws = this.ws;
    this.finish();
    // Let the "session.end" leave before closing.
    setTimeout(() => ws?.close(), 300);
  }

  private connect(url: string) {
    return new Promise<void>((resolve, reject) => {
      const ws = this.open(url);
      this.ws = ws;
      ws.binaryType = "arraybuffer";
      const failed = () => reject(new VeycallError("CONNECTION_FAILED", "Couldn't connect to the call"));
      let connected = false;
      const timer = setTimeout(() => {
        failed();
        ws.close();
      }, CONNECT_TIMEOUT_MS);
      ws.onopen = () => {
        clearTimeout(timer);
        connected = true;
        resolve();
      };
      ws.onerror = () => {
        clearTimeout(timer);
        failed();
      };
      ws.onmessage = (m: { data: unknown }) => {
        if (typeof m.data !== "string" || this.finished) return;
        let ev: Record<string, unknown>;
        try {
          ev = JSON.parse(m.data) as Record<string, unknown>;
        } catch {
          return;
        }
        this.handle(ev);
      };
      ws.onclose = () => {
        clearTimeout(timer);
        failed(); // no effect once connected
        // While still connecting, start() reports the error and finishes.
        if (connected) this.finish();
      };
    });
  }

  private handle(ev: Record<string, unknown>) {
    const text = String(ev["text"] ?? "");
    switch (ev["type"]) {
      case "agent.state": {
        const s = ev["state"];
        if (s === "interrupted") {
          this.audio.flush();
          this.server = "listening";
        } else if (s === "listening" || s === "thinking" || s === "speaking") this.server = s;
        else if (s === "idle") this.server = "listening";
        this.refresh();
        break;
      }
      case "transcript.partial":
        this.hangup = false;
        this.events.onTranscript?.({ speaker: "user", text, final: false });
        break;
      case "transcript.final":
        this.events.onTranscript?.({ speaker: ev["speaker"] === "agent" ? "agent" : "user", text, final: true });
        break;
      case "agent.response.delta":
        this.agentText += text;
        this.events.onTranscript?.({ speaker: "agent", text: this.agentText, final: false });
        break;
      case "agent.response":
        this.agentText = "";
        this.events.onTranscript?.({ speaker: "agent", text, final: true });
        break;
      case "audio.output":
        if (String(ev["mime_type"]).startsWith("audio/pcm")) {
          this.audio.play(base64ToFloat(String(ev["data"])), rateOf(String(ev["mime_type"])));
          this.refresh();
        }
        break;
      case "agent.hangup":
        // The agent said goodbye: its last words play first.
        this.hangup = true;
        if (!this.audio.playing) this.drained();
        break;
      case "session.ended":
        this.finish();
        break;
      case "error":
        this.events.onError?.(new VeycallError(String(ev["code"] ?? "CALL_ERROR"), String(ev["message"] ?? "Call error")));
        break;
    }
  }

  private drained() {
    this.refresh();
    if (!this.hangup) return;
    setTimeout(() => {
      if (this.hangup && !this.audio.playing) this.end();
    }, 600);
  }

  /** While its voice is still playing, the agent is speaking, whatever the server says. */
  private refresh() {
    if (this.finished) return;
    this.setState(this.audio.playing ? "speaking" : this.server);
  }

  private setState(state: CallState) {
    if (state === this.state_) return;
    this.state_ = state;
    this.events.onState?.(state);
  }

  private send(event: object) {
    if (this.ws?.readyState === OPEN) this.ws.send(JSON.stringify(event));
  }

  private finish() {
    if (this.finished) return;
    this.finished = true;
    this.setState("ended");
    void this.audio.stop().catch(() => undefined);
    if (this.ws?.readyState !== OPEN) this.ws?.close();
  }
}
