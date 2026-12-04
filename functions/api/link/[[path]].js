// Linking two devices: /api/link/* on Cloudflare Pages. See server/link-signal.mjs.
// Needs a D1 database bound as LINK_DB (CONTRIBUTING.md, "Linking devices").
import { d1Store, handleLink } from '../../../server/link-signal.mjs';

export const onRequest = (ctx) => handleLink(ctx.request, ctx.env.LINK_DB ? d1Store(ctx.env.LINK_DB) : null, ctx.env);
