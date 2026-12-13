import type { SerializedEditorState } from "lexical";

import { deepEqual } from "./deep-equal";
import { docFromBlocks } from "./lexical-build";

export type DailyBulletBlock = {
  type?: string;
  format?: number | string;
  listType?: string;
  children?: DailyBulletBlock[];
  [key: string]: unknown;
};

const STRIKETHROUGH_FORMAT = 4;

function hasOpenText(node: DailyBulletBlock): boolean {
  if (node.type === "text") {
    const text = typeof node.text === "string" ? node.text : "";
    return (
      text.trim().length > 0 &&
      (typeof node.format !== "number" ||
        (node.format & STRIKETHROUGH_FORMAT) === 0)
    );
  }
  return (node.children ?? []).some(hasOpenText);
}

function ownTextNodes(node: DailyBulletBlock): DailyBulletBlock[] {
  return (node.children ?? []).flatMap((child) =>
    child.type === "list"
      ? []
      : child.type === "text"
        ? [child]
        : ownTextNodes(child),
  );
}

function copyOpenBulletList(
  node: DailyBulletBlock,
): DailyBulletBlock | null {
  if (node.type !== "list" || node.listType !== "bullet") return null;

  const children = (node.children ?? []).flatMap((item) => {
    if (item.type !== "listitem") return [];

    const ownText = ownTextNodes(item);
    const ownChildren = (item.children ?? []).filter(
      (child) => child.type !== "list",
    );
    const nestedLists = (item.children ?? [])
      .filter((child) => child.type === "list")
      .map(copyOpenBulletList)
      .filter((child): child is DailyBulletBlock => child !== null);

    // A fully crossed-off row is finished. Keep open nested rows by lifting
    // them into the surrounding list rather than carrying the crossed parent.
    if (!hasOpenText({ type: "root", children: ownText })) {
      return nestedLists.flatMap((nested) => nested.children ?? []);
    }

    return [
      {
        ...item,
        // Keep inline links/formatting intact; ownText is only used to decide
        // whether the row is crossed off.
        children: [...ownChildren, ...nestedLists],
      },
    ];
  });

  if (children.length === 0) return null;
  return { ...node, children };
}

/**
 * Morning carry-forward is a once-per-today snapshot. Callers that create a
 * jot for an arbitrary day must pass the client's live today; any other date
 * skips the copy so a peek at tomorrow cannot unique-claim that jot early.
 */
export function isCarryTargetDate(dateStr: string, todayStr?: string): boolean {
  return !todayStr || todayStr === dateStr;
}

/**
 * Extracts unfinished top-level bullet lists from a daily note. The returned
 * nodes are copies, so callers can safely prepend them to another document.
 * A row is finished when all of its text is crossed off; nested open bullets
 * survive even when their parent row was crossed off.
 */
export function openDailyBulletLists(
  content: SerializedEditorState | null | undefined,
): DailyBulletBlock[] {
  const root = content?.root as unknown as DailyBulletBlock | undefined;
  return (root?.children ?? [])
    .filter((child) => child.type === "list" && child.listType === "bullet")
    .map(copyOpenBulletList)
    .filter((child): child is DailyBulletBlock => child !== null);
}

export function countDailyBullets(blocks: DailyBulletBlock[]): number {
  return blocks.reduce(
    (count, block) =>
      count +
      (block.children ?? []).reduce(
        (nestedCount, child) =>
          nestedCount +
          (child.type === "listitem"
            ? 1 +
              (child.children ?? [])
                .filter((nested) => nested.type === "list")
                .reduce(
                  (listCount, nested) =>
                    listCount + countDailyBullets([nested]),
                  0,
                )
            : 0),
        0,
      ),
    0,
  );
}

/** Put carried bullets at the beginning while leaving today's writing intact. */
export function prependDailyBullets(
  content: SerializedEditorState | null | undefined,
  blocks: DailyBulletBlock[],
): SerializedEditorState {
  const base = (content ?? docFromBlocks([])) as SerializedEditorState;
  const root = base.root as unknown as DailyBulletBlock;
  return {
    ...base,
    root: {
      ...base.root,
      children: [...blocks, ...(root.children ?? [])],
    },
  } as SerializedEditorState;
}

/**
 * True once the exact carried snapshot is visible at the start of the target
 * note. This lets a concurrent request distinguish an inserted claim from a
 * carry whose content write has actually completed.
 */
export function hasDailyBulletPrefix(
  content: SerializedEditorState | null | undefined,
  blocks: DailyBulletBlock[],
): boolean {
  if (blocks.length === 0) return true;
  const root = content?.root as unknown as DailyBulletBlock | undefined;
  const children = root?.children ?? [];
  if (children.length < blocks.length) return false;
  return blocks.every((block, index) => deepEqual(children[index], block));
}
