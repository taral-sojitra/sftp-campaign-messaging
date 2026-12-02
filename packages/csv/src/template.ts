const PLACEHOLDER_RE = /#([A-Za-z0-9_]+)#/g;

/** SMS placeholders in order of first use: "Dear #placeholder1#, ... #form_url_tiny#". */
export function placeholders(template: string): string[] {
  const seen = new Set<string>();
  for (const m of template.matchAll(PLACEHOLDER_RE)) seen.add(m[1]!);
  return [...seen];
}

/** Replace each #name# with its value. Unknown names are left as they are. */
export function fillSms(template: string, values: Readonly<Record<string, string>>): string {
  return template.replace(PLACEHOLDER_RE, (whole, name: string) => (name in values ? values[name]! : whole));
}

export const MAX_SMS_LENGTH = 4000;
