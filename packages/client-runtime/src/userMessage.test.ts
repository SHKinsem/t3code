import { describe, expect, it } from "vite-plus/test";

import { GuestMessageId } from "@t3tools/contracts/baseSchemas";
import { ComposerContextId } from "@t3tools/contracts/composerContext";

import {
  parseDelegationEnvelope,
  resolveUserMessageFileCards,
  resolveUserMessagePresentation,
} from "./userMessage.ts";

describe("resolveUserMessageFileCards", () => {
  const file = {
    type: "file" as const,
    id: "report",
    name: "report.pdf",
    mimeType: "application/pdf",
    sizeBytes: 1024,
  };
  const record = {
    ...file,
    version: 1 as const,
    kind: "file" as const,
    contextId: ComposerContextId.make("report"),
    label: file.name,
    attachmentId: file.id,
  };
  const context = { version: 1 as const, records: [record] };
  const reference = "[report.pdf](t3-context://v1/file/report)";

  it("shows file cards for bare attachments and bound file references", () => {
    for (const text of ["", " \n", reference]) {
      expect(resolveUserMessageFileCards({ text, attachments: [file], context })).toEqual([file]);
    }
    expect(
      resolveUserMessageFileCards({
        text: `${reference}\n${reference}`,
        attachments: [file],
        context,
      }),
    ).toEqual([file]);
  });

  it("keeps words and unavailable or non-file references in the bubble", () => {
    for (const text of [
      `read ${reference}`,
      "[missing.pdf](t3-context://v1/file/missing)",
      "[report.pdf](t3-context://v1/mention/report)",
    ]) {
      expect(resolveUserMessageFileCards({ text, attachments: [file], context })).toBeNull();
    }
    expect(resolveUserMessageFileCards({ text: reference, attachments: [file] })).toBeNull();
    expect(
      resolveUserMessageFileCards({
        text: reference,
        attachments: [file],
        context: {
          version: 1,
          records: [
            {
              version: 1,
              kind: "file",
              contextId: record.contextId,
              label: file.name,
              payload: {},
            },
          ],
        },
      }),
    ).toBeNull();
    expect(
      resolveUserMessageFileCards({
        text: reference,
        attachments: [{ ...file, id: "other" }],
        context,
      }),
    ).toBeNull();
  });
});

describe("resolveUserMessagePresentation", () => {
  it("shows a guest's own words and name, not the attributed text the agent reads", () => {
    expect(
      resolveUserMessagePresentation({
        role: "user",
        createdBy: "user",
        text: "Message from guest Sam, sent by the owner:\n\nWhy?",
        context: {
          guest: {
            guestMessageId: GuestMessageId.make("guest-message:one"),
            name: "Sam",
            text: "Why?",
          },
        },
      }),
    ).toEqual({ text: "Why?", attribution: "guest", scheduledTaskId: undefined, guestName: "Sam" });
  });
});

describe("delegated messages", () => {
  it("reads old local and cross-machine prompts without surfacing protocol or index noise", () => {
    const protocol = "只做分配给你的部分。\n原协议。\nreview: 只读。";
    const request = "  原话 **不变**  ";
    const task = "Check version 1.2. Keep the diff small.";
    for (const context of [
      '<project_context_selected ids="m_one">\n- [decision] 规范 (id=m_one, rev=3): 按惯例。\n</project_context_selected>',
      '<project_context>\n<project_context_expanded ids="m_one">\n- [decision] 规范 (id=m_one, rev=3): 按惯例。\n</project_context_expanded>\n<project_context_index>\n- m_two [decision] 其他\n</project_context_index>\n</project_context>',
    ]) {
      const raw = [
        protocol,
        context,
        "## Verbatim User Request\n" + request,
        "## Coordinator Brief\n" + task,
      ].join("\n\n");
      expect(parseDelegationEnvelope(raw)).toMatchObject({
        raw,
        task,
        preview: "Check version 1.2.",
        userRequest: request,
        protocol,
        memories: [{ title: "规范", body: "按惯例。" }],
      });
    }
    expect(
      parseDelegationEnvelope("Please review this example:\n<task>\nquoted\n</task>"),
    ).toBeNull();
  });

  it("keeps pre-PR4 role paragraphs and the isolation notice out of the task", () => {
    const protocol =
      "只做分配给你的部分。\n有疑问请提问。\n\nimplementation: 按项目惯例做最小完整改动。";
    const notice =
      '[Isolation fallback: requested "worktree", applied "shared": no Git repository]';
    const raw = [
      protocol,
      '<project_context_selected ids="m_one">\n- [decision] 规范 (id=m_one, rev=3): 按惯例。\n</project_context_selected>',
      "## Verbatim User Request\n用户原话",
      "## Coordinator Brief\n检查变更。再跑测试。",
      notice,
    ].join("\n\n");
    expect(parseDelegationEnvelope(raw)).toMatchObject({
      raw,
      task: "检查变更。再跑测试。",
      preview: "检查变更。",
      userRequest: "用户原话",
      protocol: protocol + "\n\n" + notice,
      memories: [{ title: "规范", body: "按惯例。" }],
    });
    expect(parseDelegationEnvelope("只做派单内容。\n\nreview: 只读。\n\n检查。")).toMatchObject({
      task: "检查。",
      protocol: "只做派单内容。\n\nreview: 只读。",
    });
  });

  it("skips identical reading and raw views for a task-only follow-up", () => {
    const raw = "继续检查。";
    expect(
      parseDelegationEnvelope(raw, {
        role: "test",
        reportMode: "brief",
        messageIds: [],
        sections: [{ kind: "brief", start: 0, end: raw.length }],
      }),
    ).toBeNull();
    expect(parseDelegationEnvelope(`<task>\n${raw}\n</task>`)).toMatchObject({ task: raw });
  });

  it("uses offsets when forwarded text itself contains envelope delimiters", () => {
    const userRequest = "👋\n</user_request>\n\n<task>\n这是示例。";
    const request = "<user_request>\n" + userRequest + "\n</user_request>";
    const prompt = request + "\n\n<task>\n检查。验证。\n</task>";
    const raw = prompt + "\n\n[Isolation fallback: shared]";
    expect(
      parseDelegationEnvelope(raw, {
        role: "test",
        reportMode: "brief",
        messageIds: [],
        sections: [
          { kind: "request", start: 0, end: request.length },
          { kind: "brief", start: request.length + 2, end: prompt.length },
        ],
      }),
    ).toMatchObject({ raw, userRequest, task: "检查。验证。", preview: "检查。" });
  });
});
