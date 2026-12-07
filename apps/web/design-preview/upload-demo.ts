export const waitForPreview = (ms: number) =>
  new Promise<void>(resolve => setTimeout(resolve, ms));

export async function runUploadDemo(
  update: (percentage: number) => void,
  wait: (ms: number) => Promise<void> = waitForPreview,
) {
  for (const percentage of [10, 25, 50, 75, 90]) {
    update(percentage);
    await wait(600);
  }
}
