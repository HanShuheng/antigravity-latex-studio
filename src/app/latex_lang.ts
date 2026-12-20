import { StreamLanguage, HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags } from "@lezer/highlight";

interface LatexState {
  inMath: false | "$" | "$$";
}

export const latexStreamLanguage = StreamLanguage.define<LatexState>({
  name: "latex",
  startState: () => ({ inMath: false }),
  token(stream, state) {
    const ch = stream.peek();
    if (!ch) {
      stream.next();
      return null;
    }

    // Comments
    if (ch === "%") {
      stream.skipToEnd();
      return "comment";
    }

    // Escaped chars, environments, structural commands, and macros
    if (ch === "\\") {
      if (stream.match(/^\\[\\$%&#_{}~^ ]/)) {
        return "escape";
      }
      if (stream.match(/^\\(begin|end)\b/)) {
        return "keyword";
      }
      if (
        stream.match(
          /^\\(documentclass|usepackage|subfile|input|include|section|subsection|subsubsection|paragraph|chapter|title|author|maketitle|bibliography|addbibresource|label|ref|eqref|cref|cite|citep|citet)\b\*?/
        )
      ) {
        return "keyword";
      }
      if (stream.match(/^\\[a-zA-Z@]+\*?/)) {
        return state.inMath ? "atom" : "tagName";
      }
      stream.next();
      return state.inMath ? "string" : null;
    }

    // Display math $$ or inline math $
    if (ch === "$") {
      if (stream.match("$$")) {
        state.inMath = state.inMath === "$$" ? false : "$$";
        return "string";
      }
      stream.next();
      state.inMath = state.inMath === "$" ? false : "$";
      return "string";
    }

    // Brackets & braces
    if (ch === "{" || ch === "}" || ch === "[" || ch === "]" || ch === "(" || ch === ")") {
      stream.next();
      return "bracket";
    }

    // Numbers
    if (ch >= "0" && ch <= "9" && stream.match(/^\d+(\.\d+)?/)) {
      return "number";
    }

    // Batch consume contiguous plain/math characters in one step
    if (stream.match(/^[^\\$%{}[\]()0-9]+/)) {
      return state.inMath ? "string" : null;
    }

    stream.next();
    return state.inMath ? "string" : null;
  },
});

export const latexHighlightStyle = syntaxHighlighting(
  HighlightStyle.define([
    { tag: tags.comment, color: "var(--syn-comment)", fontStyle: "italic" },
    { tag: tags.keyword, color: "var(--syn-keyword)", fontWeight: "600" },
    { tag: tags.tagName, color: "var(--syn-cmd)" },
    { tag: tags.atom, color: "var(--syn-math-cmd)" },
    { tag: tags.string, color: "var(--syn-math)" },
    { tag: tags.bracket, color: "var(--syn-bracket)" },
    { tag: tags.number, color: "var(--syn-number)" },
    { tag: tags.escape, color: "var(--syn-escape)" },
  ])
);
