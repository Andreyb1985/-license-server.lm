import { purgeDiagnostics } from '../../../../lib/diagnostics.js';
export const runtime = 'nodejs';
export async function GET(request) { return purgeDiagnostics(request); }
