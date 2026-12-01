// Day-1 test 1b. Megafilter lists about 5 pools per hour from 60 days ago against about 150 per hour
// created now, so it must drop dead pools as windows age. Finds the age at which that happens.
import { listPoolsByCreation } from "../../src/ingest/coingecko";
import { HOUR, openStudyClient, save } from "./lib";

const client = openStudyClient(20);
const now = Date.now();
const agesDays = [0, 1, 2, 3, 5, 7, 10, 14, 21, 30];

const rows = [];
for (const d of agesDays) {
  const r = await listPoolsByCreation(client, { createdHourMin: d * 24 + 1, createdHourMax: d * 24 + 2 });
  if (r.kind === "error") {
    rows.push({ ageDays: d, error: r.status });
    continue;
  }
  const spanHours = r.data.length > 1 ? (r.data[0]!.createdAt - r.data.at(-1)!.createdAt) / HOUR : 0;
  rows.push({
    ageDays: d,
    listed: r.data.length,
    fullPage: r.data.length === 20,
    perHour: r.data.length === 20 && spanHours > 0 ? Math.round(20 / spanHours) : r.data.length,
    under100: r.data.filter((p) => p.reserveUsd !== null && p.reserveUsd < 100).length,
    nullReserve: r.data.filter((p) => p.reserveUsd === null).length,
  });
}

save("listing-bias", { rows, credits: client.credits });
console.log("| age days | listed in 1h window | full page | pools per hour | under $100 | null reserve |");
console.log("|---|---|---|---|---|---|");
for (const r of rows) {
  if ("error" in r) {
    console.log(`| ${r.ageDays} | error ${r.error} | | | | |`);
    continue;
  }
  console.log(`| ${r.ageDays} | ${r.listed} | ${r.fullPage} | ${r.perHour} | ${r.under100} | ${r.nullReserve} |`);
}
console.log(`credits ${client.credits}`);
client.close();
