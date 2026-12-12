import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
} from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import { EditorState } from "@codemirror/state";
import {
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  placeholder as cmPlaceholder,
} from "@codemirror/view";
import { tags } from "@lezer/highlight";
import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
} from "react";

export interface CodeMirrorPaneHandle {
  focus: () => void;
  insertText: (text: string) => void;
  wrapSelection: (before: string, after?: string, fallback?: string) => void;
  scrollToLine: (lineNumber: number) => void;
  getSelectionText: () => string;
}

interface CodeMirrorPaneProps {
  value: string;
  onChange: (next: string) => void;
  onCursorChange?: (line: number, col: number) => void;
  readOnly?: boolean;
  wordWrap?: boolean;
  showLineNumbers?: boolean;
  fontSizePercent?: number;
  placeholder?: string;
}

const appEditorTheme = EditorView.theme({
  "&": {
    height: "100%",
    backgroundColor: "var(--bg-surface)",
    color: "var(--text-primary)",
    fontSize: "0.8125rem",
    fontFamily:
      '"JetBrains Mono", "SF Mono", "Cascadia Code", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
  },
  ".cm-scroller": {
    overflow: "auto",
    lineHeight: "1.6",
    fontFamily: "inherit",
  },
  ".cm-content": {
    padding: "12px 16px 48px 12px",
    caretColor: "var(--accent)",
  },
  ".cm-line": {
    padding: "0 2px",
  },
  ".cm-gutters": {
    backgroundColor: "var(--bg-sidebar)",
    color: "var(--text-muted)",
    borderRight: "1px solid var(--border-hairline)",
    fontSize: "0.75rem",
    fontVariantNumeric: "tabular-nums",
    userSelect: "none",
  },
  ".cm-gutterElement": {
    padding: "0 8px 0 10px",
  },
  ".cm-activeLineGutter": {
    backgroundColor: "var(--bg-hover)",
    color: "var(--text-primary)",
  },
  ".cm-activeLine": {
    backgroundColor: "var(--bg-sidebar)",
  },
  ".cm-cursor, .cm-dropCursor": {
    borderLeftColor: "var(--accent)",
    borderLeftWidth: "2px",
  },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection":
    {
      backgroundColor: "var(--accent-soft)",
    },
  ".cm-selectionMatch": {
    backgroundColor: "var(--accent-soft)",
    outline: "1px solid var(--accent-border)",
    borderRadius: "2px",
  },
  ".cm-searchMatch": {
    backgroundColor: "var(--status-warning-soft)",
    outline: "1px solid var(--status-warning)",
    borderRadius: "2px",
  },
  ".cm-searchMatch.cm-searchMatch-selected": {
    backgroundColor: "var(--accent-soft)",
    outline: "1.5px solid var(--accent)",
    color: "var(--text-primary)",
  },
  ".cm-panels": {
    backgroundColor: "var(--bg-sidebar)",
    color: "var(--text-primary)",
    borderBottom: "1px solid var(--border-hairline)",
  },
  ".cm-panels.cm-panels-top": {
    borderBottom: "1px solid var(--border-hairline)",
  },
  ".cm-panels.cm-panels-bottom": {
    borderTop: "1px solid var(--border-hairline)",
  },
  ".cm-search": {
    fontFamily: '"Inter Variable", "Inter", system-ui, sans-serif',
    fontSize: "12px",
    padding: "6px 10px",
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "6px",
  },
  ".cm-textfield": {
    backgroundColor: "var(--bg-surface)",
    color: "var(--text-primary)",
    border: "1px solid var(--border-strong)",
    borderRadius: "6px",
    padding: "3px 8px",
    fontSize: "12px",
  },
  ".cm-button": {
    backgroundImage: "none",
    backgroundColor: "var(--bg-elevated)",
    color: "var(--text-primary)",
    border: "1px solid var(--border-strong)",
    borderRadius: "6px",
    padding: "3px 8px",
    fontSize: "11px",
    fontWeight: "500",
    cursor: "pointer",
  },
  ".cm-button:hover": {
    backgroundColor: "var(--bg-hover)",
  },
  ".cm-placeholder": {
    color: "var(--text-muted)",
  },
  "&.cm-focused": {
    outline: "none",
  },
});

