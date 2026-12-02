import { FileText, Presentation, FileType2 } from 'lucide-react';
import type { ComponentType } from 'react';
import type { Tables } from '@/database.types';

type DocumentType = Tables<'documents'>['file_type'];

type LoadedWorkspaceDocument = { kind: 'markdown'; markdown: string; fileType: DocumentType };

const DESCRIPTION_LIMIT = 500;
const README_LIMIT = 500;

const ACCEPTED_DOCUMENT_TYPES: {
  type: DocumentType;
  label: string;
  extensions: string[];
}[] = [
  { type: 'pdf', label: 'PDF', extensions: ['.pdf'] },
  { type: 'docx', label: 'DOCX', extensions: ['.docx'] },
  { type: 'pptx', label: 'PPTX', extensions: ['.pptx'] },
  { type: 'txt', label: 'TXT', extensions: ['.txt'] },
];

const FORMAT_ICONS: Record<DocumentType, ComponentType<{ className?: string }>> = {
  pdf: FileText,
  docx: FileText,
  pptx: Presentation,
  txt: FileType2,
};

const WORKSPACE_DOCUMENTS_BUCKET = 'workspace_documents';

// file names travel in citations and response headers — keep them bounded
const MAX_FILE_NAME_LENGTH = 255;

export {
  ACCEPTED_DOCUMENT_TYPES,
  FORMAT_ICONS,
  WORKSPACE_DOCUMENTS_BUCKET,
  MAX_FILE_NAME_LENGTH,
  DESCRIPTION_LIMIT,
  README_LIMIT,
  type DocumentType,
  type LoadedWorkspaceDocument,
};
