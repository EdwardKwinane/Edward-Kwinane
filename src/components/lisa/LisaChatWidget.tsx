import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { MessageCircle, Send, X, Loader2, Bot, AlertCircle } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { cn } from "@/lib/utils";
import { LISA_CONTACT_URL } from "@/lib/lisa/mockReplies";

type MessageRole = "user" | "assistant";

interface ChatMessage {
  id: string;
  role: MessageRole;
  text: string;
  timestamp: number;
}

type ApiResponse =
  | { kind: "success"; reply: string; retryAfterSeconds: null }
  | { kind: "rate_limited"; retryAfterSeconds: number; error?: string }
  | { kind: "unavailable"; error?: string }
  | { kind: "validation_error"; error?: string };

const INTRO_MESSAGE: ChatMessage = {
  id: "intro",
  role: "assistant",
  text: "Hi! I'm Lisa, Edward Kwinane's AI assistant. How can I help you today?",
  timestamp: 0,
};

const DISCLOSURE_TEXT =
  "I'm an AI assistant. I use approved public information about Edward Kwinane and I may not always get things right. Please don't share sensitive personal information.";

const MAX_MESSAGE_LENGTH = 1000;
/** Client-side display cap. Server also enforces a cap before forwarding upstream. */
const MAX_RENDERED_MESSAGE_CHARS = 6000;
const MAX_VISIBLE_MESSAGES = 60;

function clampForDisplay(text: string): string {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (normalized.length <= MAX_RENDERED_MESSAGE_CHARS) return normalized;
  return `${normalized.slice(0, MAX_RENDERED_MESSAGE_CHARS).trimEnd()}…`;
}

function createId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Session-only identifier used by the server to key n8n's conversation memory.
 * It lives in memory for the lifetime of the page and is never persisted.
 */
