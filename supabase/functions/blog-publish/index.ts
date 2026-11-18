/**
 * POST { client_id }  (user-triggered "write & publish now")
 * Generates an SEO article from the client's opportunities and publishes it to their
 * WordPress. Returns the result.
 * rev: 2026-11-18a (keep-alive response: a long article no longer hits the 150s idle timeout)
 * rev: 2026-11-17a (proposal_id: the sample follows the approved recommendation's writing guide + word count)
 */
import { handleCors, jsonResponse, errorResponse, keepAliveJson } from "../_shared/cors.ts";
import { requireTeamMember } from "../_shared/supabase.ts";
import { publishForClient, writeAndPublish } from "../_shared/blogger.ts";

Deno.serve(async (req) => {
  const cors = handleCors(req);
  if (cors) return cors;
  try {
    const { sb } = await requireTeamMember(req);
    const { client_id, dry_run, keyword, sources, modification, internal_links, proposal_id } = await req.json();
    if (!client_id) return errorResponse("חסר client_id", 400);
    // dry_run → generate a sample draft WITHOUT publishing (returns { title, body, preview }).
    if (dry_run) return keepAliveJson(async () => {
      // A proposal made from an approved recommendation: the sample follows its writing guide and length too.
      const { data: pp } = proposal_id ? await sb.from("blog_posts").select("brief, word_count").eq("id", proposal_id).maybeSingle() : { data: null };
      const result = keyword
        ? await writeAndPublish(sb, client_id, keyword, { dryRun: true, sources, modification, internalLinks: internal_links, brief: pp?.brief || undefined, words: pp?.word_count || undefined })
        : await publishForClient(sb, client_id, { dryRun: true });
      return result;
    });
    return keepAliveJson(() => publishForClient(sb, client_id));
  } catch (e) {
    return errorResponse((e as Error).message, 500);
  }
});
