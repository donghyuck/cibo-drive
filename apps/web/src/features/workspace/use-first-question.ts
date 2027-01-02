import { useEffect, useState } from 'react';

export function useFirstQuestion(guideKey: string) {
  const [questionFile,setQuestionFile] = useState('');
  const [questionReveal,setQuestionReveal] = useState(0);
  useEffect(()=>{
    try {setQuestionFile(sessionStorage.getItem(guideKey) ?? '');} catch {}
  },[guideKey]);
  function showQuestion(id:string, reveal = false) {
    setQuestionFile(id);
    if (reveal) setQuestionReveal(value=>value+1);
    else setQuestionReveal(0);
    try {if(id) sessionStorage.setItem(guideKey,id); else sessionStorage.removeItem(guideKey);} catch {}
  }
  return { questionFile, questionReveal, showQuestion };
}
