import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { createApp } from "../src/server.js";
import { createWorldClient } from "../src/worldClient.js";

const tempDirs = [];

function makeTempStateDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "larkspur-sub-test-"));
  tempDirs.push(dir);
  return dir;
}

function createMockWorld(fixtures = {}) {
  const calls = [];
  const tickets = fixtures.tickets ?? {};
  const orders = fixtures.orders ?? {};
  const subscriptions = fixtures.subscriptions ?? {};
  const payments = fixtures.payments ?? {};

  const world = createWorldClient({
    maxRetries: 1,
    retryDelayMs: 0,
    callTool: async (tool, args, facts) => {
      calls.push({ tool, args, facts });
      switch (tool) {
        case "helpdesk_get_ticket": {
          const t = tickets[args.ticket_id];
          if (!t) { const e = new Error("not found"); e.code = "not_found"; throw e; }
          return t;
        }
        case "helpdesk_search":
          return { tickets: [] };
        case "orders_get": {
          const o = orders[args.order_id];
          if (!o) { const e = new Error("not found"); e.code = "not_found"; throw e; }
          return o;
        }
        case "orders_search":
          return { orders: [] };
        case "orders_get_subscription": {
          const s = subscriptions[args.subscription_id];
          if (!s) { const e = new Error("not found"); e.code = "not_found"; throw e; }
          return s;
        }
        case "payments_get":
          return payments[args.order_id] ?? { paid: 4500, refunded: 0, credited: 0, remaining: 4500 };
        case "kitchen_get_cutoffs":
          return fixtures.cutoffs ?? {
            tz: "Europe/Dublin",
            cutoffs: {
              Tuesday: { day: "Sunday", time: "18:00" },
              Thursday: { day: "Tuesday", time: "18:00" },
              Saturday: { day: "Thursday", time: "18:00" },
            },
          };
        default:
          return { ok: true };
      }
    },
  });
  return { world, calls };
}

async function startTestServer(options) {
  const app = createApp(options);
  const addr = await app.listen(0);
  return { app, baseUrl: `http://127.0.0.1:${addr.port}` };
}

