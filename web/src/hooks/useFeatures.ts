import { create } from 'zustand';
import { api } from '../lib/api';

export type Features = { taint: boolean; dryRun: boolean; replay: boolean };

/** Server feature flags (all off by default), loaded once after sign-in. */
export const useFeatures = create<Features & { load: () => void }>((set, get) => ({
  taint: false,
  dryRun: false,
  replay: false,
  load: () => {
    if ((get() as { loaded?: boolean }).loaded) return;
    set({ loaded: true } as never);
    api<Features>('/api/features').then((f) => set(f)).catch(() => set({ loaded: false } as never));
  },
}));
