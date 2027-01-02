import { useEffect, useRef, useState } from 'react';
import { useDriveLocale } from '../../shared/i18n/drive-language';

type Availability = 'available' | 'downloadable' | 'downloading' | 'unavailable';
type DetectResult = {detectedLanguage: string; confidence: number};
type TranslationPair = {sourceLanguage: string; targetLanguage: string};
type Detector = {
  detect(text: string, options: {signal: AbortSignal}): Promise<DetectResult[]>;
  destroy?(): void;
};
type Translator = {
  translate(text: string, options: {signal: AbortSignal}): Promise<string>;
  destroy?(): void;
};
type TranslationWindow = Window & {
  LanguageDetector?: {
    availability(): Promise<Availability>;
    create(options: {signal: AbortSignal}): Promise<Detector>;
  };
  Translator?: {
    availability(pair: TranslationPair): Promise<Availability>;
    create(options: TranslationPair & {signal: AbortSignal}): Promise<Translator>;
  };
};

async function detectLanguage(
  api: NonNullable<TranslationWindow['LanguageDetector']>,
  text: string,
  signal: AbortSignal,
) {
  const detector = await api.create({signal});
  try {
    const [result] = await detector.detect(text,{signal});
    return result && result.confidence >= .55 && result.detectedLanguage !== 'und'
      ? result.detectedLanguage : '';
  } finally { detector.destroy?.(); }
}

async function translatePassage(
  api: NonNullable<TranslationWindow['Translator']>,
  pair: TranslationPair,
  text: string,
  signal: AbortSignal,
) {
  const translator = await api.create({...pair,signal});
  try { return await translator.translate(text,{signal}); }
  finally { translator.destroy?.(); }
}

export function EvidenceTranslation({text}: {text: string}) {
  const {language,label} = useDriveLocale();
  const request = useRef<AbortController | null>(null);
  const [state,setState] = useState<'hidden'|'offer'|'busy'|'ready'|'error'>('hidden');
  const [source,setSource] = useState('');
  const [manualSource,setManualSource] = useState(false);
  const [translation,setTranslation] = useState('');

  useEffect(()=>{
    const {LanguageDetector:detector,Translator:translator} = window as TranslationWindow;
    if (!translator) return;
    const controller = new AbortController();
    const {signal} = controller;
    request.current = controller;
    async function offerManualTranslation(api: NonNullable<TranslationWindow['Translator']>) {
      // When automatic detection is absent, let the user explicitly pick this source.
      const sourceLanguage = language === 'ko' ? 'en' : 'ko';
      const sourceScript = sourceLanguage === 'en' ? /\p{Script=Latin}/gu : /\p{Script=Hangul}/gu;
      const letters = text.match(/\p{L}/gu)?.length ?? 0;
      if (letters < 3 || (text.match(sourceScript)?.length ?? 0) < letters * .8) return;
      const status = await api.availability({sourceLanguage,targetLanguage:language});
      if (signal.aborted || status==='unavailable') return;
      setSource(sourceLanguage);
      setManualSource(true);
      setState('offer');
    }

    async function showTranslation(translator: NonNullable<TranslationWindow['Translator']>) {
      try {
        const available = await detector?.availability();
        if (signal.aborted) return;
        if (!detector || available==='unavailable') {
          await offerManualTranslation(translator);
          return;
        }
        if (available!=='available') {
          setState('offer');
          return;
        }
        const sourceLanguage = await detectLanguage(detector,text,signal);
        if (signal.aborted || !sourceLanguage || sourceLanguage.split('-')[0]===language) return;
        setSource(sourceLanguage);
        const pair = {sourceLanguage,targetLanguage:language};
        const status = await translator.availability(pair);
        if (signal.aborted || status==='unavailable') return;
        if (status!=='available') {
          setState('offer');
          return;
        }
        setState('busy');
        const value = await translatePassage(translator,pair,text,signal);
        if (signal.aborted) return;
        setTranslation(value);
        setState('ready');
      } catch {
        if (!signal.aborted) setState('offer');
      }
    }
    void showTranslation(translator);
    return ()=>controller.abort();
  },[language,text]);

  async function translate() {
    const {LanguageDetector:detector,Translator:translator} = window as TranslationWindow;
    const signal = request.current?.signal;
    if (!translator || !signal || signal.aborted || (!source && !detector)) return;
    setState('busy');
    try {
      const sourceLanguage = source || (detector ? await detectLanguage(detector,text,signal) : '');
      if (signal.aborted) return;
      if (!sourceLanguage || sourceLanguage.split('-')[0]===language) {
        setState('hidden');
        return;
      }
      setSource(sourceLanguage);
      if (!source && !navigator.userActivation?.isActive) {
        setState('offer');
        return;
      }
      const translated = await translatePassage(translator,{sourceLanguage,targetLanguage:language},text,signal);
      if (signal.aborted) return;
      setTranslation(translated);
      setState('ready');
    } catch {
      if (!signal.aborted) setState('error');
    }
  }

  if (state==='hidden') return null;
  if (state==='ready') return <div className="evidence-translation" lang={language}>
    <strong>{label('자동 번역','Automatic translation')}</strong>
    <p>{translation}</p>
  </div>;
  if (state==='busy') return <small role="status" className="evidence-translation">
    {label('번역 준비 중…','Preparing translation…')}
  </small>;
  return <div className="evidence-translation">
    {state==='error' && <p role="status">{label('이 문단을 번역하지 못했습니다.','This passage could not be translated.')}</p>}
    <button type="button" onClick={()=>void translate()}>
      {manualSource ? label('영어 원문 번역','Translate Korean passage') : label('번역 보기','Show translation')}
    </button>
  </div>;
}
