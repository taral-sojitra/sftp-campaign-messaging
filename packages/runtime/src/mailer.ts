import { randomUUID } from 'node:crypto';
import { SendEmailCommand, type SESv2Client } from '@aws-sdk/client-sesv2';

export interface Attachment {
  filename: string;
  content: string | Buffer;
  contentType: string;
}

export interface Mail {
  to: string[];
  subject: string;
  text: string;
  attachments?: Attachment[];
}

export interface Mailer {
  send(mail: Mail): Promise<void>;
}

const b64 = (s: string | Buffer) => (Buffer.isBuffer(s) ? s : Buffer.from(s, 'utf8')).toString('base64');
const wrap = (s: string) => s.replace(/.{1,76}/g, '$&\r\n').trimEnd();
/** RFC 2047 encoded-word, so non-ASCII subjects and file names survive. */
const word = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${b64(s)}?=`);

/** A multipart/mixed message: the text, then each attachment, base64 encoded, CRLF lines. */
export function buildMime(from: string, mail: Mail, boundary = `scm-${randomUUID()}`): Buffer {
  const lines = [
    `From: ${from}`,
    `To: ${mail.to.join(', ')}`,
    `Subject: ${word(mail.subject)}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    wrap(b64(mail.text)),
  ];
  for (const a of mail.attachments ?? []) {
    const name = word(a.filename);
    lines.push(
      `--${boundary}`,
      `Content-Type: ${a.contentType}; name="${name}"`,
      `Content-Disposition: attachment; filename="${name}"`,
      'Content-Transfer-Encoding: base64',
      '',
      wrap(b64(a.content)),
    );
  }
  lines.push(`--${boundary}--`, '');
  return Buffer.from(lines.join('\r\n'), 'utf8');
}

/** Sends through SES v2 as a raw message, which carries attachments everywhere SES runs. */
export class SesMailer implements Mailer {
  constructor(
    private readonly ses: SESv2Client,
    private readonly from: string,
  ) {}

  async send(mail: Mail): Promise<void> {
    if (!mail.to.length) return;
    await this.ses.send(
      new SendEmailCommand({
        FromEmailAddress: this.from,
        Destination: { ToAddresses: mail.to },
        Content: { Raw: { Data: buildMime(this.from, mail) } },
      }),
    );
  }
}
