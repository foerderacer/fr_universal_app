import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
  moveLineDown,
  moveLineUp,
} from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import {
  ensureSyntaxTree,
  HighlightStyle,
  syntaxHighlighting,
  syntaxTree,
} from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import {
  highlightSelectionMatches,
  openSearchPanel,
  searchKeymap,
} from "@codemirror/search";
import { Compartment, EditorState, Prec } from "@codemirror/state";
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
import {
  computeOutlineBackspace,
  computeOutlineEnter,
  computeOutlineTab,
  extractFootnotes,
  type OutlineMode,
} from "../../lib/markdownPipeline";

export interface CodeMirrorPaneHandle {
  focus: () => void;
  insertText: (text: string) => void;
  wrapSelection: (before: string, after?: string, fallback?: string) => void;
  insertLinePrefix: (prefix: string) => void;
  insertFootnote: (id: string, definitionText: string) => boolean;
  scrollToLine: (lineNumber: number, focusEditor?: boolean) => void;
  scrollToTopLine: (lineNumber: number) => void;
  openSearch: () => void;
  getSelectionText: () => string;
}

interface CodeMirrorPaneProps {
  value: string;
  onChange: (next: string) => void;
  onCursorChange?: (line: number, col: number) => void;
  onTopLineChange?: (lineNumber: number) => void;
  onImageFile?: (file: File) => void;
  onContextMenu?: (event: React.MouseEvent<HTMLDivElement>) => void;
  outlineMode?: OutlineMode;
  readOnly?: boolean;
  wordWrap?: boolean;
  showLineNumbers?: boolean;
  fontSizePercent?: number;
  placeholder?: string;
}

const SUPPORTED_IMAGE_MIME_RE = /^image\/(png|jpeg|webp|gif)$/i;

