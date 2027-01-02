import {Progress} from '../../shared/ui/ui-controls';
import type { UploadIssue, UploadStep } from "./upload-batch";
import { useDriveLocale } from "../../shared/i18n/drive-language";

export type UploadFailure = { issues: UploadIssue[]; target: string };

export function UploadFeedback({
  failure,
  step,
  progress,
  busy,
  retry,
  dismiss,
}: {
  failure: UploadFailure | null;
  step?: UploadStep;
  progress?: number;
  busy: boolean;
  retry: () => void;
  dismiss: () => void;
}) {
  const { label } = useDriveLocale();
  return (
    <>
      {busy && (
        <div className="preview-upload-meter">
          <span role="status" style={{ overflowWrap: "anywhere" }}>
            {step &&
              step.total > 1 &&
              `[${step.index}/${step.total}] ${step.name} · `}
            {progress === 100
              ? label("서버에서 저장 중…", "Saving on the server…")
              : label("업로드 진행 중", "Uploading") +
                (progress === undefined ? "…" : " · " + progress + "%")}
          </span>
          <Progress
            label={label("업로드 진행률", "Upload progress")}
            value={progress === 100 ? undefined : progress}
          />
        </div>
      )}
      {failure && (
        <div className="upload-failure">
          <div role="alert">
            <strong>{label("업로드 실패", "Upload failed")}</strong>

            <p>
              {label("대상 위치", "Destination")} · {failure.target}
            </p>
            <div
              style={{
                maxHeight: "12rem",
                overflow: "auto",
                overflowWrap: "anywhere",
              }}
            >
              {failure.issues.map(({ file, message }, i) => (
                <div key={i}>
                  <p>
                    {label("파일", "File")} · {file.name}
                  </p>
                  <p>{message}</p>
                </div>
              ))}
            </div>
          </div>
          <button type="button" disabled={busy} onClick={retry}>
            {label("다시 시도", "Try again")}
          </button>
          <button type="button" disabled={busy} onClick={dismiss}>
            {label("닫기", "Dismiss")}
          </button>
        </div>
      )}
    </>
  );
}
