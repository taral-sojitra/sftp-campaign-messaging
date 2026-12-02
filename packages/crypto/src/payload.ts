/**
 * What gets encrypted per message: the variable values only (in the language's var_names
 * order), plus a WhatsApp Cta or Image when the row's value differs from the MMSG default.
 * The SMS text is rebuilt from the template when needed.
 */
export interface MessageVars {
  vars: string[];
  cta?: string;
  image?: string;
}

export function encodeVars(v: MessageVars): Buffer {
  const arr: (string[] | string | null)[] = [v.vars];
  if (v.cta !== undefined || v.image !== undefined) arr.push(v.cta ?? null);
  if (v.image !== undefined) arr.push(v.image);
  return Buffer.from(JSON.stringify(arr), 'utf8');
}

export function decodeVars(buf: Uint8Array): MessageVars {
  const arr = JSON.parse(Buffer.from(buf).toString('utf8')) as [string[], (string | null)?, string?];
  if (!Array.isArray(arr) || !Array.isArray(arr[0])) throw new Error('Bad payload');
  const out: MessageVars = { vars: arr[0] };
  if (typeof arr[1] === 'string') out.cta = arr[1];
  if (typeof arr[2] === 'string') out.image = arr[2];
  return out;
}
