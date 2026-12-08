/**
 * Displays workspace indexing-budget usage, measured in tokens and chunks (labeled “sections”),
 * rather than file-storage bytes. The meter uses whichever budget has the higher usage percentage,
 * capped at 100%; refer to BUDGET_METER for warning and danger UI indicator
 *
 * Example: 40% of the token budget and 75% of the chunk budget used
 * → “Indexing budget — 75% used”, an amber meter, and both usage/limit counts.
 * Legends:
 * - Token budget: locally estimated total text tokens across the workspace’s documents; the token budget is the allowed maximum.
 * - Chunk budget: total number of chunks (each of which receives an embedding) of all documents inside the current workspace
 *
 * - budgetUsedPercent: calculates the higher token/chunk usage percentage.
 * - formatCount: adds readable number separators.
 * - BudgetMeter / StorageUsed: display the meter; StorageUsed sums the live documents list, so it follows uploads,
 *   finished indexing (estimates rewritten), failures and deletions without a reload.
 */

'use client';

import { Progress } from '@/components/ui/progress';
import {
  ACTIVE_INGEST_BUDGET,
  sumIngestUsage,
  type WorkspaceIngestUsage,
} from '@/app/(protected)/workspaces/ai/model-limits';
import { useWorkspaceDocuments } from '@/lib/context/WorkspaceDocumentsProvider';
import { cn } from '@/lib/utils';

const BUDGET_METER = Object.freeze({
  WARNING_PERCENT: 70,
  DANGER_PERCENT: 90,
});

const NUMBER_FORMAT = new Intl.NumberFormat('en-US');

export const formatCount = (value: number) => NUMBER_FORMAT.format(value);

/** Returns the higher of token-budget usage and chunk-budget usage as a percentage, capped at 100%. */
export function budgetUsedPercent(
  { usedTokens, usedChunks }: WorkspaceIngestUsage,
  budget = ACTIVE_INGEST_BUDGET.workspace
): number {
  const share = Math.max(usedTokens / budget.tokens, usedChunks / budget.chunks);
  return Math.min(share * 100, 100);
}

export function BudgetMeter({ usage }: { usage: WorkspaceIngestUsage }) {
  const { tokens, chunks } = ACTIVE_INGEST_BUDGET.workspace;
  const progressPercentage = budgetUsedPercent(usage);
  const isDanger = progressPercentage >= BUDGET_METER.DANGER_PERCENT;
  const isWarning = progressPercentage >= BUDGET_METER.WARNING_PERCENT && !isDanger;

  return (
    <div>
      <div className="text-muted-foreground mb-1 flex items-center justify-between text-xs">
        <span>Indexing budget</span>
        <span
          className={cn({
            'text-amber-400/75': isWarning,
            'text-destructive': isDanger,
          })}
        >
          {Math.round(progressPercentage)}% used
        </span>
      </div>
      <Progress
        value={progressPercentage}
        className="h-1.5"
        indicatorClassName={cn({
          'dark:bg-white bg-black': !isWarning && !isDanger,
          'bg-amber-400': isWarning,
          'bg-destructive': isDanger,
        })}
      />
      <p className="text-muted-foreground mt-1 text-xs">
        {formatCount(Math.min(usage.usedTokens, tokens))} / {formatCount(tokens)} tokens ·{' '}
        {formatCount(Math.min(usage.usedChunks, chunks))} / {formatCount(chunks)} sections
      </p>
    </div>
  );
}

export function StorageUsed() {
  const documents = useWorkspaceDocuments();
  return (
    <div className="px-5 py-3 group-data-[collapsible=icon]:hidden">
      <BudgetMeter usage={sumIngestUsage(documents)} />
    </div>
  );
}
