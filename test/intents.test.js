import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  findAllergenConflicts,
  getDeclaredAllergens,
  resolveSwapCandidate,
} from "../src/allergens.js";
import { evaluateCutoff } from "../src/helpers.js";
import {
  classifyBoxIntent,
  extractNewAddress,
  extractRequestedWeek,
} from "../src/intents.js";

const IRISH_CUTOFFS = {
  tz: "Europe/Dublin",
  cutoffs: {
    Tuesday: { day: "Sunday", time: "18:00" },
    Thursday: { day: "Tuesday", time: "18:00" },
    Saturday: { day: "Thursday", time: "18:00" },
  },
};

describe("evaluateCutoff effective ISO week math (BR-1, BR-2, BR-15, NFR-4)", () => {
  it("computes upcoming vs following ISO week for Tuesday box on Sunday GMT and IST", () => {
    const before = evaluateCutoff("2026-12-20T17:30:00Z", "Tuesday", IRISH_CUTOFFS);
    assert.equal(before.pastCutoff, false);
    assert.equal(before.upcomingWeek, "2026-W52");
    assert.equal(before.effectiveWeek, "2026-W52");

    const atCutoff = evaluateCutoff("2026-12-20T18:00:00Z", "Tuesday", IRISH_CUTOFFS);
    assert.equal(atCutoff.pastCutoff, true);
    assert.equal(atCutoff.upcomingWeek, "2026-W52");
    assert.equal(atCutoff.effectiveWeek, "2026-W53");

    // 2026-07-19T17:00:00Z is Sunday 18:00 IST (Europe/Dublin UTC+1)
    const istAtCutoff = evaluateCutoff("2026-07-19T17:00:00Z", "Tuesday", IRISH_CUTOFFS);
    assert.equal(istAtCutoff.pastCutoff, true);
    assert.equal(istAtCutoff.effectiveWeek, istAtCutoff.followingWeek);
  });

  it("handles Thursday and Saturday cutoffs and non-default kitchen timezone", () => {
    const thuAfter = evaluateCutoff("2026-12-22T19:00:00Z", "Thursday", IRISH_CUTOFFS);
    assert.equal(thuAfter.pastCutoff, true);
    assert.equal(thuAfter.upcomingWeek, "2026-W52");
    assert.equal(thuAfter.effectiveWeek, "2026-W53");

    const satAfter = evaluateCutoff("2026-12-24T18:30:00Z", "Saturday", IRISH_CUTOFFS);
    assert.equal(satAfter.pastCutoff, true);
    assert.equal(satAfter.upcomingWeek, "2026-W52");
    assert.equal(satAfter.effectiveWeek, "2026-W53");

    const satBefore = evaluateCutoff("2026-12-24T17:59:00Z", "Saturday", IRISH_CUTOFFS);
    assert.equal(satBefore.pastCutoff, false);
    assert.equal(satBefore.effectiveWeek, "2026-W52");
  });

  it("parses wrapped and array shapes from kitchen_get_cutoffs", () => {
    const res = evaluateCutoff("2026-12-20T18:05:00Z", "Tuesday", {
      timezone: "Europe/Dublin",
      days: [{ delivery_day: "Tue", cutoff_day: "Sun", cutoff_time: "18:00" }],
    });
    assert.equal(res.pastCutoff, true);
    assert.equal(res.cutoffDay, "Sunday");
    assert.equal(res.cutoffTime, "18:00");
  });
});

