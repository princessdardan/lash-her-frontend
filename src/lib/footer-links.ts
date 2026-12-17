export function isDirectFooterLink(value: string): boolean {
  if (/[\r\n\t]/.test(value)) return false;
  if (value.startsWith("#")) return true;
  // A pasted absolute URL with a leading slash becomes a broken local route.
  return (
    value.startsWith("/") && !/^\/(?:[/\\]|[a-z][a-z0-9+.-]*:)/i.test(value)
  );
}
