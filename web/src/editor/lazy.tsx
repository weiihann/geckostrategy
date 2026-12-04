/**
 * The code editor and the reference, loaded only when the editor opens, so CodeMirror and the toolkit's text stay out
 * of the page's main bundle.
 */
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap, type Completion, type CompletionSource } from "@codemirror/autocomplete";
import { HighlightStyle, bracketMatching, syntaxHighlighting, syntaxTree } from "@codemirror/language";
import { javascript } from "@codemirror/lang-javascript";
import { EditorState, StateEffect, StateField, type Text } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, drawSelection, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers, type DecorationSet } from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { buildGuide } from "../../../src/script/guide";
import type { ScriptPlace } from "../../../src/script/error";
import toolkitText from "../../../src/script/toolkit.ts?raw";
import { noteOf } from "./problem";
import { blocksOf, inlineParts, membersAfter, shapesOf, type Block, type Member } from "./toolkitDoc";

const BLOCKS = blocksOf(buildGuide(toolkitText, "trader"));
const SHAPES = shapesOf(toolkitText);

/** Syntax colours from the dark stage's own palette: ember keywords, green strings, cream names. */
const HIGHLIGHT = HighlightStyle.define([
  { tag: [tags.keyword, tags.controlKeyword, tags.moduleKeyword, tags.operatorKeyword, tags.self, tags.atom], color: "#ff9a5a" },
  { tag: [tags.string, tags.special(tags.string), tags.character, tags.bool, tags.null, tags.regexp, tags.escape], color: "#74dc9d" },
  { tag: [tags.number, tags.constant(tags.name), tags.standard(tags.name), tags.typeName, tags.className, tags.namespace], color: "#ffb27a" },
  { tag: [tags.comment, tags.lineComment, tags.blockComment, tags.meta], color: "#8d877b", fontStyle: "italic" },
  { tag: [tags.function(tags.variableName), tags.definition(tags.variableName), tags.function(tags.propertyName), tags.labelName], color: "#ffd9be" },
  { tag: [tags.operator, tags.punctuation, tags.bracket, tags.separator, tags.derefOperator], color: "#b5aea1" },
  { tag: [tags.definition(tags.propertyName), tags.propertyName, tags.special(tags.propertyName)], color: "#efe6d2" },
  { tag: [tags.invalid, tags.deleted], color: "#f47f6c" },
]);

const NO_COMPLETIONS = /^(?:LineComment|BlockComment|String|RegExp|TemplateString)$/;

/** A toolkit member as the completion list shows it. A method completes with its parentheses, the cursor inside. */
const option = (member: Member): Completion => ({
  label: member.name,
  type: member.params === null ? "property" : "method",
  detail: member.params === null ? member.type : `(${member.params}): ${member.type}`,
  info: member.doc,
  ...(member.params === null
    ? {}
    : {
        apply: (view: EditorView, _completion: Completion, from: number, to: number) => {
          view.dispatch({ changes: { from, to, insert: `${member.name}()` }, selection: { anchor: from + member.name.length + 1 } });
        },
      }),
});

const completions: CompletionSource = (context) => {
  const word = context.matchBefore(/\w*/);
  if (word === null) return null;
  // The toolkit says nothing inside a comment or a string.
  if (NO_COMPLETIONS.test(syntaxTree(context.state).resolveInner(context.pos, -1).name)) return null;
  const members = membersAfter(SHAPES, context.state.doc.toString(), context.pos);
  return members === null || members.length === 0 ? null : { from: word.from, options: members.map(option), validFor: /^\w*$/ };
};

const problemEffect = StateEffect.define<ScriptPlace | null>();

/** The sandbox's words under the line it named. */
class Note extends WidgetType {
  constructor(readonly text: string) {
    super();
  }

  override eq(other: Note): boolean {
    return other.text === this.text;
  }

  override toDOM(): HTMLElement {
    const box = document.createElement("div");
    box.className = "cm-problem-note";
    box.setAttribute("role", "note");
    box.textContent = this.text;
    return box;
  }
}

const isWord = (c: string | undefined): boolean => c !== undefined && /\w/.test(c);

/** What the sandbox's column points at: the word there, the word a call's parenthesis follows, or that character. */
function spanAt(text: string, column: number | null): { from: number; to: number } {
  const i = column === null ? 0 : Math.max(0, Math.min(text.length, column - 1));
  if (isWord(text[i])) {
    let from = i;
    let to = i;
    while (isWord(text[from - 1])) from--;
    while (isWord(text[to])) to++;
    return { from, to };
  }
  if (text[i] === "(") {
    let from = i;
    while (isWord(text[from - 1])) from--;
    return { from, to: i + 1 };
  }
  return { from: i, to: Math.min(text.length, i + 1) };
}

