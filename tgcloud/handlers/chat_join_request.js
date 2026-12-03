import { handleJoinRequest } from "../lib/challenge.js";

export default async function (join, ctx) {
  return await handleJoinRequest(join, ctx?.update?.update_id || 0);
}
