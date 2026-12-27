import type { ImapFlow } from 'imapflow';

export type RequestHeader = {
  messageId?: string;
  recipients: string[];
  date: string;
};
type Reply = {
  status: 'unconfirmed' | 'no_direct_reply_found' | 'replied';
  citation?: string;
};

// Read envelope metadata only. A similar subject, forwarded copy, or reply to a
// different sender is not evidence that this account answered the request.
export async function sentReplies(
  client: ImapFlow,
  account: string,
  requests: RequestHeader[],
  end: string,
) {
  const unknown: Reply = { status: 'unconfirmed' };
  const folders = (await client.list()).filter(
    (f) =>
      !f.flags.has('\\Noselect') &&
      (f.specialUse === '\\Sent' ||
        f.flags.has('\\Sent') ||
        /^(sent( messages| items)?|보낸편지함|보낸메일함)$/i.test(f.path)),
  );
  if (folders.length !== 1) return requests.map(() => unknown);
  const folder = folders[0].path;
  const lock = await client.getMailboxLock(folder, { readOnly: true });
  try {
    if (!client.mailbox) return requests.map(() => unknown);
    const validity = String(client.mailbox.uidValidity);
    const result: Reply[] = [];
    for (const r of requests) {
      const id = r.messageId;
      if (!id || !/^<[^<>\s]{1,500}>$/.test(id) || !r.recipients.length) {
        result.push(unknown);
        continue;
      }
      const ids = await client.search(
        { header: { 'In-Reply-To': id } },
        { uid: true },
      );
      if (!ids) {
        result.push(unknown);
        continue;
      }
      const rows = ids.length
        ? await client.fetchAll(
            ids.slice(-20),
            { envelope: true },
            { uid: true },
          )
        : [];
      const reply = rows.find(
        ({ envelope: e }) =>
          e?.inReplyTo === id &&
          e.from?.some(
            (x) => x.address?.toLowerCase() === account.toLowerCase(),
          ) &&
          e.to?.some(
            (x) => x.address && r.recipients.includes(x.address.toLowerCase()),
          ) &&
          e.date &&
          +new Date(e.date) >= Date.parse(r.date) &&
          +new Date(e.date) <= Date.parse(end + 'T23:59:59.999+09:00'),
      );
      result.push(
        reply
          ? {
              status: 'replied',
              citation: [
                folder,
                reply.envelope?.date,
                'UID ' + reply.uid,
                'UIDVALIDITY ' + validity,
              ].join(' · '),
            }
          : ids.length
            ? unknown
            : { status: 'no_direct_reply_found' },
      );
    }
    return result;
  } finally {
    lock.release();
  }
}
