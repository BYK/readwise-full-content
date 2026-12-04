/**
 * Background script — polls Readwise for thin/paywalled documents and
 * enriches them with full page content by loading them in background tabs.
 */

// ============================================================================
// Constants
// ============================================================================

/** Poll interval in minutes */
const POLL_INTERVAL_MINUTES = 2;

/**
 * Documents with fewer words than this are always candidates for enrichment.
 * This catches obvious stubs that have very little content.
 */
const LOW_WORD_COUNT = 200;

/**
 * Documents above this word count are never enriched (assumed complete).
 * Between LOW and HIGH, we check for paywall markers in the HTML.
 */
const HIGH_WORD_COUNT = 1500;

/**
 * Paywall / registration wall markers found in stub HTML.
 * If any of these appear in a document's HTML content, it's considered
 * paywalled regardless of word count (within the LOW–HIGH range).
 * Case-insensitive matching.
 */
const PAYWALL_MARKERS = [
  // Generic paywall CTAs
  "subscribe now",
  "start your free trial",
  "free trial",
  "create a free account",
  "create account",
  "register now",
  "sign up to read",
  "log in to read",
  "already have an account",
  "already a subscriber",
  "continue reading with",
  "unlock this article",
  "get unlimited access",
  "become a member",
  "subscribers only",
  "subscriber exclusive",
  "premium content",

  // Economist-specific
  "regwall:register",
  "regwall:login",
  "regwall:subscribe",
  "subscribe:article-regwall",

  // Washington Post
  "subscribe to continue reading",
  "free account to read this",

  // Wired / Condé Nast
  "already a wired subscriber",

  // NYT
  "subscriber-only content",
  "create your free account or log in",

  // FT
  "choose your subscription",
  "ft.com/products",

  // Generic data-attribute markers
  "data-paywall",
  "data-regwall",
  "class=\"paywall",
  "class=\"regwall",
  'id="paywall',
  'id="regwall',
];

/** Reader locations for articles the user has saved to read. */
const QUEUE_LOCATIONS = ["new", "later", "shortlist"];

/** Check the head of each queue so a busy Inbox can't crowd out Later. */
const QUEUE_LIMIT = 20;

/** How long to wait for a page to load before extracting (ms) */
const PAGE_LOAD_TIMEOUT = 15000;

/** Time between captures while a loaded tab renders its article. */
const TAB_CAPTURE_INTERVAL = 2500;
const TAB_CAPTURE_ATTEMPTS = 4;

const ECONOMIST_ORIGIN = "https://www.economist.com/";

/** Cooldown: don't re-process the same URL within this window (ms) */
const PROCESS_COOLDOWN = 24 * 60 * 60 * 1000; // 24 hours

/** Give temporary publisher and sign-in failures a chance to clear sooner. */
const CAPTURE_FAILURE_COOLDOWN = 15 * 60 * 1000;

/**
 * Minimum HTML size (bytes) to consider an extraction successful.
 * Cloudflare challenge pages are typically small (~5-15KB).
 * Real article pages are usually 50KB+.
 */
const MIN_HTML_SIZE = 30000;

// ============================================================================
// Platform detection
// ============================================================================

/**
 * Whether we're running on Android Firefox.
 * On Android, background tabs are not truly hidden — they become visible
 * foreground tabs and trigger Firefox's "open in app?" prompts.
 * Set once at init via getPlatformInfo().
 */
let isAndroid = false;

/**
 * Guard against concurrent pollAndEnrich() runs.
 * Multiple triggers can overlap: alarm fires, "Re-check" button, toggling
 * polling on — all call pollAndEnrich() without awaiting the previous run.
 * Two concurrent runs processing the same article both call replaceDocument(),
 * racing the delete→create cycle, which creates exact duplicates.
 */
let isPolling = false;
let recheckPending = false;

// ============================================================================
// State — persisted to storage to survive event page unloads
// ============================================================================

/**
 * Get saved retry times. Older installs stored the last attempt as a number.
 */
