import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { VeycallApi, VeycallError, newVisitorId, type ChatMessage, type PublicAgent, type VeycallConfig } from "./api";
import { VeycallCall, type CallState, type Transcript } from "./call";
import { NativeAudio } from "./native-audio";

const useApi = ({ agentId, appId, apiUrl }: VeycallConfig) =>
  useMemo(() => new VeycallApi({ agentId, appId, apiUrl }), [agentId, appId, apiUrl]);

const asError = (e: unknown) => (e instanceof VeycallError ? e : new VeycallError("UNKNOWN", String(e)));

/** The agent's public details: name, photo, greeting, whether it can take calls and messages now. */
export function useVeycallAgent(config: VeycallConfig) {
  const api = useApi(config);
  const [agent, setAgent] = useState<PublicAgent | null>(null);
  const [error, setError] = useState<VeycallError | null>(null);
  useEffect(() => {
    let on = true;
    setAgent(null);
    setError(null);
    api.agent().then(
      (a) => on && setAgent(a),
      (e: unknown) => on && setError(asError(e)),
    );
    return () => {
      on = false;
    };
  }, [api]);
  return { agent, error };
}

/** A voice call with the agent. The call ends when the component goes away. */
export function useVeycallCall(config: VeycallConfig & { /** Loudspeaker (default) or earpiece, on iPhone. */ speaker?: boolean }) {
  const api = useApi(config);
  const { speaker = true } = config;
  const call = useRef<VeycallCall | null>(null);
  const [state, setState] = useState<CallState>("idle");
  const [transcript, setTranscript] = useState<Transcript[]>([]);
  const [muted, setMutedState] = useState(false);
  const [error, setError] = useState<VeycallError | null>(null);

  const start = useCallback(async () => {
    if (call.current && call.current.state !== "ended") return;
    setTranscript([]);
    setError(null);
    setMutedState(false);
    const c: VeycallCall = new VeycallCall(api, new NativeAudio(speaker), {
      onState: (s) => call.current === c && setState(s),
      onError: (e) => call.current === c && setError(e),
      onTranscript: (line) => call.current === c && setTranscript((all) => addLine(all, line)),
    });
    call.current = c;
    // The error is already in `error`.
    await c.start().catch(() => undefined);
  }, [api, speaker]);

  const end = useCallback(() => call.current?.end(), []);
  const sendText = useCallback((text: string) => call.current?.sendText(text), []);
  const setMuted = useCallback((m: boolean) => {
    call.current?.setMuted(m);
    setMutedState(m);
  }, []);

  // Another agent or the screen closed: hang up.
  useEffect(
    () => () => {
      call.current?.end();
    },
    [api],
  );

  return { state, transcript, muted, error, start, end, setMuted, sendText };
}

/** A partial line replaces the previous partial line of the same speaker. */
export function addLine(all: Transcript[], line: Transcript): Transcript[] {
  for (let i = all.length - 1; i >= 0 && i >= all.length - 2; i--)
    if (all[i]!.speaker === line.speaker && !all[i]!.final) return all.map((l, j) => (j === i ? line : l));
  return [...all, line];
}

/** Same shape as AsyncStorage: pass it to keep the conversation after the app is closed. */
export interface VeycallStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<unknown>;
}

/**
 * The server's messages, then the ones still being sent. A sent message leaves once the server
 * shows one more of the same text (so writing "ok" twice shows it twice).
 */
export function mergeMessages(now: ChatMessage[], lines: ChatMessage[]): ChatMessage[] {
  const count = (all: ChatMessage[], text: string) => all.filter((m) => m.from === "visitor" && !isLocal(m) && m.text === text).length;
  return [...lines, ...now.filter((m) => isLocal(m) && count(lines, m.text) <= count(now, m.text))];
}

const isLocal = (m: ChatMessage) => m.id.startsWith("local-");

const POLL_MS = 5_000;

/** A written chat with the agent. Messages the business writes by hand arrive here too. */
export function useVeycallChat(
  config: VeycallConfig & { storage?: VeycallStorage; contact?: { name?: string; email?: string; phone?: string } },
) {
  const api = useApi(config);
  const { agentId, storage } = config;
  const contact = useRef(config.contact);
  contact.current = config.contact;
  const [visitorId, setVisitorId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<VeycallError | null>(null);

  useEffect(() => {
    let on = true;
    const key = `veycall.visitor.${agentId}`;
    setVisitorId(null);
    setMessages([]);
    void (async () => {
      const saved = await storage?.getItem(key).catch(() => null);
      const id = saved && /^[a-f0-9]{32}$/.test(saved) ? saved : newVisitorId();
      if (id !== saved) await storage?.setItem(key, id).catch(() => undefined);
      if (on) setVisitorId(id);
    })();
    return () => {
      on = false;
    };
  }, [agentId, storage]);

  const refresh = useCallback(async () => {
    if (!visitorId) return;
    const { messages: lines } = await api.messages(visitorId);
    setMessages((now) => mergeMessages(now, lines));
  }, [api, visitorId]);

  useEffect(() => {
    if (!visitorId) return;
    // A missed poll is caught by the next one.
    const poll = () => void refresh().catch(() => undefined);
    poll();
    const timer = setInterval(poll, POLL_MS);
    return () => clearInterval(timer);
  }, [refresh, visitorId]);

  const send = useCallback(
    async (text: string) => {
      const clean = text.trim();
      if (!clean || !visitorId) return false;
      const id = newVisitorId();
      const local: ChatMessage = { id: `local-${id}`, from: "visitor", text: clean, at: new Date().toISOString() };
      setMessages((now) => [...now, local]);
      setSending(true);
      setError(null);
      try {
        await api.sendMessage(visitorId, id, clean, contact.current);
      } catch (e) {
        setMessages((now) => now.filter((m) => m.id !== local.id));
        setError(asError(e));
        return false;
      } finally {
        setSending(false);
      }
      await refresh().catch(() => undefined);
      return true;
    },
    [api, refresh, visitorId],
  );

  return { messages, sending, error, ready: visitorId !== null, send };
}
