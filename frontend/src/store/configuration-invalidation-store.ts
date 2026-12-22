// frontend/src/store/configuration-invalidation-store.ts — remote authoring invalidations.

import { create } from "zustand";

export interface AutomationInvalidation {
  id: string;
  revision: number | null;
  deleted: boolean;
  mutationId?: string | null;
  sequence: number;
}

/** A change to one of an automation's event subscriptions, made in another browser. */
export interface EventSubscriptionInvalidation {
  automationId: string;
  subscriptionId: string | null;
  revision: number | null;
  sequence: number;
}

interface ConfigurationInvalidationState {
  automationById: Record<string, AutomationInvalidation>;
  automationSequence: number;
  /** Keyed by the subscribing automation. */
  eventSubscriptionsByAutomation: Record<string, EventSubscriptionInvalidation>;
  reconcileSequence: number;
  noteAutomation: (change: Omit<AutomationInvalidation, "sequence">) => void;
  noteEventSubscription: (change: Omit<EventSubscriptionInvalidation, "sequence">) => void;
  noteReconcile: () => void;
}

let sequence = 0;

export const useConfigurationInvalidationStore = create<ConfigurationInvalidationState>((set) => ({
  automationById: {},
  automationSequence: 0,
  eventSubscriptionsByAutomation: {},
  reconcileSequence: 0,
  noteAutomation: (change) => {
    sequence += 1;
    const next = { ...change, sequence };
    set((state) => ({
      automationById: { ...state.automationById, [change.id]: next },
      automationSequence: sequence,
    }));
  },
  noteEventSubscription: (change) => {
    sequence += 1;
    const next = { ...change, sequence };
    set((state) => ({ eventSubscriptionsByAutomation: { ...state.eventSubscriptionsByAutomation, [change.automationId]: next } }));
  },
  noteReconcile: () => {
    sequence += 1;
    set({ reconcileSequence: sequence });
  },
}));
