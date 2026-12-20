import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VeycallApi, type ChatMessage } from "../src/api";
import { VeycallCall, type CallAudio, type Transcript } from "../src/call";
import { base64ToFloat, floatToPcm16, rateOf, resample } from "../src/pcm";

vi.mock("react-native-audio-api", () => ({}));
const { addLine, mergeMessages } = await import("../src/hooks");

class FakeSocket {
  readyState = 0;
  sent: unknown[] = [];
  onopen: any = null;
  onmessage: any = null;
  onerror: any = null;
  onclose: any = null;
  constructor(readonly url: string) {}
  send(d: unknown) {
    this.sent.push(d);
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.();
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  say(ev: object) {
    this.onmessage?.({ data: JSON.stringify(ev) });
  }
}

class FakeAudio implements CallAudio {
  playing = false;
  played: number[] = [];
  flushed = 0;
  stopped = false;
  h!: Parameters<CallAudio["start"]>[0];
  denied = false;
  async start(h: Parameters<CallAudio["start"]>[0]) {
    if (this.denied) throw new Error("refused");
    this.h = h;
  }
  play(s: Float32Array, rate: number) {
    this.playing = true;
    this.played.push(rate, s.length);
  }
  flush() {
    this.playing = false;
    this.flushed++;
  }
  drain() {
    this.playing = false;
    this.h.onDrained();
  }
  setMuted() {}
  async stop() {
    this.stopped = true;
    this.playing = false;
  }
}

const ok = (data: unknown, status = 201) => new Response(JSON.stringify({ data }), { status });
const audioEvent = { type: "audio.output", data: "AAD/fw==", mime_type: "audio/pcm;rate=24000", seq: 1 };

async function setup(connect = true) {
  const fetchFn = vi.fn(async (_url: string, _init?: RequestInit) => ok({ session_id: "s", realtime_url: "wss://x/rt?token=t" }));
  const api = new VeycallApi({ agentId: "a1", appId: "com.example.shop" }, fetchFn as unknown as typeof fetch);
  const audio = new FakeAudio();
  let ws!: FakeSocket;
  const states: string[] = [];
  const lines: Transcript[] = [];
  const errors: string[] = [];
  const call = new VeycallCall(
    api,
    audio,
    { onState: (s) => states.push(s), onTranscript: (l) => lines.push(l), onError: (e) => errors.push(e.code) },
    (url) => (ws = new FakeSocket(url)) as never,
  );
  const started = call.start();
  started.catch(() => undefined);
  await vi.waitFor(() => expect(ws).toBeDefined());
  if (connect) {
    ws.open();
    await started;
  }
  return { call, audio, ws, states, lines, errors, fetchFn, started };
}

describe("call", () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
  afterEach(() => void vi.useRealTimers());

  it("opens a session as an app and streams the microphone", async () => {
    const { ws, audio, fetchFn } = await setup();
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe("https://api.veycall.com/api/v1/public/agents/a1/sessions");
    expect(init).toMatchObject({ method: "POST", body: '{"source":"app"}', headers: { origin: "https://com.example.shop" } });
    expect(ws.url).toBe("wss://x/rt?token=t&audio=pcm");
    const frame = new ArrayBuffer(640);
    audio.h.onFrame(frame);
    expect(ws.sent).toEqual([frame]);
  });

  it("is speaking until the voice has finished playing", async () => {
    const { ws, audio, states } = await setup();
    ws.say({ type: "agent.state", state: "speaking" });
    ws.say(audioEvent);
    ws.say({ type: "agent.state", state: "listening" });
    expect(states.at(-1)).toBe("speaking");
    audio.drain();
    expect(states.at(-1)).toBe("listening");
    expect(audio.played).toEqual([24000, 2]);
  });

  it("goes quiet at once when the caller speaks over it", async () => {
    const { ws, audio, states } = await setup();
    ws.say(audioEvent);
    ws.say({ type: "agent.state", state: "interrupted" });
    expect(audio.flushed).toBe(1);
    expect(states.at(-1)).toBe("listening");
  });

  it("hangs up only after the goodbye has been heard", async () => {
    const { ws, audio, call } = await setup();
    ws.say(audioEvent);
    ws.say({ type: "agent.hangup" });
    vi.advanceTimersByTime(5000);
    expect(call.state).toBe("speaking");
    audio.drain();
    vi.advanceTimersByTime(700);
    expect(call.state).toBe("ended");
    expect(ws.sent).toContain('{"type":"session.end"}');
    expect(audio.stopped).toBe(true);
    vi.advanceTimersByTime(400);
    expect(ws.readyState).toBe(3);
  });

  it("stays on the line when the caller speaks again after the goodbye", async () => {
    const { ws, audio, call } = await setup();
    ws.say(audioEvent);
    ws.say({ type: "agent.hangup" });
    audio.drain();
    ws.say({ type: "transcript.partial", text: "wait" });
    vi.advanceTimersByTime(5000);
    expect(call.state).not.toBe("ended");
  });

  it("releases the microphone when the connection drops or another call comes in", async () => {
    const a = await setup();
    a.ws.close();
    expect([a.call.state, a.audio.stopped]).toEqual(["ended", true]);
    const b = await setup();
    b.audio.h.onInterrupted();
    expect([b.call.state, b.audio.stopped]).toEqual(["ended", true]);
  });

  it("reports a failed connection once and releases the microphone", async () => {
    const { ws, started, errors, audio, call } = await setup(false);
    ws.onerror();
    ws.close();
    await expect(started).rejects.toMatchObject({ code: "CONNECTION_FAILED" });
    expect(errors).toEqual(["CONNECTION_FAILED"]);
    expect([call.state, audio.stopped]).toEqual(["ended", true]);
  });

  it("gives up after 15 seconds without a connection", async () => {
    const { started, errors } = await setup(false);
    vi.advanceTimersByTime(15_000);
    await expect(started).rejects.toMatchObject({ code: "CONNECTION_FAILED" });
    expect(errors).toHaveLength(1);
  });

  it("ending while connecting is not an error", async () => {
    const { call, started, errors, audio } = await setup(false);
    call.end();
    await started;
    expect([errors, call.state, audio.stopped]).toEqual([[], "ended", true]);
  });

  it("opens no session when the microphone is refused", async () => {
    const fetchFn = vi.fn();
    const audio = new FakeAudio();
    audio.denied = true;
    const call = new VeycallCall(new VeycallApi({ agentId: "a" }, fetchFn), audio);
    await expect(call.start()).rejects.toMatchObject({ code: "CALL_FAILED" });
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe("api", () => {
  it("gives the server's error code", async () => {
    const f = async () => new Response(JSON.stringify({ error: { code: "ORIGIN_NOT_ALLOWED", message: "no" } }), { status: 403 });
    await expect(new VeycallApi({ agentId: "a" }, f as typeof fetch).agent()).rejects.toMatchObject({ code: "ORIGIN_NOT_ALLOWED", status: 403 });
  });
  it("says when there is no network", async () => {
    const f = async () => Promise.reject(new TypeError("x"));
    await expect(new VeycallApi({ agentId: "a" }, f as typeof fetch).agent()).rejects.toMatchObject({ code: "NETWORK" });
  });
});

describe("sound", () => {
  it("keeps the signal through PCM", () => {
    const pcm = floatToPcm16(new Float32Array([0, 1, -1, 0.5, 2]));
    expect([...new Int16Array(pcm)]).toEqual([0, 32767, -32768, 16383, 32767]);
    const back = base64ToFloat(btoa(String.fromCharCode(...new Uint8Array(pcm))));
    expect(back[3]).toBeCloseTo(0.5, 3);
    expect(back[2]).toBe(-1);
  });
  it("resamples to the asked length", () => {
    expect(resample(new Float32Array(960), 48000, 16000)).toHaveLength(320);
    expect([...resample(new Float32Array([0, 1]), 1, 2)]).toEqual([0, 0.5, 1, 1]);
  });
  it("reads the rate", () => expect([rateOf("audio/pcm;rate=16000"), rateOf("audio/pcm")]).toEqual([16000, 24000]));
});

describe("lines", () => {
  it("replaces the partial line of the same speaker", () => {
    let l = addLine([], { speaker: "user", text: "he", final: false });
    l = addLine(l, { speaker: "agent", text: "a", final: false });
    l = addLine(l, { speaker: "user", text: "hello", final: true });
    expect(l.map((x) => x.text)).toEqual(["hello", "a"]);
    expect(addLine(l, { speaker: "user", text: "again", final: false })).toHaveLength(3);
  });
  it("shows a sent message once, and the same text written twice, twice", () => {
    const m = (id: string, text = "ok"): ChatMessage => ({ id, from: "visitor", text, at: "" });
    expect(mergeMessages([m("local-1")], [])).toHaveLength(1);
    expect(mergeMessages([m("local-1")], [m("a")])).toHaveLength(1);
    expect(mergeMessages([m("a"), m("local-2")], [m("a")])).toHaveLength(2);
    expect(mergeMessages([m("a"), m("local-2")], [m("a"), m("b")]).map((x) => x.id)).toEqual(["a", "b"]);
  });
});
