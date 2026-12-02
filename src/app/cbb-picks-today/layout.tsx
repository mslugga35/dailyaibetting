import { Metadata } from 'next';
import { formatLongDateET } from '@/lib/utils/date';

// Refresh at most every 5 minutes so the dated title never goes stale (HIOP 2026-12-02).
export const revalidate = 300;

// The date is computed per render in Eastern time, not once at module load (it froze at the
// process-start date: "Today (November 30)" was still shown on Dec 2).
export async function generateMetadata(): Promise<Metadata> {
  const currentDate = formatLongDateET();
  return {
    title: `Free College Basketball Picks Today (${currentDate}) - Expert Consensus | DailyAI`,
    description: `Get today's free NCAAB picks from a consensus of multiple expert cappers. Fire picks where 3+ cappers agree. Spread, moneyline, and totals.`,
    keywords: [
      'college basketball picks today',
      'free NCAAB picks',
      'CBB expert picks',
      'college basketball consensus picks',
      'NCAAB betting picks',
      'CBB spread picks',
      'CBB picks today',
      'March Madness picks',
    ],
    openGraph: {
      title: 'Free College Basketball Picks Today - Expert Consensus',
      description: 'Consensus picks from multiple expert cappers. Fire picks where 3+ cappers agree.',
      type: 'website',
    },
    alternates: {
      canonical: 'https://dailyaibetting.com/cbb-picks-today',
    },
  };
}

const jsonLd = {
  '@context': 'https://schema.org',
  '@type': 'WebPage',
  name: 'Free College Basketball Picks Today',
  description: 'NCAAB betting picks and predictions from expert cappers',
  url: 'https://dailyaibetting.com/cbb-picks-today',
  publisher: {
    '@type': 'Organization',
    name: 'DailyAI Betting',
    url: 'https://dailyaibetting.com',
  },
};

export default function CBBPicksLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }}
      />
      {children}

      <section className="container px-4 py-12 border-t mt-8">
        <div className="max-w-4xl mx-auto prose prose-invert">
          <h2 className="text-2xl font-bold mb-4">About Our College Basketball Picks</h2>
          <p className="text-muted-foreground mb-4">
            Our free college basketball picks are built by an automated consensus system that collects picks
            from multiple expert cappers each day. When 3 or more cappers agree on a pick,
            we flag it as a &quot;fire pick&quot; 🔥. Consensus means several cappers chose the same pick; no outcome is guaranteed.
          </p>

          <h3 className="text-xl font-semibold mb-3">How CBB consensus picks are built</h3>
          <ul className="text-muted-foreground space-y-2 mb-4">
            <li>• Picks are collected from multiple expert cappers each day</li>
            <li>• Picks update throughout the day</li>
            <li>• A pick becomes consensus when several cappers back the same side</li>
          </ul>

          <h3 className="text-xl font-semibold mb-3">College Basketball Betting Types</h3>
          <div className="grid md:grid-cols-3 gap-4 text-muted-foreground mb-4">
            <div className="p-4 rounded-lg bg-card border">
              <strong className="text-foreground">Point Spreads</strong>
              <p className="text-sm mt-1">Lower scoring means tighter games. 3-point variance is huge.</p>
            </div>
            <div className="p-4 rounded-lg bg-card border">
              <strong className="text-foreground">Moneylines</strong>
              <p className="text-sm mt-1">Pick the outright winner.</p>
            </div>
            <div className="p-4 rounded-lg bg-card border">
              <strong className="text-foreground">Totals (O/U)</strong>
              <p className="text-sm mt-1">Usually 130-150. Shot clock changes affect pace significantly.</p>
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
