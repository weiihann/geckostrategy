import ts from "typescript";

/**
 * Turns a strategy script from TypeScript into the JavaScript the sandbox runs, and vets it against the toolkit's
 * types first. A model's script that fails either step goes back to the model with the errors, never to the sandbox.
 */

/** Where the checker places the toolkit and the script, so a script's `import type ... from "../toolkit"` resolves. */
const TOOLKIT_PATH = "/toolkit.ts";
const SCRIPT_PATH = "/examples/script.ts";

const CHECK_OPTIONS: ts.CompilerOptions = {
  strict: true,
  noEmit: true,
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  // The language and nothing else: no DOM, no Node, so `fetch` or `process` do not type check.
  lib: ["lib.es2022.d.ts"],
  types: [],
  noUncheckedIndexedAccess: true,
  exactOptionalPropertyTypes: true,
};

/** Standard library files parse once per process and are shared by every check. */
const libCache = new Map<string, ts.SourceFile>();

/** Type errors of a script against the toolkit, one line each. Empty means it checks. */
export function typecheck(script: string, toolkit: string): string[] {
  const base = ts.createCompilerHost(CHECK_OPTIONS);
  const own = new Map([
    [TOOLKIT_PATH, toolkit],
    [SCRIPT_PATH, script],
  ]);
  const host: ts.CompilerHost = {
    ...base,
    fileExists: (name) => own.has(name) || base.fileExists(name),
    readFile: (name) => own.get(name) ?? base.readFile(name),
    getSourceFile(name, version) {
      const text = own.get(name);
      if (text !== undefined) return ts.createSourceFile(name, text, version);
      let lib = libCache.get(name);
      if (lib === undefined) {
        lib = base.getSourceFile(name, version);
        if (lib !== undefined) libCache.set(name, lib);
      }
      return lib;
    },
  };
  const program = ts.createProgram([SCRIPT_PATH], CHECK_OPTIONS, host);
  return ts.getPreEmitDiagnostics(program).map((d) => {
    const text = ts.flattenDiagnosticMessageText(d.messageText, "\n");
    if (d.file === undefined || d.start === undefined) return text;
    const { line, character } = d.file.getLineAndCharacterOfPosition(d.start);
    return `${d.file.fileName === SCRIPT_PATH ? "script" : d.file.fileName}:${line + 1}:${character + 1} ${text}`;
  });
}

export type Compiled = { readonly ok: true; readonly js: string } | { readonly ok: false; readonly errors: readonly string[] };

/**
 * Strips the types and wraps the module so its default export becomes `globalThis.__onBar`. A script that imports
 * anything at run time fails in the sandbox, where `require` does not exist.
 */
export function compile(script: string): Compiled {
  const out = ts.transpileModule(script, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, verbatimModuleSyntax: false },
    reportDiagnostics: true,
  });
  const errors = (out.diagnostics ?? []).map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
  if (errors.length > 0) return { ok: false, errors };
  const js = `(function () {
const module = { exports: {} };
const exports = module.exports;
${out.outputText}
globalThis.__onBar = module.exports.default;
globalThis.__onFill = module.exports.onFill;
})();`;
  return { ok: true, js };
}
