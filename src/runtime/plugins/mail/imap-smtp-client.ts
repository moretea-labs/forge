import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import * as tls from 'node:tls';

export interface ImapConnectionOptions {
  host: string;
  port: number;
  username: string;
  password: string;
  timeoutMs?: number;
}

export interface SmtpConnectionOptions {
  host: string;
  port: number;
  username: string;
  password: string;
  timeoutMs?: number;
}

export interface MailHeaderSummary {
  uid: number;
  flags: string[];
  messageId?: string;
  from: string;
  senderEmail: string;
  to: string[];
  cc: string[];
  subject: string;
  date: string;
  inReplyTo?: string;
  references?: string;
}

export interface MailAttachmentDescriptor {
  index: number;
  filename: string;
  contentType: string;
  sizeBytes: number;
  contentId?: string;
  content?: Buffer;
}

export interface ParsedMailMessage extends MailHeaderSummary {
  textBody: string;
  htmlBody: string;
  snippet: string;
  attachments: MailAttachmentDescriptor[];
}

export interface SmtpSendInput {
  from: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  text?: string;
  html?: string;
  inReplyTo?: string;
  references?: string;
  attachments?: Array<{ path: string; filename?: string; contentType?: string }>;
}

export interface ImapListOptions {
  mailbox?: string;
  limit?: number;
  unseenOnly?: boolean;
  sinceUid?: number;
  senderContains?: string;
  subjectContains?: string;
  query?: string;
}

export interface MailTransport {
  verifyConnection(opts: ImapConnectionOptions): Promise<{ ok: boolean; mailboxes: string[] }>;
  listMessages(opts: ImapConnectionOptions, query: ImapListOptions): Promise<{
    mailbox: string;
    uidValidity?: number;
    highestUid: number;
    messages: MailHeaderSummary[];
  }>;
  getMessage(opts: ImapConnectionOptions, mailbox: string, uid: number): Promise<ParsedMailMessage>;
  sendMessage(opts: SmtpConnectionOptions, message: SmtpSendInput): Promise<{ messageId: string; acceptedAt: string }>;
}

