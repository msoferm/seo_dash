/**
 * POST { proposal_id }  — semi-auto step 2: write & publish the approved topic.
 * rev: 2026-11-03b (writer honors a page's secondary keywords + user-intent analysis)
 * rev: 2026-11-16a (writer follows the approved recommendation writing guide + word count; page rewrites become drafts)
 */
import { handleCors, jsonResponse, errorResponse } from "../_shared/cors.ts";
import { requireTeamMember } from "../_shared/supabase.ts";
import { approveProposal } from "../_shared/blogger.ts";

Deno.serve(async (req) => {
  const cors = handleCors(req);
  if (cors) return cors;
  try {
    const { sb } = await requireTeamMember(req);
    const { proposal_id, modification, internal_links } = await req.json();
    if (!proposal_id) return errorResponse("חסר proposal_id", 400);
    const result = await approveProposal(sb, proposal_id, modification, internal_links);
    return jsonResponse(result);
  } catch (e) {
    return errorResponse((e as Error).message, 500);
  }
});
