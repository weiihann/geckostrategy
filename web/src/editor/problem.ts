import type { RunError } from "../../../src/core/result";
import { placeOf, type ScriptPlace } from "../../../src/script/error";

/** Why a run from the editor came back. A script failure keeps its line and bar. Any other failure is its message. */
export function problemOf(error: RunError): ScriptPlace {
  return error.code === "script_error" ? placeOf(error.message) : { line: null, column: null, bar: null, text: error.message };
}

/** The one line the editor's status bar shows for a problem. The message itself sits at its line. */
export function statusOf(problem: ScriptPlace): string {
  return problem.line === null ? problem.text : `The run stopped on line ${problem.line}.`;
}

/** What sits under the line a failure names: when the run got to, then the sandbox's own words. */
export function noteOf(problem: ScriptPlace): string {
  return [problem.bar === null ? "" : `Stopped at ${problem.bar}.`, problem.text].filter((part) => part !== "").join(" ");
}
