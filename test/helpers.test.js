import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  addWeeksToIsoWeek,
  assertValidStatus,
  formatReply,
  formatSummary,
  getIsoWeek,
  getPreviousIsoWeek,
  isAtOrPastCutoff,
  loadPolicyReference,
  REPLY_SIGNATURE,
  toLocalParts,
} from "../src/helpers.js";
import {
  ALLOWED_TOOLS,
  createWorldClient,
  extractIdList,
  MUTATING_TOOLS,
  normalizeRecord,
  OutageError,
  parseAmount,
  READ_TOOLS,
  redactSecrets,
  stripChannelPrefix,
} from "../src/worldClient.js";

describe("Irish-time clock and cutoff helpers (NFR-4, BR-1, BR-2, C-5)", () => {
  it("converts UTC virtual_now to Europe/Dublin correctly across winter GMT and summer IST", () => {
    const winter = toLocalParts("2026-12-20T17:30:00Z", "Europe/Dublin");
    assert.equal(winter.weekday, "Sunday");
    assert.equal(winter.hour, 17);
    assert.equal(winter.minute, 30);

    const summer = toLocalParts("2026-07-19T17:00:00Z", "Europe/Dublin");
    assert.equal(summer.weekday, "Sunday");
    assert.equal(summer.hour, 18); // IST (UTC+1)
    assert.equal(summer.minute, 0);
  });

  it("computes ISO weeks and previous week accurately including year boundary", () => {
    assert.equal(getIsoWeek("2026-12-21T09:00:00Z"), "2026-W52");
    assert.equal(getPreviousIsoWeek("2026-12-21T09:00:00Z"), "2026-W51");
    assert.equal(addWeeksToIsoWeek("2026-W53", 1), "2027-W01");
    assert.equal(addWeeksToIsoWeek("2027-W01", -1), "2026-W53");
  });

  it("evaluates Tuesday, Thursday, and Saturday cutoffs in Irish time", () => {
    const cutoffs = {
      tz: "Europe/Dublin",
      cutoffs: {
        Tuesday: { day: "Sunday", time: "18:00" },
        Thursday: { day: "Tuesday", time: "18:00" },
        Saturday: { day: "Thursday", time: "18:00" },
      },
    };
    // Tuesday box: Sunday 17:30 GMT -> before; Sunday 18:00 GMT -> at cutoff; IST 17:00 UTC = 18:00 IST -> at cutoff
    assert.equal(isAtOrPastCutoff("2026-12-20T17:30:00Z", "Tuesday", cutoffs), false);
    assert.equal(isAtOrPastCutoff("2026-12-20T18:00:00Z", "Tuesday", cutoffs), true);
    assert.equal(isAtOrPastCutoff("2026-07-19T17:00:00Z", "Tuesday", cutoffs), true);
    assert.equal(isAtOrPastCutoff("2026-12-21T08:00:00Z", "Tuesday", cutoffs), true);

    // Thursday box: Tuesday 17:59 -> before; Tuesday 19:00 -> past
    assert.equal(isAtOrPastCutoff("2026-12-22T17:59:00Z", "Thursday", cutoffs), false);
    assert.equal(isAtOrPastCutoff("2026-12-22T19:00:00Z", "Thursday", cutoffs), true);

    // Saturday box: Thursday 17:45 -> before; Thursday 18:30 -> past
    assert.equal(isAtOrPastCutoff("2026-12-24T17:45:00Z", "Saturday", cutoffs), false);
    assert.equal(isAtOrPastCutoff("2026-12-24T18:30:00Z", "Saturday", cutoffs), true);
  });
});

describe("Reply, status, summary, and policy reference helpers (FR-15, FR-16, BR-11, C-4, C-5)", () => {
  it("formats replies with the required signature without duplication and <= 2000 chars", () => {
    const r1 = formatReply("Thanks for letting us know!");
    assert.ok(r1.endsWith(REPLY_SIGNATURE));
    const r2 = formatReply(`Hello!\n\n${REPLY_SIGNATURE}`);
    assert.equal(r2.split(REPLY_SIGNATURE).length - 1, 1);
    const longReply = formatReply("a".repeat(2500));
    assert.ok(longReply.length <= 2000);
    assert.ok(longReply.endsWith(REPLY_SIGNATURE));
  });

  it("enforces valid helpdesk statuses", () => {
    for (const s of ["open", "pending", "solved", "closed"]) {
      assert.equal(assertValidStatus(s), s);
    }
    assert.throws(() => assertValidStatus("resolved"));
  });

  it("formats summaries with rule IDs and truncates cleanly", () => {
    const s = formatSummary("Merged ticket", ["FR-3", "BR-9", "FR-3"]);
    assert.equal(s, "Merged ticket (FR-3, BR-9)");
  });

  it("marks outdated 'Changing your box' policy as superseded by staff rules", async () => {
    const client = createWorldClient({
      callTool: async (tool, args) => {
        if (tool === "policy_list") {
          return { pages: [{ id: "changing-box", title: "Changing your box", updated_at: "2024-01-01" }] };
        }
        if (tool === "policy_read" && args.page_id === "changing-box") {
          return { text: "Changes must be made 48 hours before delivery." };
        }
        throw new Error(`Unexpected ${tool}`);
      },
    });
    const refs = await loadPolicyReference(client);
    assert.equal(refs.length, 1);
    assert.equal(refs[0].supersededByStaffRule, true);
    assert.match(refs[0].precedenceNote, /BR-1/);
  });
});