function createSessionId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.from(bytes)
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }
  return `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

function formatTime(timestamp: number): string {
  if (!timestamp) return "";
  return new Date(timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function renderMessageText(text: string) {
  // Turn the absolute contact URL into a clickable in-app link; render the
  // rest as plain text.
  const parts = text.split(LISA_CONTACT_URL);
  if (parts.length === 1) return text;
  return parts.map((part, index) => (
    <span key={index}>
      {part}
      {index < parts.length - 1 && (
        <Link
          to="/contact"
          className="font-medium text-accent-dark underline underline-offset-2 hover:text-accent"
        >
          contact page
        </Link>
      )}
    </span>
  ));
}

export function LisaChatWidget() {
  const [isOpen, setIsOpen] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[]>([INTRO_MESSAGE]);
  const [input, setInput] = useState("");
  const [isSending, setIsSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const launcherRef = useRef<HTMLButtonElement>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const wasOpenRef = useRef(false);
  const sessionIdRef = useRef<string | undefined>(undefined);
  if (!sessionIdRef.current) {
    sessionIdRef.current = createSessionId();
  }

  const scrollToBottom = useCallback(() => {
    const reduceMotion =
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    messagesEndRef.current?.scrollIntoView({
      behavior: reduceMotion ? "auto" : "smooth",
      block: "end",
    });
  }, []);

  useEffect(() => {
    const wasOpen = wasOpenRef.current;
    wasOpenRef.current = isOpen;

    if (isOpen) {
      scrollToBottom();
      // Focus the input when opened for keyboard users.
      const timer = window.setTimeout(() => inputRef.current?.focus(), 50);
      return () => window.clearTimeout(timer);
    }
    // Restore focus to the launcher when closed (but not on initial mount).
    if (wasOpen) launcherRef.current?.focus();
  }, [isOpen, scrollToBottom]);

  useEffect(() => {
    if (isOpen) scrollToBottom();
  }, [messages, isSending, error, isOpen, scrollToBottom]);

  // Close on Escape.
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setIsOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOpen]);

  const sendMessage = useCallback(async () => {
    const trimmed = input.trim();
    if (!trimmed || isSending) return;
    if (trimmed.length > MAX_MESSAGE_LENGTH) {
      setError(`Please keep your message under ${MAX_MESSAGE_LENGTH} characters.`);
      return;
    }

    const userMessage: ChatMessage = {
      id: createId(),
      role: "user",
      text: trimmed,
      timestamp: Date.now(),
    };

    setMessages((prev) => [...prev, userMessage].slice(-MAX_VISIBLE_MESSAGES));
    setInput("");
    setError(null);
    setIsSending(true);

    try {
      const response = await fetch("/api/lisa", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message: trimmed,
          sessionId: sessionIdRef.current,
        }),
      });

      let data: ApiResponse | null = null;
      try {
        data = (await response.json()) as ApiResponse;
      } catch {
        data = null;
      }

      if (!response.ok || !data) {
        const retryAfter =
          data && "retryAfterSeconds" in data && typeof data.retryAfterSeconds === "number"
            ? data.retryAfterSeconds
            : null;
        if (response.status === 429 && retryAfter) {
          setError(`Lisa is receiving a lot of messages. Please try again in about ${Math.max(1, Math.ceil(retryAfter / 60))} minute(s).`);
        } else if (response.status === 400) {
          setError(data && "error" in data && data.error ? data.error : "I couldn't send that message. Please try rephrasing it.");
        } else {
          setError("Sorry, I couldn't get a response right now. Please try again in a moment.");
        }
        return;
      }

      if (!data) {
        setError("Sorry, I couldn't get a response right now. Please try again in a moment.");
        return;
      }

      if (data.kind === "success") {
        const assistantMessage: ChatMessage = {
          id: createId(),
          role: "assistant",
          text: clampForDisplay(data.reply),
          timestamp: Date.now(),
        };
        setMessages((prev) => [...prev, assistantMessage].slice(-MAX_VISIBLE_MESSAGES));
      } else if (data.kind === "rate_limited") {
        const seconds = data.retryAfterSeconds ?? 60;
        setError(`Please wait about ${Math.max(1, Math.ceil(seconds / 60))} minute(s) before sending another message.`);
      } else {
        setError("Sorry, Lisa is temporarily unavailable. Please try again later or use the contact page.");
      }
    } catch {
      setError("I couldn't connect right now. Please check your connection and try again.");
    } finally {
      setIsSending(false);
      // Re-focus input after send on desktop.
      window.setTimeout(() => inputRef.current?.focus(), 50);
    }
  }, [input, isSending]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void sendMessage();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void sendMessage();
    }
  };

  return (
    <div className="pointer-events-none fixed bottom-5 right-5 z-50 flex flex-col items-end gap-3 sm:bottom-6 sm:right-6">
      {/* Chat panel */}
      {isOpen && (
        <div
          id="lisa-chat-window"
          role="dialog"
          aria-label="Chat with Lisa"
          aria-modal="false"
          className="pointer-events-auto flex h-[min(32rem,calc(100vh-7.5rem))] w-[min(24rem,calc(100vw-2.5rem))] flex-col overflow-hidden rounded-2xl border border-surface-pale3 bg-surface-alt shadow-[0_24px_60px_rgba(13,13,91,0.18)]"
        >
          {/* Header */}
          <div className="flex items-center justify-between gap-3 border-b border-surface-pale3 bg-navy px-4 py-3 text-white">
            <div className="flex min-w-0 items-center gap-3">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-white/10 ring-1 ring-white/20">
                <Bot className="h-5 w-5 text-white" aria-hidden="true" />
              </span>
              <div className="min-w-0">
                <p className="truncate font-heading text-sm font-semibold text-white">
                  Lisa — AI Assistant
                </p>
                <p className="truncate font-technical text-[10px] font-semibold uppercase tracking-tech text-white/70">
                  Edward Kwinane&rsquo;s AI assistant
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setIsOpen(false)}
              className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-white/80 transition-colors hover:bg-white/10 hover:text-white focus-ring"
              aria-label="Close chat"
            >
              <X className="h-5 w-5" aria-hidden="true" />
            </button>
          </div>

          {/* Disclosure */}
          <div className="border-b border-surface-pale3 bg-surface-pale px-4 py-2.5">
            <p className="text-[11px] leading-relaxed text-ink/70">
              <span className="font-semibold text-ink/80">AI disclosure:</span> {DISCLOSURE_TEXT}
            </p>
          </div>

          {/* Messages */}
          <div className="flex-1 overflow-y-auto px-4 py-4">
            <div className="flex flex-col gap-3" aria-live="polite" aria-relevant="additions">
              {messages.map((msg) => {
                const isUser = msg.role === "user";
                return (
                  <div
                    key={msg.id}
                    className={cn("flex", isUser ? "justify-end" : "justify-start")}
                  >
                    <div
                      className={cn(
                        "max-w-[85%] rounded-2xl px-3.5 py-2.5 text-sm leading-relaxed",
                        isUser
                          ? "rounded-br-md bg-primary text-white"
                          : "rounded-bl-md border border-surface-pale3 bg-surface-pale text-ink"
                      )}
                    >
                      <p className="whitespace-pre-wrap break-words">{renderMessageText(msg.text)}</p>
                      {msg.timestamp > 0 && (
                        <p
                          className={cn(
                            "mt-1.5 text-[10px]",
                            isUser ? "text-white/70" : "text-ink/50"
                          )}
                        >
                          {formatTime(msg.timestamp)}
                        </p>
                      )}
                    </div>
                  </div>
                );
              })}

              {isSending && (
                <div className="flex justify-start">
                  <div className="inline-flex items-center gap-2 rounded-2xl rounded-bl-md border border-surface-pale3 bg-surface-pale px-3.5 py-2.5 text-sm text-ink/70">
                    <Loader2 className="h-4 w-4 animate-spin text-accent" aria-hidden="true" />
                    <span>Lisa is thinking…</span>
                  </div>
                </div>
              )}
            </div>

            {error && (
              <div
                role="alert"
                className="mt-3 flex items-start gap-2 rounded-xl border border-error/20 bg-error-container/30 px-3 py-2.5 text-xs leading-relaxed text-error"
              >
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <p>{error}</p>
              </div>
            )}
            <div ref={messagesEndRef} />
          </div>

          {/* Input */}
          <div className="border-t border-surface-pale3 bg-surface-alt p-3">
            <form onSubmit={handleSubmit} className="flex items-end gap-2">
              <label htmlFor="lisa-chat-input" className="sr-only">
                Message Lisa
              </label>
              <textarea
                ref={inputRef}
                id="lisa-chat-input"
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={handleKeyDown}
                placeholder="Ask about Edward's services…"
                rows={1}
                maxLength={MAX_MESSAGE_LENGTH}
                className="max-h-28 min-h-[44px] flex-1 resize-none rounded-xl border border-slate-border bg-surface px-3 py-2.5 text-sm text-ink placeholder:text-ink/50 transition-all focus:border-navy focus:shadow-[0_0_0_3px_rgba(254,89,0,0.15)] focus:outline-none disabled:opacity-60"
                disabled={isSending}
              />
              <Button
                type="submit"
                variant="accent"
                size="sm"
                className="h-11 w-11 shrink-0 rounded-xl p-0"
                disabled={isSending || !input.trim()}
                aria-label="Send message"
              >
                {isSending ? (
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Send className="h-4 w-4" aria-hidden="true" />
                )}
              </Button>
            </form>
            <p className="mt-2 text-[10px] leading-relaxed text-ink/55">
              For project or employment enquiries, use the{" "}
              <Link to="/contact" className="font-medium text-accent-dark underline underline-offset-2 hover:text-accent">
                contact page
              </Link>
              .
            </p>
          </div>
        </div>
      )}

      {/* Launcher */}
      <button
        ref={launcherRef}
        type="button"
        onClick={() => setIsOpen((v) => !v)}
        className={cn(
          "pointer-events-auto inline-flex h-14 items-center gap-2.5 rounded-full bg-accent-fill px-5 font-heading text-sm font-semibold text-white shadow-[0_10px_30px_rgba(199,67,0,0.35)] transition-all duration-200 hover:-translate-y-0.5 hover:bg-accent-dark hover:shadow-[0_14px_36px_rgba(199,67,0,0.42)] focus-ring",
          isOpen && "px-4"
        )}
        aria-label={isOpen ? "Close Lisa chat" : "Chat with Lisa"}
        aria-expanded={isOpen}
        aria-controls={isOpen ? "lisa-chat-window" : undefined}
        aria-haspopup="dialog"
      >
        {isOpen ? (
          <X className="h-5 w-5" aria-hidden="true" />
        ) : (
          <MessageCircle className="h-5 w-5" aria-hidden="true" />
        )}
        <span className={cn(isOpen ? "sr-only sm:not-sr-only" : "")}>
          {isOpen ? "Close" : "Chat with Lisa"}
        </span>
      </button>
    </div>
  );
}