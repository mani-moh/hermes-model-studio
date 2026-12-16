import { h } from "../sdk-bridge.ts";

export type IconName =
  | "activity"
  | "users"
  | "board"
  | "telemetry"
  | "shield"
  | "refresh"
  | "branch"
  | "terminal"
  | "download"
  | "check"
  | "alert"
  | "clock"
  | "play"
  | "pause"
  | "copy";

const PATHS: Record<IconName, string[]> = {
  activity: ["M22 12h-4l-3 9L9 3l-3 9H2"],
  users: [
    "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2",
    "M9 7a4 4 0 1 0 0-8 4 4 0 0 0 0 8z",
    "M22 21v-2a4 4 0 0 0-3-3.87",
    "M16 3.13a4 4 0 0 1 0 7.75",
  ],
  board: [
    "M3 3h18v18H3z",
    "M9 3v18",
    "M15 3v18",
  ],
  telemetry: [
    "M3 3v18h18",
    "M7 15l4-4 3 3 5-6",
  ],
  shield: [
    "M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z",
    "M12 8v4",
    "M12 16h.01",
  ],
  refresh: [
    "M21 12a9 9 0 1 1-2.64-6.36",
    "M21 3v6h-6",
  ],
  branch: [
    "M6 3v12",
    "M18 9a9 9 0 0 1-9 9",
    "M18 6a3 3 0 1 0 0-0.01",
    "M6 18a3 3 0 1 0 0-0.01",
  ],
  terminal: [
    "M4 17l6-6-6-6",
    "M12 19h8",
  ],
  download: [
    "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4",
    "M7 10l5 5 5-5",
    "M12 15V3",
  ],
  check: ["M20 6L9 17l-5-5"],
  alert: [
    "M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z",
    "M12 9v4",
    "M12 17h.01",
  ],
  clock: [
    "M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z",
    "M12 6v6l4 2",
  ],
  play: ["M5 3l14 9-14 9V3z"],
  pause: ["M6 4h4v16H6z", "M14 4h4v16h-4z"],
  copy: [
    "M9 9h10v12H9z",
    "M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1",
  ],
};

export function Icon(props: { name: IconName; size?: number }) {
  const size = props.size ?? 15;
  return h(
    "svg",
    {
      width: size,
      height: size,
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      strokeWidth: 2,
      strokeLinecap: "round",
      strokeLinejoin: "round",
      "aria-hidden": "true",
      style: { flexShrink: 0 },
    },
    ...PATHS[props.name].map((d, idx) => h("path", { key: idx, d })),
  );
}
