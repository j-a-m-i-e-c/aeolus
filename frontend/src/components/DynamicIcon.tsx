import { lazy, Suspense } from "react";
import {
  Activity, BarChart3, CalendarClock, Cloud, CloudRain, Code, Cpu, Database, Droplets,
  Eye, Flame, FolderTree, GitBranch, Home, Layout, Leaf, Lightbulb, LineChart, Mountain,
  Moon, Network, Package, PawPrint, Plug, Puzzle, Radio, Rocket, ScrollText, Server,
  Shield, Ship, Sparkles, Sprout, Sun, Thermometer, ToggleRight, Wind, Zap, type LucideIcon,
} from "lucide-react";

// Named imports keep the full Lucide catalogue off the normal dashboard path.
// Existing layouts and private connectors can still request other Lucide names.
const builtIn: Record<string, LucideIcon> = {
  Activity, BarChart3, CalendarClock, Cloud, CloudRain, Code, Cpu, Database, Droplets,
  Eye, Flame, FolderTree, GitBranch, Home, Layout, Leaf, Lightbulb, LineChart, Mountain,
  Moon, Network, Package, PawPrint, Plug, Puzzle, Radio, Rocket, ScrollText, Server,
  Shield, Ship, Sparkles, Sprout, Sun, Thermometer, ToggleRight, Wind, Zap,
};

export type IconProps = { name: string; size?: number; className?: string };

function Placeholder({ size, className }: IconProps) {
  return <Layout size={size} className={className} />;
}

const OtherIcon = lazy(() => import("./OtherIcon").catch(() => ({ default: Placeholder })));

export function DynamicIcon({ name, size, className }: IconProps) {
  const key = name.charAt(0).toUpperCase() + name.slice(1).replace(/-([a-z0-9])/g, (_, c: string) => c.toUpperCase());
  if (Object.hasOwn(builtIn, key)) {
    const Icon = builtIn[key];
    return <Icon size={size} className={className} />;
  }
  const props = { name: key, size, className };
  return (
    <Suspense key={key} fallback={<Placeholder {...props} />}>
      <OtherIcon {...props} />
    </Suspense>
  );
}
