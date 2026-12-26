import * as icons from "lucide-react";
import type { IconProps } from "./DynamicIcon";

export default function OtherIcon({ name, size, className }: IconProps) {
  // Lucide also exports helpers and an unconfigured base Icon. Only named
  // icon components should ever be rendered from connector or layout data.
  const candidate = (icons as Record<string, unknown>)[name];
  const Icon = candidate && typeof candidate === "object"
    && "displayName" in candidate && typeof candidate.displayName === "string"
    ? candidate as icons.LucideIcon
    : icons.Layout;
  return <Icon size={size} className={className} />;
}
