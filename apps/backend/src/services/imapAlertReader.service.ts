import tls from 'node:tls';

export interface ImapUnreadMessage {
  uid: string;
  subject: string;
  from: string;
  bodyText: string;
}

function stripHtmlAndDecode(raw: string): string {
  if (!raw) return '';
  // Decode quoted-printable soft line breaks and common hex bytes
  const qpDecoded = raw
    .replace(/=\r?\n/g, '')
    .replace(/=([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  return qpDecoded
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

    // Wait for initial server greeting (* OK ...)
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
      const searchResp = await this.sendImapCommand(socket, 'A3', 'UID SEARCH UNSEEN');
      const uidLine = searchResp.split(/\r?\n/).find((l) => l.startsWith('* SEARCH')) || '';
      const uids = uidLine.replace('* SEARCH', '').trim().split(/\s+/).filter(Boolean);
      await this.sendImapCommand(socket, 'A4', 'LOGOUT').catch(() => {});
      return {
        ok: true,
        unreadCount: uids.length,
        message: `Connected to ${opts.host} (${opts.user}). Found ${uids.length} unread inbox email(s).`,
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
    limit = 15
  ): Promise<ImapUnreadMessage[]> {
    let socket: tls.TLSSocket | null = null;
    try {
      socket = await this.connectAndLogin(opts);
      await this.sendImapCommand(socket, 'A2', 'SELECT INBOX');
      const searchResp = await this.sendImapCommand(socket, 'A3', 'UID SEARCH UNSEEN');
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
            subject: subjectMatch ? subjectMatch[1].trim() : '',
            from: fromMatch ? fromMatch[1].trim() : '',
            bodyText: stripHtmlAndDecode(`${subjectMatch?.[1] || ''} ${bodySlice}`).slice(0, 4000),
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