function extractRasterImageFile(
  list: FileList | DataTransferItemList | null,
): File | null {
  if (!list) return null;
  for (let i = 0; i < list.length; i += 1) {
    const entry = list[i];
    if (!entry) continue;
    if (entry instanceof File) {
      if (
        SUPPORTED_IMAGE_MIME_RE.test(entry.type) ||
        /\.(png|jpe?g|webp|gif)$/i.test(entry.name)
      ) {
        return entry;
      }
    } else if (
      "kind" in entry &&
      entry.kind === "file" &&
      SUPPORTED_IMAGE_MIME_RE.test(entry.type)
    ) {
      const file = entry.getAsFile();
      if (file) return file;
    }
  }
  return null;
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

// Only actual block-level code ancestors (never InlineCode / inline CodeMark backticks)
const CODE_BLOCK_NODE_NAMES = new Set(["FencedCode", "CodeBlock"]);

function hasCodeBlockAncestor(
  tree: ReturnType<typeof syntaxTree>,
  pos: number,
  side: -1 | 1,
): boolean {
  let node: { type: { name: string }; parent: unknown } | null =
    tree.resolveInner(pos, side);
  while (node) {
    if (CODE_BLOCK_NODE_NAMES.has(node.type.name)) {
      return true;
    }
    node = node.parent as typeof node;
  }
  return false;
}

function isInsideCodeBlock(state: EditorState, pos: number): boolean {
  const line = state.doc.lineAt(pos);
  const tree = ensureSyntaxTree(state, line.to, 50) ?? syntaxTree(state);
  return (
    hasCodeBlockAncestor(tree, pos, -1) ||
    hasCodeBlockAncestor(tree, pos, 1) ||
    hasCodeBlockAncestor(tree, line.to, -1)
  );
}

const appHighlightStyle = HighlightStyle.define([
  { tag: tags.heading, color: "var(--accent-text)", fontWeight: "600" },
  { tag: tags.strong, fontWeight: "700", color: "var(--text-primary)" },
  { tag: tags.emphasis, fontStyle: "italic", color: "var(--text-primary)" },
  {
    tag: tags.strikethrough,
    textDecoration: "line-through",
    color: "var(--text-muted)",
  },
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
    onTopLineChange,
    onImageFile,
    onContextMenu,
    outlineMode = "off",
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
  const onTopLineChangeRef = useRef(onTopLineChange);
  onTopLineChangeRef.current = onTopLineChange;
  const outlineModeRef = useRef<OutlineMode>(outlineMode);
  outlineModeRef.current = outlineMode;
  const applyingExternalRef = useRef(false);
  const programmaticScrollUntilRef = useRef(0);
  const latestValueRef = useRef(value);
  latestValueRef.current = value;
  const wrapCompartmentRef = useRef(new Compartment());
  const lineNumCompartmentRef = useRef(new Compartment());
  const readOnlyCompartmentRef = useRef(new Compartment());
  const scrollRafRef = useRef<number | null>(null);
  const initialWordWrapRef = useRef(wordWrap);
  const initialShowLineNumbersRef = useRef(showLineNumbers);
  const initialReadOnlyRef = useRef(readOnly);

  useImperativeHandle(ref, () => ({
    focus: () => {
      viewRef.current?.focus();
    },
    insertText: (text: string) => {
      const view = viewRef.current;
      if (!view || view.state.readOnly) return;
      const { from, to } = view.state.selection.main;
      view.dispatch({
        changes: { from, to, insert: text },
        selection: { anchor: from + text.length },
      });
      view.focus();
    },
    wrapSelection: (before: string, after = before, fallback = "") => {
      const view = viewRef.current;
      if (!view || view.state.readOnly) return;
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
    insertLinePrefix: (prefix: string) => {
      const view = viewRef.current;
      if (!view || view.state.readOnly) return;
      const { from, to } = view.state.selection.main;
      const startLine = view.state.doc.lineAt(from).number;
      const endLine = view.state.doc.lineAt(to).number;
      const changes: Array<{ from: number; insert: string }> = [];
      for (let ln = startLine; ln <= endLine; ln += 1) {
        const line = view.state.doc.line(ln);
        changes.push({ from: line.from, insert: prefix });
      }
      view.dispatch({
        changes,
        selection: { anchor: from + prefix.length },
      });
      view.focus();
    },
    insertFootnote: (id: string, definitionText: string): boolean => {
      const view = viewRef.current;
      if (!view || view.state.readOnly) return false;
      const cleanId = id.trim().replace(/[\s\]]+/g, "") || "1";
      const docStr = view.state.doc.toString();
      if (extractFootnotes(docStr).some((f) => f.id === cleanId)) {
        return false;
      }
      const cleanText = definitionText.replace(/\r?\n+/g, " ").trim();
      const inlineRef = `[^${cleanId}]`;
      const defLine = `[^${cleanId}]: ${cleanText}`;
      const { from, to } = view.state.selection.main;
      const docLen = view.state.doc.length;
      const trailingWsMatch = docStr.match(/\s+$/);
      const trimStart = trailingWsMatch
        ? docLen - trailingWsMatch[0].length
        : docLen;

      if (to < trimStart) {
        view.dispatch({
          changes: [
            { from, to, insert: inlineRef },
            { from: trimStart, to: docLen, insert: `\n\n${defLine}\n` },
          ],
          selection: { anchor: from + inlineRef.length },
        });
      } else {
        // Cursor is in/at trailing whitespace: combine cleanly in one range
        const beforeCursor = docStr.slice(0, from);
        const inserted = `${inlineRef}\n\n${defLine}\n`;
        view.dispatch({
          changes: { from, to: docLen, insert: inserted },
          selection: { anchor: beforeCursor.length + inlineRef.length },
        });
      }
      view.focus();
      return true;
    },
    scrollToLine: (lineNumber: number, focusEditor = true) => {
      const view = viewRef.current;
      if (!view) return;
      if (scrollRafRef.current !== null) {
        window.cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
      const clamped = Math.max(1, Math.min(view.state.doc.lines, lineNumber));
      const line = view.state.doc.line(clamped);
      programmaticScrollUntilRef.current = Date.now() + 260;
      view.dispatch({
        selection: { anchor: line.from },
        effects: EditorView.scrollIntoView(line.from, {
          y: "start",
          yMargin: 24,
        }),
      });
      if (focusEditor) view.focus();
    },
    scrollToTopLine: (lineNumber: number) => {
      const view = viewRef.current;
      if (!view) return;
      if (scrollRafRef.current !== null) {
        window.cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
      const clamped = Math.max(1, Math.min(view.state.doc.lines, lineNumber));
      const line = view.state.doc.line(clamped);
      programmaticScrollUntilRef.current = Date.now() + 260;
      const block = view.lineBlockAt(line.from);
      view.scrollDOM.scrollTop = Math.max(0, block.top - 12);
    },
    openSearch: () => {
      const view = viewRef.current;
      if (!view) return;
      openSearchPanel(view);
      view.focus();
    },
    getSelectionText: () => {
      const view = viewRef.current;
      if (!view) return "";
      const { from, to } = view.state.selection.main;
      return view.state.sliceDoc(from, to);
    },
  }), []);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const outlineKeymap = Prec.high(
      keymap.of([
        {
          key: "Enter",
          run: (view) => {
            if (view.state.readOnly) return false;
            const mode = outlineModeRef.current;
            if (mode === "off") return false;
            const sel = view.state.selection.main;
            if (!sel.empty || isInsideCodeBlock(view.state, sel.head)) {
              return false;
            }
            const line = view.state.doc.lineAt(sel.head);
            const edit = computeOutlineEnter(
              line.text,
              sel.head - line.from,
              mode,
            );
            if (!edit) return false;
            view.dispatch({
              changes: {
                from: line.from + edit.fromOffset,
                to: line.from + edit.toOffset,
                insert: edit.insert,
              },
              selection: { anchor: line.from + edit.cursorOffset },
            });
            return true;
          },
        },
        {
          key: "Tab",
          run: (view) => {
            if (view.state.readOnly) return false;
            const mode = outlineModeRef.current;
            if (mode === "off") return false;
            const sel = view.state.selection.main;
            if (!sel.empty || isInsideCodeBlock(view.state, sel.head)) {
              return false;
            }
            const line = view.state.doc.lineAt(sel.head);
            const edit = computeOutlineTab(line.text, mode, false);
            if (!edit) return false;
            view.dispatch({
              changes: {
                from: line.from + edit.fromOffset,
                to: line.from + edit.toOffset,
                insert: edit.insert,
              },
              selection: { anchor: line.from + edit.cursorOffset },
            });
            return true;
          },
        },
        {
          key: "Shift-Tab",
          run: (view) => {
            if (view.state.readOnly) return false;
            const mode = outlineModeRef.current;
            if (mode === "off") return false;
            const sel = view.state.selection.main;
            if (!sel.empty || isInsideCodeBlock(view.state, sel.head)) {
              return false;
            }
            const line = view.state.doc.lineAt(sel.head);
            const edit = computeOutlineTab(line.text, mode, true);
            if (!edit) return false;
            view.dispatch({
              changes: {
                from: line.from + edit.fromOffset,
                to: line.from + edit.toOffset,
                insert: edit.insert,
              },
              selection: { anchor: line.from + edit.cursorOffset },
            });
            return true;
          },
        },
        {
          key: "Backspace",
          run: (view) => {
            if (view.state.readOnly) return false;
            const mode = outlineModeRef.current;
            if (mode === "off") return false;
            const sel = view.state.selection.main;
            if (!sel.empty || isInsideCodeBlock(view.state, sel.head)) {
              return false;
            }
            const line = view.state.doc.lineAt(sel.head);
            const edit = computeOutlineBackspace(
              line.text,
              sel.head - line.from,
              mode,
            );
            if (!edit) return false;
            view.dispatch({
              changes: {
                from: line.from + edit.fromOffset,
                to: line.from + edit.toOffset,
                insert: edit.insert,
              },
              selection: { anchor: line.from + edit.cursorOffset },
            });
            return true;
          },
        },
      ]),
    );

    const extensions = [
      history(),
      highlightActiveLine(),
      highlightSelectionMatches(),
      markdown({ base: markdownLanguage, codeLanguages: languages }),
      syntaxHighlighting(appHighlightStyle),
      appEditorTheme,
      cmPlaceholder(placeholder),
      readOnlyCompartmentRef.current.of(
        EditorState.readOnly.of(initialReadOnlyRef.current),
      ),
      wrapCompartmentRef.current.of(
        initialWordWrapRef.current ? EditorView.lineWrapping : [],
      ),
      lineNumCompartmentRef.current.of(
        initialShowLineNumbersRef.current
          ? [lineNumbers(), highlightActiveLineGutter()]
          : [],
      ),
      outlineKeymap,
      keymap.of([
        {
          key: "Alt-Shift-ArrowUp",
          run: (view) => (view.state.readOnly ? false : moveLineUp(view)),
        },
        {
          key: "Alt-Shift-ArrowDown",
          run: (view) => (view.state.readOnly ? false : moveLineDown(view)),
        },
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

    const onScroll = () => {
      if (Date.now() < programmaticScrollUntilRef.current) return;
      if (!onTopLineChangeRef.current) return;
      if (scrollRafRef.current !== null) return;
      scrollRafRef.current = window.requestAnimationFrame(() => {
        scrollRafRef.current = null;
        if (Date.now() < programmaticScrollUntilRef.current) return;
        if (!viewRef.current) return;
        const block = viewRef.current.lineBlockAtHeight(
          viewRef.current.scrollDOM.scrollTop + 12,
        );
        const topLine = viewRef.current.state.doc.lineAt(block.from).number;
        onTopLineChangeRef.current?.(topLine);
      });
    };
    view.scrollDOM.addEventListener("scroll", onScroll, { passive: true });

    return () => {
      view.scrollDOM.removeEventListener("scroll", onScroll);
      if (scrollRafRef.current !== null) {
        window.cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
      view.destroy();
      viewRef.current = null;
    };
  }, [placeholder]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: wrapCompartmentRef.current.reconfigure(
        wordWrap ? EditorView.lineWrapping : [],
      ),
    });
  }, [wordWrap]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: lineNumCompartmentRef.current.reconfigure(
        showLineNumbers ? [lineNumbers(), highlightActiveLineGutter()] : [],
      ),
    });
  }, [showLineNumbers]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: readOnlyCompartmentRef.current.reconfigure(
        EditorState.readOnly.of(readOnly),
      ),
    });
  }, [readOnly]);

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
      onContextMenu={onContextMenu}
      onPasteCapture={(e) => {
        if (readOnly || !onImageFile) return;
        const img = extractRasterImageFile(e.clipboardData?.items ?? null);
        if (img) {
          e.preventDefault();
          e.stopPropagation();
          onImageFile(img);
        }
      }}
      onDragOver={(e) => {
        if (readOnly || !onImageFile) return;
        if (e.dataTransfer?.types?.includes("Files")) {
          e.preventDefault();
        }
      }}
      onDropCapture={(e) => {
        if (readOnly || !onImageFile) return;
        const img = extractRasterImageFile(e.dataTransfer?.files ?? null);
        if (img) {
          e.preventDefault();
          e.stopPropagation();
          onImageFile(img);
        }
      }}
    />
  );
});
