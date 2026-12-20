import { useEffect, useState, type FormEvent } from 'react';
import { BookOpen, BrainCircuit, Layers3 } from 'lucide-react';
import { api, post } from './drive-api';
import { SettingSwitch } from './setting-switch';
import { useDriveLocale } from './drive-language';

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
      {!active && value.model && <small>저장된 모델 · {value.model}</small>}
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
                embed ? 'text-embedding-3-small' : '서버에서 지원하는 모델 ID'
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
          <label className="model-key">
            API 키
            <input
              type="password"
              name="key"
              autoComplete="new-password"
              disabled={preview}
              maxLength={2048}
              placeholder={
                preview
                  ? '미리보기에서는 키를 입력하지 않습니다'
                  : value.configured
                    ? '등록됨 · 변경할 때만 입력'
                    : 'API 키 입력'
              }
            />
          </label>
          <label>
            {embed ? '임베딩 단가' : '입력 단가'} (USD / 100만 토큰)
            <input
              name="inputRate"
              type="number"
              min="0"
              max="1000000"
              step="any"
              defaultValue={value.inputRate ?? ''}
              placeholder={embed ? '자동 단가 또는 미산정' : '미산정'}
            />
          </label>
          {!embed && (
            <label>
              출력 단가 (USD / 100만 토큰)
              <input
                name="outputRate"
                type="number"
                min="0"
                max="1000000"
                step="any"
                defaultValue={value.outputRate ?? ''}
                placeholder="미산정"
              />
            </label>
          )}
        </fieldset>
      )}
      {reindex && (
        <p role="status">
          모델이나 차원을 변경하면 모든 팀의 문서를 다시 색인합니다. 토큰 비용이
          발생할 수 있습니다.
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      <footer>
        <small>
          {active
            ? '저장 시 테스트 문장을 전송하며 비용이 발생할 수 있습니다.'
            : '기존 모델과 키는 유지됩니다.'}
        </small>
        <button
          className="primary"
          disabled={busy || (!active && !value.enabled)}
        >
          {busy ? '처리 중…' : active ? '검증 후 저장' : '사용 중지'}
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
      <p>
        모든 팀에 적용됩니다. 모델별 API 키는 암호화해 저장하며, 단가 변경은
        이후 사용량에 반영합니다.
      </p>
      {!data && !error && <p role="status">설정을 불러오는 중…</p>}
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
            {notice && <p role="status">{notice}</p>}
          </section>
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
