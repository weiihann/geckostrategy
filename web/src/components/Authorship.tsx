import type { ReactNode } from "react";
import { Braces, FlaskConical, Leaf, PenLine, Sparkles } from "lucide-react";
import type { Author } from "../../../src/script/author";

/** How the lab says who a program is to the trader: on its card, as what a draft was forked from, and over its choices. */
export const AUTHORS: Record<Author, { readonly label: string; readonly icon: ReactNode; readonly fork: string; readonly choices: string }> = {
  trader: { label: "Written by you", icon: <PenLine size={14} aria-hidden="true" />, fork: "your run", choices: "Choices you made" },
  agent: { label: "From your AI agent", icon: <Sparkles size={14} aria-hidden="true" />, fork: "a run from your AI agent", choices: "Choices your agent made" },
  custom: { label: "Custom program", icon: <Braces size={14} aria-hidden="true" />, fork: "a custom program", choices: "Choices the program makes" },
  example: { label: "Example script", icon: <FlaskConical size={14} aria-hidden="true" />, fork: "an example script", choices: "Choices the script makes" },
  sage: { label: "Sage demo, prepared in advance", icon: <Leaf size={14} aria-hidden="true" />, fork: "a Sage demo", choices: "Choices made for you" },
};

/** The pill over a program's card that says who wrote it. */
export function AuthorBadge({ author }: { readonly author: Author }) {
  return (
    <p className={author === "example" ? "origin example" : author === "sage" ? "origin sage" : "origin"}>
      {AUTHORS[author].icon}
      {AUTHORS[author].label}
    </p>
  );
}
