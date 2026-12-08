import { addGroup, buildLayout, emptyState } from "../shared/browser-state";
import type { BrowserState } from "../shared/model";
import type { LayoutSpec } from "../shared/schemas";

const DEFAULT_PINNED_GROUPS: Array<{ name: string; layout: LayoutSpec }> = [
  { name: "Daily emails", layout: { url: "https://mail.google.com/mail/u/0/#inbox" } },
  { name: "Calendar", layout: { url: "https://calendar.google.com/calendar/r" } },
  { name: "Slack", layout: { url: "https://app.slack.com/client" } },
];

/** What a first launch opens with: the everyday tools, pinned. */
export function seedState(nowMs: number): BrowserState {
  const seeded = DEFAULT_PINNED_GROUPS.reduce((state, { name, layout }, index) => {
    const { root, pages } = buildLayout(layout);
    // Earlier groups count as more recently used, so the first one is where a returning task lands.
    return addGroup(state, { name, isPinned: true, root, pages, nowMs: nowMs - index, shouldFocus: index === 0 }).state;
  }, emptyState());
  return seeded;
}

/** A meeting set up the way the kickoff described: the call on the left, notes and documents in tabs on the right. */
export const DEMO_MEETING_LAYOUT: LayoutSpec = {
  split: "row",
  sizes: [3, 2],
  children: [
    { url: "https://meet.google.com/landing", name: "Google Meet" },
    {
      tabs: [
        {
          widget: "notes",
          name: "Agenda notes",
          text: [
            "# Agenda",
            "1. Introductions",
            "2. Pricing",
            "3. Timeline",
            "4. Next steps",
            "",
            "# Pricing",
            "- Walk through the proposed tiers",
            "- Agree what we send before the next call",
            "",
            "# Timeline",
            "- Confirm the launch date",
            "- Ask what they need from us first",
            "",
            "# Next steps",
            "- Send the follow-up email",
          ].join("\n"),
        },
        { widget: "transcript", name: "Live transcript" },
        { url: "https://www.w3.org/WAI/ER/tests/xhtml/testfiles/resources/pdf/dummy.pdf", name: "Board deck" },
      ],
    },
  ],
};
