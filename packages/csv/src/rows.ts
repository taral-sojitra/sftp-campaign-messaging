import { type ChannelName, type StoredMsgId, splitSftpMsgId, startsWithPrefix } from '@scm/core';
import type { RowCode } from './codes';
import type { MdnColumns } from './mdn';
import { MAX_SMS_LENGTH, fillSms } from './template';

export interface RowContext {
  channel: ChannelName;
  cols: MdnColumns;
  accountId: string;
  campaignPrefix: string | null;
  checkMsgIdPrefix: boolean;
  /** SMS text with #placeholders# */
  smsTemplate?: string;
  /** WhatsApp defaults from the MMSG row */
  mmsgCta?: string;
  mmsgImage?: string;
  /** Body parameter count, when the template is known in wa_templates (R007) */
  waBodyParams?: number;
}

export type RowResult =
  | {
      ok: true;
      msisdn: string;
      sftpMsgId: string;
      stored: StoredMsgId;
      /** Variable values in cols.vars order: what gets encrypted into the payload */
      vars: string[];
      /** Only when the row's value differs from the MMSG default */
      cta?: string;
      image?: string;
    }
  | { ok: false; code: RowCode; msisdn: string; sftpMsgId: string };

const MSISDN_RE = /^91[6-9]\d{9}$/;

/** Validates one MDN row (R003 duplicates are found later, by the database). */
export function validateRow(values: string[], ctx: RowContext): RowResult {
  const msisdn = (values[ctx.cols.mobile] ?? '').trim();
  const sftpMsgId = (values[ctx.cols.msgId] ?? '').trim();
  const fail = (code: RowCode): RowResult => ({ ok: false, code, msisdn, sftpMsgId });

  if (!MSISDN_RE.test(msisdn)) return fail('R001');
  if (!sftpMsgId) return fail('R002');
  if (ctx.checkMsgIdPrefix && !startsWithPrefix(sftpMsgId, ctx.campaignPrefix)) return fail('R004');

  const vars = ctx.cols.vars.map((v) => (values[v.index] ?? '').trim());
  if (vars.some((v) => v === '')) return fail('R005');

  let cta: string | undefined;
  let image: string | undefined;
  if (ctx.channel === 'SMS') {
    const map = Object.fromEntries(ctx.cols.vars.map((v, i) => [v.name, vars[i]!]));
    if (fillSms(ctx.smsTemplate ?? '', map).length > MAX_SMS_LENGTH) return fail('R008');
  } else {
    if (ctx.waBodyParams !== undefined && vars.length !== ctx.waBodyParams) return fail('R007');
    const rowCta = ctx.cols.cta !== undefined ? (values[ctx.cols.cta] ?? '').trim() : '';
    const rowImage = ctx.cols.image !== undefined ? (values[ctx.cols.image] ?? '').trim() : '';
    if (rowCta && rowCta !== ctx.mmsgCta) cta = rowCta;
    if (rowImage && rowImage !== ctx.mmsgImage) image = rowImage;
  }

  return {
    ok: true,
    msisdn,
    sftpMsgId,
    stored: splitSftpMsgId(sftpMsgId, ctx.accountId, ctx.campaignPrefix),
    vars,
    ...(cta !== undefined ? { cta } : {}),
    ...(image !== undefined ? { image } : {}),
  };
}
