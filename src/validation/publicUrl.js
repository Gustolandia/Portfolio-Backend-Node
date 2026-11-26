/**
 * Accepts public HTTP(S) URLs and relative asset paths suitable for href/src.
 *
 * Protocol-relative URLs, other schemes, embedded credentials, controls and
 * backslashes are rejected. Empty strings mean no asset/contact link.
 *
 * @param {unknown} value Candidate public link.
 * @returns {boolean} Whether the link is safe to render as a public asset URL.
 */
export function isSafePublicUrl(value) {
  if (typeof value !== "string") {
    return false;
  }

  const url = value.trim();

  if (!url) {
    return true;
  }

  if (/[\u0000-\u001f\u007f\\]/.test(value) || url.startsWith("//")) {
    return false;
  }

  const scheme = /^[a-z][a-z\d+.-]*:/i.exec(url);

  if (scheme && !/^https?:\/\//i.test(url)) {
    return false;
  }

  try {
    const parsed = new URL(url, "https://portfolio.invalid/");

    return ["http:", "https:"].includes(parsed.protocol) &&
      !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

/**
 * Removes unsafe legacy links during reads and trims safe URL strings.
 *
 * @param {unknown} value Candidate public link.
 * @returns {string} Safe public URL, or an empty string.
 */
export function normalizePublicUrl(value) {
  return isSafePublicUrl(value) ? value.trim() : "";
}

/** @typedef {{label: string, url: string}} LabelledPublicLink */

function isSafeAbsolutePublicUrl(value) {
  return typeof value === "string" && /^https?:\/\/[^/?#\s]+/i.test(value.trim()) && isSafePublicUrl(value);
}

/** @returns {LabelledPublicLink[]} Valid labelled HTTP(S) links in their supplied order. */
export function normalizeLabelledPublicLinks(value) {
  if (!Array.isArray(value)) return [];

  return value
    .filter((link) => typeof link?.label === "string" && link.label.trim() && isSafeAbsolutePublicUrl(link.url))
    .map(({ label, url }) => ({ label: label.trim(), url: url.trim() }));
}

export function validateLabelledPublicLinks(value, path, errors) {
  if (!Array.isArray(value)) {
    errors.push(`${path} must be an array of labelled URLs.`);
    return;
  }

  value.forEach((link, index) => {
    const linkPath = `${path}[${index}]`;
    if (typeof link?.label !== "string" || !link.label.trim()) {
      errors.push(`${linkPath}.label must be a non-empty string.`);
    }
    if (!isSafeAbsolutePublicUrl(link?.url)) {
      errors.push(`${linkPath}.url must be an absolute HTTP(S) URL without credentials.`);
    }
  });
}