async function getProcessedUrls() {
  const { processedUrls } = await browser.storage.local.get("processedUrls");
  return processedUrls || {};
}

function isUnderCooldown(entry, now) {
  const until = typeof entry === "number" ? entry + PROCESS_COOLDOWN : entry?.until;
  return until > now;
}

async function markProcessed(url, cooldown = PROCESS_COOLDOWN) {
  const urls = await getProcessedUrls();
  const now = Date.now();
  urls[url] = { until: now + cooldown };

  for (const [key, entry] of Object.entries(urls)) {
    if (!isUnderCooldown(entry, now)) delete urls[key];
  }

  await browser.storage.local.set({ processedUrls: urls });
}

async function isRecentlyProcessed(url) {
  const urls = await getProcessedUrls();
  return isUnderCooldown(urls[url], Date.now());
}

async function getCooldownCount() {
  const urls = await getProcessedUrls();
  const now = Date.now();
  return Object.values(urls).filter((entry) => isUnderCooldown(entry, now)).length;
}

// ============================================================================
// Polling logic
// ============================================================================

/**
 * Check the head of each Reader queue and enrich any documents that look thin.
 */
async function pollAndEnrich({ recheck = false } = {}) {
  // Prevent concurrent poll runs — alarm fires, "Re-check" button,
  // and polling toggle can all trigger this simultaneously
  if (isPolling) {
    recheckPending ||= recheck;
    return;
  }
  isPolling = true;

  try {
    const token = await getToken();
    if (!token) return;

    const { pollingEnabled } = await browser.storage.local.get("pollingEnabled");
    if (pollingEnabled === false) return;

    if (recheck) await browser.storage.local.remove("processedUrls");

    const queues = await Promise.all(QUEUE_LOCATIONS.map((location) =>
      listDocuments(token, { location, limit: QUEUE_LIMIT, withHtmlContent: true }),
    ));
    const docs = queues.flat();

    console.log(
      `[readwise-full-content] Checking ${docs.length} queued documents`,
    );

    let enriched = 0;
    let skipped = 0;

    for (const doc of docs) {
      // Skip if already processed recently
      if (await isRecentlyProcessed(doc.source_url)) {
        skipped++;
        continue;
      }

      // Skip documents already enriched by this extension — re-enriching
      // won't help (same paywall will block again) and prevents cross-browser
      // duplication when multiple Firefox instances run the extension
      if (doc.source === "readwise-full-content") continue;

      // Only enrich documents the user has saved (inbox, later, shortlist).
      // Skip feed items (not yet triaged) and archived documents.
      if (!QUEUE_LOCATIONS.includes(doc.location)) continue;

      // Skip non-web content (PDFs, tweets, etc.)
      const validCategories = ["article", "rss"];
      if (!validCategories.includes(doc.category)) continue;

      // Skip if no source URL
      if (!doc.source_url) continue;

      // Skip internal URLs
      try {
        const url = new URL(doc.source_url);
        if (url.hostname.includes("readwise.io")) continue;
        if (url.hostname.includes("read.readwise.io")) continue;
        if (!url.protocol.startsWith("http")) continue;
      } catch {
        continue;
      }

      // Determine if this document needs enrichment
      const needsEnrichment = shouldEnrich(doc);
      if (!needsEnrichment) continue;

      console.log(
        `[readwise-full-content] Enriching: "${doc.title}" (${doc.word_count} words, reason: ${needsEnrichment}) — ${doc.source_url}`,
      );

      try {
        const result = await enrichDocument(token, doc);
        const cooldown = result.captureFailed ? CAPTURE_FAILURE_COOLDOWN : PROCESS_COOLDOWN;
        await markProcessed(doc.source_url, cooldown);
        // Also mark the canonical URL if the fetch followed redirects
        // (e.g. UTM params stripped, email click trackers resolved).
        // Without this, the replacement doc's new URL won't be protected
        // by the cooldown, causing a re-enrichment loop.
        if (result.canonicalUrl && result.canonicalUrl !== doc.source_url) {
          await markProcessed(result.canonicalUrl);
        }
        if (result.enriched) enriched++;
      } catch (err) {
        if (err.message?.startsWith("RATE_LIMITED")) {
          console.warn("[readwise-full-content] Rate limited, will retry next poll");
          return;
        }
        console.error(
          `[readwise-full-content] Failed to enrich "${doc.title}":`,
          err.message,
        );
        // Don't markProcessed on errors — allow retry on the next poll cycle.
        // Only successful enrichments (or intentional skips returned as false
        // from enrichDocument) get the 24-hour cooldown.
      }
    }

    console.log(
      `[readwise-full-content] Poll complete: ${enriched} enriched, ${skipped} on cooldown`,
    );
  } catch (err) {
    if (err.message?.startsWith("RATE_LIMITED")) {
      console.warn("[readwise-full-content] Rate limited during list, will retry next poll");
      return;
    }
    console.error("[readwise-full-content] Poll error:", err);
  } finally {
    isPolling = false;
    if (recheckPending) {
      recheckPending = false;
      await pollAndEnrich({ recheck: true });
    }
  }
}

