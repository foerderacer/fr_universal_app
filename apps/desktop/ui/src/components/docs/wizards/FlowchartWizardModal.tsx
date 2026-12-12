import { GitBranch, Plus, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  buildFlowchartMarkdown,
  buildFlowchartMermaidSource,
  type FlowchartDirection,
  type FlowchartEdgeDraft,
  type FlowchartEdgeStyle,
  type FlowchartNodeDraft,
  type FlowchartShape,
} from "../../../lib/docsWizards";
import { renderMermaidIsolated } from "../../../lib/mermaidClient";
import { IconButton } from "../../ui/Tooltip";
import { Modal } from "../../ui/Modal";
import { Select } from "../../ui/Select";

interface FlowchartWizardModalProps {
  onInsert: (markdown: string) => void;
  onClose: () => void;
}

const DIRECTION_OPTIONS: Array<{ value: FlowchartDirection; label: string }> = [
  { value: "LR", label: "Left → Right (LR)" },
  { value: "TD", label: "Top → Down (TD)" },
  { value: "RL", label: "Right → Left (RL)" },
  { value: "BT", label: "Bottom → Top (BT)" },
];

const SHAPE_OPTIONS: Array<{ value: FlowchartShape; label: string }> = [
  { value: "rect", label: "Process [ ]" },
  { value: "rounded", label: "Rounded ( )" },
  { value: "diamond", label: "Decision { }" },
  { value: "stadium", label: "Start/End ([ ])" },
  { value: "cylinder", label: "Data [( )]" },
];

const EDGE_STYLE_OPTIONS: Array<{ value: FlowchartEdgeStyle; label: string }> = [
  { value: "solid", label: "Solid →" },
  { value: "dashed", label: "Dashed ⇢" },
  { value: "thick", label: "Thick ⟹" },
];

let previewCounter = 0;