function decodeCharset(bytes: Buffer, charset: string): string {
  const normalized = charset.trim().toLowerCase().replace(/^["']|["']$/g, '');
  try {
    const decoder = new TextDecoder(normalized === 'gb2312' ? 'gb18030' : normalized || 'utf-8');
    return decoder.decode(bytes);
  } catch {
    return bytes.toString('utf8');
  }
}

function decodeQuotedPrintableToBuffer(input: string): Buffer {
  const cleaned = input.replace(/=\r?\n/g, '');
  const out: number[] = [];
  for (let i = 0; i < cleaned.length; i += 1) {
    if (cleaned[i] === '=' && i + 2 < cleaned.length && /^[0-9a-fA-F]{2}$/.test(cleaned.slice(i + 1, i + 3))) {
      out.push(Number.parseInt(cleaned.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      out.push(cleaned.charCodeAt(i) & 0xff);
    }
  }
  return Buffer.from(out);
}

/** Decode RFC 2047 encoded words (e.g. =?UTF-8?B?...?= or =?GB18030?Q?...?=). */
export function decodeMimeHeaderValue(raw: string): string {
  if (!raw) return '';
  const unfolded = raw.replace(/\r?\n[ \t]+/g, ' ').trim();
  const collapsed = unfolded.replace(/\?=\s+=\?/g, '?==?');
  return collapsed.replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g, (_match, charset: string, enc: string, data: string) => {
    try {
      if (enc.toUpperCase() === 'B') {
        return decodeCharset(Buffer.from(data, 'base64'), charset);
      }
      const qp = data.replace(/_/g, ' ');
      return decodeCharset(decodeQuotedPrintableToBuffer(qp), charset);
    } catch {
      return data;
    }
  });
}

export function extractEmailAddress(headerValue: string): string {
  const decoded = decodeMimeHeaderValue(headerValue);
  const angle = /<([^<>\s]+@[^<>\s]+)>/.exec(decoded);
  if (angle?.[1]) return angle[1].trim().toLowerCase();
  const bare = /([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/.exec(decoded);
  return bare?.[1]?.trim().toLowerCase() ?? decoded.trim().toLowerCase();
}

export function parseHeaderBlock(rawHeaders: string): Map<string, string> {
  const unfolded = rawHeaders.replace(/\r?\n([ \t]+)/g, ' ');
  const headers = new Map<string, string>();
  for (const line of unfolded.split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (!headers.has(key)) {
      headers.set(key, value);
    } else {
      headers.set(key, `${headers.get(key)}, ${value}`);
    }
  }
  return headers;
}

function splitHeaderAndBody(raw: Buffer): { headers: Map<string, string>; body: Buffer } {
  let sepIndex = raw.indexOf(Buffer.from('\r\n\r\n'));
  let sepLen = 4;
  if (sepIndex === -1) {
    sepIndex = raw.indexOf(Buffer.from('\n\n'));
    sepLen = 2;
  }
  if (sepIndex === -1) {
    return { headers: parseHeaderBlock(raw.toString('latin1')), body: Buffer.alloc(0) };
  }
  const headerStr = raw.subarray(0, sepIndex).toString('latin1');
  const body = raw.subarray(sepIndex + sepLen);
  return { headers: parseHeaderBlock(headerStr), body };
}

function parseContentType(raw: string | undefined): { mimeType: string; params: Record<string, string> } {
  const value = (raw ?? 'text/plain; charset=utf-8').trim();
  const segments = value.split(';');
  const mimeType = (segments[0] ?? 'text/plain').trim().toLowerCase();
  const params: Record<string, string> = {};
  for (const seg of segments.slice(1)) {
    const eq = seg.indexOf('=');
    if (eq <= 0) continue;
    const k = seg.slice(0, eq).trim().toLowerCase();
    const v = seg.slice(eq + 1).trim().replace(/^"|"$/g, '');
    params[k] = v;
  }
  return { mimeType, params };
}

function decodeBodyPart(body: Buffer, transferEncoding: string | undefined): Buffer {
  const enc = (transferEncoding ?? '').trim().toLowerCase();
  if (enc === 'base64') {
    const cleaned = body.toString('ascii').replace(/\s+/g, '');
    return Buffer.from(cleaned, 'base64');
  }
  if (enc === 'quoted-printable') {
    return decodeQuotedPrintableToBuffer(body.toString('latin1'));
  }
  return body;
}

function extractFilename(disposition: string | undefined, contentTypeParams: Record<string, string>): string | undefined {
  if (disposition) {
    const starMatch = /filename\*\s*=\s*([^;]+)/i.exec(disposition);
    if (starMatch?.[1]) {
      const rawVal = starMatch[1].trim().replace(/^"|"$/g, '');
      const parts = rawVal.split("''");
      if (parts.length === 2) {
        try {
          return decodeURIComponent(parts[1]!);
        } catch {
          return parts[1]!;
        }
      }
      return rawVal;
    }
    const plainMatch = /filename\s*=\s*"?([^";]+)"?/i.exec(disposition);
    if (plainMatch?.[1]) return decodeMimeHeaderValue(plainMatch[1].trim());
  }
  if (contentTypeParams.name) return decodeMimeHeaderValue(contentTypeParams.name);
  return undefined;
}

/** Parse a raw RFC 5322 message buffer into structured headers, text/html bodies, and attachments. */
export function parseRawEmailMessage(
  raw: Buffer,
  meta: { uid: number; flags?: string[]; internalDate?: string },
): ParsedMailMessage {
  const { headers, body } = splitHeaderAndBody(raw);
  const from = decodeMimeHeaderValue(headers.get('from') ?? '');
  const toRaw = decodeMimeHeaderValue(headers.get('to') ?? '');
  const ccRaw = decodeMimeHeaderValue(headers.get('cc') ?? '');
  const subject = decodeMimeHeaderValue(headers.get('subject') ?? '(No Subject)');
  const dateHeader = headers.get('date') ?? meta.internalDate ?? new Date().toISOString();
  const parsedDate = Number.isFinite(Date.parse(dateHeader)) ? new Date(dateHeader).toISOString() : dateHeader;

  const textParts: string[] = [];
  const htmlParts: string[] = [];
  const attachments: MailAttachmentDescriptor[] = [];

  const walkPart = (partHeaders: Map<string, string>, partBody: Buffer, depth = 0): void => {
    if (depth > 8) return;
    const { mimeType, params } = parseContentType(partHeaders.get('content-type'));
    const disposition = partHeaders.get('content-disposition');
    const encoding = partHeaders.get('content-transfer-encoding');

    if (mimeType.startsWith('multipart/') && params.boundary) {
      const boundary = `--${params.boundary}`;
      const bodyStr = partBody.toString('latin1');
      const rawSegments = bodyStr.split(boundary);
      for (const seg of rawSegments.slice(1)) {
        if (seg.startsWith('--')) break;
        const trimmed = seg.replace(/^\r?\n/, '').replace(/\r?\n$/, '');
        if (!trimmed) continue;
        const child = splitHeaderAndBody(Buffer.from(trimmed, 'latin1'));
        walkPart(child.headers, child.body, depth + 1);
      }
      return;
    }

    const decodedBytes = decodeBodyPart(partBody, encoding);
    const filename = extractFilename(disposition, params);
    const isAttachment = Boolean(filename) || Boolean(disposition && disposition.toLowerCase().includes('attachment'));

    if (isAttachment) {
      attachments.push({
        index: attachments.length,
        filename: filename ?? `attachment-${attachments.length + 1}`,
        contentType: mimeType,
        sizeBytes: decodedBytes.length,
        ...(partHeaders.get('content-id') ? { contentId: partHeaders.get('content-id') } : {}),
        content: decodedBytes,
      });
      return;
    }

    const charset = params.charset ?? 'utf-8';
    if (mimeType === 'text/plain') {
      textParts.push(decodeCharset(decodedBytes, charset));
    } else if (mimeType === 'text/html') {
      htmlParts.push(decodeCharset(decodedBytes, charset));
    }
  };

  walkPart(headers, body, 0);

  const textBody = textParts.join('\n').trim();
  const htmlBody = htmlParts.join('\n').trim();
  const plainFallback =
    textBody ||
    htmlBody
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

  return {
    uid: meta.uid,
    flags: meta.flags ?? [],
    messageId: headers.get('message-id'),
    from,
    senderEmail: extractEmailAddress(from),
    to: toRaw ? toRaw.split(',').map((item) => item.trim()).filter(Boolean) : [],
    cc: ccRaw ? ccRaw.split(',').map((item) => item.trim()).filter(Boolean) : [],
    subject,
    date: parsedDate,
    inReplyTo: headers.get('in-reply-to'),
    references: headers.get('references'),
    textBody,
    htmlBody,
    snippet: plainFallback.slice(0, 400),
    attachments,
  };
}

class ImapSession {
  private socket: tls.TLSSocket;
  private buffer: Buffer = Buffer.alloc(0);
  private tagCounter = 0;
  private closed = false;
  private readonly timeoutMs: number;
  private waiters: Array<() => void> = [];

  private constructor(socket: tls.TLSSocket, timeoutMs: number) {
    this.socket = socket;
    this.timeoutMs = timeoutMs;
    socket.on('data', (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.notifyWaiters();
    });
    socket.on('close', () => {
      this.closed = true;
      this.notifyWaiters();
    });
    socket.on('error', () => {
      this.closed = true;
      this.notifyWaiters();
    });
  }

  private notifyWaiters(): void {
    const pending = this.waiters;
    this.waiters = [];
    for (const wake of pending) wake();
  }

  private async waitForData(deadline: number): Promise<void> {
    if (this.closed) throw new Error('MAIL_CONNECTION_FAILED: IMAP connection closed unexpectedly.');
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('MAIL_CONNECTION_FAILED: IMAP response timed out.');
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error('MAIL_CONNECTION_FAILED: IMAP response timed out.'));
      }, remaining);
      this.waiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private async readLine(deadline: number): Promise<string> {
    while (true) {
      const idx = this.buffer.indexOf(Buffer.from('\r\n'));
      if (idx !== -1) {
        const line = this.buffer.subarray(0, idx).toString('latin1');
        this.buffer = this.buffer.subarray(idx + 2);
        return line;
      }
      await this.waitForData(deadline);
    }
  }

  private async readExactBytes(count: number, deadline: number): Promise<Buffer> {
    while (this.buffer.length < count) {
      await this.waitForData(deadline);
    }
    const out = this.buffer.subarray(0, count);
    this.buffer = this.buffer.subarray(count);
    return out;
  }

  static async connect(opts: ImapConnectionOptions): Promise<ImapSession> {
    const timeoutMs = opts.timeoutMs ?? 20_000;
    const socket = await new Promise<tls.TLSSocket>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`MAIL_CONNECTION_FAILED: timed out connecting to ${opts.host}:${opts.port}`)), timeoutMs);
      const sock = tls.connect(
        { host: opts.host, port: opts.port, servername: opts.host, rejectUnauthorized: true },
        () => {
          clearTimeout(timer);
          resolve(sock);
        },
      );
      sock.once('error', (err) => {
        clearTimeout(timer);
        reject(new Error(`MAIL_CONNECTION_FAILED: ${err.message}`));
      });
    });
    const session = new ImapSession(socket, timeoutMs);
    const greeting = await session.readLine(Date.now() + timeoutMs);
    if (!greeting.startsWith('* OK') && !greeting.startsWith('* PREAUTH')) {
      session.close();
      throw new Error(`MAIL_PROTOCOL_ERROR: unexpected IMAP greeting: ${greeting}`);
    }
    return session;
  }

  async command(cmd: string): Promise<{ status: string; lines: string[]; literals: Buffer[] }> {
    const tag = `A${String(++this.tagCounter).padStart(4, '0')}`;
    const deadline = Date.now() + this.timeoutMs;
    this.socket.write(`${tag} ${cmd}\r\n`);
    const lines: string[] = [];
    const literals: Buffer[] = [];
    while (true) {
      const line = await this.readLine(deadline);
      const litMatch = /\{(\d+)\}$/.exec(line);
      if (litMatch?.[1]) {
        const litBytes = Number.parseInt(litMatch[1], 10);
        lines.push(line);
        literals.push(await this.readExactBytes(litBytes, deadline));
        continue;
      }
      if (line.startsWith(`${tag} `)) {
        const rest = line.slice(tag.length + 1);
        const status = rest.split(/\s+/)[0]?.toUpperCase() ?? 'BAD';
        if (status !== 'OK') {
          throw new Error(
            cmd.startsWith('LOGIN ')
              ? `MAIL_AUTH_FAILED: IMAP authentication rejected (${rest})`
              : `MAIL_PROTOCOL_ERROR: IMAP ${cmd.split(' ')[0]} failed (${rest})`,
          );
        }
        return { status, lines, literals };
      }
      lines.push(line);
    }
  }

  close(): void {
    if (!this.closed) {
      this.closed = true;
      try {
        this.socket.end();
      } catch {
        // ignore
      }
    }
  }
}

