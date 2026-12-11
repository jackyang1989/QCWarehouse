"use client";

import { createContext, useContext } from "react";
import type { EnabledLocale } from "../packages/core/locale-contract";

export type LocaleContextValue = {
  locale: EnabledLocale;
  saving: boolean;
  switchError?: boolean;
  switchLocale: (next: EnabledLocale, options?: { publicRoutePath?: string }) => Promise<void>;
};

export const LocaleContext = createContext<LocaleContextValue>({
  locale: "en-US",
  saving: false,
  switchLocale: async () => {},
});

export function useLocale(): LocaleContextValue {
  return useContext(LocaleContext);
}