export function FlowchartWizardModal({
  onInsert,
  onClose,
}: FlowchartWizardModalProps) {
  const [direction, setDirection] = useState<FlowchartDirection>("LR");
  const [nodes, setNodes] = useState<FlowchartNodeDraft[]>([
    { id: "A", label: "Start", shape: "stadium" },
    { id: "B", label: "Safety Check", shape: "diamond" },
    { id: "C", label: "Ready to Drive", shape: "rect" },
    { id: "D", label: "Fault Latch", shape: "rounded" },
  ]);
  const [edges, setEdges] = useState<FlowchartEdgeDraft[]>([
    { from: "A", to: "B", label: "power on", style: "solid" },
    { from: "B", to: "C", label: "pass", style: "thick" },
    { from: "B", to: "D", label: "fail", style: "dashed" },
  ]);
  const [previewSvg, setPreviewSvg] = useState("");
  const [previewError, setPreviewError] = useState<string | null>(null);
  const seqRef = useRef(0);

  const mermaidSource = useMemo(
    () => buildFlowchartMermaidSource(direction, nodes, edges),
    [direction, nodes, edges],
  );

  useEffect(() => {
    const seq = ++seqRef.current;
    const isDark = document.documentElement.classList.contains("dark");
    const timer = window.setTimeout(() => {
      void renderMermaidIsolated(
        `fr-mmd-wiz-flow-${++previewCounter}`,
        mermaidSource,
        isDark ? "dark" : "default",
      )
        .then((svg) => {
          if (seq !== seqRef.current) return;
          setPreviewSvg(svg);
          setPreviewError(null);
        })
        .catch((err) => {
          if (seq !== seqRef.current) return;
          setPreviewSvg("");
          setPreviewError(
            err instanceof Error ? err.message : "Preview unavailable",
          );
        });
    }, 220);
    return () => {
      window.clearTimeout(timer);
      seqRef.current += 1;
    };
  }, [mermaidSource]);

  const nodeOptions = useMemo(
    () =>
      nodes.map((n) => ({
        value: n.id,
        label: `${n.id}: ${n.label || n.id}`,
      })),
    [nodes],
  );

  function addNode() {
    const nextIdx = nodes.length + 1;
    const id = `N${nextIdx}`;
    setNodes((prev) => [
      ...prev,
      { id, label: `Step ${nextIdx}`, shape: "rect" },
    ]);
  }

  function removeNode(id: string) {
    setNodes((prev) => prev.filter((n) => n.id !== id));
    setEdges((prev) => prev.filter((e) => e.from !== id && e.to !== id));
  }

  function addEdge() {
    const from = nodes[0]?.id ?? "A";
    const to = nodes[1]?.id ?? from;
    setEdges((prev) => [...prev, { from, to, label: "", style: "solid" }]);
  }

  return (
    <Modal ariaLabel="Insert Mermaid Flowchart" onClose={onClose}>
      <div className="flex max-h-[88vh] w-full max-w-4xl flex-col overflow-hidden rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] shadow-xl">
        {/* Header */}
        <div className="flex h-11 shrink-0 items-center justify-between border-b border-[var(--border-hairline)] bg-[var(--bg-sidebar)] px-4">
          <div className="flex items-center gap-2 text-xs font-medium text-[var(--text-primary)]">
            <GitBranch
              className="h-4 w-4 text-[var(--accent-text)]"
              strokeWidth={1.5}
            />
            Flowchart Wizard
          </div>
          <IconButton label="Close dialog" onClick={onClose}>
            <X className="h-4 w-4" strokeWidth={1.5} />
          </IconButton>
        </div>

        {/* Body */}
        <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 overflow-y-auto p-4 text-xs md:grid-cols-2">
          {/* Left: Builder Controls */}
          <div className="space-y-4">
            <div className="flex items-center justify-between gap-2">
              <label className="text-[11px] font-medium tracking-wider text-[var(--text-muted)] uppercase">
                Direction
              </label>
              <Select
                ariaLabel="Flowchart direction"
                value={direction}
                onChange={(v) => setDirection(v as FlowchartDirection)}
                options={DIRECTION_OPTIONS}
                className="w-44"
              />
            </div>

            {/* Nodes */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-medium tracking-wider text-[var(--text-muted)] uppercase">
                  Nodes ({nodes.length})
                </span>
                <button
                  type="button"
                  onClick={addNode}
                  className="inline-flex h-6 items-center gap-1 rounded border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <Plus className="h-3 w-3" strokeWidth={1.5} />
                  Add Node
                </button>
              </div>
              <div className="max-h-44 space-y-1.5 overflow-y-auto pr-1">
                {nodes.map((node, idx) => (
                  <div
                    key={node.id}
                    className="flex items-center gap-1.5 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] p-1.5"
                  >
                    <span className="mono-num w-8 shrink-0 text-center text-[11px] font-medium text-[var(--accent-text)]">
                      {node.id}
                    </span>
                    <input
                      type="text"
                      aria-label={`Node ${node.id} label`}
                      value={node.label}
                      onChange={(e) => {
                        const next = e.target.value;
                        setNodes((prev) =>
                          prev.map((n, i) =>
                            i === idx ? { ...n, label: next } : n,
                          ),
                        );
                      }}
                      placeholder="Label"
                      className="h-6 min-w-0 flex-1 rounded border border-[var(--border-strong)] bg-[var(--bg-surface)] px-1.5 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                    />
                    <Select
                      ariaLabel={`Node ${node.id} shape`}
                      value={node.shape}
                      onChange={(shape) =>
                        setNodes((prev) =>
                          prev.map((n, i) =>
                            i === idx
                              ? { ...n, shape: shape as FlowchartShape }
                              : n,
                          ),
                        )
                      }
                      options={SHAPE_OPTIONS}
                      className="w-28"
                    />
                    <IconButton
                      label={`Remove node ${node.id}`}
                      disabled={nodes.length <= 1}
                      onClick={() => removeNode(node.id)}
                    >
                      <Trash2 className="h-3.5 w-3.5" strokeWidth={1.5} />
                    </IconButton>
                  </div>
                ))}
              </div>
            </div>

            {/* Edges */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-medium tracking-wider text-[var(--text-muted)] uppercase">
                  Connections ({edges.length})
                </span>
                <button
                  type="button"
                  disabled={nodes.length < 2}
                  onClick={addEdge}
                  className="inline-flex h-6 items-center gap-1 rounded border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-40"
                >
                  <Plus className="h-3 w-3" strokeWidth={1.5} />
                  Add Edge
                </button>
              </div>
              <div className="max-h-44 space-y-1.5 overflow-y-auto pr-1">
                {edges.map((edge, idx) => (
                  <div
                    key={`edge-${idx}`}
                    className="flex flex-wrap items-center gap-1.5 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] p-1.5"
                  >
                    <Select
                      ariaLabel={`Edge ${idx + 1} source`}
                      value={edge.from}
                      onChange={(from) =>
                        setEdges((prev) =>
                          prev.map((ed, i) => (i === idx ? { ...ed, from } : ed)),
                        )
                      }
                      options={nodeOptions}
                      className="w-24"
                    />
                    <Select
                      ariaLabel={`Edge ${idx + 1} style`}
                      value={edge.style}
                      onChange={(style) =>
                        setEdges((prev) =>
                          prev.map((ed, i) =>
                            i === idx
                              ? { ...ed, style: style as FlowchartEdgeStyle }
                              : ed,
                          ),
                        )
                      }
                      options={EDGE_STYLE_OPTIONS}
                      className="w-24"
                    />
                    <Select
                      ariaLabel={`Edge ${idx + 1} target`}
                      value={edge.to}
                      onChange={(to) =>
                        setEdges((prev) =>
                          prev.map((ed, i) => (i === idx ? { ...ed, to } : ed)),
                        )
                      }
                      options={nodeOptions}
                      className="w-24"
                    />
                    <input
                      type="text"
                      aria-label={`Edge ${idx + 1} label`}
                      value={edge.label}
                      onChange={(e) => {
                        const next = e.target.value;
                        setEdges((prev) =>
                          prev.map((ed, i) =>
                            i === idx ? { ...ed, label: next } : ed,
                          ),
                        );
                      }}
                      placeholder="Label (optional)"
                      className="h-6 min-w-[72px] flex-1 rounded border border-[var(--border-strong)] bg-[var(--bg-surface)] px-1.5 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                    />
                    <IconButton
                      label={`Remove edge ${idx + 1}`}
                      onClick={() =>
                        setEdges((prev) => prev.filter((_, i) => i !== idx))
                      }
                    >
                      <Trash2 className="h-3.5 w-3.5" strokeWidth={1.5} />
                    </IconButton>
                  </div>
                ))}
              </div>
            </div>
          </div>

          {/* Right: Live Sandboxed Preview & Source */}
          <div className="flex flex-col gap-3">
            <div className="flex min-h-[220px] flex-1 flex-col rounded-md border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] p-3">
              <span className="mb-2 text-[11px] font-medium tracking-wider text-[var(--text-muted)] uppercase">
                Live Preview
              </span>
              {previewError ? (
                <div className="rounded border border-[var(--status-warning)] bg-[var(--status-warning-soft)] p-2 text-[11px] text-[var(--text-primary)]">
                  {previewError}
                </div>
              ) : previewSvg ? (
                <div
                  className="flex flex-1 items-center justify-center overflow-auto"
                  dangerouslySetInnerHTML={{ __html: previewSvg }}
                />
              ) : (
                <div className="flex flex-1 items-center justify-center text-[11px] text-[var(--text-muted)]">
                  Rendering flowchart…
                </div>
              )}
            </div>

            <div>
              <span className="mb-1 block text-[11px] font-medium tracking-wider text-[var(--text-muted)] uppercase">
                Mermaid Source
              </span>
              <pre className="mono-num max-h-32 overflow-auto rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2.5 text-[11px] text-[var(--text-secondary)]">
                {mermaidSource}
              </pre>
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-[var(--border-hairline)] bg-[var(--bg-sidebar)] px-4 py-2.5">
          <button
            type="button"
            onClick={onClose}
            className="h-7 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={nodes.length === 0}
            onClick={() => {
              onInsert(buildFlowchartMarkdown(direction, nodes, edges));
              onClose();
            }}
            className="h-7 rounded-md bg-[var(--accent)] px-3 text-xs font-medium text-[var(--accent-fg)] hover:bg-[var(--accent-hover)] disabled:opacity-50"
          >
            Insert Flowchart
          </button>
        </div>
      </div>
    </Modal>
  );
}
