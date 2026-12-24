import test from "node:test";
import assert from "node:assert/strict";
import { createSocialManager } from "../../../apps/web/src/modules/socialManager.mjs";

async function openTitle(status) {
  const savedWindow = globalThis.window;
  globalThis.window = {
    fetch: async () => ({ ok: false, status, json: async () => ({}) }),
  };
  const els = new Map();
  const $ = (id) => {
    if (!els.has(id)) {
      els.set(id, { textContent: "", innerHTML: "left from another title", classList: { add() {} } });
    }
    return els.get(id);
  };
  try {
    const social = createSocialManager({
      state: { reader: { title: "Naruto", meta: { chapterNumber: 1 } } },
      $,
      showToast() {},
      getActiveProfile: () => ({ profileId: "default" }),
    });
    await social.loadWorkSocialPanel({ canonicalTitle: "Naruto" }, { requested: true });
    await social.openReaderChapterComments();
  } finally {
    if (savedWindow === undefined) delete globalThis.window;
    else globalThis.window = savedWindow;
  }
  return $;
}

test("a title missing from the catalog is not reported as offline", async () => {
  const $ = await openTitle(404);
  assert.match($("detail-social-status").textContent, /isn't in the community catalog yet/);
  assert.equal($("detail-social-stars").innerHTML, "");
  assert.match($("chapter-comments-list").innerHTML, /isn't in the community catalog yet/);
});

test("a failing API is still reported as offline", async () => {
  const $ = await openTitle(503);
  assert.match($("detail-social-status").textContent, /offline/);
  assert.match($("chapter-comments-list").innerHTML, /Could not load comments/);
});