function marksFor(doc: Text, problem: ScriptPlace | null): DecorationSet {
  if (problem === null || problem.line === null || problem.line > doc.lines) return Decoration.none;
  const line = doc.line(problem.line);
  const span = spanAt(line.text, problem.column);
  return Decoration.set([
    Decoration.line({ class: "cm-problem-line" }).range(line.from),
    ...(span.to > span.from ? [Decoration.mark({ class: "cm-problem" }).range(line.from + span.from, line.from + span.to)] : []),
    Decoration.widget({ widget: new Note(noteOf(problem)), side: 1 }).range(line.to),
  ]);
}

const problemMarks = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(marks, transaction) {
    marks = marks.map(transaction.changes);
    for (const effect of transaction.effects) if (effect.is(problemEffect)) marks = marksFor(transaction.state.doc, effect.value);
    return marks;
  },
  provide: (field) => EditorView.decorations.from(field),
});

interface EditorProps {
  readonly value: string;
  readonly onChange: (code: string) => void;
  /** The failure of the last run, marked at its line. Null when the last run made a result or none ran. */
  readonly problem: ScriptPlace | null;
  /** What the status bar says about that run. */
  readonly status: ReactNode;
  /** Shown and taking the caret. False while a run from this program is in flight. */
  readonly active: boolean;
}

/** A JavaScript editor over the toolkit: line numbers, completions after `t.`, and a run's failure at its line. */
export function CodeEditor({ value, onChange, problem, status, active }: EditorProps) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const edit = useRef(onChange);
  edit.current = onChange;
  const [cursor, setCursor] = useState({ line: 1, column: 1 });

  useEffect(() => {
    if (host.current === null) return;
    const editor = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: value,
        extensions: [
          lineNumbers(),
          highlightActiveLineGutter(),
          highlightActiveLine(),
          drawSelection(),
          history(),
          bracketMatching(),
          closeBrackets(),
          javascript(),
          syntaxHighlighting(HIGHLIGHT),
          EditorView.theme({}, { dark: true }),
          keymap.of([...completionKeymap, ...closeBracketsKeymap, ...defaultKeymap, ...historyKeymap]),
          autocompletion({ override: [completions] }),
          problemMarks,
          EditorView.updateListener.of((update) => {
            if (update.docChanged) edit.current(update.state.doc.toString());
            if (update.docChanged || update.selectionSet || update.focusChanged) {
              const head = update.state.selection.main.head;
              const line = update.state.doc.lineAt(head);
              setCursor({ line: line.number, column: head - line.from + 1 });
            }
          }),
        ],
      }),
    });
    view.current = editor;
    return () => {
      editor.destroy();
      view.current = null;
    };
  }, []);

  // The caret is in the program as the editor opens, and goes back there after a run that came back with a problem.
  useEffect(() => {
    if (active) view.current?.focus();
  }, [active]);

  useEffect(() => {
    const editor = view.current;
    if (editor === null || editor.state.doc.toString() === value) return;
    editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: value } });
  }, [value]);

  useEffect(() => {
    const editor = view.current;
    if (editor === null) return;
    editor.dispatch({ effects: problemEffect.of(problem) });
    if (problem?.line !== null && problem?.line !== undefined) {
      editor.dispatch({ effects: EditorView.scrollIntoView(editor.state.doc.line(Math.min(problem.line, editor.state.doc.lines)).from, { y: "center" }) });
    }
  }, [problem]);

  return (
    <>
      <div className="editor-host" ref={host} />
      <footer className="edit-status">
        <span className={problem === null ? undefined : "bad"} role={problem === null ? undefined : "alert"}>
          {status}
        </span>
        <span className="edit-pos">Ln {cursor.line}, Col {cursor.column}</span>
      </footer>
    </>
  );
}

/** A guide line with its backticked words set as code. */
function Prose({ text }: { readonly text: string }) {
  return (
    <>
      {inlineParts(text).map((part, i) => (part.code ? <code key={i}>{part.text}</code> : <Fragment key={i}>{part.text}</Fragment>))}
    </>
  );
}

const COMMENT = /^\s*(\/\/|\/\*|\*)/;

function GuideBlock({ block }: { readonly block: Block }) {
  switch (block.kind) {
    case "heading":
      return <h3>{block.text}</h3>;
    case "text":
      return <p><Prose text={block.text} /></p>;
    case "list": {
      const List = block.ordered ? "ol" : "ul";
      return (
        <List>
          {block.items.map((item, i) => (<li key={i}><Prose text={item} /></li>))}
        </List>
      );
    }
    case "code":
      return (
        <pre>
          {block.code.split("\n").map((line, i) => (
            <span key={i} className={COMMENT.test(line) ? "cmt" : undefined}>{line}{"\n"}</span>
          ))}
        </pre>
      );
  }
}

/** The program guide, as describe_toolkit gives it to a model: the rules, an example, and the toolkit's declarations. */
export function Reference({ onClose }: { readonly onClose: () => void }) {
  return (
    <section className="card ref" aria-label="Reference">
      <button type="button" className="ref-head" aria-expanded="true" onClick={onClose}>
        Reference
      </button>
      <div className="ref-body">
        {BLOCKS.map((block, i) => (<GuideBlock key={i} block={block} />))}
      </div>
    </section>
  );
}
