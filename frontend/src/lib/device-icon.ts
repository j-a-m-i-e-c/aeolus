import { Lightbulb, Thermometer, ToggleLeft, Wind } from "lucide-react";

export function deviceIcon(type: string) {
  switch (type) {
    case "light": return Lightbulb;
    case "sensor": return Thermometer;
    case "climate": return Wind;
    default: return ToggleLeft;
  }
}
