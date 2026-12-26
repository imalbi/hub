import { useContext } from 'react';
import { PhoneTitle } from '../components/phone-title.tsx';
import { useNarrow } from '../lib/use-narrow.ts';
import { IslandContext } from './island-context.ts';

/** On the phone, the zone's name above its tabs; the desk names it in the rail. */
export function PhoneZoneTitle() {
  const title = useContext(IslandContext)?.title;
  return useNarrow() && title ? <PhoneTitle className="w-full px-2xs">{title}</PhoneTitle> : null;
}
