import {ChatGPTWebGuide} from '../../chatgpt-web-guide';
import {Download,ExternalLink} from 'lucide-react';
import plugin from '../../chatgpt-plugin.json';
import {AssistantGuide, ConnectionPath} from '../../assistant-guide';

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
          <a className="archive-button" href="#using-files"><UiText id="public.how"/></a>
        </div>
      </div>
    </header>
    <div className="about-guide" id="using-files">
      <ConnectionPath/>
      <h2><UiText id="public.where"/></h2>
      <AssistantGuide/>
      <section className="about-next">
        <h2><UiText id="public.next"/></h2>
        <p><UiText id="public.connectSteps"/></p>
        <div className="guide-links">
          <a href={`/downloads/cibo-drive-${plugin.packageVersion}.zip`} download><Download size={16}/> <UiText id="public.zip"/></a>
          <a href={`https://chatgpt.com/plugins/plugin_${plugin.appId}`} target="_blank" rel="noopener noreferrer"><UiText id="public.connectChatGPT"/> <ExternalLink size={16}/></a>
        </div>
        <ChatGPTWebGuide/>
        <div className="guide-links">
          <a href={`/downloads/cibo-drive-standalone-read-${plugin.packageVersion}.zip`} download><Download size={16}/> <UiText id="public.standalone"/></a>
          <a href="https://chatgpt.com/plugins" target="_blank" rel="noopener noreferrer"><UiText id="ui.open-chatgpt-plugins"/> <ExternalLink size={16}/></a>
        </div>
      </section>
      <details><summary><UiText id="public.backupTitle"/></summary><p><UiText id="public.backupDescription"/></p></details>
      <details><summary><UiText id="public.operationTitle"/></summary><p><UiText id="public.operationDescription"/></p></details>
    </div>
  </article>;
}