const appHighlightStyle = HighlightStyle.define([
  { tag: tags.heading, color: "var(--accent-text)", fontWeight: "600" },
  { tag: tags.strong, fontWeight: "700", color: "var(--text-primary)" },
  { tag: tags.emphasis, fontStyle: "italic", color: "var(--text-primary)" },
  { tag: tags.strikethrough, textDecoration: "line-through", color: "var(--text-muted)" },
  { tag: tags.link, color: "var(--accent-text)", textDecoration: "underline" },
  { tag: tags.url, color: "var(--chart-2)" },
  { tag: tags.monospace, color: "var(--chart-2)" },
  { tag: tags.quote, color: "var(--text-secondary)", fontStyle: "italic" },
  { tag: tags.meta, color: "var(--text-muted)" },
  { tag: tags.comment, color: "var(--text-muted)", fontStyle: "italic" },
  { tag: tags.keyword, color: "var(--accent-text)", fontWeight: "500" },
  { tag: tags.string, color: "var(--status-positive-text)" },
  { tag: tags.number, color: "var(--chart-4)" },
  { tag: tags.variableName, color: "var(--text-primary)" },
  { tag: tags.typeName, color: "var(--chart-5)" },
  { tag: tags.processingInstruction, color: "var(--text-muted)" },
]);

export const CodeMirrorPane = forwardRef<
  CodeMirrorPaneHandle,
  CodeMirrorPaneProps
>(function CodeMirrorPane(
  {
    value,
    onChange,
    onCursorChange,
    readOnly = false,
    wordWrap = true,
    showLineNumbers = true,
    fontSizePercent = 100,
    placeholder = "Start writing Markdown…",
  },
  ref,
) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onCursorChangeRef = useRef(onCursorChange);
  onCursorChangeRef.current = onCursorChange;
  const applyingExternalRef = useRef(false);
  const latestValueRef = useRef(value);
  latestValueRef.current = value;

  useImperativeHandle(ref, () => ({
    focus: () => {
      viewRef.current?.focus();
    },
    insertText: (text: string) => {
      const view = viewRef.current;
      if (!view) return;
      const { from, to } = view.state.selection.main;
      view.dispatch({
        changes: { from, to, insert: text },
        selection: { anchor: from + text.length },
      });
      view.focus();
    },
    wrapSelection: (before: string, after = before, fallback = "") => {
      const view = viewRef.current;
      if (!view) return;
      const { from, to } = view.state.selection.main;
      const selected = view.state.sliceDoc(from, to) || fallback;
      const inserted = `${before}${selected}${after}`;
      view.dispatch({
        changes: { from, to, insert: inserted },
        selection: {
          anchor: from + before.length,
          head: from + before.length + selected.length,
        },
      });
      view.focus();
    },
    scrollToLine: (lineNumber: number) => {
      const view = viewRef.current;
      if (!view) return;
      const clamped = Math.max(1, Math.min(view.state.doc.lines, lineNumber));
      const line = view.state.doc.line(clamped);
      view.dispatch({
        selection: { anchor: line.from },
        effects: EditorView.scrollIntoView(line.from, { y: "start", yMargin: 24 }),
      });
      view.focus();
    },
    getSelectionText: () => {
      const view = viewRef.current;
      if (!view) return "";
      const { from, to } = view.state.selection.main;
      return view.state.sliceDoc(from, to);
    },
  }));

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const extensions = [
      history(),
      highlightActiveLine(),
      highlightSelectionMatches(),
      markdown({ base: markdownLanguage, codeLanguages: languages }),
      syntaxHighlighting(appHighlightStyle),
      appEditorTheme,
      cmPlaceholder(placeholder),
      EditorState.readOnly.of(readOnly),
      keymap.of([
        ...defaultKeymap,
        ...historyKeymap,
        ...searchKeymap,
        indentWithTab,
      ]),
      EditorView.updateListener.of((update) => {
        if (update.docChanged && !applyingExternalRef.current) {
          onChangeRef.current(update.state.doc.toString());
        }
        if (update.selectionSet || update.docChanged) {
          const head = update.state.selection.main.head;
          const line = update.state.doc.lineAt(head);
          onCursorChangeRef.current?.(line.number, head - line.from + 1);
        }
      }),
    ];

    if (showLineNumbers) {
      extensions.push(lineNumbers(), highlightActiveLineGutter());
    }
    if (wordWrap) {
      extensions.push(EditorView.lineWrapping);
    }

    const state = EditorState.create({
      doc: latestValueRef.current,
      extensions,
    });

    const view = new EditorView({
      state,
      parent: host,
    });
    viewRef.current = view;

    const head = view.state.selection.main.head;
    const line = view.state.doc.lineAt(head);
    onCursorChangeRef.current?.(line.number, head - line.from + 1);

    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, [readOnly, wordWrap, showLineNumbers, placeholder]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (current === value) return;
    applyingExternalRef.current = true;
    try {
      view.dispatch({
        changes: { from: 0, to: current.length, insert: value },
      });
    } finally {
      applyingExternalRef.current = false;
    }
  }, [value]);

  return (
    <div
      ref={hostRef}
      style={{ fontSize: `${(0.8125 * fontSizePercent) / 100}rem` }}
      className="h-full min-h-0 w-full min-w-0 overflow-hidden bg-[var(--bg-surface)]"
    />
  );
});
