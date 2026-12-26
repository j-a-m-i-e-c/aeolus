declare module "virtual:lucide-pages" {
  import type { LucideIcon } from "lucide-react";
  export const aliases: Record<string, string>;
  export const pages: Record<string, () => Promise<Record<string, LucideIcon>>>;
}
