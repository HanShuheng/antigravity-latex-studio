import { StreamLanguage, HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags } from "@lezer/highlight";

interface LatexState {
  inMath: false | "$" | "$$";
}

export const latexStreamLanguage = StreamLanguage.define<LatexState>({
  name: "latex",
  startState: () => ({ inMath: false }),
  token(stream, state) {
    // Comments
    if (stream.match(/%.*$/)) {
      return "comment";
    }

    // Escaped special chars like \%, \$, \\
    if (stream.match(/^\\[\\$%&#_{}~^ ]/)) {
      return "escape";
    }

    // Display math $$
    if (stream.match("$$")) {
      state.inMath = state.inMath === "$$" ? false : "$$";
      return "string";
    }

    // Inline math $
    if (stream.match("$")) {
      state.inMath = state.inMath === "$" ? false : "$";
      return "string";
    }

    // \begin{...} / \end{...}
    if (stream.match(/^\\(begin|end)\b/)) {
      return "keyword";
    }

    // Sectioning & structural commands
    if (
      stream.match(
        /^\\(documentclass|usepackage|subfile|input|include|section|subsection|subsubsection|paragraph|chapter|title|author|maketitle|bibliography|addbibresource|label|ref|eqref|cref|cite|citep|citet)\b\*?/
      )
    ) {
      return "keyword";
    }

    // Any other LaTeX macro/command
    if (stream.match(/^\\[a-zA-Z@]+\*?/)) {
      return state.inMath ? "atom" : "tagName";
    }

    // Brackets & braces
    if (stream.match(/^[{}[\]()]/)) {
      return "bracket";
    }

    // Numbers
    if (stream.match(/^\d+(\.\d+)?/)) {
      return "number";
    }

    // Math content
    if (state.inMath) {
      stream.next();
      return "string";
    }

    stream.next();
    return null;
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
