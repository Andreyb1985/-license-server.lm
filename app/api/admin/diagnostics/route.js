import { adminDiagnostics } from '../../../../lib/diagnostics.js';
export const runtime = 'nodejs';
export async function GET(request) { return adminDiagnostics(request); }
export async function PATCH(request) { return adminDiagnostics(request); }
export async function DELETE(request) { return adminDiagnostics(request); }
