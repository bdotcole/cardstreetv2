/**
 * Offline check of the morning support report's two pure parts:
 * the refund rule (lib/refundFollowUp.ts) and the email layout
 * (lib/supportDigestEmail.ts).
 *
 *   npx tsx scripts/check-support-digest.ts
 *   npx tsx scripts/check-support-digest.ts --sample <file.html>   also writes a sample email to look at
 *
 * No network, no database. Run it after changing either file; it must exit 0.
 * The names and numbers below are invented.
 */
import { writeFileSync } from 'node:fs';
import { refundStanding, type RefundSnapshot } from '../lib/refundFollowUp';
import { renderSupportDigestHtml, type DigestEmail } from '../lib/supportDigestEmail';

let failed = 0;
function expect(label: string, got: unknown, want: unknown) {
  if (got !== want) {
    failed++;
    console.error(`FAIL  ${label}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
  } else {
    console.log(`ok    ${label}`);
  }
}

// ─── The refund rule ─────────────────────────────────────────────────────────

const refund = (id: string, status: string, created: number, amount = 13000): RefundSnapshot => ({ id, status, amount, created });
const none = new Set<string>();
const mine = (status: string) => refund('pyr_mine', status, 1000);

expect('waiting on the buyer is not a case', refundStanding(mine('requires_action'), [], none).standing, 'waiting');
expect('succeeded is paid', refundStanding(mine('succeeded'), [], none).standing, 'paid');
expect('pending is paid (on its way)', refundStanding(mine('pending'), [], none).standing, 'paid');
expect('failed with nothing after it is unpaid', refundStanding(mine('failed'), [mine('failed')], none).standing, 'unpaid');
expect('cancelled by hand is withdrawn, not a fault', refundStanding(mine('canceled'), [mine('canceled')], none).standing, 'withdrawn');

const reissued = refundStanding(mine('failed'), [mine('failed'), refund('pyr_new', 'requires_action', 2000)], none);
expect('failed, then refunded again: replaced', reissued.standing, 'replaced');
expect('the replacement is the one followed', reissued.standing === 'replaced' ? reissued.by.id : null, 'pyr_new');

const twice = refundStanding(mine('failed'), [mine('failed'), refund('pyr_a', 'succeeded', 2000), refund('pyr_b', 'requires_action', 3000)], none);
expect('two later refunds: the newest is followed', twice.standing === 'replaced' ? twice.by.id : null, 'pyr_b');

expect('an older refund does not replace it', refundStanding(mine('failed'), [mine('failed'), refund('pyr_old', 'succeeded', 500)], none).standing, 'unpaid');
expect('a refund of another amount does not replace it', refundStanding(mine('failed'), [mine('failed'), refund('pyr_other', 'succeeded', 2000, 4500)], none).standing, 'unpaid');
expect('another order\'s refund does not replace it', refundStanding(mine('failed'), [mine('failed'), refund('pyr_theirs', 'succeeded', 2000)], new Set(['pyr_theirs'])).standing, 'unpaid');
expect('a second failed refund does not replace it', refundStanding(mine('failed'), [mine('failed'), refund('pyr_again', 'failed', 2000)], none).standing, 'unpaid');
expect('a cancelled refund that was refunded again is replaced', refundStanding(mine('canceled'), [mine('canceled'), refund('pyr_new', 'pending', 2000)], none).standing, 'replaced');

// ─── The email ───────────────────────────────────────────────────────────────

const admin = 'https://cardstreet.app/admin';
const sample: DigestEmail = {
  dateLabel: 'Sunday 13 December',
  summary: '2 orders need someone, 1 open ticket, 1 refund never reached the buyer, 1 tracking number not found',
  headline: 'The parcel from Nara Cards has not moved in eight days and comes first. One buyer was never refunded and needs a new refund today.',
  sections: [
    {
      title: 'Orders that need someone',
      cases: [
        {
          problem: 'No movement for 8 days', tone: 'amber', ref: '#A1B2C3D4',
          summary: 'Nara Cards to Somchai P · ฿270 · 2 cards',
          details: ['Shipped · paid 3 Dec (10 days ago)'],
          action: 'Ask the seller for the SPX receipt; if the parcel cannot be traced by Tuesday, refund the buyer.',
          link: `${admin}/orders?q=a1b2c3d4`, linkLabel: 'Open order',
        },
        {
          problem: 'Not shipped 4 days after payment', tone: 'red', ref: '#0F9E8D7C',
          summary: 'Mint & Sleeve to Ploy <K> · ฿1,450',
          details: ['Label ready · paid 9 Dec (4 days ago)', 'Seller last in the app 8 Dec (not since the sale) · 2 reminders sent'],
          action: 'The seller has not seen the sale: cancel and refund.',
          link: `${admin}/orders?q=0f9e8d7c`, linkLabel: 'Open order',
        },
      ],
    },
    {
      title: 'Open tickets',
      cases: [{
        problem: 'Card arrived bent <script>alert(1)</script>', tone: 'amber', ref: null,
        summary: 'Waiting on us · from Ploy "K"',
        details: ['Opened 12 Dec (1 day ago)', 'Its order now: Delivered'],
        action: null,
        link: `${admin}/inbox?open=ticket:1234`, linkLabel: 'Open ticket',
      }],
    },
    {
      title: 'Refunds that never reached the buyer',
      cases: [{
        problem: 'Refund never reached the buyer', tone: 'red', ref: '#3C4D5E6F',
        summary: '฿130 to Anan T',
        details: ['Refund started 10 Nov (33 days ago)', 'Stripe closed it unpaid: the buyer never gave a bank account, or their bank refused it.'],
        action: 'Tell the buyer a new refund is coming and to answer Stripe\'s email, then refund again from the payment in the Stripe dashboard.',
        link: `${admin}/orders?q=3c4d5e6f`, linkLabel: 'Open order',
      }],
    },
    { title: 'A section with nothing in it', cases: [] },
    {
      title: 'Tracking numbers the carrier cannot find',
      cases: [{
        problem: 'The carrier has no record of this tracking number', tone: 'amber', ref: '#71D173B5',
        summary: 'Deck Corner to Mali S · ฿503 · 7 cards',
        details: ['Thailand Post EB123456789TH · entered 8 Dec (5 days ago)'],
        action: 'Probably typed wrong: ask the seller for a photo of the receipt.',
        link: `${admin}/orders?q=71d173b5`, linkLabel: 'Open order',
      }],
    },
  ],
  ordersUrl: `${admin}/orders`,
  inboxUrl: `${admin}/inbox`,
  advised: true,
};

const html = renderSupportDigestHtml(sample);
const cases = sample.sections.flatMap((s) => s.cases);
// What a person reads: tags, and the addresses inside them, removed.
const visible = html.replace(/<[^>]+>/g, ' ');

for (const c of cases.filter((x) => !x.problem.includes('<'))) expect(`shows "${c.problem}"`, visible.includes(c.problem), true);
expect('no address is printed as text', /https?:\/\//.test(visible), false);
expect('one link per case, plus the two at the foot', (html.match(/<a /g) ?? []).length, cases.length + 2);
expect('every case links to its own page', cases.every((c) => html.includes(`href="${c.link.replace(/&/g, '&amp;')}"`)), true);
expect('a user-written subject cannot inject markup', html.includes('<script>'), false);
expect('...and is shown as typed', html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), true);
expect('quotes and angle brackets in a name are escaped', html.includes('Ploy &quot;K&quot;') && html.includes('Ploy &lt;K&gt;'), true);
expect('an empty section is left out', visible.includes('A section with nothing in it'), false);
expect('each printed section carries its count', (html.match(/&middot;&nbsp;\d+<\/span>/g) ?? []).length, 4);
expect('a suggestion is shown where there is one', (html.match(/Suggested:/g) ?? []).length, cases.filter((c) => c.action).length);
expect('the note about Claude is there when suggestions are', visible.includes('written by Claude'), true);
expect('no <style> block (the wrapper drops it)', /<style/i.test(html), false);

const plain = renderSupportDigestHtml({ ...sample, headline: null, advised: false, sections: sample.sections.map((s) => ({ ...s, cases: s.cases.map((c) => ({ ...c, action: null })) })) });
expect('without Claude: no suggestions', plain.includes('Suggested:'), false);
expect('without Claude: no note about it', plain.includes('written by Claude'), false);

const samplePath = process.argv[process.argv.indexOf('--sample') + 1];
if (process.argv.includes('--sample') && samplePath) {
  // Roughly the frame Courier's brand wrapper puts round the body, so the sample reads like the email.
  writeFileSync(samplePath, `<!doctype html><html><head><meta charset="utf-8"><title>${sample.summary}</title></head>` +
    `<body style="margin:0;background:#f3f4f6;"><div style="max-width:600px;margin:0 auto;padding:24px 12px;">` +
    `<div style="background:#ffffff;padding:28px 24px;">${html}</div></div></body></html>`);
  console.log(`sample written to ${samplePath}`);
}

if (failed > 0) {
  console.error(`\n${failed} check(s) failed`);
  process.exit(1);
}
console.log('\nall checks passed');
