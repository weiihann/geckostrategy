/**
 * The toolkit read for the editor: what `t.` offers at the cursor, and the guide split into the blocks the reference
 * panel shows. Both read toolkit.ts and the guide built from it, so the editor never keeps a copy of either.
 */

/** One member of a toolkit interface, as its declaration reads. */
export interface Member {
  readonly name: string;
  /** The parameters, for a method. Null for a property. */
  readonly params: string | null;
  /** The declared type, such as `Line`, `Bar | undefined` or `number`. */
  readonly type: string;
  /** The comment above it. */
  readonly doc: string;
}

export type Shapes = ReadonlyMap<string, readonly Member[]>;

const HEADER = /^(?:export\s+)?interface\s+(\w+)/;
const MEMBER = /^ (?:readonly\s+)?([\w$]+)\??(?:\(([^)]*)\))?: (.+);$/;

/** The interfaces in the toolkit's declarations, each with its members and their comments. */
export function shapesOf(toolkit: string): Shapes {
  const shapes = new Map<string, readonly Member[]>();
  let doc = "";
  let inDoc = false;
  let shape: { readonly name: string; readonly members: Member[] } | null = null;
  let declaration = "";
  for (const raw of toolkit.split("\n")) {
    const line = raw.trim();
    if (inDoc || line.startsWith("/**")) {
      if (line.startsWith("/**")) doc = "";
      const body = line.replace(/^\/\*\*/, "").replace(/\*\/$/, "").replace(/^\* ?/, "").trim();
      if (body !== "") doc += `${doc === "" ? "" : " "}${body}`;
      inDoc = !line.endsWith("*/");
      continue;
    }
    if (line === "" || /^(?:export\s+)?type\s/.test(line)) continue;
    const header = HEADER.exec(line);
    if (header !== null) {
      shape = { name: header[1]!, members: [] };
      shapes.set(shape.name, shape.members);
      doc = "";
      continue;
    }
    if (shape === null || line === "}") {
      shape = null;
      continue;
    }
    declaration += ` ${line}`;
    const member = declaration.endsWith(";") ? MEMBER.exec(declaration) : null;
    if (member === null) continue;
    shape.members.push({ name: member[1]!, params: member[2] ?? null, type: member[3]!.replace(/;$/, ""), doc });
    declaration = "";
    doc = "";
  }
  return shapes;
}

/** The interface a type names, when one of its alternatives does. `Bar | undefined` names `Bar`; `number` names none. */
function shapeNamed(shapes: Shapes, type: string): string | null {
  return type.split("|").map((part) => part.trim()).find((part) => shapes.has(part)) ?? null;
}

const CHAIN = /([\w$]+(?:\.[\w$]+|\([^()]*\))*)\.(\w*)$/;
const PARTS = /[\w$]+|\.[\w$]+|\([^()]*\)/g;

/** The interface a dotted expression ends in. `t` is the toolkit. A variable has the type of what it was set to. */
function typeOfChain(shapes: Shapes, code: string, chain: string, depth: number): string | null {
  const parts = chain.match(PARTS) ?? [];
  const root = parts[0] ?? "";
  let type: string | null = root === "t" ? "Toolkit" : null;
  if (type === null && depth > 0 && root !== "") {
    const declared = new RegExp(`\\b(?:const|let|var)\\s+${root.replace(/\$/g, "\\$")}\\s*=\\s*([^\\n;]+)`).exec(code);
    type = declared === null ? null : typeOfChain(shapes, code, declared[1]!.trim(), depth - 1);
  }
  for (const part of parts.slice(1)) {
    if (type === null) break;
    if (part.startsWith("(")) continue;
    const member = shapes.get(type)?.find((m) => m.name === part.slice(1));
    type = member === undefined ? null : shapeNamed(shapes, member.type);
  }
  return type;
}

/** The members `t.` offers at `pos`: those of the interface the dotted path before the cursor ends in, or null. */
export function membersAfter(shapes: Shapes, code: string, pos: number): readonly Member[] | null {
  const chain = CHAIN.exec(code.slice(code.lastIndexOf("\n", pos - 1) + 1, pos));
  if (chain === null) return null;
  const type = typeOfChain(shapes, code, chain[1]!, 1);
  return type === null ? null : (shapes.get(type) ?? null);
}

export type Block =
  | { readonly kind: "heading"; readonly text: string }
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "list"; readonly ordered: boolean; readonly items: readonly string[] }
  | { readonly kind: "code"; readonly code: string };

const TAGGED = /<(\w+)>\n([\s\S]*?)\n<\/\1>/;
const BULLETED = /^- /;
const NUMBERED = /^\d+\. /;
const PROGRAM = /^export /;

/** The guide as the reference panel shows it: its headings, paragraphs, lists and code, in order. */
export function blocksOf(guide: string): Block[] {
  const tagged = TAGGED.exec(guide);
  if (tagged === null) return proseBlocks(guide);
  return [...proseBlocks(guide.slice(0, tagged.index)), { kind: "code", code: tagged[2]! }, ...blocksOf(guide.slice(tagged.index + tagged[0].length))];
}

function proseBlocks(text: string): Block[] {
  const blocks: Block[] = [];
  for (const chunk of text.split(/\n\s*\n/)) {
    // Code keeps its indentation, so lines are trimmed only as they are read.
    const lines = chunk.split("\n").filter((line) => line.trim() !== "");
    if (lines.length === 0) continue;
    const lead = lines[0]!.trim();
    // A heading sits on its own line above what it names, with nothing to end it as a sentence.
    const heading = lines.length > 1 && !BULLETED.test(lead) && !NUMBERED.test(lead) && !PROGRAM.test(lead) && !/[.!?:]$/.test(lead);
    if (heading) blocks.push({ kind: "heading", text: lead });
    const body = heading ? lines.slice(1) : lines;
    if (body.every((line) => BULLETED.test(line.trim()))) {
      blocks.push({ kind: "list", ordered: false, items: body.map((line) => line.trim().slice(2)) });
    } else if (body.every((line) => NUMBERED.test(line.trim()))) {
      blocks.push({ kind: "list", ordered: true, items: body.map((line) => line.trim().replace(NUMBERED, "")) });
    } else {
      for (let i = 0; i < body.length; i++) {
        if (!PROGRAM.test(body[i]!)) {
          blocks.push({ kind: "text", text: body[i]!.trim() });
          continue;
        }
        // A program runs from its export to the brace that closes it on its own line.
        const end = body.indexOf("}", i);
        blocks.push({ kind: "code", code: body.slice(i, end === -1 ? body.length : end + 1).join("\n") });
        i = end === -1 ? body.length : end;
      }
    }
  }
  return blocks;
}

/** A line of the guide split where its backticks mark code, such as "Export `default function onBar(t)`." */
export function inlineParts(text: string): readonly { readonly code: boolean; readonly text: string }[] {
  return text.split(/(`[^`]+`)/).filter((part) => part !== "").map((part) => (part.startsWith("`") ? { code: true, text: part.slice(1, -1) } : { code: false, text: part }));
}
