// Vercel Function: POST /api/generate
import { handleGenerate } from '../core/generate.mjs';

export async function POST(request) {
  return handleGenerate(request, process.env);
}
