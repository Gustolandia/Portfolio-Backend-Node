import { normalizeLabelledPublicLinks, validateLabelledPublicLinks } from "./publicUrl.js";

/** @typedef {{name: string, role: string, context: string, links: import('./publicUrl.js').LabelledPublicLink[]}} ResearchPerson */

const trimmedText = (value) => typeof value === "string" ? value.trim() : "";

/** @returns {ResearchPerson[]} Ordered, explicitly credited people and their links. */
export function normalizeResearchPeople(value) {
  if (!Array.isArray(value)) return [];

  return value
    .filter((person) => trimmedText(person?.name))
    .map(({ name, role, context, links }) => ({
      name: name.trim(),
      role: trimmedText(role),
      context: trimmedText(context),
      links: normalizeLabelledPublicLinks(links)
    }));
}

export function validateResearchPeople(value, path, errors) {
  if (!Array.isArray(value)) {
    errors.push(`${path} must be an array of people.`);
    return;
  }

  value.forEach((person, index) => {
    const personPath = `${path}[${index}]`;
    if (!trimmedText(person?.name)) {
      errors.push(`${personPath}.name must be a non-empty string.`);
    }
    for (const field of ["role", "context"]) {
      if (typeof person?.[field] !== "string") {
        errors.push(`${personPath}.${field} must be a string.`);
      }
    }
    validateLabelledPublicLinks(person?.links, `${personPath}.links`, errors);
  });
}