function quoteImapString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function encodeRfc2047(value: string): string {
  if (/^[\x20-\x7e]*$/.test(value)) return value;
  return `=?UTF-8?B?${Buffer.from(value, 'utf8').toString('base64')}?=`;
}

function buildSmtpMimePayload(input: SmtpSendInput, messageId: string): string {
  const headers: string[] = [
    `Message-ID: ${messageId}`,
    `Date: ${new Date().toUTCString()}`,
    `From: ${input.from}`,
    `To: ${input.to.join(', ')}`,
    ...(input.cc && input.cc.length > 0 ? [`Cc: ${input.cc.join(', ')}`] : []),
    `Subject: ${encodeRfc2047(input.subject)}`,
    ...(input.inReplyTo ? [`In-Reply-To: ${input.inReplyTo}`] : []),
    ...(input.references ? [`References: ${input.references}`] : []),
    'MIME-Version: 1.0',
  ];

  const hasAttachments = Boolean(input.attachments && input.attachments.length > 0);
  if (!hasAttachments && !input.html) {
    headers.push('Content-Type: text/plain; charset="utf-8"', 'Content-Transfer-Encoding: base64');
    const body = Buffer.from(input.text ?? '', 'utf8').toString('base64').replace(/.{1,76}/g, '$&\r\n');
    return `${headers.join('\r\n')}\r\n\r\n${body}`;
  }

  const boundary = `----ForgeMail_${randomBytes(12).toString('hex')}`;
  headers.push(`Content-Type: multipart/mixed; boundary="${boundary}"`);
  const parts: string[] = [];

  if (input.text || !input.html) {
    const encoded = Buffer.from(input.text ?? '', 'utf8').toString('base64').replace(/.{1,76}/g, '$&\r\n');
    parts.push(
      `--${boundary}\r\nContent-Type: text/plain; charset="utf-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n${encoded}`,
    );
  }
  if (input.html) {
    const encoded = Buffer.from(input.html, 'utf8').toString('base64').replace(/.{1,76}/g, '$&\r\n');
    parts.push(
      `--${boundary}\r\nContent-Type: text/html; charset="utf-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n${encoded}`,
    );
  }
  for (const att of input.attachments ?? []) {
    const data = readFileSync(att.path);
    const filename = att.filename ?? basename(att.path);
    const contentType = att.contentType ?? 'application/octet-stream';
    const encoded = data.toString('base64').replace(/.{1,76}/g, '$&\r\n');
    parts.push(
      `--${boundary}\r\nContent-Type: ${contentType}; name="${encodeRfc2047(filename)}"\r\nContent-Disposition: attachment; filename="${encodeRfc2047(filename)}"\r\nContent-Transfer-Encoding: base64\r\n\r\n${encoded}`,
    );
  }
  parts.push(`--${boundary}--\r\n`);
  return `${headers.join('\r\n')}\r\n\r\n${parts.join('\r\n')}`;
}

