import { NextRequest, NextResponse } from 'next/server';
import { revalidatePath } from 'next/cache';

import { supabase } from '../../../lib/supabase';
import { getUserId } from '../../../lib/getUser';
import { parseYepWorkbook } from '../../../lib/workbookParsers';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 60;

const BATCH_SIZE = 500;

export async function POST(req: NextRequest) {
  try {
    const userId = await getUserId(req);

    const formData = await req.formData();
    const file = formData.get('file') as File | null;
    if (!file) {
      return NextResponse.json({ error: 'No file provided.' }, { status: 400 });
    }

    const buf = Buffer.from(await file.arrayBuffer());

    let rows, startDate, endDate, skipped;
    try {
      ({ rows, startDate, endDate, skipped } = parseYepWorkbook(buf));
    } catch (parseErr) {
      return NextResponse.json({ error: (parseErr as Error).message }, { status: 400 });
    }

    // Honest inserted/updated split.
    const { data: existing, error: existingError } = await supabase
      .from('yep_performance')
      .select('trade_date')
      .eq('user_id', userId)
      .gte('trade_date', startDate)
      .lte('trade_date', endDate);
    if (existingError) throw new Error(`Database error (read yep_performance): ${existingError.message}`);

    const existingDates = new Set((existing ?? []).map((r) => String(r.trade_date)));
    const updated = rows.filter((r) => existingDates.has(r.trade_date)).length;
    const inserted = rows.length - updated;

    const payload = rows.map((r) => ({ ...r, user_id: userId }));
    for (let i = 0; i < payload.length; i += BATCH_SIZE) {
      const batch = payload.slice(i, i + BATCH_SIZE);
      const { error } = await supabase
        .from('yep_performance')
        .upsert(batch, { onConflict: 'user_id,trade_date' });
      if (error) throw new Error(`Database upsert failed for yep_performance: ${error.message}`);
    }

    revalidatePath('/yep-vs-nifty');
    revalidatePath('/api/yep-performance');

    return NextResponse.json({
      success: true,
      filename: file.name,
      inserted,
      updated,
      skipped,
      startDate,
      endDate,
      message: `Rising YEP vs Nifty data uploaded. ${inserted} new, ${updated} updated, ${skipped} skipped (${startDate} to ${endDate}).`,
    });
  } catch (error: unknown) {
    console.error('Error in POST /api/upload/yep-performance:', error);
    return NextResponse.json({ error: (error as Error).message || 'Upload failed' }, { status: 500 });
  }
}
