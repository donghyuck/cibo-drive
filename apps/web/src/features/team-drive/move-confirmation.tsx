import { UiMessage, UiText as LocalizedUiText } from '../../shared/i18n/drive-language';
import { useEffect, useRef, useState } from 'react';
import { post } from '../../shared/api/drive-api';

export type MoveRequest = {
  item: { id: string; name: string };
  source: { id: string; path: string };
  destination: { id: string; path: string };
};

export function MoveConfirmation({
  move,
  cancel,
  moved,
}: {
  move: MoveRequest;
  cancel: () => void;
  moved: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const submitting = useRef(false);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  useEffect(() => {
    const d = dialog.current!;
    d.showModal();
    return () => d.close();
  }, []);
  async function submit() {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError('');
    try {
      await post('entries/' + move.item.id + '/move', {
        parent: move.destination.id,
        expectedParent: move.source.id,
      });
      moved();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }
  return (
    <dialog
      ref={dialog}
      className="entry-dialog move-confirm"
      aria-labelledby="move-title"
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) cancel();
      }}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <h2 id="move-title"><LocalizedUiText id="ui.move-the-items"/></h2>
        <p className="item-context">{move.item.name}</p>
        <dl>
          <dt><LocalizedUiText id="ui.current-location"/></dt>
          <dd>{move.source.path}</dd>
          <dt><LocalizedUiText id="ui.destination"/></dt>
          <dd>{move.destination.path}</dd>
        </dl>
        {error && <p role="alert"><UiMessage text={error}/></p>}
        <footer>
          <button type="button" autoFocus disabled={busy} onClick={cancel}><LocalizedUiText id="ui.cancel"/></button>
          <button type="submit" disabled={busy} className="primary"><LocalizedUiText id="ui.confirm-move"/></button>
        </footer>
      </form>
    </dialog>
  );
}
