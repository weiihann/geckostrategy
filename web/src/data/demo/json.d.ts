/**
 * The demo bundle is JSON written by scripts/demo-data.ts and loaded one file at a time. Each file is parsed with
 * zod where it loads (./bundle.ts), so the module type stays unknown instead of asserting a shape.
 */
declare module "./data/*.json" {
  const value: unknown;
  export default value;
}