/**
 * Determine if a document needs enrichment.
 * Returns a reason string if yes, or false if no.
 *
 * Logic:
 * - Explicit Reader placeholder: always enrich
 * - Very low word count (< LOW_WORD_COUNT): always enrich
 * - Low-to-medium word count (LOW–HIGH): check HTML for paywall markers
 * - High word count (>= HIGH_WORD_COUNT): skip (assumed complete)
 */
function shouldEnrich(doc) {
  const html = doc.html_content?.trim() || "";
  if (
    hasReaderPlaceholderTitle(doc.title) ||
    /^(?:<p>\s*)?\[failed to fetch content\](?:\s*<\/p>)?$/i.test(html)
  ) {
    return "reader-placeholder";
  }

  if (doc.word_count >= HIGH_WORD_COUNT) return false;

  if (doc.word_count < LOW_WORD_COUNT) {
    return "low-word-count";
  }

  // For medium word count, check the HTML content for paywall markers
  if (html && findPaywallMarker(html)) {
    return "paywall-detected";
  }

  if (!html && doc.word_count < HIGH_WORD_COUNT) {
    return "no-html-available";
  }

  return false;
}

function hasReaderPlaceholderTitle(title) {
  return /^paywalled [\w.-]+\.[\w-]+ article$/i.test(title?.trim() || "");
}

/**
 * Find the first paywall or registration marker in the HTML.
 */
function findPaywallMarker(html) {
  const lower = html.toLowerCase();
  return PAYWALL_MARKERS.find((marker) => lower.includes(marker));
}

/**
 * Enrich a single document by loading it in a background tab,
 * extracting the full page HTML, and pushing it to Readwise.
 *
 * @returns {{ enriched: boolean, canonicalUrl?: string, captureFailed?: boolean }}
 *   enriched: true if the document was replaced with full content
 *   canonicalUrl: the URL used for the replacement (after redirects),
 *     so the caller can mark it as processed to prevent re-enrichment
 *   captureFailed: true if the publisher page could not be captured
 */
async function enrichDocument(token, doc) {
  const result = await extractPageHtml(doc.source_url);

  if (!result?.html) {
    console.warn(
      `[readwise-full-content] No HTML extracted from ${doc.source_url}`,
    );
    return { enriched: false, captureFailed: true };
  }

  const { html, finalUrl } = result;

  // Match the URL a manual save would use after a publisher redirect.
  const canonicalUrl = finalUrl && finalUrl !== doc.source_url
    ? stripTracking(finalUrl)
    : doc.source_url;

  // Let Reader parse a placeholder's title and author from the captured HTML.
  const placeholderTitle = hasReaderPlaceholderTitle(doc.title);
  const metadata = {
    title: placeholderTitle ? undefined : doc.title,
    author: placeholderTitle ? undefined : doc.author,
    summary: doc.summary,
    published_date: doc.published_date,
    image_url: doc.image_url,
    notes: doc.notes,
  };
  // Reader can return empty optional fields that its save endpoint rejects.
  const providedMetadata = Object.fromEntries(
    Object.entries(metadata).filter(([, value]) => typeof value === "string" && value.trim()),
  );
  const payload = {
    url: canonicalUrl,
    html,
    should_clean_html: true,
    ...providedMetadata,
    location: doc.location,
    category: "article",
    saved_using: "readwise-full-content",
    tags: Object.values(doc.tags || {}).map((tag) => tag.name).filter(Boolean),
  };
  const replacement = await replaceDocument(token, doc.id, payload, doc.source_url);

  if (replacement.alreadyExisted) {
    console.info(`[readwise-full-content] Reader already has this article: ${replacement.url}`);
    return { enriched: false, canonicalUrl };
  }

  console.log(
    `[readwise-full-content] ✓ Enriched: "${doc.title}"` +
      (canonicalUrl !== doc.source_url
        ? ` (redirected to ${canonicalUrl})`
        : ""),
  );
  return { enriched: true, canonicalUrl };
}

