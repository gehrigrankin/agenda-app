import { describe, expect, it } from "vitest";

import {
  countDailyBullets,
  hasDailyBulletPrefix,
  isCarryTargetDate,
  openDailyBulletLists,
  prependDailyBullets,
} from "./daily-bullets";

const text = (value: string, format = 0) => ({
  type: "text",
  version: 1,
  text: value,
  detail: 0,
  format,
  mode: "normal",
  style: "",
});

const item = (value: string, format = 0) => ({
  type: "listitem",
  version: 1,
  value: 1,
  direction: null,
  format: "",
  indent: 0,
  checked: false,
  children: [text(value, format)],
});

const list = (...items: Record<string, unknown>[]) => ({
  type: "list",
  version: 1,
  listType: "bullet",
  start: 1,
  tag: "ul",
  direction: null,
  format: "",
  indent: 0,
  children: items,
});

const doc = (...children: object[]) => ({
  root: { type: "root", version: 1, children },
});

describe("daily bullet carry-forward", () => {
  it("carries only into the client's live today", () => {
    expect(isCarryTargetDate("2026-12-13")).toBe(true);
    expect(isCarryTargetDate("2026-12-13", "2026-12-13")).toBe(true);
    expect(isCarryTargetDate("2026-12-14", "2026-12-13")).toBe(false);
    expect(isCarryTargetDate("2026-12-12", "2026-12-13")).toBe(false);
  });

  it("keeps open bullets and drops crossed-off bullets", () => {
    const blocks = openDailyBulletLists(
      doc(list(item("keep"), item("done", 4))) as never,
    );

    expect(countDailyBullets(blocks)).toBe(1);
    expect(
      (blocks[0].children?.[0] as { children: { text: string }[] })
        .children[0].text,
    ).toBe("keep");
  });

  it("preserves the bullet list shape and nested open rows", () => {
    const nested = list(item("child"));
    const parent = {
      ...item("done", 4),
      children: [text("done", 4), nested],
    };
    const blocks = openDailyBulletLists(doc(list(parent)) as never);

    expect(countDailyBullets(blocks)).toBe(1);
    expect(
      (blocks[0].children?.[0] as { children: { text: string }[] })
        .children[0].text,
    ).toBe("child");
  });

  it("prepends carried blocks without changing today's content", () => {
    const carried = [list(item("from yesterday"))];
    const result = prependDailyBullets(
      doc({ type: "paragraph", children: [] }) as never,
      carried,
    );
    const children = (result.root as unknown as { children: unknown[] }).children;

    expect(children).toHaveLength(2);
    expect((children[0] as { type: string }).type).toBe("list");
    expect((children[1] as { type: string }).type).toBe("paragraph");
  });

  it("recognizes only an applied carry at the start of the target note", () => {
    const carried = [list(item("from yesterday"))];
    const paragraph = { type: "paragraph", children: [] };

    expect(
      hasDailyBulletPrefix(
        prependDailyBullets(doc(paragraph) as never, carried),
        carried,
      ),
    ).toBe(true);
    expect(
      hasDailyBulletPrefix(doc(paragraph, ...carried) as never, carried),
    ).toBe(false);
  });
});
