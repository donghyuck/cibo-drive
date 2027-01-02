import { UiMessage, UiText as LocalizedUiText, useDriveLocale as useUiLocale } from '../../shared/i18n/drive-language';
import { LoadingStatus } from '../workspace/loading-status';
import { useEffect, useState } from 'react';
import { post } from '../../shared/api/drive-api';

type Preview = {
  path: string[] | null;
  svnConnections: number;
  folders: number;
  files: number;
  versions: number;
  bytes: number;
  unknownSizes: number;
  token: string;
  coverage: {
    archives: number;
    unknown: number;
    currentIncluded: number;
    versionsIncluded: number;
  };
};
export function TrashPurge({
  target,
  cancel,
  done,
}: {
  target: { id?: string; name: string };
  cancel: () => void;
  done: () => void;
}) {
  const {t:localizedUi}=useUiLocale();

  const [plan, setPlan] = useState<Preview | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const scope = target.id ? 'selected' : 'all';
  useEffect(() => {
    let active = true;
    post('trash/purge/preview', { scope, id: target.id })
      .then((v) => {
        if (active) setPlan(v);
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [target.id, scope]);
  async function confirm() {
    if (!plan || busy) return;
    setBusy(true);
    try {
      await post('trash/purge/confirm', {
        scope,
        id: target.id,
        token: plan.token,
      });
      done();
    } catch (e) {
      setPlan(null);
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section aria-label={localizedUi("ui.review-before-deletion")}>
      <h3>{target.name}</h3>
      {error && <p role="alert"><UiMessage text={error}/></p>}
      {!plan && !error && <LoadingStatus><LocalizedUiText id="ui.checking-deletion-scope"/></LoadingStatus>}
      {plan && (
        <>
          {plan.svnConnections > 0 && <div className="svn-impact">
            <strong><LocalizedUiText id="ui.svn-connection"/> {plan.svnConnections}<LocalizedUiText id="ui.items-will-be-permanently-disconnected" englishLeadingSpace/></strong>
            <p><LocalizedUiText id="ui.drive-folders-and-files-archived-versions"/></p>
          </div>}
          {plan.path && <p>{plan.path.join(' / ')}</p>}
          <p><LocalizedUiText id="ui.folder"/> {plan.folders}<LocalizedUiText id="ui.items-files" englishLeadingSpace/> {plan.files}<LocalizedUiText id="ui.items-previous-versions" englishLeadingSpace/>{' '}
            {plan.versions}<LocalizedUiText id="ui.items-2" englishLeadingSpace/></p>
          <p><LocalizedUiText id="ui.total-originals-and-versions"/> {plan.bytes.toLocaleString()}<LocalizedUiText id="ui.bytes" englishLeadingSpace/>{plan.unknownSizes > 0 &&
              localizedUi("ui.unknown-size") + plan.unknownSizes + localizedUi("ui.items-2")}
          </p>
          <p>
            {plan.coverage.archives > 0
              ? localizedUi("ui.confirmed-in-0-server-backups-current", plan.coverage.archives, plan.coverage.currentIncluded, plan.files, plan.coverage.versionsIncluded, plan.versions)
              : localizedUi("ui.could-not-verify-backup-coverage")}
            {plan.coverage.unknown > 0 &&
              localizedUi("ui.server-backups-without-a-coverage-list") + plan.coverage.unknown + localizedUi("ui.items-3")}
          </p>
          <p><LocalizedUiText id="ui.cannot-restore-from-trash-after-deletion"/></p>
          <button disabled={busy} onClick={() => void confirm()}>
            {busy ? localizedUi("ui.processing-2") : plan.svnConnections ? localizedUi("ui.permanently-delete") : localizedUi("ui.confirm-deletion-2")}
          </button>
        </>
      )}
      <button disabled={busy} onClick={cancel}><LocalizedUiText id="ui.cancel"/></button>
    </section>
  );
}
