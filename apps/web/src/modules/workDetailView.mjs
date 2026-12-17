import { loadProfileInstalledPlugins, peekProfileProgress } from "../store.mjs";
import {
  detectDeviceDownloadRecommendation,
  escapeHtml,
  getOnlineProviderBinding,
  isApkExtensionsSupported,
  sanitizeSafeImageUrl,
} from "./runtime.mjs";
import { buildCoverInnerHtml, observeLazyCovers } from "./coverLoader.mjs";
import { getWorkProgressSummary } from "./canonicalLibrary.mjs";
import { extractCoverAccentColor } from "./coverTheme.mjs";

/**
 * Renders the Work Detail bottom sheet (hero cover, progress summary, categories & tags,
 * synced trackers, Android APK / CORS guidance callouts, local/synced chapters, and community panel).
 */
export function createWorkDetailView(ctx) {
  const { state, $, getActiveProfile, getLibrary, setProgress } = ctx;

  function openWorkDetail(work, { autoLoadChapters = false } = {}) {
    state.detailWorkId = work.workId;
    state.detailWork = work;

    const detailSheet = $("modal-work-detail")?.querySelector(".detail-modal");
    if (detailSheet) {
      detailSheet.scrollTop = 0;
      detailSheet.style.removeProperty("--detail-accent");
    }

    const safeCover = sanitizeSafeImageUrl(work.coverUrl);
    const heroBg = $("detail-hero-bg");
    if (heroBg) {
      heroBg.style.backgroundImage = "none";
    }
    const coverEl = $("detail-cover");
    if (coverEl) {
      coverEl.dataset.coverHost = "1";
      coverEl.classList.toggle("is-loading", Boolean(safeCover));
      coverEl.classList.remove("cover-loaded", "cover-failed");
      coverEl.innerHTML = buildCoverInnerHtml({
        coverUrl: safeCover,
        title: work.canonicalTitle,
        compactFallback: true,
        eager: true,
        bgTargetId: "detail-hero-bg",
      });
      observeLazyCovers(coverEl);
      const coverImg = coverEl.querySelector("img");
      if (coverImg && detailSheet) {
        const applyAccent = () => {
          const accent = extractCoverAccentColor(coverImg);
          if (accent) {
            detailSheet.style.setProperty("--detail-accent", accent);
          }
        };
        if (coverImg.complete && coverImg.naturalWidth > 0) {
          applyAccent();
        } else {
          coverImg.addEventListener("load", applyAccent, { once: true });
        }
      }
    }

    $("detail-title").textContent = work.canonicalTitle;
    if ($("detail-author")) {
      $("detail-author").textContent = work.author || work.artist || `${(work.sourceBindings || []).length} source(s)`;
    }
    if ($("detail-work-id")) $("detail-work-id").textContent = `Work ID: ${work.workId}`;
    if ($("detail-tech-wrap")) $("detail-tech-wrap").hidden = true;
    if ($("detail-dropdown")) $("detail-dropdown").hidden = true;

    const profileId = getActiveProfile().profileId;
    const rawProgress = peekProfileProgress(profileId);
    const progressMap = rawProgress && !Array.isArray(rawProgress) ? rawProgress : {};
    const summary = getWorkProgressSummary(work, progressMap);

    if ($("detail-progress-text")) {
      $("detail-progress-text").textContent =
        summary.totalCount > 0
          ? `${summary.percent}% Completed · ${summary.readCount} of ${summary.totalCount} chapters`
          : "No chapters tracked yet";
    }

    const nextUnread = [...summary.chapters].reverse().find((c) => !c.read);
    const readBtn = $("btn-detail-open-reader");
    if (readBtn) {
      readBtn.textContent = nextUnread
        ? `Continue ${nextUnread.chapterName || `Ch. ${nextUnread.chapterNumber}`}`
        : "Open Reader";
    }
    const markBtn = $("btn-detail-mark-next");
    if (markBtn) {
      const nextNum = nextUnread
        ? Number(nextUnread.chapterNumber ?? nextUnread.chapter ?? summary.readCount + 1)
        : summary.readCount + 1;
      markBtn.textContent = `Mark Ch. ${nextNum} Read`;
    }

    const ext = $("detail-external-ids");
    ext.innerHTML = "";
    const ids = work.externalIds || {};
    for (const [k, v] of Object.entries(ids)) {
      if (v !== null && v !== undefined && v !== "") {
        const b = document.createElement("span");
        b.className = "tag-badge sage";
        b.textContent = `${k.toUpperCase()}: ${v}`;
        ext.appendChild(b);
      }
    }

    const tagsEl = $("detail-tags");
    tagsEl.innerHTML = "";
    for (const c of work.categories || []) {
      const b = document.createElement("span");
      b.className = "tag-badge accent";
      b.textContent = String(c);
      tagsEl.appendChild(b);
    }
    for (const t of work.canonicalTags || []) {
      const b = document.createElement("span");
      b.className = "tag-badge";
      b.textContent = String(t).replace(/_/g, " ");
      tagsEl.appendChild(b);
    }

    ctx.trackers?.renderWorkTrackersPanel?.(work);

    $("detail-bindings").textContent = JSON.stringify(work.sourceBindings || [], null, 2);

    const inLibrary = getLibrary().some((w) => w.workId === work.workId);
    $("btn-detail-delete").hidden = !inLibrary;

    const canSplit =
      inLibrary &&
      ((Array.isArray(work.mergedFrom) && work.mergedFrom.length > 0) ||
        (Array.isArray(work.sourceBindings) && work.sourceBindings.length > 1));
    $("btn-detail-split").hidden = !canSplit;

    const onlineBinding = getOnlineProviderBinding(work);
    const loadBtn = $("btn-detail-load-chapters");
    if (loadBtn) loadBtn.hidden = !onlineBinding;
    if ($("btn-detail-download-unread")) $("btn-detail-download-unread").hidden = true;

    if ($("detail-cors-banner")) $("detail-cors-banner").hidden = true;

    const androidApkBinding = !onlineBinding
      ? (work.sourceBindings || []).find((b) => Number(b?.sourceId) > 0 && !b?.provider) || null
      : null;
    const apkNotice = $("detail-apk-notice");
    if (apkNotice) {
      apkNotice.hidden = !androidApkBinding;
      if (androidApkBinding) {
        const rec = detectDeviceDownloadRecommendation();
        const noticeTitle = $("detail-apk-notice-title");
        const noticeText = $("detail-apk-notice-text");
        const nativeCta = $("btn-detail-native-cta");
        const enableApkBtn = $("btn-detail-enable-apk");
        const restoreSrcBtn = $("btn-detail-restore-source");
        const migrateNonApkBtn = $("btn-detail-migrate-nonapk");
        const supportsApk = isApkExtensionsSupported();
        if (noticeTitle) {
          noticeTitle.textContent = supportsApk ? "Source Not Installed Yet" : "Best read in the native app";
        }
        if (noticeText) {
          if (supportsApk) {
            noticeText.textContent = `This title uses Mihon source #${androidApkBinding.sourceId}. Install the matching APK extension in 1 click, or migrate it to a Non-APK Portable Plugin.`;
          } else if (rec.os === "android") {
            noticeText.textContent = `This title uses Mihon source #${androidApkBinding.sourceId}. Migrate to a Non-APK Portable Plugin right here, or read in MSync Android Full.`;
          } else if (rec.os === "ios") {
            noticeText.textContent = `This title uses Android extension #${androidApkBinding.sourceId}, which Safari on iOS cannot run directly. Migrate to a Non-APK Portable Plugin or read on Android.`;
          } else {
            noticeText.textContent = `This title uses Android extension #${androidApkBinding.sourceId}, which browsers cannot run directly. Migrate to a Non-APK Portable Plugin or install ${rec.appName}.`;
          }
        }
        if (restoreSrcBtn) {
          restoreSrcBtn.hidden = !supportsApk;
        }
        if (migrateNonApkBtn) {
          migrateNonApkBtn.hidden = false;
        }
        if (enableApkBtn) {
          enableApkBtn.hidden = true;
        }
        if (nativeCta) {
          const needsMihonSync = rec.os === "android" || rec.isNativeApp;
          nativeCta.hidden = supportsApk;
          nativeCta.textContent = needsMihonSync ? "Get Mihon Sync" : rec.ctaLabel;
          nativeCta.href = needsMihonSync ? "https://msync.glcode.id/download" : rec.downloadUrl;
        }
        const findWebBtn = $("btn-detail-find-web");
        if (findWebBtn) {
          findWebBtn.hidden = loadProfileInstalledPlugins(profileId).length === 0;
        }
      }
    }

    const chaptersWrap = $("detail-chapters-wrap");
    const chaptersList = $("detail-chapters-list");
    const chaptersStatus = $("detail-chapters-status");
    chaptersList.innerHTML = "";
    chaptersStatus.hidden = true;
    chaptersWrap.hidden = !onlineBinding && !androidApkBinding && summary.chapters.length === 0;

    if (summary.chapters.length > 0) {
      for (const ch of summary.chapters.slice(0, 20)) {
        const row = document.createElement("div");
        row.className = "profile-item";
        const chNum = ch.chapterNumber ?? ch.chapter ?? "?";
        const chName = ch.chapterName || ch.key || `Ch. ${chNum}`;
        const pagePos = Number(ch.lastPageRead ?? ch.page ?? 0);
        const stateText = ch.read ? "Read" : pagePos > 0 ? `Page ${pagePos}` : "Unread";
        row.innerHTML = `
          <div style="min-width:0;">
            <div style="font-weight:600; font-size:13.5px;">${escapeHtml(chName)}</div>
            <div class="muted" style="font-size:12px;">Ch. ${escapeHtml(String(chNum))} · ${escapeHtml(stateText)}</div>
          </div>
          <button class="btn btn-sm ${ch.read ? "btn-ghost" : ""}" type="button">${ch.read ? "✓ Read" : "Mark Read"}</button>
        `;
        row.querySelector("button").addEventListener("click", () => {
          if (!ch.key) return;
          const nextMap = { ...progressMap };
          const prev = typeof nextMap[ch.key] === "object" && nextMap[ch.key] ? nextMap[ch.key] : {};
          const now = Date.now();
          nextMap[ch.key] = { ...prev, read: !ch.read, readAtMs: !ch.read ? now : prev.readAtMs, updatedAt: now };
          setProgress(profileId, nextMap);
          ctx.renderLibrary();
          if (state.activeView === "home") ctx.renderHome();
          openWorkDetail(work, { autoLoadChapters: false });
        });
        chaptersList.appendChild(row);
      }
    }

    $("modal-work-detail").classList.add("open");
    ctx.social?.loadWorkSocialPanel?.(work).catch(() => {});
    if (onlineBinding && autoLoadChapters) {
      ctx.plugins?.loadWorkOnlineChapters?.(work, onlineBinding);
    }
  }

  return { openWorkDetail };
}
