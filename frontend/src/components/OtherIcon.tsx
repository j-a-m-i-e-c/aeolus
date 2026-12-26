import { lazy } from "react";
import { Layout } from "lucide-react";
import { aliases, pages } from "virtual:lucide-pages";
import type { IconProps } from "./DynamicIcon";

const catalogue = new Map(Object.entries(pages).map(([letter, load]) => [
  letter,
  lazy(async () => {
    const icons = await load().catch(() => null);
    return {
      default({ name, size, className }: IconProps) {
        const Icon = icons && Object.hasOwn(icons, name) ? icons[name] : Layout;
        return <Icon size={size} className={className} />;
      },
    };
  }),
]));

export default function OtherIcon({ name, size, className }: IconProps) {
  const key = Object.hasOwn(aliases, name) ? aliases[name] : name;
  const Page = catalogue.get(key.charAt(0));
  return Page ? <Page name={key} size={size} className={className} /> : <Layout size={size} className={className} />;
}
