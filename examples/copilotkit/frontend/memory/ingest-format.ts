export interface ParsedIngestError {
  code: string;
  reason?: string;
  message: string;
  stage?: string;
  raw?: string;
}

const CODE_MESSAGES: Record<string, string> = {
  REQUEST_ABORTED: "LLM 請求中止或逾時。",
  PROVIDER_UNAVAILABLE: "LLM 供應商暫時無法使用。",
  PROVIDER_AUTH: "LLM 供應商認證失敗，請檢查金鑰或權限。",
  PROVIDER_QUOTA: "LLM 供應商超過速率或配額限制。",
  OUTPUT_TRUNCATED: "LLM 輸出因達到 Max Output Tokens 上限而截斷。",
  OUTPUT_SIZE_LIMIT_EXCEEDED: "LLM 輸出超過最大位元組限制。",
  CALL_BUDGET_EXHAUSTED: "此階段已達 LLM 呼叫次數上限。",
  OUTPUT_INVALID: "LLM 輸出格式不符合 schema 驗證。",
  SPAN_INVALID: "引用片段無法精確對應原文位置。",
  REF_INVALID: "解析結果的引用（ref）驗證失敗。",
  TEMPORAL_INVALID: "時間標記驗證失敗。",
  PERSISTENCE_CONFLICT: "儲存衝突或暫時性資料庫錯誤。",
};

export function parseIngestError(error: string | null | undefined, fallbackMessage?: string): ParsedIngestError | null {
  if (!error && !fallbackMessage) return null;
  if (!error) return { code: "ERROR", message: fallbackMessage! };
  try {
    const parsed = JSON.parse(error) as {
      code?: string;
      stage?: string;
      category?: string;
      message?: string;
      issues?: Array<{ code?: string; details?: { reason?: string } }>;
    };
    const issue = parsed.issues?.[0];
    const code = issue?.code ?? parsed.code ?? "ERROR";
    const reason = issue?.details?.reason ?? (parsed.category === "timeout" ? "timeout" : parsed.category === "aborted" ? "aborted" : undefined);
    const defaultMessage =
      code === "REQUEST_ABORTED" && reason === "timeout"
        ? "LLM 請求逾時（超過模型 timeoutMs），未於時限內完成回應。"
        : CODE_MESSAGES[code] ?? "執行階段驗證失敗。";
    return {
      code,
      reason,
      stage: parsed.stage,
      message: typeof parsed.message === "string" && parsed.message.trim() ? parsed.message : fallbackMessage ?? defaultMessage,
      raw: JSON.stringify(parsed, null, 2),
    };
  } catch {
    return {
      code: error,
      message: fallbackMessage ?? CODE_MESSAGES[error] ?? error,
    };
  }
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = ((ms % 60_000) / 1000).toFixed(0).padStart(2, "0");
  return `${minutes}m ${seconds}s`;
}

export function formatTimestamp(value?: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString(undefined, {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

export function statusTone(status?: string | null): "ok" | "danger" | "warn" | "info" | "neutral" {
  switch (status) {
    case "completed":
    case "accepted":
    case "active":
    case "ok":
      return "ok";
    case "failed":
    case "rejected":
      return "danger";
    case "needs_review":
    case "cancelled":
    case "superseded":
      return "warn";
    case "running":
    case "pending":
    case "generated":
      return "info";
    default:
      return "neutral";
  }
}
