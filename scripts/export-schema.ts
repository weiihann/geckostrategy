// Writes the spec's JSON Schema and the series allowlist for the web UI and the MCP server.
// Usage: bun run export-schema
import { mkdirSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { SERIES, SNAPSHOT_ONLY, SpecObjectSchema } from "../src/core/spec";

mkdirSync("schema", { recursive: true });
const schema = JSON.stringify(z.toJSONSchema(SpecObjectSchema), null, 2);
const series = JSON.stringify({ series: SERIES, snapshot_only: SNAPSHOT_ONLY }, null, 2);
writeFileSync("schema/strategy.schema.json", `${schema}\n`);
writeFileSync("schema/series.json", `${series}\n`);
console.log("wrote schema/strategy.schema.json and schema/series.json");
