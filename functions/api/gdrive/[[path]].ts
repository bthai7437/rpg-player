// Cloud saves with Google Drive: /api/gdrive/* on Cloudflare Pages.
// The code and the settings it needs are in src/cloud/gdrive-server.ts.
import { handleGdrive, type CloudEnv } from '../../../src/cloud/gdrive-server';

export const onRequest = (ctx: { request: Request; env: CloudEnv }): Promise<Response> => handleGdrive(ctx.request, ctx.env);
