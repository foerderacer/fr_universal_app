import { isTauri } from "@tauri-apps/api/core";
import Image from "@tiptap/extension-image";
import Placeholder from "@tiptap/extension-placeholder";
import { Table } from "@tiptap/extension-table";
import TableCell from "@tiptap/extension-table-cell";
import TableHeader from "@tiptap/extension-table-header";
import TableRow from "@tiptap/extension-table-row";
import TaskItem from "@tiptap/extension-task-item";
import TaskList from "@tiptap/extension-task-list";
import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import {
  AlertTriangle,
  Bold,
  Code,
  Heading1,
  Heading2,
  Italic,
  List,
  ListChecks,
  ListOrdered,
  Quote,
  Strikethrough,
  Table as TableIcon,
} from "lucide-react";
import { marked } from "marked";
import { useEffect, useMemo, useRef, useState } from "react";
import TurndownService from "turndown";
import { getMediaProxyUrl } from "../../lib/filesClient";
import {
  hasAdvancedMarkdownSyntax,
  isStrictHttpUrl,
  resolveRelativeCloudPath,
  sanitizeRichEditorHtml,
} from "../../lib/markdownHelpers";
import { handleToolbarKeyDown } from "../../lib/shortcuts";
import { IconButton } from "../ui/Tooltip";

interface RichWysiwygPaneProps {
  markdown: string;
  docPath: string;
  readOnly?: boolean;
  onChange: (next: string) => void;
  onSwitchToSplit: () => void;
}

function escapePipeCell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\r?\n+/g, " ").trim();
}

function encodeMarkdownPathSegments(rawPath: string): string {
  return rawPath
    .split("/")
    .map((seg) =>
      seg === "" || seg === "." || seg === ".."
        ? seg
        : encodeURIComponent(seg).replace(/\(/g, "%28").replace(/\)/g, "%29"),
    )
    .join("/");
}

function formatMarkdownImageDestination(rawSrc: string): string {
  return rawSrc
    .replace(/\r|\n/g, "")
    .replace(/\s/g, (ch) => encodeURIComponent(ch))
    .replace(/\(/g, "%28")
    .replace(/\)/g, "%29")
    .replace(/</g, "%3C")
    .replace(/>/g, "%3E");
}

function escapeMarkdownAltText(alt: string): string {
  return alt
    .replace(/\\/g, "\\\\")
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]");
}

function createTurndown(docParentDir: string): TurndownService {
  const td = new TurndownService({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
    bulletListMarker: "-",
  });

  td.addRule("strikethrough", {
    filter: (node) =>
      node.nodeName === "DEL" ||
      node.nodeName === "S" ||
      node.nodeName === "STRIKE",
    replacement: (content) => (content ? `~~${content}~~` : ""),
  });

  td.addRule("gfmTable", {
    filter: "table",
    replacement: (_content, node) => {
      const table = node as HTMLTableElement;
      const rows = Array.from(table.querySelectorAll("tr"));
      if (rows.length === 0) return "";

      const matrix = rows.map((tr) =>
        Array.from(tr.children)
          .filter((cell) => cell.nodeName === "TH" || cell.nodeName === "TD")
          .map((cell) => escapePipeCell(td.turndown(cell.innerHTML))),
      );
      const colCount = Math.max(1, ...matrix.map((r) => r.length));
      const padRow = (r: string[]) => {
        const padded = [...r];
        while (padded.length < colCount) padded.push("");
        return `| ${padded.join(" | ")} |`;
      };

      const header = padRow(matrix[0] ?? []);
      const divider = `| ${Array.from({ length: colCount }, () => "---").join(" | ")} |`;
      const body = matrix.slice(1).map(padRow);
      return `\n\n${[header, divider, ...body].join("\n")}\n\n`;
    },
  });

  td.addRule("taskListItem", {
    filter: (node) =>
      node.nodeName === "LI" && node.getAttribute("data-type") === "taskItem",
    replacement: (content, node) => {
      const checked =
        (node as HTMLElement).getAttribute("data-checked") === "true";
      const normalized = content
        .replace(/^\n+/, "")
        .replace(/\n+$/, "")
        .replace(/\n/gm, "\n  ");
      return `- [${checked ? "x" : " "}] ${normalized}\n`;
    },
  });

  td.addRule("stripProxyImageUrl", {
    filter: "img",
    replacement: (_content, node) => {
      const el = node as HTMLElement;
      const alt = el.getAttribute("alt") || "";
      let src = el.getAttribute("src") || "";
      if (src.startsWith("http://127.0.0.1:")) {
        try {
          const parsed = new URL(src);
          const cloudPath = parsed.searchParams.get("path");
          if (cloudPath) {
            const prefix = docParentDir === "/" ? "/" : `${docParentDir}/`;
            const rawRel = cloudPath.startsWith(prefix)
              ? `./${cloudPath.slice(prefix.length)}`
              : cloudPath;
            src = encodeMarkdownPathSegments(rawRel);
          }
        } catch {
          // Keep original src if URL parsing fails.
        }
      }
      return src
        ? `![${escapeMarkdownAltText(alt)}](${formatMarkdownImageDestination(src)})`
        : "";
    },
  });
  return td;
}