/**
 * Extract full page HTML from a URL.
 *
 * Strategy: try fetch() first (invisible, fast, carries cookies).
 * If the response looks like a paywall, challenge, or incomplete page,
 * fall back to opening a real background tab (visible but handles JS).
 *
 * Returns { html, finalUrl } where finalUrl is the URL after redirects.
 */
async function extractPageHtml(url) {
  // First try: invisible fetch with cookies
  const fetchResult = await extractViaFetch(url);
  const economistRedirect = new URL(url).hostname === "click.e.economist.com";
  const fetchRejection = getArticleHtmlRejection(fetchResult?.html, economistRedirect);
  if (!fetchRejection) {
    console.log(
      `[readwise-full-content] Fetched via invisible request: ${url}`,
    );
    return fetchResult;
  }

  // On Android, tabs are not truly backgrounded — they become visible,
  // cause jarring tab flashing, and trigger Firefox "open in app?" prompts.
  // Skip the tab fallback unless the user explicitly opted in via the popup.
  if (isAndroid) {
    const { tabExtractionEnabled } = await browser.storage.local.get("tabExtractionEnabled");
    if (!tabExtractionEnabled) {
      console.log(
        `[readwise-full-content] Fetch rejected (${fetchRejection}); tab fallback is disabled on Android`,
      );
      return null;
    }
    console.log(
      `[readwise-full-content] Tab extraction enabled on Android, using tab fallback: ${url}`,
    );
  }

  // Fallback: open a real browser tab (handles JS challenges)
  console.log(
    `[readwise-full-content] Fetch rejected (${fetchRejection}); trying a tab`,
  );
  // The newsletter click has already resolved. Use the article URL even if
  // the publisher declined the extension's background fetch.
  const tabUrl = economistRedirect && fetchResult?.finalUrl?.startsWith(ECONOMIST_ORIGIN)
    ? stripTracking(fetchResult.finalUrl)
    : url;
  return extractViaTab(tabUrl, economistRedirect);
}

/**
 * Try to fetch page HTML using fetch() with credentials.
 * This is invisible — no tab flashing.
 * Works for most sites since the extension has host permissions
 * and fetch() includes cookies.
 */
async function extractViaFetch(url) {
  try {
    const res = await fetch(url, {
      credentials: "include",
      redirect: "follow",
      headers: {
        Accept:
          "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "User-Agent": navigator.userAgent,
      },
    });

    if (!res.ok) {
      console.warn(`[readwise-full-content] Publisher fetch returned HTTP ${res.status}`);
      return { html: null, finalUrl: res.url };
    }

    const html = await res.text();
    const finalUrl = res.url; // URL after redirects
    return { html, finalUrl };
  } catch (err) {
    console.warn(
      `[readwise-full-content] Fetch failed for ${url}:`,
      err.message,
    );
    return null;
  }
}

/**
 * Return why the page could not be captured, or null when it looks usable.
 */
