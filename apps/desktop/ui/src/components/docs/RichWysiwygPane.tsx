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
  Table as TableIcon,
} from "lucide-react";
import { marked } from "marked";
import { useEffect, useMemo, useRef } from "react";
import TurndownService from "turndown";
import { getMediaProxyUrl } from "../../lib/filesClient";
import {
  hasAdvancedMarkdownSyntax,
  resolveRelativeCloudPath,
  sanitizeMarkdownHtml,
} from "../../lib/markdownHelpers";
import { handleToolbarKeyDown } from "../../lib/shortcuts";
import { IconButton } from "../ui/Tooltip";

interface RichWysiwygPaneProps {
  markdown: string;
  docPath: string;
  onChange: (next: string) => void;
  onSwitchToSplit: () => void;
}

function createTurndown(docParentDir: string): TurndownService {
  const td = new TurndownService({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
    bulletListMarker: "-",
  });
  td.addRule("taskListItem", {
    filter: (node) =>
      node.nodeName === "LI" && node.getAttribute("data-type") === "taskItem",
    replacement: (content, node) => {
      const checked =
        (node as HTMLElement).getAttribute("data-checked") === "true";
      return `- [${checked ? "x" : " "}] ${content.trim()}\n`;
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
            src = cloudPath.startsWith(prefix)
              ? `./${cloudPath.slice(prefix.length)}`
              : cloudPath;
          }
        } catch {
          // Keep original src if URL parsing fails.
        }
      }
      return src ? `![${alt}](${src})` : "";
    },
  });
  return td;
}

export function RichWysiwygPane({
  markdown,
  docPath,
  onChange,
  onSwitchToSplit,
}: RichWysiwygPaneProps) {
  const docParentDir = useMemo(() => {
    const idx = docPath.lastIndexOf("/");
    return idx <= 0 ? "/" : docPath.slice(0, idx);
  }, [docPath]);
  const turndown = useMemo(() => createTurndown(docParentDir), [docParentDir]);
  const syncingRef = useRef(false);
  const seqRef = useRef(0);
  const lastEmittedRef = useRef<string | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const hasAdvanced = useMemo(
    () => hasAdvancedMarkdownSyntax(markdown),
    [markdown],
  );

  const editor = useEditor({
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
      if (syncingRef.current) return;
      const nextMd = turndown.turndown(ed.getHTML());
      lastEmittedRef.current = nextMd;
      onChangeRef.current(nextMd);
    },
  });

  useEffect(() => {
    if (!editor) return;
    if (lastEmittedRef.current === markdown) return;
    const seq = ++seqRef.current;

    const sync = async () => {
      const rawHtml = marked.parse(markdown, { async: false }) as string;
      const cleanHtml = sanitizeMarkdownHtml(rawHtml);
      const parser = new DOMParser();
      const parsed = parser.parseFromString(cleanHtml, "text/html");
      const imgs = Array.from(parsed.querySelectorAll("img"));
      await Promise.all(
        imgs.map(async (img) => {
          const src = img.getAttribute("src");
          if (!src) return;
          const cloudPath = resolveRelativeCloudPath(docParentDir, src);
          if (!cloudPath) return;
          const proxyUrl = await getMediaProxyUrl(cloudPath).catch(() => null);
          if (proxyUrl) img.setAttribute("src", proxyUrl);
        }),
      );
      if (seq !== seqRef.current || editor.isDestroyed) return;
      syncingRef.current = true;
      try {
        editor.commands.setContent(parsed.body.innerHTML, {
          emitUpdate: false,
        });
        lastEmittedRef.current = markdown;
      } finally {
        syncingRef.current = false;
      }
    };

    void sync();
  }, [editor, markdown, docParentDir]);

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-[var(--bg-surface)]">
      {hasAdvanced && (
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
              This document contains math, Mermaid diagrams, or footnotes — Split
              mode preserves advanced syntax best.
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
          active={editor?.isActive("bold")}
          onClick={() => editor?.chain().focus().toggleBold().run()}
        >
          <Bold className="h-3.5 w-3.5" strokeWidth={1.5} />
        </IconButton>
        <IconButton
          size="xs"
          label="Italic"
          active={editor?.isActive("italic")}
          onClick={() => editor?.chain().focus().toggleItalic().run()}
        >
          <Italic className="h-3.5 w-3.5" strokeWidth={1.5} />
        </IconButton>
        <IconButton
          size="xs"
          label="Inline code"
          active={editor?.isActive("code")}
          onClick={() => editor?.chain().focus().toggleCode().run()}
        >
          <Code className="h-3.5 w-3.5" strokeWidth={1.5} />
        </IconButton>
        <span className="mx-1 h-4 w-px bg-[var(--border-hairline)]" />
        <IconButton
          size="xs"
          label="Bullet list"
          active={editor?.isActive("bulletList")}
          onClick={() => editor?.chain().focus().toggleBulletList().run()}
        >
          <List className="h-3.5 w-3.5" strokeWidth={1.5} />
        </IconButton>
        <IconButton
          size="xs"
          label="Numbered list"
          active={editor?.isActive("orderedList")}
          onClick={() => editor?.chain().focus().toggleOrderedList().run()}
        >
          <ListOrdered className="h-3.5 w-3.5" strokeWidth={1.5} />
        </IconButton>
        <IconButton
          size="xs"
          label="Checklist"
          active={editor?.isActive("taskList")}
          onClick={() => editor?.chain().focus().toggleTaskList().run()}
        >
          <ListChecks className="h-3.5 w-3.5" strokeWidth={1.5} />
        </IconButton>
        <IconButton
          size="xs"
          label="Blockquote"
          active={editor?.isActive("blockquote")}
          onClick={() => editor?.chain().focus().toggleBlockquote().run()}
        >
          <Quote className="h-3.5 w-3.5" strokeWidth={1.5} />
        </IconButton>
        <IconButton
          size="xs"
          label="Insert 3x3 table"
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