export function RichWysiwygPane({
  markdown,
  docPath,
  readOnly = false,
  onChange,
  onSwitchToSplit,
}: RichWysiwygPaneProps) {
  const docParentDir = useMemo(() => {
    const idx = docPath.lastIndexOf("/");
    return idx <= 0 ? "/" : docPath.slice(0, idx);
  }, [docPath]);
  const turndown = useMemo(() => createTurndown(docParentDir), [docParentDir]);
  const syncingRef = useRef(false);
  const hydratedRef = useRef(false);
  const [hydrated, setHydrated] = useState(false);
  const [hasUnresolvedImages, setHasUnresolvedImages] = useState(false);
  const [hasOrderedTasks, setHasOrderedTasks] = useState(false);
  const seqRef = useRef(0);
  const lastEmittedRef = useRef<string | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const hasAdvanced = useMemo(
    () => hasAdvancedMarkdownSyntax(markdown),
    [markdown],
  );
  // Keep editor strictly read-only until async hydration completes, or when the document
  // contains unsupported syntax (including marked-detected ordered tasks) or unresolved images.
  const effectiveReadOnly =
    readOnly ||
    hasAdvanced ||
    hasOrderedTasks ||
    !hydrated ||
    hasUnresolvedImages;
  const effectiveReadOnlyRef = useRef(effectiveReadOnly);
  effectiveReadOnlyRef.current = effectiveReadOnly;

  const editor = useEditor({
    editable: false,
    extensions: [
      StarterKit.configure({
        link: { openOnClick: false },
      }),
      Image,
      TaskList,
      TaskItem.configure({ nested: true }),
      Table.configure({ resizable: false }),
      TableRow,
      TableHeader,
      TableCell,
      Placeholder.configure({ placeholder: "Start writing your document…" }),
    ],
    content: "",
    onUpdate: ({ editor: ed }) => {
      if (
        !hydratedRef.current ||
        syncingRef.current ||
        effectiveReadOnlyRef.current
      ) {
        return;
      }
      const nextMd = turndown.turndown(ed.getHTML());
      lastEmittedRef.current = nextMd;
      onChangeRef.current(nextMd);
    },
  });

  useEffect(() => {
    if (!editor) return;
    syncingRef.current = true;
    try {
      editor.setEditable(!effectiveReadOnly, false);
    } finally {
      syncingRef.current = false;
    }
  }, [editor, effectiveReadOnly]);

  useEffect(() => {
    if (!editor) return;
    if (lastEmittedRef.current === markdown) return;
    const seq = ++seqRef.current;
    hydratedRef.current = false;
    setHydrated(false);

    const sync = async () => {
      const rawHtml = marked.parse(markdown, { async: false }) as string;
      const sanitized = sanitizeRichEditorHtml(rawHtml);
      const parser = new DOMParser();
      const parsed = parser.parseFromString(sanitized.html, "text/html");
      const imgs = Array.from(parsed.querySelectorAll("img"));
      let unresolvedCount = sanitized.strippedImageCount;
      await Promise.all(
        imgs.map(async (img) => {
          const src = img.getAttribute("src")?.trim();
          if (!src) {
            unresolvedCount += 1;
            return;
          }
          if (isStrictHttpUrl(src)) return;
          const cloudPath = resolveRelativeCloudPath(docParentDir, src);
          if (!cloudPath) {
            img.removeAttribute("src");
            unresolvedCount += 1;
            return;
          }
          const proxyUrl = await getMediaProxyUrl(cloudPath).catch(() => null);
          if (proxyUrl) {
            img.setAttribute("src", proxyUrl);
          } else if (isTauri()) {
            img.removeAttribute("src");
            unresolvedCount += 1;
          }
        }),
      );
      if (seq !== seqRef.current || editor.isDestroyed) return;
      syncingRef.current = true;
      try {
        editor.commands.setContent(parsed.body.innerHTML, {
          emitUpdate: false,
        });
        lastEmittedRef.current = markdown;
        hydratedRef.current = true;
        setHasOrderedTasks(sanitized.hasOrderedTaskList);
        setHasUnresolvedImages(unresolvedCount > 0);
        setHydrated(true);
      } finally {
        syncingRef.current = false;
      }
    };

    void sync();
  }, [editor, markdown, docParentDir]);

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-[var(--bg-surface)]">
      {(hasAdvanced || hasOrderedTasks || hasUnresolvedImages) && (
        <div
          role="status"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--status-warning)]/35 bg-[var(--status-warning-soft)] px-3 py-1.5 text-[11px] text-[var(--text-primary)]"
        >
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <AlertTriangle
              className="h-3.5 w-3.5 shrink-0 text-[var(--status-warning-text)]"
              strokeWidth={1.5}
            />
            <span className="truncate">
              {hasAdvanced || hasOrderedTasks
                ? "Read-only in Rich mode to protect math, Mermaid diagrams, footnotes, ordered checklists, or raw HTML. Switch to Split mode to edit safely."
                : "Read-only in Rich mode because an image link couldn't be resolved. Switch to Split mode to edit without losing image links."}
            </span>
          </span>
          <button
            type="button"
            onClick={onSwitchToSplit}
            className="shrink-0 rounded border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
          >
            Switch to Split
          </button>
        </div>
      )}

      {/* Compact TipTap formatting toolbar */}
      <div
        role="toolbar"
        aria-label="Rich text formatting"
        onKeyDown={handleToolbarKeyDown}
        className="flex h-9 shrink-0 items-center gap-0.5 border-b border-[var(--border-hairline)] bg-[var(--bg-sidebar)] px-2.5"
      >
        <IconButton
          size="xs"
          label="Heading 1"
          disabled={effectiveReadOnly}
          active={editor?.isActive("heading", { level: 1 })}
          onClick={() =>
            editor?.chain().focus().toggleHeading({ level: 1 }).run()
          }
        >
          <Heading1 className="h-3.5 w-3.5" strokeWidth={1.5} />
        </IconButton>
        <IconButton
          size="xs"
          label="Heading 2"
          disabled={effectiveReadOnly}
          active={editor?.isActive("heading", { level: 2 })}
          onClick={() =>
            editor?.chain().focus().toggleHeading({ level: 2 }).run()
          }
        >
          <Heading2 className="h-3.5 w-3.5" strokeWidth={1.5} />
        </IconButton>
        <span className="mx-1 h-4 w-px bg-[var(--border-hairline)]" />
        <IconButton
          size="xs"
          label="Bold"
          disabled={effectiveReadOnly}
          active={editor?.isActive("bold")}
          onClick={() => editor?.chain().focus().toggleBold().run()}
        >
          <Bold className="h-3.5 w-3.5" strokeWidth={1.5} />
        </IconButton>
        <IconButton
          size="xs"
          label="Italic"
          disabled={effectiveReadOnly}
          active={editor?.isActive("italic")}
          onClick={() => editor?.chain().focus().toggleItalic().run()}
        >
          <Italic className="h-3.5 w-3.5" strokeWidth={1.5} />
        </IconButton>
        <IconButton
          size="xs"
          label="Strikethrough"
          disabled={effectiveReadOnly}
          active={editor?.isActive("strike")}
          onClick={() => editor?.chain().focus().toggleStrike().run()}
        >
          <Strikethrough className="h-3.5 w-3.5" strokeWidth={1.5} />
        </IconButton>
        <IconButton
          size="xs"
          label="Inline code"
          disabled={effectiveReadOnly}
          active={editor?.isActive("code")}
          onClick={() => editor?.chain().focus().toggleCode().run()}
        >
          <Code className="h-3.5 w-3.5" strokeWidth={1.5} />
        </IconButton>
        <span className="mx-1 h-4 w-px bg-[var(--border-hairline)]" />
        <IconButton
          size="xs"
          label="Bullet list"
          disabled={effectiveReadOnly}
          active={editor?.isActive("bulletList")}
          onClick={() => editor?.chain().focus().toggleBulletList().run()}
        >
          <List className="h-3.5 w-3.5" strokeWidth={1.5} />
        </IconButton>
        <IconButton
          size="xs"
          label="Numbered list"
          disabled={effectiveReadOnly}
          active={editor?.isActive("orderedList")}
          onClick={() => editor?.chain().focus().toggleOrderedList().run()}
        >
          <ListOrdered className="h-3.5 w-3.5" strokeWidth={1.5} />
        </IconButton>
        <IconButton
          size="xs"
          label="Checklist"
          disabled={effectiveReadOnly}
          active={editor?.isActive("taskList")}
          onClick={() => editor?.chain().focus().toggleTaskList().run()}
        >
          <ListChecks className="h-3.5 w-3.5" strokeWidth={1.5} />
        </IconButton>
        <IconButton
          size="xs"
          label="Blockquote"
          disabled={effectiveReadOnly}
          active={editor?.isActive("blockquote")}
          onClick={() => editor?.chain().focus().toggleBlockquote().run()}
        >
          <Quote className="h-3.5 w-3.5" strokeWidth={1.5} />
        </IconButton>
        <IconButton
          size="xs"
          label="Insert 3x3 table"
          disabled={effectiveReadOnly}
          onClick={() =>
            editor
              ?.chain()
              .focus()
              .insertTable({ rows: 3, cols: 3, withHeaderRow: true })
              .run()
          }
        >
          <TableIcon className="h-3.5 w-3.5" strokeWidth={1.5} />
        </IconButton>
      </div>

      <div className="fr-prose min-h-0 flex-1 overflow-y-auto px-6 py-5">
        <div className="mx-auto w-full max-w-3xl">
          <EditorContent editor={editor} />
        </div>
      </div>
    </div>
  );
}
