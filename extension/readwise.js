/**
 * Readwise Reader API client.
 *
 * Shared between background.js and popup.js.
 */

const READWISE_BASE = "https://readwise.io/api";

/** Use the same article URL for manual saves and resolved redirects. */
function stripTracking(url) {
  try {
    const parsed = new URL(url);
    const trackingParams = [
      "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content",
      "utm_id", "fbclid", "gclid", "mc_cid", "mc_eid", "ref",
    ];
    for (const param of trackingParams) parsed.searchParams.delete(param);
    if (parsed.hostname === "economist.com" || parsed.hostname.endsWith(".economist.com")) {
      parsed.searchParams.delete("etear");
    }
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return url;
  }
}

/**
 * Get the stored Readwise token.
 */
async function getToken() {
  const { readwiseToken } = await browser.storage.local.get("readwiseToken");
  return readwiseToken || null;
}

/**
 * Validate a Readwise token.
 * Returns true if valid (204), false otherwise.
 */
async function validateToken(token) {
  try {
    const res = await fetch(`${READWISE_BASE}/v2/auth/`, {
      headers: { Authorization: `Token ${token}` },
    });
    return res.status === 204;
  } catch {
    return false;
  }
}

/**
 * Fetch recent documents from Readwise Reader.
 *
 * Supports pagination via `maxPages` — when set to > 1, follows
 * `nextPageCursor` to fetch additional pages of results.
 *
 * @param {string} token
 * @param {object} opts
 * @param {string} [opts.updatedAfter] - ISO 8601 timestamp
 * @param {string} [opts.location] - new, later, shortlist, archive, feed
 * @param {number} [opts.limit] - 1-100 (default 100)
 * @param {number} [opts.maxPages] - Max pages to fetch (default 1)
 * @param {boolean} [opts.withHtmlContent] - Include HTML content
 * @returns {Promise<Array>} List of documents
 */
async function listDocuments(token, opts = {}) {
  const params = new URLSearchParams();
  if (opts.updatedAfter) params.set("updatedAfter", opts.updatedAfter);
  if (opts.location) params.set("location", opts.location);
  if (opts.withHtmlContent) params.set("withHtmlContent", "true");
  params.set("limit", String(opts.limit || 100));

  const allResults = [];
  const maxPages = opts.maxPages || 1;

  for (let page = 0; page < maxPages; page++) {
    const res = await fetch(`${READWISE_BASE}/v3/list/?${params.toString()}`, {
      headers: { Authorization: `Token ${token}` },
    });

    if (res.status === 429) {
      const retryAfter = res.headers.get("Retry-After") || "60";
      throw new Error(`RATE_LIMITED:${retryAfter}`);
    }

    if (!res.ok) {
      throw new Error(`Readwise list failed: ${res.status}`);
    }

    const data = await res.json();
    allResults.push(...(data.results || []));
    if (!data.nextPageCursor) break;
    params.set("pageCursor", data.nextPageCursor);
  }

  return allResults;
}

/**
 * Delete a document from Readwise Reader.
 */
async function deleteDocument(token, documentId) {
  const res = await fetch(`${READWISE_BASE}/v3/delete/${documentId}/`, {
    method: "DELETE",
    headers: { Authorization: `Token ${token}` },
  });

  if (res.status === 429) {
    const retryAfter = res.headers.get("Retry-After") || "60";
    throw new Error(`RATE_LIMITED:${retryAfter}`);
  }

  if (res.status !== 204 && res.status !== 404) {
    throw new Error(`Readwise delete failed: ${res.status}`);
  }
}

/**
 * Create a document in Readwise Reader with full HTML content.
 */
async function createDocument(token, doc) {
  const bodyJson = JSON.stringify(doc);
  console.log(
    `[readwise-full-content] Creating document: url=${doc.url} html=${(doc.html || "").length} bytes, payload=${bodyJson.length} bytes`,
  );

  const res = await fetch(`${READWISE_BASE}/v3/save/`, {
    method: "POST",
    headers: {
      Authorization: `Token ${token}`,
      "Content-Type": "application/json",
    },
    body: bodyJson,
  });

  console.log(
    `[readwise-full-content] Create response: ${res.status} ${res.statusText}`,
  );

  if (res.status === 429) {
    const retryAfter = res.headers.get("Retry-After") || "60";
    throw new Error(`RATE_LIMITED:${retryAfter}`);
  }

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Readwise save failed: ${res.status} ${text}`);
  }

  const data = await res.json();
  if (res.status === 200) {
    console.warn(
      `[readwise-full-content] Document already existed (${data.id}) — content was NOT updated`,
    );
  }

  return {
    id: data.id,
    url: data.url,
    alreadyExisted: res.status === 200,
  };
}

/**
 * Replace a document's content by deleting and re-creating it.
 *
 * Readwise has no content-update endpoint. URL is the dedup key —
 * POSTing the same URL returns the existing doc (200) without updating.
 * When the URL changes, save under that URL first so a failed save or an
 * existing canonical document doesn't cause us to delete the original.
 *
 * @param {string} token
 * @param {string} existingId - ID of the document to replace
 * @param {object} doc - Document creation payload (url, html, title, etc.)
 * @param {string} [existingUrl] - Source URL of the original document
 */
async function replaceDocument(token, existingId, doc, existingUrl = doc.url) {
  console.log(
    `[readwise-full-content] Replacing document ${existingId} with url=${doc.url}`,
  );

  if (doc.url !== existingUrl) {
    const result = await createDocument(token, doc);
    if (result.id !== existingId) {
      if (!result.alreadyExisted) await deleteDocument(token, existingId);
      return result;
    }
    // Reader normalized the new URL to the original document's URL.
  }

  await deleteDocument(token, existingId);

  // Brief pause for deletion to propagate
  await new Promise((r) => setTimeout(r, 2000));

  const result = await createDocument(token, doc);

  // Retry only if the original document is still occupying the URL.
  if (result.alreadyExisted && result.id === existingId) {
    console.warn(
      `[readwise-full-content] URL still occupied (${result.id}), deleting and retrying...`,
    );
    await deleteDocument(token, existingId);
    await new Promise((r) => setTimeout(r, 2000));
    return createDocument(token, doc);
  }

  return result;
}
