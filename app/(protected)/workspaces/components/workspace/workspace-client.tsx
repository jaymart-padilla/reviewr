'use client';

import { useState } from 'react';
import { EmptyState } from '@/app/(protected)/workspaces/components/workspace/empty-state';
import { UploadDialog } from '@/app/(protected)/workspaces/components/workspace/upload-dialog';
import { Dialog } from '@/components/ui/dialog';
import { useWorkspaceDocuments } from '@/lib/context/WorkspaceDocumentsProvider';
import { WorkspaceChat } from '@/app/(protected)/workspaces/components/chat/workspace-chat';
import type { Tables } from '@/database.types';
import type { WorkspaceIngestUsage } from '@/app/(protected)/workspaces/ai/model-limits';

interface WorkspaceClientProps {
  workspace: Tables<'workspaces'>;
  /** null: the workspace_ingest_usage lookup failed */
  usage: WorkspaceIngestUsage | null;
}

export function WorkspaceClient({ workspace, usage }: WorkspaceClientProps) {
  const documents = useWorkspaceDocuments();
  const [uploadOpen, setUploadOpen] = useState(false);
  const hasReadyDocuments = documents.some((d) => d.status === 'ready');
  const allFailed = documents.every((d) => d.status === 'failed');

  return (
    <div className="flex h-full w-full flex-col items-center justify-center">
      {documents.length === 0 ? (
        <EmptyState onUploadClick={() => setUploadOpen(true)} />
      ) : (
        <div className="flex h-full w-full flex-1">
          {hasReadyDocuments ? (
            <WorkspaceChat workspace={workspace} />
          ) : (
            <div className="text-muted-foreground flex flex-1 items-center justify-center px-6 text-center text-sm">
              {allFailed
                ? 'None of your documents could be indexed. The document list shows why; upload them again to start chatting.'
                : 'Processing your documents — chat unlocks as soon as the first one is ready.'}
            </div>
          )}
        </div>
      )}

      <Dialog open={uploadOpen} onOpenChange={setUploadOpen}>
        {uploadOpen && (
          <UploadDialog
            workspace={workspace}
            usage={usage}
            onSuccess={() => setUploadOpen(false)}
          />
        )}
      </Dialog>
    </div>
  );
}