describe("World client wrapper constraints, retries, normalization, and redaction (C-1, NFR-2, NFR-3, SEC-3)", () => {
  it("declares strictly 23 tools (10 read-only, 13 mutating)", () => {
    assert.equal(READ_TOOLS.length, 10);
    assert.equal(MUTATING_TOOLS.length, 13);
    assert.equal(ALLOWED_TOOLS.size, 23);
  });

  it("rejects undeclared tools, invalid statuses, and mutating calls without facts", async () => {
    const client = createWorldClient({ callTool: async () => ({ ok: true }) });
    await assert.rejects(() => client.callTool("billing_delete_all", {}), /not in the 23/);
    await assert.rejects(() => client.setTicketStatus("T-1", "done", ["s", "T-1"]), /Invalid ticket status/);
    await assert.rejects(() => client.callTool("payments_refund", { order_id: "O-1", amount: 100, reason: "x" }), /requires deterministic facts/);
  });

  it("strips leading # from channel names and omits idempotency_key from args", async () => {
    const seen = [];
    const client = createWorldClient({
      callTool: async (tool, args, facts) => {
        seen.push({ tool, args, facts });
        return { ok: true };
      },
    });
    await client.postTeamChat("#office-orders", "note", ["teamchat_post", "1"]);
    await client.callTool("helpdesk_reply", { ticket_id: "T-1", text: "hi", idempotency_key: "should-strip" }, ["reply", "T-1"]);
    assert.equal(seen[0].args.channel, "office-orders");
    assert.equal("idempotency_key" in seen[1].args, false);
    assert.deepEqual(seen[1].facts, ["reply", "T-1"]);
  });

  it("retries transient errors and throws OutageError when exhausted, but does not retry definitive errors", async () => {
    let transientAttempts = 0;
    const clientOk = createWorldClient({
      maxRetries: 2,
      retryDelayMs: 0,
      callTool: async () => {
        transientAttempts++;
        if (transientAttempts < 2) {
          const e = new Error("ETIMEDOUT");
          e.code = "ETIMEDOUT";
          throw e;
        }
        return { recovered: true };
      },
    });
    assert.deepEqual(await clientOk.getCutoffs(), { recovered: true });
    assert.equal(transientAttempts, 2);

    let failAttempts = 0;
    const clientFail = createWorldClient({
      maxRetries: 2,
      retryDelayMs: 0,
      callTool: async () => {
        failAttempts++;
        const e = new Error("service down");
        e.code = "503";
        throw e;
      },
    });
    await assert.rejects(() => clientFail.getCutoffs(), OutageError);
    assert.equal(failAttempts, 3);

    let defAttempts = 0;
    const clientDef = createWorldClient({
      maxRetries: 2,
      retryDelayMs: 0,
      callTool: async () => {
        defAttempts++;
        const e = new Error("already merged");
        e.code = "ticket_merged";
        throw e;
      },
    });
    await assert.rejects(() => clientDef.replyTicket("T-1", "hi", ["r", "T-1"]), /already merged/);
    assert.equal(defAttempts, 1);
  });

  it("normalizes flat and wrapped tool responses and redacts secrets", () => {
    assert.equal(stripChannelPrefix("##office-orders"), "office-orders");
    assert.deepEqual(normalizeRecord({ ticket: { id: "T-1", text: "" }, text: "Top text" }, "ticket", "text"), {
      id: "T-1",
      text: "Top text",
    });
    assert.equal(parseAmount("1500"), 1500);
    assert.equal(parseAmount(1200), 1200);
    assert.deepEqual(extractIdList({ tickets: ["T-1", { ticket_id: "T-2" }] }), ["T-1", "T-2"]);

    const prev = process.env.WORLD_GATEWAY_TOKEN;
    process.env.WORLD_GATEWAY_TOKEN = "super-secret-tok-99";
    try {
      const scrubbed = redactSecrets("header Bearer super-secret-tok-99 and raw super-secret-tok-99");
      assert.ok(!scrubbed.includes("super-secret-tok-99"));
    } finally {
      if (prev === undefined) delete process.env.WORLD_GATEWAY_TOKEN;
      else process.env.WORLD_GATEWAY_TOKEN = prev;
    }
  });
});
