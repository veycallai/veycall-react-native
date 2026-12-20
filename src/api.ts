// The public VeyCall API, as used by a website's widget: no key, only the agent's id.

export const DEFAULT_API_URL = "https://api.veycall.com";

export interface VeycallConfig {
  /** Your agent's id, from its Install page in VeyCall. The agent must be published. */
  agentId: string;
  /**
   * Your app's id, like "com.example.shop". Only needed when the agent has a list of allowed
   * websites: add the same id to that list.
   */
  appId?: string;
  apiUrl?: string;
}

export interface PublicAgent {
  id: string;
  name: string;
  avatar: string | null;
  language: string;
  greeting: string | null;
  theme: Record<string, string>;
  /** "Powered by VeyCall" must be shown while true. */
  branding: boolean;
  accepting_calls: boolean;
  accepting_messages: boolean;
}

export interface ChatMessage {
  id: string;
  from: "visitor" | "agent" | "team";
  text: string;
  at: string;
}

export interface ChatReply {
  status: "reply" | "handoff" | "pending_approval" | "ignored" | "pending";
  reply?: string | null;
}

export class VeycallError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 0,
  ) {
    super(message);
    this.name = "VeycallError";
  }
}

export class VeycallApi {
  private readonly base: string;

  constructor(
    private readonly config: VeycallConfig,
    private readonly fetchFn: typeof fetch = (...a) => fetch(...a),
  ) {
    if (!config.agentId) throw new VeycallError("AGENT_ID_MISSING", "agentId is required");
    const url = (config.apiUrl ?? DEFAULT_API_URL).replace(/\/$/, "");
    this.base = `${url}/api/v1/public/agents/${encodeURIComponent(config.agentId)}`;
  }

  agent() {
    return this.request<PublicAgent>("GET", "");
  }

  createSession() {
    return this.request<{ session_id: string; realtime_url: string }>("POST", "/sessions", { source: "app" });
  }

  sendMessage(visitorId: string, messageId: string, text: string, contact: { name?: string; email?: string; phone?: string } = {}) {
    return this.request<ChatReply>("POST", "/chat", { visitor_id: visitorId, message_id: messageId, text, ...contact });
  }

  messages(visitorId: string, after?: string) {
    const q = `?visitor_id=${visitorId}${after ? `&after=${encodeURIComponent(after)}` : ""}`;
    return this.request<{ messages: ChatMessage[]; team: boolean }>("GET", `/chat${q}`);
  }

  private async request<T>(method: string, path: string, body?: object): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchFn(this.base + path, {
        method,
        headers: {
          ...(body ? { "content-type": "application/json" } : {}),
          ...(this.config.appId ? { origin: `https://${this.config.appId}` } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      throw new VeycallError("NETWORK", "Can't reach VeyCall. Check the connection.");
    }
    const json = (await res.json().catch(() => null)) as { data?: T; error?: { code?: string; message?: string } } | null;
    if (!res.ok || json?.data === undefined)
      throw new VeycallError(json?.error?.code ?? "HTTP_ERROR", json?.error?.message ?? `HTTP ${res.status}`, res.status);
    return json.data;
  }
}

/** 32 hex characters: who the conversation belongs to. Not a secret key, only a random id. */
export function newVisitorId() {
  let id = "";
  while (id.length < 32) id += Math.floor(Math.random() * 16).toString(16);
  return id;
}
