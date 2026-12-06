import tls from 'node:tls';

export interface ImapUnreadMessage {
  uid: string;
  subject: string;
  from: string;
  bodyText: string;
}

const IMAP_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function formatImapSinceDate(daysAgo = 2): string {
  const d = new Date(Date.now() - daysAgo * 86400000);
  const day = d.getUTCDate();
  const mon = IMAP_MONTHS[d.getUTCMonth()];
  const year = d.getUTCFullYear();
  return `${day}-${mon}-${year}`;
}

/**
 * Decodes Quoted-Printable sequences preserving multi-byte UTF-8 characters (e.g. =E2=82=B9 -> ₹).
 */
export function decodeQuotedPrintableUtf8(input: string): string {
  if (!input) return '';
  const withoutSoftBreaks = input.replace(/=\r?\n/g, '');
  const bytes: number[] = [];
  for (let i = 0; i < withoutSoftBreaks.length; i++) {
    const ch = withoutSoftBreaks[i];
    if (ch === '=' && i + 2 < withoutSoftBreaks.length && /^[0-9A-Fa-f]{2}$/.test(withoutSoftBreaks.slice(i + 1, i + 3))) {
      bytes.push(parseInt(withoutSoftBreaks.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      const encoded = Buffer.from(ch, 'utf8');
      for (const b of encoded) bytes.push(b);
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

/**
 * Extracts readable text from raw MIME email (handles Quoted-Printable UTF-8, Base64 parts, and HTML).
 */
export function extractEmailReadableText(raw: string): string {
  if (!raw) return '';

  // Decode any base64 MIME sections embedded in multipart emails
  let expanded = raw.replace(
    /Content-Transfer-Encoding:\s*base64[\r\n]+(?:Content-[^\r\n]+[\r\n]+)*[\r\n]+([A-Za-z0-9+/=\r\n]{24,})/gi,
    (_, b64Chunk) => {
      try {
        return `\n${Buffer.from(b64Chunk.replace(/\s+/g, ''), 'base64').toString('utf8')}\n`;
      } catch {
        return '';
      }
    }
  );

  expanded = decodeQuotedPrintableUtf8(expanded);

  return expanded
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&#8377;|&\#x20B9;/gi, '₹')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeImapQuoted(val: string): string {
  return val.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * Lightweight zero-dependency IMAP-over-TLS reader for bank credit alerts and Razorpay.me receipt emails.
 */
export class ImapAlertReaderService {
  private static async sendImapCommand(
    socket: tls.TLSSocket,
    tag: string,
    command: string,
    timeoutMs = 12000
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      let buffer = '';
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`IMAP command '${tag}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      const onData = (chunk: Buffer) => {
        buffer += chunk.toString('utf8');
        const tagLineRegex = new RegExp(`(?:^|\\r?\\n)${tag}\\s+(OK|NO|BAD)\\b[^\\r\\n]*\\r?\\n`, 'i');
        const match = buffer.match(tagLineRegex);
        if (match) {
          cleanup();
          if (match[1].toUpperCase() !== 'OK') {
            reject(new Error(`IMAP error (${tag}): ${match[0].trim()}`));
          } else {
            resolve(buffer);
          }
        }
      };

      const onError = (err: Error) => {
        cleanup();
        reject(err);
      };

      const onClose = () => {
        cleanup();
        reject(new Error('IMAP connection closed unexpectedly'));
      };

      const cleanup = () => {
        clearTimeout(timer);
        socket.off('data', onData);
        socket.off('error', onError);
        socket.off('close', onClose);
      };

      socket.on('data', onData);
      socket.on('error', onError);
      socket.on('close', onClose);
      socket.write(`${tag} ${command}\r\n`);
    });
  }

  private static async connectAndLogin(opts: {
    host: string;
    port: number;
    user: string;
    password: string;
  }): Promise<tls.TLSSocket> {
    const socket = await new Promise<tls.TLSSocket>((resolve, reject) => {
      const s = tls.connect(
        {
          host: opts.host,
          port: opts.port || 993,
          servername: opts.host,
        },
        () => resolve(s)
      );
      s.setTimeout(15000, () => {
        s.destroy(new Error('IMAP TLS connection timeout'));
      });
      s.once('error', reject);
    });

    await new Promise<void>((resolve, reject) => {
      let greet = '';
      const t = setTimeout(() => reject(new Error('IMAP greeting timeout')), 8000);
      const onData = (c: Buffer) => {
        greet += c.toString('utf8');
        if (greet.includes('\n')) {
          clearTimeout(t);
          socket.off('data', onData);
          if (/^\*\s+OK/i.test(greet.trim())) resolve();
          else reject(new Error(`Unexpected IMAP greeting: ${greet.trim()}`));
        }
      };
      socket.on('data', onData);
      socket.once('error', (e) => {
        clearTimeout(t);
        reject(e);
      });
    });

    const normalizedPass =
      opts.host.toLowerCase().includes('gmail') || /^[a-z]{4}\s+[a-z]{4}\s+[a-z]{4}\s+[a-z]{4}$/i.test(opts.password.trim())
        ? opts.password.replace(/\s+/g, '')
        : opts.password;

    await this.sendImapCommand(
      socket,
      'A1',
      `LOGIN "${escapeImapQuoted(opts.user.trim())}" "${escapeImapQuoted(normalizedPass)}"`
    );
    return socket;
  }

  static async testConnection(opts: {
    host: string;
    port: number;
    user: string;
    password: string;
  }): Promise<{ ok: boolean; unreadCount: number; message: string }> {
    let socket: tls.TLSSocket | null = null;
    try {
      socket = await this.connectAndLogin(opts);
      await this.sendImapCommand(socket, 'A2', 'SELECT INBOX');
      const sinceStr = formatImapSinceDate(2);
      const searchResp = await this.sendImapCommand(socket, 'A3', `UID SEARCH SINCE ${sinceStr}`);
      const uidLine = searchResp.split(/\r?\n/).find((l) => l.startsWith('* SEARCH')) || '';
      const uids = uidLine.replace('* SEARCH', '').trim().split(/\s+/).filter(Boolean);
      await this.sendImapCommand(socket, 'A4', 'LOGOUT').catch(() => {});
      return {
        ok: true,
        unreadCount: uids.length,
        message: `Connected to ${opts.host} (${opts.user}). Found ${uids.length} recent email(s) from last 48h.`,
      };
    } finally {
      if (socket && !socket.destroyed) socket.destroy();
    }
  }

  static async fetchRecentUnreadCreditEmails(
    opts: {
      host: string;
      port: number;
      user: string;
      password: string;
    },
    limit = 25
  ): Promise<ImapUnreadMessage[]> {
    let socket: tls.TLSSocket | null = null;
    try {
      socket = await this.connectAndLogin(opts);
      await this.sendImapCommand(socket, 'A2', 'SELECT INBOX');
      // Search recent 48h messages (both SEEN and UNSEEN) so reading inbox on phone never prevents auto-match
      const sinceStr = formatImapSinceDate(2);
      const searchResp = await this.sendImapCommand(socket, 'A3', `UID SEARCH SINCE ${sinceStr}`);
      const uidLine = searchResp.split(/\r?\n/).find((l) => l.startsWith('* SEARCH')) || '';
      const allUids = uidLine.replace('* SEARCH', '').trim().split(/\s+/).filter(Boolean);
      const targetUids = allUids.slice(-limit);

      const results: ImapUnreadMessage[] = [];
      let tagCounter = 4;
      for (const uid of targetUids) {
        try {
          const rawFetch = await this.sendImapCommand(
            socket,
            `A${tagCounter++}`,
            `UID FETCH ${uid} (BODY.PEEK[HEADER.FIELDS (FROM SUBJECT)] BODY.PEEK[TEXT])`
          );
          const subjectMatch = rawFetch.match(/Subject:\s*([^\r\n]+)/i);
          const fromMatch = rawFetch.match(/From:\s*([^\r\n]+)/i);
          const textSplitIdx = rawFetch.indexOf('BODY[TEXT]');
          const bodySlice =
            textSplitIdx !== -1
              ? rawFetch.slice(textSplitIdx).replace(/A\d+\s+OK[\s\S]*$/i, '')
              : rawFetch;
          results.push({
            uid,
            subject: subjectMatch ? decodeQuotedPrintableUtf8(subjectMatch[1].trim()) : '',
            from: fromMatch ? fromMatch[1].trim() : '',
            bodyText: extractEmailReadableText(`${subjectMatch?.[1] || ''} ${bodySlice}`).slice(0, 6000),
          });
        } catch {
          // Skip malformed message
        }
      }

      await this.sendImapCommand(socket, `A${tagCounter}`, 'LOGOUT').catch(() => {});
      return results;
    } finally {
      if (socket && !socket.destroyed) socket.destroy();
    }
  }
}
