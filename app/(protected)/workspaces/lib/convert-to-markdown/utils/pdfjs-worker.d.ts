/**
 * Supplies missing TypeScript declarations for the PDF.js worker bundle.
 * pdf.js ships no type declarations for its worker bundle.
 *
 * Its export remains unknown because worker.ts passes the module to PDF.js without inspecting it.
 * worker.ts only installs the loaded module as globalThis.pdfjsWorker (pdf.js's fake-worker mode), so nothing here reads its shape.
 */
declare module 'pdfjs-dist/legacy/build/pdf.worker.min.mjs' {
  export const WorkerMessageHandler: unknown;
}
