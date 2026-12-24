/**
 * Kubernetes naming rules, checked before a name reaches an API path or a
 * kubectl argument. A name that passes cannot start with '-', so it can never
 * be read as a flag, and cannot hold '/', '?' or '..'.
 */

const LOWER_ALNUM = 'abcdefghijklmnopqrstuvwxyz0123456789';

/** Object names (RFC 1123 subdomain): lowercase alphanumerics, '-' and '.', alphanumeric at both ends, at most 253. */
export function isDnsSubdomain(value: string): boolean {
  if (value.length < 1 || value.length > 253) return false;
  if (!LOWER_ALNUM.includes(value[0]!) || !LOWER_ALNUM.includes(value[value.length - 1]!)) return false;
  for (const char of value) if (!LOWER_ALNUM.includes(char) && char !== '-' && char !== '.') return false;
  return true;
}

/** Namespaces and container names (RFC 1123 label): as above without '.', at most 63. */
export function isDnsLabel(value: string): boolean {
  return value.length <= 63 && !value.includes('.') && isDnsSubdomain(value);
}
