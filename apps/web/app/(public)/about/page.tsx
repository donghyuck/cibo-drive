import { Download, ExternalLink } from 'lucide-react';
import plugin from '../../chatgpt-plugin.json';
import { UiText } from '../../drive-language';

export const metadata = { title: 'About | Cibo Drive' };
export default function About() {
  return <article className="archive-about">
    <header className="archive-hero">
      <div className="archive-intro">
        <h1><UiText id="public.headline"/></h1>
        <p><UiText id="public.intro"/></p>
        <div className="archive-actions">
          <a className="archive-button archive-primary" href="/"><UiText id="public.openDrive"/></a>
          <a className="archive-button" href={`https://chatgpt.com/plugins/plugin_${plugin.appId}`}><UiText id="public.connectChatGPT"/> <ExternalLink /></a>
        </div>
      </div>
    </header>
    <div className="archive-index">
      <section><h2><UiText id="public.searchTitle"/></h2><p><UiText id="public.searchDescription"/></p></section>
      <section><h2><UiText id="public.pluginTitle"/></h2><div><a className="archive-button archive-download" href={`/downloads/cibo-drive-${plugin.packageVersion}.zip`} download><Download /> <UiText id="public.zip"/> · {plugin.packageVersion}</a><p className="archive-note"><UiText id="public.pluginDescription"/></p></div></section>
      <section><h2><UiText id="public.teamTitle"/></h2><p><UiText id="public.teamDescription"/></p></section>
      <section><h2><UiText id="public.personalTitle"/></h2><p><UiText id="public.personalDescription"/></p></section>
      <section><h2><UiText id="public.aiTitle"/></h2><p><UiText id="public.aiDescription"/></p></section>
      <section><h2><UiText id="public.backupTitle"/></h2><p><UiText id="public.backupDescription"/></p></section>
      <section><h2><UiText id="public.operationTitle"/></h2><p><UiText id="public.operationDescription"/></p></section>
    </div>
  </article>;
}