function getArticleHtmlRejection(html, requireArticle = false) {
  if (!html) return "no HTML returned";

  // Challenge titles identify the blocking page. An included script alone
  // can also appear on an otherwise usable publisher page.
  if (
    html.includes("cf-challenge-running") ||
    /<title\b[^>]*>\s*(?:just a moment|checking your browser)/i.test(html)
  ) {
    return "browser challenge";
  }

  const challengeHint = /challenge-platform|please enable (?:js|javascript) and disable (?:any|your) ad blocker/i
    .test(html);
  if (!requireArticle && !challengeHint) {
    if (html.length < MIN_HTML_SIZE) return `short HTML (${html.length} characters)`;
    if (!findPaywallMarker(html)) return null;
  }

  // A template stays inert while we inspect it. Ignore markers in scripts,
  // hidden elements and site navigation, and require substantial article text.
  const page = document.createElement("template");
  page.innerHTML = html;
  const content = page.content;
  content.querySelectorAll(
    "script, style, template, noscript, nav, header, footer, [hidden], [aria-hidden='true']",
  ).forEach((element) => element.remove());
  const marker = findPaywallMarker(page.innerHTML);
  if (marker) return `paywall marker ${JSON.stringify(marker)}`;

  const article =
    content.querySelector("[itemprop~='articleBody']") ||
    content.querySelector("article") ||
    content.querySelector("main");
  if (!article) return challengeHint ? "browser challenge" : "no article container";

  const body = Array.from(article.querySelectorAll("p"), (p) => p.textContent)
    .join(" ")
    .trim();
  if (body.split(/\s+/).length >= LOW_WORD_COUNT) return null;
  return challengeHint ? "browser challenge" : "too little article text";
}

/**
 * Capture the rendered article in Firefox, reusing an open Economist tab when possible.
 */
async function extractViaTab(url, requireArticle) {
  let tab;
  let createdTab = false;
  try {
    const economistArticle = url.startsWith(ECONOMIST_ORIGIN) ? stripTracking(url) : null;
    if (economistArticle) {
      const tabs = await browser.tabs.query({ url: `${ECONOMIST_ORIGIN}*` });
      tab = tabs.find((candidate) => stripTracking(candidate.url) === economistArticle);
    }
    if (!tab) {
      tab = await browser.tabs.create({ url, active: false });
      createdTab = true;
    }

    await waitForTabLoad(tab.id);

    let rejection;
    for (let attempt = 0; attempt < TAB_CAPTURE_ATTEMPTS; attempt++) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, TAB_CAPTURE_INTERVAL));

      // Capture the URL and HTML together so both refer to the same page.
      try {
        const [result] = await browser.tabs.executeScript(tab.id, {
          code: `({ html: document.documentElement.outerHTML, finalUrl: location.href })`,
        });
        rejection = result && economistArticle && stripTracking(result.finalUrl) !== economistArticle
          ? "tab navigated away from the article"
          : getArticleHtmlRejection(result?.html, requireArticle);
        if (!rejection) return result;
      } catch (err) {
        // A client-side redirect can invalidate a capture mid-navigation.
        rejection = err.message;
        if (!await browser.tabs.get(tab.id).catch(() => null)) break;
      }
    }
    console.warn(`[readwise-full-content] Rendered tab rejected after waiting: ${rejection}`);
    return null;
  } catch (err) {
    console.error(
      `[readwise-full-content] Tab extraction error for ${url}:`,
      err.message,
    );
    return null;
  } finally {
    if (createdTab && tab?.id) {
      try {
        await browser.tabs.remove(tab.id);
      } catch {
        // Tab may already be closed
      }
    }
  }
}

/**
 * Wait for a tab to reach "complete" loading state, with timeout.
 */
function waitForTabLoad(tabId) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      browser.tabs.onUpdated.removeListener(listener);
      resolve();
    }, PAGE_LOAD_TIMEOUT);

    function listener(updatedTabId, changeInfo) {
      if (updatedTabId === tabId && changeInfo.status === "complete") {
        clearTimeout(timeout);
        browser.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    }

    browser.tabs.onUpdated.addListener(listener);

    browser.tabs
      .get(tabId)
      .then((tab) => {
        if (tab.status === "complete") {
          clearTimeout(timeout);
          browser.tabs.onUpdated.removeListener(listener);
          resolve();
        }
      })
      .catch((err) => {
        clearTimeout(timeout);
        browser.tabs.onUpdated.removeListener(listener);
        reject(err);
      });
  });
}

