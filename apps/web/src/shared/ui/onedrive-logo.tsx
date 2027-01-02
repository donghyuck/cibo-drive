import { LoadingImage } from '../app/loading-image';
import {Cloud} from 'lucide-react';

export function OneDriveLogo() {
  return <span className="onedrive-logo" aria-hidden="true">
    <Cloud size={24}/>
    <LoadingImage alt="" width={28} height={22}
      src="https://upload.wikimedia.org/wikipedia/commons/e/e7/Microsoft_OneDrive_Icon_%282025_-_present%29.svg"
      onLoad={event=>event.currentTarget.parentElement?.setAttribute('data-loaded','true')}
      onError={event=>{event.currentTarget.hidden=true;}}/>
  </span>;
}
