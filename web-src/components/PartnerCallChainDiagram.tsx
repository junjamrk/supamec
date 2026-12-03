import React from 'react';
import { Activity, FileCode2, GitBranch, SearchCode } from 'lucide-react';
import type { WorktreeTaskItem } from '../types';

export interface PartnerCallChainDiagramProps {
  readonly repoId: string;
  readonly activeTask?: WorktreeTaskItem;
  readonly isStreaming: boolean;
  readonly streamStatusText?: string;
}

interface FlowNodeSpec {
  readonly id: string;
  readonly stage: string;
  readonly label: string;
  readonly state: 'done' | 'active' | 'pending';
}

function shortenPath(raw?: string): string {
  if (!raw) return '核心模块扫描';
  const parts = raw.split('/').filter(Boolean);
  const last = parts[parts.length - 1] ?? raw;
  return last.length > 18 ? `${last.slice(0, 16)}..` : last;
}

export const PartnerCallChainDiagram: React.FC<PartnerCallChainDiagramProps> = ({
  repoId,
  activeTask,
  isStreaming,
  streamStatusText,
}) => {
  const primaryFile = activeTask?.changedFiles?.[0] ?? activeTask?.diffPreview?.filePath;
  const fileCount = activeTask?.changedFiles?.length ?? (primaryFile ? 1 : 0);
  const isRunning = isStreaming || activeTask?.status === 'running';
  const isMerged = activeTask?.status === 'merged';

  const nodes: readonly FlowNodeSpec[] = [
    {
      id: 'ctx',
      stage: '01 / SIGNAL',
      label: activeTask ? activeTask.title.slice(0, 14) : '源码上下文输入',
      state: 'done',
    },
    {
      id: 'anchor',
      stage: '02 / ANCHOR',
      label: isStreaming && streamStatusText ? streamStatusText.slice(0, 14) : `${repoId} 链路检索`,
      state: isStreaming && !activeTask ? 'active' : 'done',
    },
    {
      id: 'target',
      stage: '03 / MODULE',
      label: primaryFile
        ? `${shortenPath(primaryFile)}${fileCount > 1 ? ` +${fileCount - 1}` : ''}`
        : '只读 AST / 调用图',
      state: isRunning ? 'active' : 'done',
    },
    {
      id: 'gate',
      stage: '04 / GATE',
      label: activeTask
        ? isMerged
          ? '已合入主分支'
          : activeTask.status === 'review_diff'
            ? 'Unified Diff 待审'
            : activeTask.branchName.slice(0, 15)
        : '零改写安全核验',
      state: isMerged ? 'done' : activeTask?.status === 'review_diff' ? 'active' : isRunning ? 'pending' : 'done',
    },
  ];

  return (
    <section className="rounded-xl bg-paper-pill dark:bg-slate-pill border border-hairline-light dark:border-white/8 px-3.5 py-2.5 flex flex-col gap-2 msg-enter">
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 font-mono text-[11px] text-ink-strong dark:text-chalk-ink font-medium">
          <Activity
            className="w-3.5 h-3.5 text-mint-ink dark:text-calibrated-mint shrink-0"
            strokeWidth={1.5}
          />
          <span>执行拓扑与隔离调用链</span>
        </span>

        <span className="inline-flex items-center gap-2 font-mono tabular-nums text-[10.5px] text-ink-muted dark:text-muted-pewter">
          {activeTask ? (
            <span className="inline-flex items-center gap-1 text-mint-ink dark:text-calibrated-mint">
              <GitBranch className="w-3 h-3 shrink-0" strokeWidth={1.5} />
              <span>{activeTask.branchName}</span>
            </span>
          ) : (
            <span className="inline-flex items-center gap-1">
              <SearchCode className="w-3 h-3 shrink-0" strokeWidth={1.5} />
              <span>READONLY_TRACE</span>
            </span>
          )}
          {fileCount > 0 ? (
            <span className="inline-flex items-center gap-1">
              <FileCode2 className="w-3 h-3 shrink-0" strokeWidth={1.5} />
              <span>{fileCount} files</span>
            </span>
          ) : null}
        </span>
      </div>

      <div className="w-full overflow-x-auto">
        <svg
          viewBox="0 0 680 68"
          className="w-full min-w-[540px] h-[68px] text-mint-ink dark:text-calibrated-mint select-none"
          role="img"
          aria-label="研发搭档动态执行调用链图谱"
        >
          {/* Connecting flow edges */}
          {[0, 1, 2].map((idx) => {
            const x1 = 152 + idx * 172;
            const x2 = 176 + idx * 172;
            const flowing = isRunning || nodes[idx + 1]?.state === 'active';
            return (
              <g key={`edge_${idx}`}>
                <line
                  x1={x1}
                  y1={34}
                  x2={x2}
                  y2={34}
                  stroke="currentColor"
                  strokeOpacity={0.22}
                  strokeWidth={1.5}
                />
                <line
                  x1={x1}
                  y1={34}
                  x2={x2}
                  y2={34}
                  stroke="currentColor"
                  strokeOpacity={flowing ? 0.95 : 0.45}
                  strokeWidth={1.75}
                  className={flowing ? 'arch-flow-edge' : ''}
                />
              </g>
            );
          })}

          {/* Topology nodes */}
          {nodes.map((node, idx) => {
            const x = 6 + idx * 172;
            const isActive = node.state === 'active';
            const isDone = node.state === 'done';
            return (
              <g key={node.id} transform={`translate(${x}, 6)`}>
                <rect
                  x={0}
                  y={0}
                  width={146}
                  height={56}
                  rx={10}
                  fill="currentColor"
                  fillOpacity={isActive ? 0.14 : isDone ? 0.06 : 0.02}
                  stroke="currentColor"
                  strokeOpacity={isActive ? 0.75 : isDone ? 0.28 : 0.14}
                  strokeWidth={isActive ? 1.5 : 1}
                />
                <circle
                  cx={14}
                  cy={16}
                  r={3.2}
                  fill="currentColor"
                  fillOpacity={isActive ? 1 : isDone ? 0.75 : 0.3}
                />
                <text
                  x={23}
                  y={19.5}
                  fill="currentColor"
                  fillOpacity={0.85}
                  fontSize={9.5}
                  fontFamily="var(--font-mono)"
                >
                  {node.stage}
                </text>
                <text
                  x={12}
                  y={40}
                  className="fill-ink-strong dark:fill-chalk-ink"
                  fontSize={11.5}
                  fontWeight={isActive ? 600 : 500}
                >
                  {node.label}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
    </section>
  );
};

export default PartnerCallChainDiagram;
