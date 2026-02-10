const NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/;

export function validateName(name: string, label: string): void {
  if (!NAME_PATTERN.test(name)) {
    throw new Error(
      `Invalid ${label}: "${name}". Must be 1-63 chars, start with alphanumeric, and contain only alphanumeric, hyphens, and underscores.`,
    );
  }
}
