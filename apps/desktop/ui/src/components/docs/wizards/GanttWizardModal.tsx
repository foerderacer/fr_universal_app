import { CalendarRange, Plus, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  buildGanttMarkdown,
  buildGanttMermaidSource,
  type GanttSectionDraft,
  type GanttTaskStatus,
} from "../../../lib/docsWizards";
import { renderMermaidIsolated } from "../../../lib/mermaidClient";
import { IconButton } from "../../ui/Tooltip";
import { Modal } from "../../ui/Modal";
import { Select } from "../../ui/Select";

interface GanttWizardModalProps {
  onInsert: (markdown: string) => void;
  onClose: () => void;
}

const STATUS_OPTIONS: Array<{ value: GanttTaskStatus; label: string }> = [
  { value: "", label: "Normal" },
  { value: "active", label: "Active" },
  { value: "done", label: "Done" },
  { value: "crit", label: "Critical" },
];

let ganttPreviewCounter = 0;

export function GanttWizardModal({ onInsert, onClose }: GanttWizardModalProps) {
  const today = useMemo(() => new Date().toISOString().slice(0, 10), []);
  const [title, setTitle] = useState("Subsystem Build Schedule");
  const [dateFormat, setDateFormat] = useState("YYYY-MM-DD");
  const [sections, setSections] = useState<GanttSectionDraft[]>([
    {
      name: "Design & Simulation",
      tasks: [
        {
          id: "cad",
          label: "CAD Freeze",
          status: "done",
          startOrAfter: today,
          duration: "7d",
        },
        {
          id: "fea",
          label: "FEA Sign-off",
          status: "active",
          startOrAfter: "after cad",
          duration: "5d",
        },
      ],
    },
    {
      name: "Manufacturing",
      tasks: [
        {
          id: "cnc",
          label: "CNC Machining",
          status: "crit",
          startOrAfter: "after fea",
          duration: "10d",
        },
      ],
    },
  ]);

  const [previewSvg, setPreviewSvg] = useState("");
  const [previewError, setPreviewError] = useState<string | null>(null);
  const seqRef = useRef(0);

  const mermaidSource = useMemo(
    () => buildGanttMermaidSource(title, dateFormat, sections),
    [title, dateFormat, sections],
  );

  useEffect(() => {
    const seq = ++seqRef.current;
    const isDark = document.documentElement.classList.contains("dark");
    const timer = window.setTimeout(() => {
      void renderMermaidIsolated(
        `fr-mmd-wiz-gantt-${++ganttPreviewCounter}`,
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
    }, 240);
    return () => {
      window.clearTimeout(timer);
      seqRef.current += 1;
    };
  }, [mermaidSource]);

  function addSection() {
    const idx = sections.length + 1;
    setSections((prev) => [
      ...prev,
      {
        name: `Phase ${idx}`,
        tasks: [
          {
            id: `task_${idx}_1`,
            label: "New Task",
            status: "",
            startOrAfter: today,
            duration: "5d",
          },
        ],
      },
    ]);
  }

  function addTask(sIdx: number) {
    setSections((prev) =>
      prev.map((sec, i) => {
        if (i !== sIdx) return sec;
        const tIdx = sec.tasks.length + 1;
        const prevTaskId = sec.tasks[sec.tasks.length - 1]?.id;
        return {
          ...sec,
          tasks: [
            ...sec.tasks,
            {
              id: `t${sIdx + 1}_${tIdx}`,
              label: `Task ${tIdx}`,
              status: "",
              startOrAfter: prevTaskId ? `after ${prevTaskId}` : today,
              duration: "5d",
            },
          ],
        };
      }),
    );
  }

  return (
    <Modal ariaLabel="Insert Mermaid Gantt Chart" onClose={onClose}>
      <div className="flex max-h-[88vh] w-full max-w-4xl flex-col overflow-hidden rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] shadow-xl">
        {/* Header */}
        <div className="flex h-11 shrink-0 items-center justify-between border-b border-[var(--border-hairline)] bg-[var(--bg-sidebar)] px-4">
          <div className="flex items-center gap-2 text-xs font-medium text-[var(--text-primary)]">
            <CalendarRange
              className="h-4 w-4 text-[var(--accent-text)]"
              strokeWidth={1.5}
            />
            Gantt Chart Wizard
          </div>
          <IconButton label="Close dialog" onClick={onClose}>
            <X className="h-4 w-4" strokeWidth={1.5} />
          </IconButton>
        </div>

        {/* Body */}
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4 text-xs">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="sm:col-span-2">
              <label
                htmlFor="fr-gantt-title"
                className="mb-1 block text-[11px] font-medium text-[var(--text-muted)] uppercase"
              >
                Chart Title
              </label>
              <input
                id="fr-gantt-title"
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                className="h-7 w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
              />
            </div>
            <div>
              <label
                htmlFor="fr-gantt-datefmt"
                className="mb-1 block text-[11px] font-medium text-[var(--text-muted)] uppercase"
              >
                Date Format
              </label>
              <input
                id="fr-gantt-datefmt"
                type="text"
                value={dateFormat}
                onChange={(e) => setDateFormat(e.target.value)}
                className="mono-num h-7 w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
              />
            </div>
          </div>

          {/* Sections & Tasks */}
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-medium tracking-wider text-[var(--text-muted)] uppercase">
                Sections &amp; Tasks
              </span>
              <button
                type="button"
                onClick={addSection}
                className="inline-flex h-6 items-center gap-1 rounded border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <Plus className="h-3 w-3" strokeWidth={1.5} />
                Add Section
              </button>
            </div>

            {sections.map((section, sIdx) => (
              <div
                key={`sec-${sIdx}`}
                className="space-y-2 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] p-2.5"
              >
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    aria-label={`Section ${sIdx + 1} name`}
                    value={section.name}
                    onChange={(e) => {
                      const next = e.target.value;
                      setSections((prev) =>
                        prev.map((s, i) =>
                          i === sIdx ? { ...s, name: next } : s,
                        ),
                      );
                    }}
                    className="h-6 flex-1 rounded border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 text-xs font-medium text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => addTask(sIdx)}
                    className="inline-flex h-6 items-center gap-1 rounded border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    <Plus className="h-3 w-3" strokeWidth={1.5} />
                    Task
                  </button>
                  <IconButton
                    label={`Remove section ${sIdx + 1}`}
                    disabled={sections.length <= 1}
                    onClick={() =>
                      setSections((prev) => prev.filter((_, i) => i !== sIdx))
                    }
                  >
                    <Trash2 className="h-3.5 w-3.5" strokeWidth={1.5} />
                  </IconButton>
                </div>

                <div className="space-y-1.5">
                  {section.tasks.map((task, tIdx) => (
                    <div
                      key={`t-${sIdx}-${tIdx}`}
                      className="grid grid-cols-12 items-center gap-1.5"
                    >
                      <input
                        type="text"
                        aria-label={`Task ${tIdx + 1} label`}
                        value={task.label}
                        onChange={(e) => {
                          const next = e.target.value;
                          setSections((prev) =>
                            prev.map((s, si) =>
                              si !== sIdx
                                ? s
                                : {
                                    ...s,
                                    tasks: s.tasks.map((t, ti) =>
                                      ti === tIdx ? { ...t, label: next } : t,
                                    ),
                                  },
                            ),
                          );
                        }}
                        placeholder="Task name"
                        className="col-span-3 h-6 rounded border border-[var(--border-strong)] bg-[var(--bg-surface)] px-1.5 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                      />
                      <input
                        type="text"
                        aria-label={`Task ${tIdx + 1} ID`}
                        value={task.id}
                        onChange={(e) => {
                          const next = e.target.value;
                          setSections((prev) =>
                            prev.map((s, si) =>
                              si !== sIdx
                                ? s
                                : {
                                    ...s,
                                    tasks: s.tasks.map((t, ti) =>
                                      ti === tIdx ? { ...t, id: next } : t,
                                    ),
                                  },
                            ),
                          );
                        }}
                        placeholder="id"
                        className="mono-num col-span-2 h-6 rounded border border-[var(--border-strong)] bg-[var(--bg-surface)] px-1.5 text-[11px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                      />
                      <div className="col-span-2">
                        <Select
                          ariaLabel={`Task ${tIdx + 1} status`}
                          value={task.status}
                          onChange={(status) =>
                            setSections((prev) =>
                              prev.map((s, si) =>
                                si !== sIdx
                                  ? s
                                  : {
                                      ...s,
                                      tasks: s.tasks.map((t, ti) =>
                                        ti === tIdx
                                          ? { ...t, status: status as GanttTaskStatus }
                                          : t,
                                      ),
                                    },
                              ),
                            )
                          }
                          options={STATUS_OPTIONS}
                        />
                      </div>
                      <input
                        type="text"
                        aria-label={`Task ${tIdx + 1} start or dependency`}
                        value={task.startOrAfter}
                        onChange={(e) => {
                          const next = e.target.value;
                          setSections((prev) =>
                            prev.map((s, si) =>
                              si !== sIdx
                                ? s
                                : {
                                    ...s,
                                    tasks: s.tasks.map((t, ti) =>
                                      ti === tIdx
                                        ? { ...t, startOrAfter: next }
                                        : t,
                                    ),
                                  },
                            ),
                          );
                        }}
                        placeholder="YYYY-MM-DD or after id"
                        className="mono-num col-span-3 h-6 rounded border border-[var(--border-strong)] bg-[var(--bg-surface)] px-1.5 text-[11px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                      />
                      <input
                        type="text"
                        aria-label={`Task ${tIdx + 1} duration`}
                        value={task.duration}
                        onChange={(e) => {
                          const next = e.target.value;
                          setSections((prev) =>
                            prev.map((s, si) =>
                              si !== sIdx
                                ? s
                                : {
                                    ...s,
                                    tasks: s.tasks.map((t, ti) =>
                                      ti === tIdx
                                        ? { ...t, duration: next }
                                        : t,
                                    ),
                                  },
                            ),
                          );
                        }}
                        placeholder="5d"
                        className="mono-num col-span-1 h-6 rounded border border-[var(--border-strong)] bg-[var(--bg-surface)] px-1.5 text-[11px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                      />
                      <div className="col-span-1 flex justify-end">
                        <IconButton
                          label={`Remove task ${tIdx + 1}`}
                          disabled={section.tasks.length <= 1}
                          onClick={() =>
                            setSections((prev) =>
                              prev.map((s, si) =>
                                si !== sIdx
                                  ? s
                                  : {
                                      ...s,
                                      tasks: s.tasks.filter(
                                        (_, ti) => ti !== tIdx,
                                      ),
                                    },
                              ),
                            )
                          }
                        >
                          <Trash2 className="h-3.5 w-3.5" strokeWidth={1.5} />
                        </IconButton>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>

          {/* Live Preview */}
          <div className="rounded-md border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] p-3">
            <span className="mb-2 block text-[11px] font-medium tracking-wider text-[var(--text-muted)] uppercase">
              Live Preview
            </span>
            {previewError ? (
              <div className="rounded border border-[var(--status-warning)] bg-[var(--status-warning-soft)] p-2 text-[11px] text-[var(--text-primary)]">
                {previewError}
              </div>
            ) : previewSvg ? (
              <div
                className="overflow-x-auto"
                dangerouslySetInnerHTML={{ __html: previewSvg }}
              />
            ) : (
              <div className="py-6 text-center text-[11px] text-[var(--text-muted)]">
                Rendering Gantt chart…
              </div>
            )}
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
            onClick={() => {
              onInsert(buildGanttMarkdown(title, dateFormat, sections));
              onClose();
            }}
            className="h-7 rounded-md bg-[var(--accent)] px-3 text-xs font-medium text-[var(--accent-fg)] hover:bg-[var(--accent-hover)]"
          >
            Insert Gantt Chart
          </button>
        </div>
      </div>
    </Modal>
  );
}