// ============================================================================
// Alarm-based polling
// ============================================================================

// Handle alarm fires
browser.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "readwise-poll") {
    pollAndEnrich().catch((err) =>
      console.error("[readwise-full-content] Poll error:", err),
    );
  }
});

async function ensurePollerRunning() {
  const token = await getToken();
  if (!token) return;

  const { pollingEnabled } = await browser.storage.local.get("pollingEnabled");
  if (pollingEnabled === false) return;

  // alarms.get returns the alarm if it exists, or undefined
  const existing = await browser.alarms.get("readwise-poll");
  if (!existing) {
    await browser.alarms.create("readwise-poll", {
      periodInMinutes: POLL_INTERVAL_MINUTES,
    });
    console.log("[readwise-full-content] Poller alarm created");
  }
}

async function stopPoller() {
  await browser.alarms.clear("readwise-poll");
  console.log("[readwise-full-content] Poller alarm cleared");
}

// ============================================================================
// Message handler (from popup)
// ============================================================================

browser.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  // Save current page to Readwise (mobile/manual flow)
  if (message.type === "SAVE_PAGE") {
    (async () => {
      try {
        const token = await getToken();
        if (!token) throw new Error("Readwise token not configured");

        const result = await createDocument(token, {
          url: message.url,
          html: message.html,
          should_clean_html: true,
          title: message.title,
          author: message.author,
          location: "new",
          category: "article",
          saved_using: "readwise-full-content",
        });

        if (result.alreadyExisted) {
          const replaced = await replaceDocument(token, result.id, {
            url: message.url,
            html: message.html,
            should_clean_html: true,
            title: message.title,
            author: message.author,
            location: "new",
            category: "article",
            saved_using: "readwise-full-content",
          });
          sendResponse({ success: true, ...replaced });
        } else {
          sendResponse({ success: true, ...result });
        }
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  // Get poller status
  if (message.type === "GET_STATUS") {
    (async () => {
      const token = await getToken();
      const { pollingEnabled } = await browser.storage.local.get(
        "pollingEnabled",
      );
      const alarm = await browser.alarms.get("readwise-poll");
      const cooldownCount = await getCooldownCount();
      sendResponse({
        hasToken: !!token,
        pollerActive: pollingEnabled !== false && !!alarm,
        processedCount: cooldownCount,
      });
    })();
    return true;
  }

  // Clear processed cache and re-poll immediately
  if (message.type === "CLEAR_CACHE_AND_POLL") {
    (async () => {
      await ensurePollerRunning();
      pollAndEnrich({ recheck: true });
      sendResponse({ success: true });
    })();
    return true;
  }

  // Toggle polling
  if (message.type === "SET_POLLING") {
    (async () => {
      await browser.storage.local.set({ pollingEnabled: message.enabled });
      if (message.enabled) {
        await ensurePollerRunning();
        // Also run immediately
        pollAndEnrich();
      } else {
        await stopPoller();
      }
      sendResponse({ success: true });
    })();
    return true;
  }

  return false;
});

// ============================================================================
// Init — runs every time the event page wakes up
// ============================================================================

(async () => {
  // Detect platform once at startup
  try {
    const platformInfo = await browser.runtime.getPlatformInfo();
    isAndroid = platformInfo.os === "android";
    if (isAndroid) {
      console.log("[readwise-full-content] Running on Android — tab fallback disabled");
    }
  } catch {
    // getPlatformInfo not available, assume desktop
  }

  const token = await getToken();
  if (!token) return;

  const { pollingEnabled } = await browser.storage.local.get("pollingEnabled");
  if (pollingEnabled !== false) {
    await browser.storage.local.set({ pollingEnabled: true });
    await ensurePollerRunning();
  }
})();
