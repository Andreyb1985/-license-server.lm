import { ingest } from '../../../lib/diagnostics.js';
export const runtime = 'nodejs';
export const maxDuration = 10;
export async function POST(request) { return ingest(request); }
