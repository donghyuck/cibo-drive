import { UiMessage, UiText as LocalizedUiText, useDriveLocale as useUiLocale, useDriveLocale } from '../../shared/i18n/drive-language';
import { useEffect, useState, type FormEvent } from 'react';
import { BookOpen, BrainCircuit, Layers3 } from 'lucide-react';
import { api, post } from '../../shared/api/drive-api';
import { SettingSwitch } from '../../shared/ui/setting-switch';

type Kind = 'embedding' | 'inference';
type Profile = {
  enabled: boolean;
  revision: number;
  provider: string;
  configured: boolean;
  model: string;
  dimensions: number;
  inputRate: number | null;
  outputRate: number | null;
};
type Models = Record<Kind, Profile> & { isbnEnrichment: boolean };
const preview = process.env.NEXT_PUBLIC_CIBO_DESIGN_PREVIEW === 'true';

function ModelForm({
  kind,
  value,
  saved,
}: {
  kind: Kind;
  value: Profile;
  saved: (next: Profile) => void;
}) {
  const {t:localizedUi}=useUiLocale();

  const { label } = useDriveLocale();
  const embed = kind === 'embedding';
  const [active, toggle] = useState(value.enabled);
  const [model, select] = useState(value.model);
  const [dimensions, resize] = useState(String(value.dimensions));
  const [busy, wait] = useState(false);
  const [error, fail] = useState('');
  const [notice, report] = useState('');
  const reindex = !!(
    embed &&
    active &&
    (model.trim() !== value.model || Number(dimensions) !== value.dimensions)
  );
  const title = embed
    ? label('임베딩 모델', 'Embedding model')
    : label('LLM 추론 모델', 'LLM inference model');
  const Icon = embed ? Layers3 : BrainCircuit;
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    const rate = (name: string) =>
      fields.get(name) ? Number(fields.get(name)) : null;
    if (
      reindex &&
      !window.confirm(
        '모든 팀의 문서를 새 모델로 다시 색인하면 비용이 발생하고 검색 결과가 일시적으로 줄어들 수 있습니다. 계속할까요?',
      )
    )
      return;
    wait(true);
    fail('');
    report('');
    try {
      const next: Profile = await post('admin/models/' + kind, {
        enabled: active,
        model: model.trim(),
        dimensions: embed ? Number(dimensions) : 0,
        revision: value.revision,
        inputRate: rate('inputRate'),
        outputRate: rate('outputRate'),
        confirmReindex: reindex,
        ...(!preview && active && fields.get('key')
          ? { key: fields.get('key') }
          : {}),
      });
      saved(next);
      select(next.model);
      resize(String(next.dimensions));
      const secret = form.elements.namedItem('key') as HTMLInputElement | null;
      if (secret) secret.value = '';
      report(
        preview
          ? '미리보기에만 반영했습니다.'
          : active
            ? '연결을 확인하고 설정을 저장했습니다.'
            : '모델 사용을 중지했습니다.',
      );
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  return (
    <form className="model-card" onSubmit={submit} aria-label={title}>
      <header>
        <Icon size={18} />
        <h3>{title}</h3>
        <small>{value.provider}</small>
      </header>
      <SettingSwitch
        label={
          embed
            ? label('임베딩 사용', 'Enable embeddings')
            : label('추론 사용', 'Enable inference')
        }
        description={
          embed
            ? label(
                '문서 색인과 웹·MCP 질문 검색에 사용합니다.',
                'Index documents and embed search queries.',
              )
            : label(
                '서지 재처리 시 문서 발췌문을 모델로 보내 주제를 생성하고 검증합니다.',
                'Send excerpts to generate and verify topics during metadata reprocessing.',
              )
        }
        checked={active}
        disabled={busy}
        onChange={(e) => {
          toggle(e.target.checked);
          report('');
          fail('');
        }}
      />
      {!active && value.model && <small><LocalizedUiText id="ui.saved-model"/> {value.model}</small>}
      {active && (
        <fieldset disabled={busy}>
          <label>
            {label('모델 이름', 'Model name')}
            <input
              name="model"
              required
              maxLength={200}
              value={model}
              onChange={(e) => select(e.target.value)}
              placeholder={
                embed ? 'text-embedding-3-small' : localizedUi("ui.model-id-supported-by-server")
              }
            />
          </label>
          {embed && (
            <label>
              {label('벡터 차원', 'Dimensions')}
              <input
                type="number"
                min="1"
                max="8192"
                step="1"
                required
                value={dimensions}
                onChange={(e) => resize(e.target.value)}
              />
            </label>
          )}
          <label className="model-key"><LocalizedUiText id="ui.api-key"/><input
              type="password"
              name="key"
              autoComplete="new-password"
              disabled={preview}
              maxLength={2048}
              placeholder={
                preview
                  ? localizedUi("ui.do-not-enter-a-key-in")
                  : value.configured
                    ? localizedUi("ui.registered-enter-only-to-change")
                    : localizedUi("ui.enter-api-key")
              }
            />
          </label>
          <label>
            {embed ? localizedUi("ui.embedding-rate") : localizedUi("ui.input-rate")} <LocalizedUiText id="ui.usd-million-tokens"/><input
              name="inputRate"
              type="number"
              min="0"
              max="1000000"
              step="any"
              defaultValue={value.inputRate ?? ''}
              placeholder={embed ? localizedUi("ui.automatic-rate-or-not-estimated") : localizedUi("ui.not-estimated")}
            />
          </label>
          {!embed && (
            <label><LocalizedUiText id="ui.output-rate-usd-million-tokens"/><input
                name="outputRate"
                type="number"
                min="0"
                max="1000000"
                step="any"
                defaultValue={value.outputRate ?? ''}
                placeholder={localizedUi("ui.not-estimated")}
              />
            </label>
          )}
        </fieldset>
      )}
      {reindex && (
        <p role="status"><LocalizedUiText id="ui.changing-the-model-or-dimensions-reindexes"/></p>
      )}
      {error && <p role="alert"><UiMessage text={error}/></p>}
      {notice && <p role="status"><UiMessage text={notice}/></p>}
      <footer>
        <small>
          {active
            ? localizedUi("ui.saving-sends-a-test-sentence-and")
            : localizedUi("ui.existing-models-and-keys-are-retained")}
        </small>
        <button
          className="primary"
          disabled={busy || (!active && !value.enabled)}
        >
          {busy ? localizedUi("ui.processing-2") : active ? localizedUi("ui.verify-and-save") : localizedUi("ui.disable")}
        </button>
      </footer>
    </form>
  );
}

export function ModelSettings() {
  const { label } = useDriveLocale();
  const [data, set] = useState<Models>();
  const [error, fail] = useState('');
  const [busy, wait] = useState(false);
  const [notice, report] = useState('');
  useEffect(() => {
    const c = new AbortController();
    api('admin/models', { signal: c.signal })
      .then((v) => {
        if (!c.signal.aborted) set(v);
      })
      .catch((e) => {
        if (!c.signal.aborted) fail(e.message);
      });
    return () => c.abort();
  }, []);
  return (
    <section className="admin model-settings">
      <p><LocalizedUiText id="ui.applies-to-all-teams-model-api"/></p>
      {!data && !error && <p role="status"><LocalizedUiText id="ui.loading-settings"/></p>}
      {data && (
        <>
          {(['embedding', 'inference'] as const).map((kind) => (
            <ModelForm
              key={kind}
              kind={kind}
              value={data[kind]}
              saved={(next) => set((old) => old && { ...old, [kind]: next })}
            />
          ))}
          <section className="model-card">
            <header>
              <BookOpen size={18} />
              <h3>{label('도서 정보 보강', 'Book metadata enrichment')}</h3>
            </header>
            <SettingSwitch
              label={label(
                'ISBN으로 외부 서지정보 조회',
                'Look up book metadata by ISBN',
              )}
              description={label(
                '신규 추출과 재추출에 적용합니다. 외부 도서 서비스에는 ISBN만 전송합니다.',
                'Only ISBNs are sent to external book services when processing books.',
              )}
              checked={data.isbnEnrichment}
              disabled={busy}
              onChange={async (e) => {
                const enabled = e.target.checked;
                wait(true);
                fail('');
                report('');
                try {
                  await post('admin/indexing/isbn-enrichment', { enabled });
                  set((old) => old && { ...old, isbnEnrichment: enabled });
                  report('ISBN 보강 설정을 저장했습니다.');
                } catch (e) {
                  fail((e as Error).message);
                } finally {
                  wait(false);
                }
              }}
            />
            {notice && <p role="status"><UiMessage text={notice}/></p>}
          </section>
        </>
      )}
      {error && <p role="alert"><UiMessage text={error}/></p>}
    </section>
  );
}
