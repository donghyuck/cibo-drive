export type UploadStep = { index: number; total: number; name: string };
export type UploadIssue = { file: File; message: string };

// One request at a time keeps memory bounded and preserves selection order.
export async function uploadBatch(
  files: File[],
  step: (value: UploadStep) => void,
  send: (file: File) => Promise<void>,
) {
  const issues: UploadIssue[] = [];
  for (const [index, file] of files.entries()) {
    step({ index: index + 1, total: files.length, name: file.name });
    try {
      await send(file);
    } catch (error) {
      issues.push({
        file,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return issues;
}
