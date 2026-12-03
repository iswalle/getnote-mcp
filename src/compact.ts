const compactDataBytes = 18 * 1024;
export const compactResultBytes = 40 * 1024;

export function verifyCompact(body: unknown, requested: unknown): void {
  if (requested !== "compact") return;
  const envelope = body as { meta?: { capabilities?: string[] }; data?: Record<string, unknown> };
  const data = envelope.data;
  if (!envelope.meta?.capabilities?.includes("response.compact.v1") || !data ||
      data.response_mode !== "compact" || data.max_response_bytes !== compactDataBytes ||
      data.response_budget_scope !== "data_utf8_json") {
    throw new Error("server did not acknowledge response.compact.v1; do not retry without compact");
  }
  if (Buffer.byteLength(JSON.stringify(data), "utf8") > compactDataBytes) {
    throw new Error("server exceeded compact UTF-8 data budget");
  }
}

// Count the final tool result, including escaping in the text content.
export function compactToolResult(value: unknown) {
  const result = { content: [{ type: "text" as const, text: JSON.stringify(value) }] };
  if (Buffer.byteLength(JSON.stringify(result), "utf8") <= compactResultBytes) return result;
  return {
    isError: true,
    content: [{ type: "text" as const, text: JSON.stringify({
      error: true, reason: "compact_response_too_large", retryable: false,
      message: "本次结果未读完。批量长笔记按原ID用get_note_outline/read_note_section；列表缩小page_size、保留全部筛选并移除cursor/page重新开始后按ID去重；搜索缩小top_k并保留范围。不要提高预算或回退到全文。",
    }) }],
  };
}
