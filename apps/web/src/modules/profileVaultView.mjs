import { unwrapEnvelope } from "../wasmBridge.mjs";
import { saveRegistry } from "../store.mjs";
import { escapeHtml } from "./runtime.mjs";

/**
 * Manages Multi-Profile Vault UI, Stealth PIN Pad, `.tachibk` decode preview,
 * and the Rust WASM Normalizer Lab.
 */
export function createProfileVaultView(ctx) {
  const { state, $, showToast, onActiveProfileChanged } = ctx;

  async function handleTachibkFile(file) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    return handleTachibkBytes(bytes, file?.name || "backup.tachibk");
  }

  async function handleTachibkBytes(bytes, label = "backup.tachibk") {
    if (!state.bridge) {
      showToast("Rust WASM is still loading…");
      return;
    }
    try {
      const data = unwrapEnvelope(state.bridge.importTachibkBytes(bytes, state.deviceId, Date.now()));
      const coverByWorkId = new Map();
      const coverByUrl = new Map();
      for (const op of data.syncOps || []) {
        const thumb = op?.mangaMeta?.thumbnailUrl;
        if (!thumb) continue;
        if (op.mangaMeta.workId && !coverByWorkId.has(op.mangaMeta.workId)) {
          coverByWorkId.set(op.mangaMeta.workId, thumb);
        }
        if (op.manga?.url && !coverByUrl.has(op.manga.url)) {
          coverByUrl.set(op.manga.url, thumb);
        }
      }
      const normalizedWorks = (data.works || []).map((w) => {
        const bindings = Array.isArray(w.sourceBindings) ? w.sourceBindings : [];
        const bindingCover = bindings.map((b) => coverByUrl.get(b.url)).find(Boolean) || null;
        return {
          workId: w.workId,
          canonicalTitle: w.titles?.canonical || w.canonicalTitle || "Untitled",
          author: (w.properties?.authors || [])[0] || w.author || null,
          artist: (w.properties?.artists || [])[0] || w.artist || null,
          coverUrl: w.coverUrl || coverByWorkId.get(w.workId) || bindingCover || null,
          canonicalTags: Array.isArray(w.canonicalTags) ? w.canonicalTags : [],
          externalIds: w.externalIds || {},
          sourceBindings: bindings,
        };
      });
      state.pendingTachibk = { ...data, works: normalizedWorks };
      $("tachibk-summary-text").textContent =
        `${normalizedWorks.length} Canonical Works (${data.importedMangaCount} manga entries merged, ${data.importedChapterProgressCount} chapters, ${data.importedHistoryCount} history)`;
      $("tachibk-preview-json").textContent = JSON.stringify(
        normalizedWorks.slice(0, 5).map((w) => ({
          workId: w.workId,
          title: w.canonicalTitle,
          externalIds: w.externalIds,
          sources: w.sourceBindings.length,
          tags: w.canonicalTags,
        })),
        null,
        2,
      );
      $("tachibk-result").hidden = false;
      showToast(`Decoded ${label} in Rust WASM!`);
    } catch (err) {
      showToast(`Failed to decode .tachibk: ${err.message}`);
    }
  }

  function updateNormalizerLab() {
    if (!state.bridge) return;
    try {
      const tagRes = unwrapEnvelope(state.bridge.canonicalizeTag($("input-norm-tag").value));
      $("out-norm-tag").textContent = JSON.stringify(tagRes, null, 2);
    } catch (err) {
      $("out-norm-tag").textContent = err.message;
    }
    try {
      const chRes = unwrapEnvelope(state.bridge.parseChapterNumber($("input-norm-chapter").value));
      $("out-norm-chapter").textContent = JSON.stringify(chRes, null, 2);
    } catch (err) {
      $("out-norm-chapter").textContent = err.message;
    }
  }

  function renderPinDots() {
    const wrap = $("pin-dots");
    const len = Math.max(4, state.pinBuffer.length);
    wrap.innerHTML = "";
    for (let i = 0; i < len; i++) {
      const dot = document.createElement("span");
      dot.className = `pin-dot${i < state.pinBuffer.length ? " filled" : ""}`;
      wrap.appendChild(dot);
    }
  }

  function openPinModal() {
    state.pinBuffer = "";
    $("pin-error").textContent = "";
    renderPinDots();
    $("modal-pin").classList.add("open");
  }

  function lockToSafeProfile() {
    if (!state.session) return;
    if (state.session.onAppBackground()) {
      saveRegistry(state.session.registry);
      document.body.classList.remove("privacy-shield");
      onActiveProfileChanged();
      showToast("Vault locked — returned to Main profile");
    }
  }

  function submitPinUnlock() {
    if (!state.session || state.pinBuffer.length < 4) {
      $("pin-error").textContent = "Enter at least 4 digits.";
      return;
    }
    try {
      const unlocked = state.session.unlockByPin(state.pinBuffer);
      if (unlocked) {
        saveRegistry(state.session.registry);
        $("modal-pin").classList.remove("open");
        state.pinBuffer = "";
        onActiveProfileChanged();
        showToast(`Unlocked profile: ${unlocked.displayName}`);
      } else {
        state.pinBuffer = "";
        renderPinDots();
        $("pin-error").textContent = "Invalid PIN.";
      }
    } catch (err) {
      $("pin-error").textContent = err.message;
    }
  }

  function renderVault() {
    if (!state.session) return;
    const list = $("vault-profile-list");
    list.innerHTML = "";
    const active = state.session.activeProfile;
    const visible = state.session.visibleProfiles;

    const copyProfileId = async (profileId) => {
      try {
        await navigator.clipboard.writeText(profileId);
        showToast(`Copied Sync ID: ${profileId}`);
      } catch {
        prompt("Copy Sync Namespace ID:", profileId);
      }
    };

    for (const prof of visible) {
      const isActive = prof.profileId === active.profileId;
      const item = document.createElement("div");
      item.className = `profile-item${isActive ? " active" : ""}`;
      const lockBadge = prof.authPolicy === "NONE" ? "Open" : "PIN Locked";
      const e2eBadge = prof.e2eEncryptedSync ? `<span class="tag-badge amber">E2E .mse2</span>` : "";
      const idRow =
        prof.profileId !== "default"
          ? `<div class="mono" style="font-size:11.5px; color:var(--ink-faint); margin-top:4px;">ID: ${escapeHtml(prof.profileId)}</div>`
          : "";
      item.innerHTML = `
        <div>
          <div style="font-weight:600;">${escapeHtml(prof.displayName)}</div>
          <div class="row" style="margin-top:4px; gap:6px;">
            <span class="tag-badge">${lockBadge}</span>
            <span class="tag-badge">${escapeHtml(prof.nsfwPolicy)}</span>
            ${e2eBadge}
          </div>
          ${idRow}
        </div>
        <div class="row" style="gap:6px;">
          ${prof.profileId !== "default" ? `<button class="btn btn-sm btn-ghost" data-copy-id="${escapeHtml(prof.profileId)}">Copy ID</button>` : ""}
          ${
            isActive
              ? `<span class="tag-badge accent">Active</span>`
              : `<button class="btn btn-sm" data-switch-prof="1">${prof.authPolicy === "NONE" ? "Switch" : "Unlock"}</button>`
          }
        </div>
      `;
      const copyBtn = item.querySelector("[data-copy-id]");
      if (copyBtn) {
        copyBtn.addEventListener("click", () => copyProfileId(prof.profileId));
      }
      const switchBtn = item.querySelector("[data-switch-prof]");
      if (switchBtn) {
        switchBtn.addEventListener("click", () => {
          if (prof.authPolicy === "NONE") {
            state.session.switchToOpenProfile(prof.profileId);
            saveRegistry(state.session.registry);
            onActiveProfileChanged();
            showToast(`Switched to ${prof.displayName}`);
          } else {
            openPinModal();
          }
        });
      }
      list.appendChild(item);
    }

    if (active.isHidden) {
      const stealthCard = document.createElement("div");
      stealthCard.className = "profile-item active";
      stealthCard.innerHTML = `
        <div>
          <div style="font-weight:600;">${escapeHtml(active.displayName)} (Stealth Session)</div>
          <div class="row" style="margin-top:4px; gap:6px;">
            <span class="tag-badge accent">Hidden Vault</span>
            <span class="tag-badge amber">Auto-locks on tab switch</span>
            ${active.e2eEncryptedSync ? `<span class="tag-badge amber">E2E .mse2</span>` : ""}
          </div>
          <div class="mono" style="font-size:11.5px; color:var(--ink-faint); margin-top:4px;">ID: ${escapeHtml(active.profileId)}</div>
        </div>
        <div class="row" style="gap:6px;">
          <button class="btn btn-sm btn-ghost" data-copy-stealth="1">Copy ID</button>
          <button class="btn btn-sm" id="btn-lock-stealth-inline">Lock Now</button>
        </div>
      `;
      stealthCard.querySelector("[data-copy-stealth]").addEventListener("click", () => copyProfileId(active.profileId));
      stealthCard.querySelector("#btn-lock-stealth-inline").addEventListener("click", lockToSafeProfile);
      list.prepend(stealthCard);
    }
  }

  return {
    handleTachibkFile,
    handleTachibkBytes,
    updateNormalizerLab,
    renderVault,
    lockToSafeProfile,
    openPinModal,
    renderPinDots,
    submitPinUnlock,
  };
}
