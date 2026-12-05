import { NextResponse } from 'next/server';
import { isRateLimited, isValidEmail, getClientIp, getSupabaseAdmin } from '@/lib/api-helpers';

export const dynamic = 'force-dynamic';

/**
 * Marks rows from this site. `contact_messages` lives on the shared Supabase project A and has no `site` column
 * (other sites write to it too), so the source goes in `reason`. Owner notification is NOT done here: the Hetzner job
 * hiop/bin/contact-notify.mjs (installed with this deploy) watches for new rows with this reason and alerts via the
 * ops Telegram channel. The old n8n webhook was retired (owner decisions E1/R6, 2026-12-03).
 */
export const CONTACT_REASON = 'DailyAI contact form';

export async function POST(request: Request) {
  try {
    const ip = getClientIp(request);
    if (isRateLimited(ip, 10)) {
      return NextResponse.json({ error: 'Too many requests' }, { status: 429, headers: { 'Retry-After': '60' } });
    }

    const body = await request.json().catch(() => null);
    const name: string = body?.name?.trim() ?? '';
    const email: string = body?.email?.trim()?.toLowerCase() ?? '';
    const message: string = body?.message?.trim() ?? '';

    if (!name || name.length < 2 || name.length > 100) {
      return NextResponse.json({ error: 'Name must be 2-100 characters' }, { status: 400 });
    }
    if (!email || !isValidEmail(email)) {
      return NextResponse.json({ error: 'Valid email required' }, { status: 400 });
    }
    if (!message || message.length < 10 || message.length > 5000) {
      return NextResponse.json({ error: 'Message must be 10-5000 characters' }, { status: 400 });
    }

    const db = getSupabaseAdmin();
    const { error: dbError } = await db.from('contact_messages')
      .insert({ name, email, message, reason: CONTACT_REASON });

    if (dbError) {
      console.error('[contact] DB error:', dbError.code, dbError.message);
      return NextResponse.json({ error: 'Failed to save message' }, { status: 500 });
    }

    return NextResponse.json({ success: true });
  } catch (err) {
    console.error('[contact] error:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
