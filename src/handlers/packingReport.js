import { DEFAULT_TIME_ZONE, formatSummary, getPreviousIsoWeek, isValidIsoWeek, normalizeDayName } from "../helpers.js";

const DELIVERY_DAYS = ["Tuesday", "Thursday", "Saturday"];

function pluralize(count, singular, plural) {
  return `${count} ${count === 1 ? singular : plural}`;
}

export function buildPackingReportSummary(week, changes) {
  const buckets = {
    Tuesday: { skip: 0, pause: 0, swap: 0 },
    Thursday: { skip: 0, pause: 0, swap: 0 },
    Saturday: { skip: 0, pause: 0, swap: 0 },
  };
  let totals = { skip: 0, pause: 0, swap: 0 };

  for (const row of changes) {
    const day = normalizeDayName(row?.delivery_day);
    const type = String(row?.change_type ?? "").toLowerCase();
    if (!["skip", "pause", "swap"].includes(type)) continue;
    totals[type] += 1;
    if (day && buckets[day]) {
      buckets[day][type] += 1;
    }
  }

  const dayParts = DELIVERY_DAYS.map((day) => {
    const b = buckets[day];
    return `${day}: ${pluralize(b.skip, "skip", "skips")}, ${pluralize(b.pause, "pause", "pauses")}, ${pluralize(b.swap, "swap", "swaps")}`;
  });
  const totalPart = `total: ${pluralize(totals.skip, "skip", "skips")}, ${pluralize(totals.pause, "pause", "pauses")}, ${pluralize(totals.swap, "swap", "swaps")}`;
  return `Packing report for ${week}: ${dayParts.join("; ")} (${totalPart}).`.slice(0, 2000);
}

export async function handlePackingReport({ payload, virtualNow, world, store }) {
  let week;
  const rawWeek = payload?.week ? String(payload.week).trim() : "";
  if (rawWeek) {
    if (!isValidIsoWeek(rawWeek)) {
      return {
        status: "rejected",
        summary: formatSummary(`Invalid ISO week '${rawWeek}' for schedule.packing_report; expected YYYY-Www`, ["FR-14", "BR-15"]),
      };
    }
    week = rawWeek;
  } else {
    const cutoffs = await world.getCutoffs();
    const tz = cutoffs?.tz || cutoffs?.timezone || cutoffs?.time_zone || DEFAULT_TIME_ZONE;
    week = getPreviousIsoWeek(virtualNow, tz);
  }

  const existing = store.getFiledReport(week);
  if (existing) {
    return {
      status: "handled",
      summary: formatSummary(
        `Weekly packing report for ${week} already filed; skipped duplicate filing`,
        ["FR-14", "BR-10", "BR-15", "NFR-1", "NFR-5"]
      ),
    };
  }

  const changes = store.getPackingChangesForWeek(week);
  const reportSummary = buildPackingReportSummary(week, changes);

  await world.filePackingReport(week, reportSummary, ["kitchen_file_packing_report", week]);
  store.recordFiledReport(week, "filed", reportSummary, virtualNow);

  return {
    status: "handled",
    summary: formatSummary(
      `Filed weekly packing report for ${week}: ${reportSummary}`,
      ["FR-14", "BR-10", "BR-15", "NFR-2", "NFR-4", "NFR-5"]
    ),
  };
}
