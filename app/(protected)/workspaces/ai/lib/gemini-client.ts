import 'server-only';
import { GoogleGenAI } from '@google/genai';

// stay client-safe | refer: app\(protected)\workspaces\ai\constants.ts, app\(protected)\workspaces\ai\model-limits.ts
export const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
