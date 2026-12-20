import assert from "node:assert/strict";
import type { Page } from "playwright-core";

// Keep these synthetic uploads out of the storage and search fixtures.
export async function checkUploadBatch(
  page: Page,
  picker: string,
  endpoint: string,
) {
  const requests: string[] = [];
  const input = page.getByLabel(picker, { exact: true });
  const ready = () =>
    input.and(page.locator("input:enabled")).waitFor({ state: "attached" });
  const pattern = "**/api/" + endpoint + "?*";
  await page.route(pattern, async (route) => {
    const request = route.request();
    if (request.method() !== "POST") return route.fallback();
    const name = new URL(request.url()).searchParams.get("name")!;
    requests.push(name);
    assert.equal(request.postDataBuffer()?.toString(), name);
    await route.fulfill(
      requests.length === 2
        ? { status: 409, json: { error: "중복 파일" } }
        : { status: 201, json: {} },
    );
  });
  try {
    const names = ["batch-a.txt", "batch-b.txt", "batch-c.txt"];
    await ready();
    await input.setInputFiles(
      names.map((name) => ({
        name,
        mimeType: "text/plain",
        buffer: Buffer.from(name),
      })),
    );
    const failure = page.getByRole("alert").filter({ hasText: "중복 파일" });
    await failure.getByText("파일 · batch-b.txt").waitFor();
    assert.deepEqual(requests, names);
    await failure
      .locator("..")
      .getByRole("button", { name: "다시 시도" })
      .click();
    await page.waitForFunction(
      () => !document.querySelector(".upload-failure,.preview-upload-meter"),
    );
    await page
      .getByRole("status", { name: "폴더를 불러오는 중…" })
      .waitFor({ state: "hidden" });
    assert.deepEqual(requests, [...names, names[1]]);
    await ready();
    await input.evaluate((el) => {
      const dataTransfer = new DataTransfer();
      for (const name of ["drop-a.txt", "drop-b.txt"])
        dataTransfer.items.add(new File([name], name, { type: "text/plain" }));
      for (const type of ["dragover", "drop"])
        el.dispatchEvent(
          new DragEvent(type, {
            bubbles: true,
            cancelable: true,
            dataTransfer,
          }),
        );
    });
    await page.waitForFunction(
      () => !document.querySelector(".upload-failure,.preview-upload-meter"),
    );
    await ready();
    assert.deepEqual(requests.slice(4), ["drop-a.txt", "drop-b.txt"]);
  } finally {
    await page.unroute(pattern);
  }
}
