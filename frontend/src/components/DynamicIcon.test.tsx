import { render, waitFor } from "@testing-library/react";
import { CircleAlert, HeartHandshake, Layout } from "lucide-react";
import { expect, it } from "vitest";
import { PANE_METADATA } from "../lib/pane-metadata";
import { DEFAULT_TABS } from "../types/dashboard";
import { DynamicIcon } from "./DynamicIcon";

it("renders all built-in page and pane icons immediately without a placeholder", () => {
  const names = [
    ...DEFAULT_TABS.map(tab => tab.icon),
    ...Object.values(PANE_METADATA).map(pane => pane.defaultIcon),
  ];
  const fallback = render(<Layout />).container.innerHTML;
  const { container } = render(<>{names.map((name, i) => <DynamicIcon key={i} name={name} />)}</>);
  expect(container.querySelectorAll("svg")).toHaveLength(names.length);
  expect(container.innerHTML).not.toContain(fallback);
});

it("loads custom icons and falls back for unknown names and non-icon exports", async () => {
  const custom = render(<HeartHandshake size={18} className="custom" />).container.innerHTML;
  const fallback = render(<Layout size={14} />).container.innerHTML;
  const { container, rerender } = render(<DynamicIcon name="heart-handshake" size={18} className="custom" />);
  await waitFor(() => expect(container.innerHTML).toBe(custom));
  for (const name of ["no-such-icon", "icon", "__proto__"]) {
    rerender(<DynamicIcon name={name} size={14} />);
    expect(container.innerHTML).toBe(fallback);
  }
});

it("resolves saved aliases, prefixes and suffixes while changing icon groups", async () => {
  const alert = render(<CircleAlert size={20} />).container.innerHTML;
  const heart = render(<HeartHandshake size={20} />).container.innerHTML;
  const { container, rerender } = render(<DynamicIcon name="alert-circle" size={20} />);
  await waitFor(() => expect(container.innerHTML).toBe(alert));
  rerender(<DynamicIcon name="LucideHeartHandshake" size={20} />);
  await waitFor(() => expect(container.innerHTML).toBe(heart));
  rerender(<DynamicIcon name="CircleAlertIcon" size={20} />);
  await waitFor(() => expect(container.innerHTML).toBe(alert));
});