export const defaultImapSmtpTransport: MailTransport = {
  async verifyConnection(opts) {
    const imap = await ImapSession.connect(opts);
    try {
      await imap.command(`LOGIN ${quoteImapString(opts.username)} ${quoteImapString(opts.password)}`);
      const list = await imap.command('LIST "" "*"');
      const mailboxes = list.lines
        .map((line) => {
          const m = /"([^"]+)"\s*$/.exec(line) ?? /\s([^\s]+)\s*$/.exec(line);
          return m?.[1]?.trim();
        })
        .filter((name): name is string => Boolean(name));
      await imap.command('LOGOUT').catch(() => undefined);
      return { ok: true, mailboxes };
    } finally {
      imap.close();
    }
  },

  async listMessages(opts, query) {
    const mailbox = query.mailbox?.trim() || 'INBOX';
    const limit = Math.min(50, Math.max(1, Math.trunc(query.limit ?? 20)));
    const imap = await ImapSession.connect(opts);
    try {
      await imap.command(`LOGIN ${quoteImapString(opts.username)} ${quoteImapString(opts.password)}`);
      const selected = await imap.command(`EXAMINE ${quoteImapString(mailbox)}`);
      let uidValidity: number | undefined;
      for (const line of selected.lines) {
        const m = /UIDVALIDITY\s+(\d+)/i.exec(line);
        if (m?.[1]) uidValidity = Number.parseInt(m[1], 10);
      }

      const criteria: string[] = [];
      if (query.unseenOnly) criteria.push('UNSEEN');
      if (typeof query.sinceUid === 'number' && query.sinceUid > 0) {
        criteria.push(`UID ${Math.trunc(query.sinceUid) + 1}:*`);
      }
      const searchCmd = criteria.length > 0 ? `UID SEARCH ${criteria.join(' ')}` : 'UID SEARCH ALL';
      const searched = await imap.command(searchCmd);
      const allUids: number[] = [];
      for (const line of searched.lines) {
        if (line.startsWith('* SEARCH')) {
          for (const token of line.slice('* SEARCH'.length).trim().split(/\s+/)) {
            const n = Number.parseInt(token, 10);
            if (Number.isFinite(n) && n > 0) {
              if (typeof query.sinceUid === 'number' && n <= query.sinceUid) continue;
              allUids.push(n);
            }
          }
        }
      }
      allUids.sort((a, b) => a - b);
      const highestUid = allUids.length > 0 ? allUids[allUids.length - 1]! : (query.sinceUid ?? 0);
      if (allUids.length === 0) {
        await imap.command('LOGOUT').catch(() => undefined);
        return { mailbox, uidValidity, highestUid, messages: [] };
      }

      // Fetch a slightly wider window when local text filtering is requested so Chinese/Unicode subjects match reliably.
      const hasClientFilter = Boolean(query.senderContains || query.subjectContains || query.query);
      const windowSize = hasClientFilter ? Math.min(allUids.length, Math.max(limit * 4, 80)) : Math.min(allUids.length, limit);
      const targetUids = allUids.slice(-windowSize);
      const fetchCmd = `UID FETCH ${targetUids.join(',')} (UID FLAGS INTERNALDATE BODY.PEEK[HEADER.FIELDS (FROM TO CC SUBJECT DATE MESSAGE-ID IN-REPLY-TO REFERENCES)])`;
      const fetched = await imap.command(fetchCmd);

      const summaries: MailHeaderSummary[] = [];
      let litCursor = 0;
      for (const line of fetched.lines) {
        if (!line.startsWith('* ') || !/FETCH\s*\(/i.test(line)) continue;
        const uidMatch = /UID\s+(\d+)/i.exec(line);
        const flagsMatch = /FLAGS\s*\(([^)]*)\)/i.exec(line);
        const dateMatch = /INTERNALDATE\s+"([^"]+)"/i.exec(line);
        const hasLiteral = /\{\d+\}$/.test(line);
        const headerBuf = hasLiteral ? (fetched.literals[litCursor++] ?? Buffer.alloc(0)) : Buffer.alloc(0);
        const uid = uidMatch?.[1] ? Number.parseInt(uidMatch[1], 10) : 0;
        if (!uid) continue;
        const parsed = parseRawEmailMessage(headerBuf, {
          uid,
          flags: flagsMatch?.[1] ? flagsMatch[1].trim().split(/\s+/).filter(Boolean) : [],
          internalDate: dateMatch?.[1],
        });
        summaries.push({
          uid: parsed.uid,
          flags: parsed.flags,
          messageId: parsed.messageId,
          from: parsed.from,
          senderEmail: parsed.senderEmail,
          to: parsed.to,
          cc: parsed.cc,
          subject: parsed.subject,
          date: parsed.date,
          inReplyTo: parsed.inReplyTo,
          references: parsed.references,
        });
      }

      const senderFilter = query.senderContains?.trim().toLowerCase();
      const subjectFilter = query.subjectContains?.trim().toLowerCase();
      const freeQuery = query.query?.trim().toLowerCase();

      const filtered = summaries
        .filter((msg) => {
          if (senderFilter && !`${msg.from} ${msg.senderEmail}`.toLowerCase().includes(senderFilter)) return false;
          if (subjectFilter && !msg.subject.toLowerCase().includes(subjectFilter)) return false;
          if (freeQuery && !`${msg.from} ${msg.senderEmail} ${msg.subject}`.toLowerCase().includes(freeQuery)) return false;
          return true;
        })
        .sort((a, b) => b.uid - a.uid)
        .slice(0, limit);

      await imap.command('LOGOUT').catch(() => undefined);
      return { mailbox, uidValidity, highestUid, messages: filtered };
    } finally {
      imap.close();
    }
  },

  async getMessage(opts, mailbox, uid) {
    const imap = await ImapSession.connect(opts);
    try {
      await imap.command(`LOGIN ${quoteImapString(opts.username)} ${quoteImapString(opts.password)}`);
      await imap.command(`EXAMINE ${quoteImapString(mailbox || 'INBOX')}`);
      const fetched = await imap.command(`UID FETCH ${Math.trunc(uid)} (UID FLAGS INTERNALDATE BODY.PEEK[])`);
      let flags: string[] = [];
      let internalDate: string | undefined;
      for (const line of fetched.lines) {
        const flagsMatch = /FLAGS\s*\(([^)]*)\)/i.exec(line);
        if (flagsMatch?.[1]) flags = flagsMatch[1].trim().split(/\s+/).filter(Boolean);
        const dateMatch = /INTERNALDATE\s+"([^"]+)"/i.exec(line);
        if (dateMatch?.[1]) internalDate = dateMatch[1];
      }
      const raw = fetched.literals[0];
      if (!raw) throw new Error(`MAIL_MESSAGE_NOT_FOUND: UID ${uid} was not returned by ${mailbox || 'INBOX'}.`);
      await imap.command('LOGOUT').catch(() => undefined);
      return parseRawEmailMessage(raw, { uid: Math.trunc(uid), flags, internalDate });
    } finally {
      imap.close();
    }
  },

  async sendMessage(opts, message) {
    const timeoutMs = opts.timeoutMs ?? 25_000;
    const socket = await new Promise<tls.TLSSocket>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`MAIL_CONNECTION_FAILED: timed out connecting to ${opts.host}:${opts.port}`)), timeoutMs);
      const sock = tls.connect(
        { host: opts.host, port: opts.port, servername: opts.host, rejectUnauthorized: true },
        () => {
          clearTimeout(timer);
          resolve(sock);
        },
      );
      sock.once('error', (err) => {
        clearTimeout(timer);
        reject(new Error(`MAIL_CONNECTION_FAILED: ${err.message}`));
      });
    });

    let buf = '';
    const readResponse = async (): Promise<{ code: number; text: string }> => {
      const deadline = Date.now() + timeoutMs;
      while (true) {
        const lines = buf.split('\r\n');
        for (let i = 0; i < lines.length - 1; i += 1) {
          const line = lines[i]!;
          if (/^\d{3} /.test(line)) {
            const consumed = lines.slice(0, i + 1).join('\r\n') + '\r\n';
            buf = buf.slice(consumed.length);
            return { code: Number.parseInt(line.slice(0, 3), 10), text: consumed.trim() };
          }
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error('MAIL_CONNECTION_FAILED: SMTP response timed out.');
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('MAIL_CONNECTION_FAILED: SMTP response timed out.')), remaining);
          const onData = (chunk: Buffer) => {
            clearTimeout(timer);
            buf += chunk.toString('utf8');
            resolve();
          };
          socket.once('data', onData);
        });
      }
    };

    const cmd = async (line: string, expectedCodes: number[]): Promise<{ code: number; text: string }> => {
      socket.write(`${line}\r\n`);
      const res = await readResponse();
      if (!expectedCodes.includes(res.code)) {
        throw new Error(`MAIL_PROTOCOL_ERROR: SMTP rejected command (${res.text})`);
      }
      return res;
    };

    try {
      const greeting = await readResponse();
      if (greeting.code !== 220) throw new Error(`MAIL_PROTOCOL_ERROR: unexpected SMTP greeting (${greeting.text})`);
      await cmd('EHLO forge.local', [250]);
      await cmd('AUTH LOGIN', [334]);
      await cmd(Buffer.from(opts.username, 'utf8').toString('base64'), [334]);
      const authRes = await cmd(Buffer.from(opts.password, 'utf8').toString('base64'), [235]).catch((err) => {
        throw new Error(`MAIL_AUTH_FAILED: ${err instanceof Error ? err.message : String(err)}`);
      });
      void authRes;
      await cmd(`MAIL FROM:<${extractEmailAddress(message.from)}>`, [250]);
      const recipients = [...message.to, ...(message.cc ?? []), ...(message.bcc ?? [])].map(extractEmailAddress);
      for (const rcpt of recipients) {
        await cmd(`RCPT TO:<${rcpt}>`, [250, 251]);
      }
      await cmd('DATA', [354]);
      const domain = extractEmailAddress(message.from).split('@')[1] ?? 'forge.local';
      const messageId = `<forge.${Date.now()}.${randomBytes(6).toString('hex')}@${domain}>`;
      const payload = buildSmtpMimePayload(message, messageId).replace(/^\./gm, '..');
      socket.write(`${payload}\r\n.\r\n`);
      const dataRes = await readResponse();
      if (dataRes.code !== 250) throw new Error(`MAIL_PROTOCOL_ERROR: SMTP DATA failed (${dataRes.text})`);
      await cmd('QUIT', [221]).catch(() => undefined);
      return { messageId, acceptedAt: new Date().toISOString() };
    } finally {
      socket.end();
    }
  },
};
