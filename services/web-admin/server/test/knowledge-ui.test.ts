import { describe, expect, it } from "vitest";
import {
  audienceText, fileProblem, formatBytes, indexState, knowledgeSearchPath, languageLabel, MAX_UPLOAD_BYTES, sourceLabel, statusLabel, uploadQuery,
} from "@/lib/knowledge";

// Knowledge base page helpers (build plan P2-08).
describe("knowledge base helpers", () => {
  it("names where a document came from", () => {
    expect(sourceLabel({ source_kind: "upload", format: "pdf" })).toBe("PDF");
    expect(sourceLabel({ source_kind: "upload", format: "docx" })).toBe("Word");
    expect(sourceLabel({ source_kind: "web", format: "html" })).toBe("Web page");
    expect(sourceLabel({ source_kind: "text", format: "markdown" })).toBe("Written here");
    expect(sourceLabel({ source_kind: "article", format: "text" })).toBe("Article");
  });

  it("labels languages, statuses and reading state", () => {
    expect(languageLabel("ar")).toBe("Arabic");
    expect(languageLabel("en-GB")).toBe("English");
    expect(languageLabel("mul")).toBe("Arabic and English");
    expect(statusLabel("draft")).toEqual({ label: "Draft", tone: "warning" });
    expect(statusLabel("published").tone).toBe("info");
    expect(indexState({ index_status: "ready", section_count: 1, index_error: null }).label).toBe("1 section");
    expect(indexState({ index_status: "ready", section_count: 7, index_error: null }).label).toBe("7 sections");
    expect(indexState({ index_status: "pending", section_count: 0, index_error: "timeout" }).label).toBe("Retrying");
    expect(indexState({ index_status: "failed", section_count: 0, index_error: "no text" }).tone).toBe("danger");
  });

  it("formats sizes", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2 KB");
    expect(formatBytes(3 * 1024 * 1024)).toBe("3 MB");
  });

  it("says who uses a knowledge set", () => {
    const names = (id: string) => ({ billing_bot: "Billing" }[id] ?? id);
    expect(audienceText({ all_agents: true, copilot: true, agent_ids: [] })).toBe("Every AI agent and agent copilot");
    expect(audienceText({ all_agents: false, copilot: false, agent_ids: ["billing_bot", "sales_bot"] }, names)).toBe("Billing, sales_bot");
    expect(audienceText({ all_agents: false, copilot: true, agent_ids: [] })).toBe("Agent copilot");
    expect(audienceText({ all_agents: false, copilot: false, agent_ids: [] })).toBe("Nobody yet");
  });

  it("checks files before upload", () => {
    expect(fileProblem({ name: "returns.pdf", size: 1000 })).toBeNull();
    expect(fileProblem({ name: "Guide.DOCX", size: 1000 })).toBeNull();
    expect(fileProblem({ name: "old.doc", size: 1000 })).toMatch(/\.docx or PDF/);
    expect(fileProblem({ name: "photo.png", size: 1000 })).toMatch(/PDF, Word/);
    expect(fileProblem({ name: "empty.txt", size: 0 })).toMatch(/empty/);
    expect(fileProblem({ name: "big.pdf", size: MAX_UPLOAD_BYTES + 1 })).toMatch(/10 MB/);
  });

  it("builds upload and search addresses", () => {
    const q = new URLSearchParams(uploadQuery({ name: "سياسة الإرجاع.pdf" }, { collection_id: "c1", title: " Returns ", lang: "auto", publish: true }));
    expect(q.get("file_name")).toBe("سياسة الإرجاع.pdf");
    expect(q.get("title")).toBe("Returns");
    expect(q.get("publish")).toBe("true");
    expect(q.has("lang")).toBe(false);
    expect(new URLSearchParams(uploadQuery({ name: "a.md" }, { collection_id: "c1", lang: "ar", publish: false })).get("lang")).toBe("ar");

    const agent = new URL(`http://x/${knowledgeSearchPath("t1", "refund?", { audience: "agent", agent: "billing_bot" })}`);
    expect(agent.pathname).toBe("/tenants/t1/knowledge/search");
    expect(agent.searchParams.get("q")).toBe("refund?");
    expect(agent.searchParams.get("agent")).toBe("billing_bot");
    expect(agent.searchParams.has("audience")).toBe(false);
    const copilot = new URL(`http://x/${knowledgeSearchPath("t1", "refund", { audience: "copilot" }, 3)}`);
    expect(copilot.searchParams.get("audience")).toBe("copilot");
    expect(copilot.searchParams.get("limit")).toBe("3");
  });
});
