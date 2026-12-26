import { createContext } from 'react';

export const IslandContext = createContext<{
  island: HTMLDivElement | null;
  setHasIsland: (visible: boolean) => void;
  /** The open zone's name. */
  title: string | undefined;
} | null>(null);
