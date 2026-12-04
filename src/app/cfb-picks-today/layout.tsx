import { Metadata } from 'next';
import { formatLongDateET } from '@/lib/utils/date';

// Refresh at most every 5 minutes so the dated title never goes stale (HIOP 2026-12-02).
export const revalidate = 300;

// The date is computed per render in Eastern time, not once at module load (it froze at the
// process-start date: "Today (November 30)" was still shown on Dec 2).
export async function generateMetadata(): Promise<Metadata> {
  const currentDate = formatLongDateET();
  return {
    title: `Free College Football Picks Today (${currentDate}) - Expert Consensus | DailyAI`,
    description: `Get today's free NCAAF picks from a consensus of multiple expert cappers. Fire picks where 3+ cappers agree. Spread, moneyline, and totals.`,
    keywords: [
      'college football picks today',
      'free NCAAF picks',
      'CFB expert picks',
      'college football consensus picks',
      'NCAAF betting picks',
      'CFB spread picks',
      'CFB picks today',
      'Saturday football picks',
    ],
    openGraph: {
      title: 'Free College Football Picks Today - Expert Consensus',
      description: 'Consensus picks from multiple expert cappers. Fire picks where 3+ cappers agree.',
      type: 'website',
    },
    alternates: {
      canonical: 'https://dailyaibetting.com/cfb-picks-today',
    },
  };
}

const jsonLd = {
  '@context': 'https://schema.org',
  '@type': 'WebPage',
  name: 'Free College Football Picks Today',
  description: 'NCAAF betting picks and predictions from expert cappers',
  url: 'https://dailyaibetting.com/cfb-picks-today',
  publisher: {
    '@type': 'Organization',
    name: 'DailyAI Betting',
    url: 'https://dailyaibetting.com',
  },
};

export default function CFBPicksLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }}
      />
      {children}

      <section className="container px-4 py-12 border-t mt-8">
        <div className="max-w-4xl mx-auto prose prose-invert">
          <h2 className="text-2xl font-bold mb-4">About Our College Football Picks</h2>
          <p className="text-muted-foreground mb-4">
            Our free college football picks are built by an automated consensus system that collects picks
            from multiple expert cappers each day. When 3 or more cappers agree on a pick,
            we flag it as a &quot;fire pick&quot; 🔥. Consensus means several cappers chose the same pick; no outcome is guaranteed.
          </p>

          <h3 className="text-xl font-semibold mb-3">How CFB consensus picks are built</h3>
          <ul className="text-muted-foreground space-y-2 mb-4">
            <li>• Picks are collected from multiple expert cappers each day</li>
            <li>• Picks update throughout the day</li>
            <li>• A pick becomes consensus when several cappers back the same side</li>
          </ul>

          <h3 className="text-xl font-semibold mb-3">College Football Betting Types</h3>
          <div className="grid md:grid-cols-3 gap-4 text-muted-foreground mb-4">
            <div className="p-4 rounded-lg bg-card border">
              <strong className="text-foreground">Point Spreads</strong>
              <p className="text-sm mt-1">Bet on the margin of victory. CFB spreads can be large.</p>
            </div>
            <div className="p-4 rounded-lg bg-card border">
              <strong className="text-foreground">Moneylines</strong>
              <p className="text-sm mt-1">Pick the outright winner.</p>
            </div>
            <div className="p-4 rounded-lg bg-card border">
              <strong className="text-foreground">Totals (O/U)</strong>
              <p className="text-sm mt-1">Varies wildly by conference. SEC vs Big 12 play very differently.</p>
            </div>
          </div>

          <p className="text-sm text-muted-foreground">
            <strong>Disclaimer:</strong> Sports betting involves risk. Please bet responsibly.
            Our picks are for entertainment and informational purposes only. Must be 21+ to bet.
          </p>
        </div>
      </section>
    </>
  );
}