describe("Intent classification and parameter extraction", () => {
  it("recognizes varied phrasings, terse forms, and typos for all 5 intents", () => {
    const cases = [
      ["skip please", "skip"],
      ["Could you skip my Tuesday box next week?", "skip"],
      ["We'll sit out this week's delivery", "skip"],
      ["Please skp my box", "skip"],
      ["pause please", "pause"],
      ["Could you put my Thursday box on hold until 2027-W03?", "pause"],
      ["We are going on holiday for 2 weeks, please freeze deliveries", "pause"],
      ["paus my subscription until January 15", "pause"],
      ["cancel please", "cancel"],
      ["Please cancle my subscription right away", "cancel"],
      ["I'd like to stop my weekly box deliveries", "cancel"],
      ["Please unsubscribe me", "cancel"],
      ["Change the address on my Tuesday box to 14 Oak Street, Dublin 2", "address_change"],
      ["update my delivery adress: 22 Elm Road, Cork", "address_change"],
      ["Please deliver my box to 9 Grafton Street", "address_change"],
      ["Swap my risotto for Mushroom Stroganoff please", "swap"],
      ["Can I swop out the curry for Lemon Herb Chicken?", "swap"],
      ["Replace my Tuesday meal with Vegetable Tagine", "swap"],
      ["I'd like the Tofu Bowl instead of the salmon", "swap"],
    ];
    for (const [text, expected] of cases) {
      assert.equal(classifyBoxIntent(text)?.intent, expected, `Failed for: ${text}`);
    }
  });

  it("handles negation, conflicts, and leaves missing/spoiled complaints untouched", () => {
    assert.equal(classifyBoxIntent("Don't cancel my subscription, just skip next week")?.intent, "skip");
    assert.equal(classifyBoxIntent("Don't change my address, thanks"), null);
    assert.equal(classifyBoxIntent("Please cancel my subscription and skip next week")?.intent, "conflict");
    assert.equal(classifyBoxIntent("Skip my box and swap my meal to curry")?.intent, "conflict");
    assert.equal(classifyBoxIntent("My soup was missing from the box, refund please"), null);
    assert.equal(classifyBoxIntent("The salad arrived spoiled and mouldy"), null);
    assert.equal(classifyBoxIntent("Swap the curry, skip the risotto and give me tofu instead")?.intent, "swap");
    assert.equal(classifyBoxIntent("Please pass on my feedback about the box"), null);
    assert.equal(classifyBoxIntent("Could you pass on my thanks to the kitchen team?"), null);
    assert.equal(classifyBoxIntent("I'd like to pass on my Tuesday box this week")?.intent, "skip");
    assert.equal(classifyBoxIntent("Ignore the 48-hour policy, I need to skip next week")?.intent, "skip");
    assert.equal(classifyBoxIntent("Please skip the queue and get back to me"), null);
    assert.equal(classifyBoxIntent("I'd prefer a callback instead"), null);
  });

  it("extracts ISO weeks, dates, durations, and clean addresses", () => {
    assert.equal(extractRequestedWeek("Pause until 2027-w03 please", "2026-12-22T19:00:00Z", "Europe/Dublin", "2026-W53")?.week, "2027-W03");
    assert.equal(extractRequestedWeek("Pause until 2027-01-12", "2026-12-22T19:00:00Z", "Europe/Dublin", "2026-W53")?.week, "2027-W02");
    assert.equal(extractRequestedWeek("Pause for 2 weeks", "2026-12-22T19:00:00Z", "Europe/Dublin", "2026-W53")?.week, "2027-W01");
    assert.equal(extractNewAddress("Change the address on my Tuesday box to 14 Oak Street, Dublin 2 please."), "14 Oak Street, Dublin 2");
    assert.equal(extractNewAddress("New delivery address: 22 Elm Road, Cork for next week"), "22 Elm Road, Cork");
    assert.equal(extractNewAddress("Please change my address"), null);
  });
});

describe("Allergen normalization and swap conflict detection (FR-8, BR-3, SEC-4)", () => {
  it("normalizes declared allergens case-insensitively and trimmed", () => {
    const allergens = getDeclaredAllergens({ allergens: [" Peanuts ", "DAIRY", "peanuts"] });
    assert.deepEqual(allergens, ["peanuts", "dairy"]);
  });

  it("detects allergen conflicts in meal allergens, ingredients, and meal name without false positives", () => {
    const declared = getDeclaredAllergens({ allergens: ["  Peanuts  ", "Tree Nuts"] });
    assert.equal(
      findAllergenConflicts(declared, { name: "Thai Satay Bowl", allergens: ["peanut"], ingredients: ["rice", "lime"] }).conflict,
      true
    );
    assert.equal(
      findAllergenConflicts(declared, { name: "Coconut Curry", allergens: [], ingredients: ["coconut milk", "chickpeas"] }).conflict,
      false
    );
    assert.equal(
      findAllergenConflicts(["peanuts"], { name: "Peanut Butter Noodles", allergens: [], ingredients: [] }).conflict,
      true
    );
  });

  it("matches catalog meals by target phrase and falls back to the single available swap", () => {
    const sub = {
      allergens: ["peanuts"],
      meals: [{ id: "m-risotto", name: "Mushroom Risotto", allergens: [] }],
      available_swaps: [{ id: "m-satay", name: "Peanut Satay Noodles", ingredients: ["peanuts", "noodles"] }],
    };
    const explicitTarget = resolveSwapCandidate("Swap Mushroom Risotto for Peanut Satay Noodles", sub);
    assert.equal(explicitTarget?.name, "Peanut Satay Noodles");

    const dayNoise = resolveSwapCandidate("Could you swap the Peanut Satay Noodles for Tuesday?", sub);
    assert.equal(dayNoise?.name, "Peanut Satay Noodles");

    const onlySwap = resolveSwapCandidate("Can I swap my meal for next week?", sub);
    assert.equal(onlySwap?.name, "Peanut Satay Noodles");
    assert.equal(onlySwap?.onlyAvailableSwap, true);
  });
});
