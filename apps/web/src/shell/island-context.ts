import { createContext } from 'react';

export const IslandContext = createContext<{
  island: HTMLDivElement | null;
  setHasIsland: (visible: boolean) => void;
} | null>(null);
