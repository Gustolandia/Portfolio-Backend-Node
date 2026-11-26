import { isSafePublicUrl } from "./publicUrl.js";

/** @typedef {{name: string, links: {label: string, url: string}[]}} AuthorProfile */

function trimmedString(value) {
  return typeof value === "string" ? value.trim() : "";
}

function authorNames(authors) {
  return new Set(Array.isArray(authors) ? authors.map(trimmedString).filter(Boolean) : []);
}

function isAuthorProfileUrl(value) {
  return /^https?:\/\/[^/?#\s]+/i.test(trimmedString(value)) && isSafePublicUrl(value);
}

/**
 * Uses the byline order and keeps link order within each author. Stored rows
 * without valid links or without a matching byline name are discarded.
 *
 * @returns {AuthorProfile[]} Normalized public author profiles.
 */
export function normalizeAuthorProfiles(value, authors) {
  if (!Array.isArray(value)) return [];

  const names = authorNames(authors);
  const linksByName = new Map();
  for (const profile of value) {
    const name = trimmedString(profile?.name);
    if (!names.has(name) || !Array.isArray(profile.links)) continue;

    const links = profile.links
      .filter((link) => trimmedString(link?.label) && isAuthorProfileUrl(link?.url))
      .map(({ label, url }) => ({ label: label.trim(), url: url.trim() }));
    if (links.length) {
      linksByName.set(name, [...(linksByName.get(name) ?? []), ...links]);
    }
  }

  return [...names]
    .filter((name) => linksByName.has(name))
    .map((name) => ({ name, links: linksByName.get(name) }));
}

/**
 * Validates supplied profiles. If a legacy request omits the byline, the
 * service checks name membership once it has resolved the stored authors.
 */
export function validateAuthorProfiles(value, authors, path, errors) {
  if (!Array.isArray(value)) {
    errors.push(`${path} must be an array of author profiles.`);
    return;
  }

  const names = authors === undefined ? undefined : authorNames(authors);
  const seenNames = new Set();
  value.forEach((profile, index) => {
    const profilePath = `${path}[${index}]`;
    const name = trimmedString(profile?.name);
    if (!name) {
      errors.push(`${profilePath}.name must be a non-empty string.`);
    } else if (seenNames.has(name)) {
      errors.push(`${profilePath}.name must be unique within authorProfiles.`);
    } else if (names && !names.has(name)) {
      errors.push(`${profilePath}.name must match a name in authors.`);
    }
    if (name) seenNames.add(name);

    if (!Array.isArray(profile?.links)) {
      errors.push(`${profilePath}.links must be an array of labelled URLs.`);
      return;
    }
    profile.links.forEach((link, linkIndex) => {
      const linkPath = `${profilePath}.links[${linkIndex}]`;
      if (!trimmedString(link?.label)) {
        errors.push(`${linkPath}.label must be a non-empty string.`);
      }
      if (!isAuthorProfileUrl(link?.url)) {
        errors.push(`${linkPath}.url must be an absolute HTTP(S) URL without credentials.`);
      }
    });
  });
}