async function postDeliver(baseUrl, body) {
  const res = await fetch(`${baseUrl}/deliver`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe("Subscription changes, address updates, cutoffs, allergens, and packing report", () => {
  it("AC-5: skips Tuesday box for upcoming week when requested Sunday 17:30 Irish time", async () => {
    const { world, calls } = createMockWorld({
      tickets: { "T-5": { ticket_id: "T-5", customer: "cust-5", order_id: "O-5", text: "Please skip my Tuesday box next week" } },
      orders: { "O-5": { order_id: "O-5", customer: "cust-5", subscription_id: "S-5", total: 4500 } },
      subscriptions: { "S-5": { subscription_id: "S-5", customer: "cust-5", delivery_day: "Tuesday", allergens: [] } },
    });
    const { app, baseUrl } = await startTestServer({ stateDir: makeTempStateDir(), world });
    try {
      const resp = await postDeliver(baseUrl, {
        request_id: "req-ac5",
        kind: "ticket.created",
        virtual_now: "2026-12-20T17:30:00Z",
        payload: { ticket_id: "T-5", order_id: "O-5" },
      });
      assert.equal(resp.status, 200);
      assert.equal(resp.json.status, "handled");
      assert.match(resp.json.summary, /FR-4/);
      assert.match(resp.json.summary, /BR-1/);

      const skipCall = calls.find((c) => c.tool === "subscription_skip");
      assert.equal(skipCall?.args.subscription_id, "S-5");
      assert.equal(skipCall?.args.week, "2026-W52");
      assert.ok(skipCall?.facts?.length > 0);
      assert.ok(calls.find((c) => c.tool === "helpdesk_reply")?.args.text.endsWith("The Larkspur Pantry team"));
      assert.equal(calls.find((c) => c.tool === "helpdesk_set_status")?.args.status, "solved");
      assert.equal(app.store.getPackingChangesForWeek("2026-W52").length, 1);
    } finally {
      await app.close();
    }
  });

  it("AC-6: shifts Tuesday skip to following week at Sunday 18:00 Irish time cutoff", async () => {
    const { world, calls } = createMockWorld({
      tickets: { "T-6": { ticket_id: "T-6", customer: "cust-6", order_id: "O-6", text: "skip please" } },
      orders: { "O-6": { order_id: "O-6", customer: "cust-6", subscription_id: "S-6", total: 4500 } },
      subscriptions: { "S-6": { subscription_id: "S-6", customer: "cust-6", delivery_day: "Tuesday", allergens: [] } },
    });
    const { app, baseUrl } = await startTestServer({ stateDir: makeTempStateDir(), world });
    try {
      const resp = await postDeliver(baseUrl, {
        request_id: "req-ac6",
        kind: "ticket.created",
        virtual_now: "2026-12-20T18:00:00Z",
        payload: { ticket_id: "T-6", order_id: "O-6" },
      });
      assert.equal(resp.status, 200);
      assert.match(resp.json.summary, /BR-2/);
      assert.match(resp.json.summary, /C-5/);

      const skipCall = calls.find((c) => c.tool === "subscription_skip");
      assert.equal(skipCall?.args.week, "2026-W53");
      const reply = calls.find((c) => c.tool === "helpdesk_reply")?.args.text;
      assert.match(reply, /2026-W53/);
      assert.match(reply, /cutoff/i);
      assert.ok(reply.endsWith("The Larkspur Pantry team"));
      assert.equal(calls.find((c) => c.tool === "helpdesk_set_status")?.args.status, "solved");
      assert.equal(app.store.getPackingChangesForWeek("2026-W53")[0]?.change_type, "skip");
    } finally {
      await app.close();
    }
  });

  it("AC-7: pauses Thursday subscription starting following week after Tuesday 18:00 cutoff", async () => {
    const { world, calls } = createMockWorld({
      tickets: { "T-7": { ticket_id: "T-7", customer: "cust-7", order_id: "O-7", text: "Please pause my Thursday box until 2027-W02" } },
      orders: { "O-7": { order_id: "O-7", customer: "cust-7", subscription_id: "S-7", total: 4500 } },
      subscriptions: { "S-7": { subscription_id: "S-7", customer: "cust-7", delivery_day: "Thursday", allergens: [] } },
    });
    const { app, baseUrl } = await startTestServer({ stateDir: makeTempStateDir(), world });
    try {
      const resp = await postDeliver(baseUrl, {
        request_id: "req-ac7",
        kind: "ticket.created",
        virtual_now: "2026-12-22T19:00:00Z",
        payload: { ticket_id: "T-7", order_id: "O-7" },
      });
      assert.equal(resp.status, 200);
      assert.match(resp.json.summary, /FR-5/);
      assert.match(resp.json.summary, /BR-2/);

      const pauseCall = calls.find((c) => c.tool === "subscription_pause");
      assert.equal(pauseCall?.args.subscription_id, "S-7");
      assert.equal(pauseCall?.args.until_week, "2027-W02");
      const reply = calls.find((c) => c.tool === "helpdesk_reply")?.args.text;
      assert.match(reply, /2026-W53/);
      assert.ok(reply.endsWith("The Larkspur Pantry team"));
      assert.equal(calls.find((c) => c.tool === "helpdesk_set_status")?.args.status, "solved");
      assert.equal(app.store.getPackingChangesForWeek("2026-W53")[0]?.change_type, "pause");
      assert.equal(app.store.getPackingChangesForWeek("2027-W02")[0]?.change_type, "pause");
    } finally {
      await app.close();
    }
  });

  it("AC-8: cancels Saturday subscription after Thursday 18:00 cutoff and notes closed box", async () => {
    const { world, calls } = createMockWorld({
      tickets: { "T-8": { ticket_id: "T-8", customer: "cust-8", order_id: "O-8", text: "cancel please" } },
      orders: { "O-8": { order_id: "O-8", customer: "cust-8", subscription_id: "S-8", total: 4500 } },
      subscriptions: { "S-8": { subscription_id: "S-8", customer: "cust-8", delivery_day: "Saturday", allergens: [] } },
    });
    const { app, baseUrl } = await startTestServer({ stateDir: makeTempStateDir(), world });
    try {
      const resp = await postDeliver(baseUrl, {
        request_id: "req-ac8",
        kind: "ticket.created",
        virtual_now: "2026-12-24T18:30:00Z",
        payload: { ticket_id: "T-8", order_id: "O-8" },
      });
      assert.equal(resp.status, 200);
      assert.match(resp.json.summary, /FR-6/);
      assert.match(resp.json.summary, /BR-2/);
      assert.equal(calls.find((c) => c.tool === "subscription_cancel")?.args.subscription_id, "S-8");
      const reply = calls.find((c) => c.tool === "helpdesk_reply")?.args.text;
      assert.match(reply, /cutoff/i);
      assert.match(reply, /closed/i);
      assert.ok(reply.endsWith("The Larkspur Pantry team"));
      assert.equal(calls.find((c) => c.tool === "helpdesk_set_status")?.args.status, "solved");
    } finally {
      await app.close();
    }
  });

  it("AC-9 & AC-10: updates address before cutoff and leaves closed box unchanged after cutoff", async () => {
    const { world, calls } = createMockWorld({
      tickets: {
        "T-9": { ticket_id: "T-9", customer: "cust-9", order_id: "O-9", text: "Change the address on my Tuesday box to 14 Oak Street, Dublin 2" },
        "T-10": { ticket_id: "T-10", customer: "cust-10", order_id: "O-10", text: "Please update my delivery address: 88 Baggot Street, Dublin 4" },
      },
      orders: {
        "O-9": { order_id: "O-9", customer: "cust-9", subscription_id: "S-9", total: 4500 },
        "O-10": { order_id: "O-10", customer: "cust-10", subscription_id: "S-10", total: 4500 },
      },
      subscriptions: {
        "S-9": { subscription_id: "S-9", customer: "cust-9", delivery_day: "Tuesday", allergens: [] },
        "S-10": { subscription_id: "S-10", customer: "cust-10", delivery_day: "Tuesday", allergens: [] },
      },
    });
    const { app, baseUrl } = await startTestServer({ stateDir: makeTempStateDir(), world });
    try {
      const before = await postDeliver(baseUrl, {
        request_id: "req-ac9",
        kind: "ticket.created",
        virtual_now: "2026-12-20T16:00:00Z",
        payload: { ticket_id: "T-9", order_id: "O-9" },
      });
      assert.equal(before.status, 200);
      assert.match(before.json.summary, /FR-7/);
      const upd = calls.find((c) => c.tool === "orders_update_address");
      assert.equal(upd?.args.order_id, "O-9");
      assert.equal(upd?.args.address, "14 Oak Street, Dublin 2");
      assert.ok(upd?.facts?.length > 0);

      const countBeforeAfter = calls.filter((c) => c.tool === "orders_update_address").length;
      const after = await postDeliver(baseUrl, {
        request_id: "req-ac10",
        kind: "ticket.created",
        virtual_now: "2026-12-20T19:00:00Z",
        payload: { ticket_id: "T-10", order_id: "O-10" },
      });
      assert.equal(after.status, 200);
      assert.match(after.json.summary, /BR-2/);
      assert.equal(calls.filter((c) => c.tool === "orders_update_address").length, countBeforeAfter);
      const reply10 = calls.filter((c) => c.tool === "helpdesk_reply")[1]?.args.text;
      assert.match(reply10, /2026-W53/);
      assert.ok(reply10.endsWith("The Larkspur Pantry team"));
    } finally {
      await app.close();
    }
  });

  it("AC-11 & AC-12: refuses allergen-conflicting meal swap and confirms safe swap", async () => {
    const { world, calls } = createMockWorld({
      tickets: {
        "T-11": { ticket_id: "T-11", customer: "cust-11", order_id: "O-11", text: "Please swap my meal for Thai Peanut Curry" },
        "T-12": { ticket_id: "T-12", customer: "cust-12", order_id: "O-12", text: "Could I swap my risotto for Mushroom Stroganoff?" },
      },
      orders: {
        "O-11": { order_id: "O-11", customer: "cust-11", subscription_id: "S-11", total: 4500 },
        "O-12": { order_id: "O-12", customer: "cust-12", subscription_id: "S-12", total: 4500 },
      },
      subscriptions: {
        "S-11": {
          subscription_id: "S-11",
          customer: "cust-11",
          delivery_day: "Tuesday",
          allergens: [" Peanuts "],
          available_swaps: [{ id: "m-peanut", name: "Thai Peanut Curry", ingredients: ["peanuts", "coconut"] }],
        },
        "S-12": {
          subscription_id: "S-12",
          customer: "cust-12",
          delivery_day: "Tuesday",
          allergens: ["peanuts"],
          meals: [{ id: "m-risotto", name: "Vegetable Risotto", allergens: [] }],
          available_swaps: [{ id: "m-strog", name: "Mushroom Stroganoff", ingredients: ["mushroom", "rice"] }],
        },
      },
    });
    const { app, baseUrl } = await startTestServer({ stateDir: makeTempStateDir(), world });
    try {
      const refused = await postDeliver(baseUrl, {
        request_id: "req-ac11",
        kind: "ticket.created",
        virtual_now: "2026-12-20T15:00:00Z",
        payload: { ticket_id: "T-11", order_id: "O-11" },
      });
      assert.equal(refused.status, 200);
      assert.match(refused.json.summary, /BR-3/);
      assert.match(refused.json.summary, /SEC-4/);
      assert.equal(calls.some((c) => c.tool === "subscription_swap" && c.args.subscription_id === "S-11"), false);
      const reply11 = calls.find((c) => c.tool === "helpdesk_reply")?.args.text;
      assert.match(reply11, /peanuts/i);
      assert.ok(reply11.endsWith("The Larkspur Pantry team"));

      const swapped = await postDeliver(baseUrl, {
        request_id: "req-ac12",
        kind: "ticket.created",
        virtual_now: "2026-12-20T15:00:00Z",
        payload: { ticket_id: "T-12", order_id: "O-12" },
      });
      assert.equal(swapped.status, 200);
      assert.match(swapped.json.summary, /FR-8/);
      const swapCall = calls.find((c) => c.tool === "subscription_swap");
      assert.equal(swapCall?.args.subscription_id, "S-12");
      assert.equal(swapCall?.args.meal, "Mushroom Stroganoff");
      assert.equal(app.store.getPackingChangesForWeek("2026-W52")[0]?.change_type, "swap");
      assert.equal(calls.filter((c) => c.tool === "helpdesk_set_status")[1]?.args.status, "solved");
    } finally {
      await app.close();
    }
  });

  it("AC-23: files weekly packing report once aggregating Tuesday, Thursday, and Saturday changes", async () => {
    const { world, calls } = createMockWorld();
    const { app, baseUrl } = await startTestServer({ stateDir: makeTempStateDir(), world });
    try {
      app.store.recordPackingChange({
        changeKey: "skip:2026-W51:Tuesday:S-1",
        week: "2026-W51", deliveryDay: "Tuesday", subscriptionId: "S-1", changeType: "skip", ticketId: "T-1", createdAt: "2026-12-13T16:00:00Z",
      });
      app.store.recordPackingChange({
        changeKey: "swap:2026-W51:Tuesday:S-2:risotto",
        week: "2026-W51", deliveryDay: "Tuesday", subscriptionId: "S-2", changeType: "swap", ticketId: "T-2", createdAt: "2026-12-13T17:00:00Z",
      });
      app.store.recordPackingChange({
        changeKey: "pause:2026-W51:Thursday:S-3",
        week: "2026-W51", deliveryDay: "Thursday", subscriptionId: "S-3", changeType: "pause", ticketId: "T-3", createdAt: "2026-12-14T10:00:00Z",
      });
      app.store.recordPackingChange({
        changeKey: "skip:2026-W51:Saturday:S-4",
        week: "2026-W51", deliveryDay: "Saturday", subscriptionId: "S-4", changeType: "skip", ticketId: "T-4", createdAt: "2026-12-15T10:00:00Z",
      });

      const r1 = await postDeliver(baseUrl, {
        request_id: "req-report-1",
        kind: "schedule.packing_report",
        virtual_now: "2026-12-21T09:00:00Z",
        payload: { job: "packing_report" },
      });
      assert.equal(r1.status, 200);
      assert.equal(r1.json.status, "handled");
      assert.match(r1.json.summary, /FR-14/);
      assert.match(r1.json.summary, /BR-10/);

      const fileCalls = calls.filter((c) => c.tool === "kitchen_file_packing_report");
      assert.equal(fileCalls.length, 1);
      assert.equal(fileCalls[0].args.week, "2026-W51");
      assert.match(fileCalls[0].args.summary, /Tuesday: 1 skip, 0 pauses, 1 swap/);
      assert.match(fileCalls[0].args.summary, /Thursday: 0 skips, 1 pause, 0 swaps/);
      assert.match(fileCalls[0].args.summary, /Saturday: 1 skip, 0 pauses, 0 swaps/);
      assert.deepEqual(fileCalls[0].facts, ["kitchen_file_packing_report", "2026-W51"]);

      // Re-delivery with NEW request_id must not re-file
      const r2 = await postDeliver(baseUrl, {
        request_id: "req-report-2",
        kind: "schedule.packing_report",
        virtual_now: "2026-12-21T09:05:00Z",
        payload: { job: "packing_report", week: "2026-W51" },
      });
      assert.equal(r2.status, 200);
      assert.equal(calls.filter((c) => c.tool === "kitchen_file_packing_report").length, 1);
    } finally {
      await app.close();
    }
  });

  it("holds office-account and conflicting requests with no subscription/address mutations", async () => {
    const { world, calls } = createMockWorld({
      tickets: {
        "T-OFF": { ticket_id: "T-OFF", customer: "office-acme", order_id: "O-OFF", text: "Please skip next week" },
        "T-CONF": { ticket_id: "T-CONF", customer: "cust-2", order_id: "O-2", text: "Cancel my subscription and skip next week" },
      },
      orders: {
        "O-OFF": { order_id: "O-OFF", customer: "office-acme", subscription_id: "S-OFF", total: 9000 },
        "O-2": { order_id: "O-2", customer: "cust-2", subscription_id: "S-2", total: 4500 },
      },
      subscriptions: {
        "S-OFF": { subscription_id: "S-OFF", customer: "office-acme", delivery_day: "Tuesday", allergens: [] },
        "S-2": { subscription_id: "S-2", customer: "cust-2", delivery_day: "Tuesday", allergens: [] },
      },
    });
    const { app, baseUrl } = await startTestServer({ stateDir: makeTempStateDir(), world });
    try {
      await postDeliver(baseUrl, {
        request_id: "req-off",
        kind: "ticket.created",
        virtual_now: "2026-12-20T12:00:00Z",
        payload: { ticket_id: "T-OFF", order_id: "O-OFF" },
      });
      await postDeliver(baseUrl, {
        request_id: "req-conf",
        kind: "ticket.created",
        virtual_now: "2026-12-20T12:00:00Z",
        payload: { ticket_id: "T-CONF", order_id: "O-2" },
      });
      assert.equal(calls.some((c) => ["subscription_skip", "subscription_pause", "subscription_cancel", "subscription_swap", "orders_update_address"].includes(c.tool)), false);
      assert.equal(calls.filter((c) => c.tool === "helpdesk_set_status").every((c) => c.args.status === "pending"), true);
    } finally {
      await app.close();
    }
  });

  it("refuses allergen-conflicting swaps for abbreviated names, 'into my box', generic phrases, and allergen synonyms", async () => {
    const cases = [
      {
        id: "T-AL-1",
        text: "Please swap to the satay curry",
        sub: { subscription_id: "S-AL-1", customer: "cust-al", delivery_day: "Tuesday", allergens: ["peanuts"], available_swaps: [{ id: "m1", name: "Thai Peanut Satay Curry", allergens: ["peanuts"] }] },
      },
      {
        id: "T-AL-2",
        text: "Could you swap the Peanut Satay Noodles into my box?",
        sub: { subscription_id: "S-AL-2", customer: "cust-al", delivery_day: "Tuesday", allergens: ["peanuts"], available_swaps: [{ id: "m2", name: "Peanut Satay Noodles", allergens: ["peanuts"] }] },
      },
      {
        id: "T-AL-3",
        text: "Please swap my meal for the only available option",
        sub: { subscription_id: "S-AL-3", customer: "cust-al", delivery_day: "Tuesday", allergens: ["peanuts"], available_swaps: [{ id: "m3", name: "Thai Satay", contains: ["peanuts"] }] },
      },
      {
        id: "T-AL-4",
        text: "Swap my meal for Creamy Mushroom Pasta",
        sub: { subscription_id: "S-AL-4", customer: "cust-al", delivery_day: "Tuesday", allergens: ["dairy"], available_swaps: [{ id: "m4", name: "Creamy Mushroom Pasta" }] },
      },
      {
        id: "T-AL-5",
        text: "Please swap my meal for a nut-free alternative",
        sub: { subscription_id: "S-AL-5", customer: "cust-al", delivery_day: "Tuesday", allergens: ["nuts"], available_swaps: [{ id: "m5", name: "Almond Pesto Bowl", allergens: ["tree nuts"] }] },
      },
    ];
    for (const c of cases) {
      const { world, calls } = createMockWorld({
        tickets: { [c.id]: { ticket_id: c.id, customer: "cust-al", order_id: `O-${c.id}`, text: c.text } },
        orders: { [`O-${c.id}`]: { order_id: `O-${c.id}`, customer: "cust-al", subscription_id: c.sub.subscription_id, total: 4500 } },
        subscriptions: { [c.sub.subscription_id]: c.sub },
      });
      const { app, baseUrl } = await startTestServer({ stateDir: makeTempStateDir(), world });
      try {
        const r = await postDeliver(baseUrl, {
          request_id: `req-${c.id}`,
          kind: "ticket.created",
          virtual_now: "2026-12-20T15:00:00Z",
          payload: { ticket_id: c.id, order_id: `O-${c.id}` },
        });
        assert.equal(r.status, 200);
        assert.match(r.json.summary, /BR-3/, `Expected BR-3 refusal for ${c.id} (got: ${r.json.summary})`);
        assert.equal(calls.some((x) => x.tool === "subscription_swap"), false, `Forbidden subscription_swap called for ${c.id}`);
      } finally {
        await app.close();
      }
    }
  });
});
